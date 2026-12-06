// Deterministic multi-provider concurrency pooler and failover router.
// Pure synchronous state + deterministic ordering (priority asc, active/maxConcurrent ratio asc, declaration index asc).
// Zero model calls, zero secret inspection, and strict slot release on every error or abort path.

export interface PoolTargetConfig<T> {
  /** Unique pool identifier (defaults to `<provider>#<index>`). */
  readonly id: string;
  /** Underlying host-bound backend (e.g., BrowserCloud or mobile driver). */
  readonly backend: T;
  /** Hard concurrent session cap for this pool (>= 1). */
  readonly maxConcurrent: number;
  /** Lower runs first (default 100). Ties break by lowest utilization ratio, then declaration order. */
  readonly priority?: number | undefined;
}

export interface CircuitBreakerConfig {
  /** Consecutive infrastructure allocation failures before opening the circuit (default 3). */
  readonly failureThreshold?: number | undefined;
  /** Milliseconds an open circuit stays cooled down before a probe attempt (default 30_000). */
  readonly cooldownMs?: number | undefined;
}

export interface PoolRouterOptions<T> {
  readonly pools: readonly PoolTargetConfig<T>[];
  /** Optional ceiling across all pools combined (defaults to sum of pool maxConcurrent, e.g. 5,000). */
  readonly maxTotalConcurrent?: number | undefined;
  readonly circuitBreaker?: CircuitBreakerConfig | undefined;
  readonly now?: (() => number) | undefined;
}

export interface PoolSnapshot {
  readonly id: string;
  readonly priority: number;
  readonly active: number;
  readonly maxConcurrent: number;
  readonly consecutiveFailures: number;
  readonly circuitOpenUntil: number | null;
}

export interface PoolRouterStats {
  readonly totalActive: number;
  readonly maxTotalConcurrent: number;
  readonly pools: readonly PoolSnapshot[];
}

export interface AcquiredPoolSlot<T, R> {
  readonly poolId: string;
  readonly backend: T;
  readonly value: R;
  /** Idempotent slot release; MUST be called when the session closes. */
  release(): void;
}

export class PoolExhaustedError extends Error {
  readonly code = "ODR_POOL_EXHAUSTED" as const;
  readonly stats: PoolRouterStats;
  readonly causes: readonly unknown[];

  constructor(message: string, stats: PoolRouterStats, causes: readonly unknown[] = []) {
    super(message);
    this.name = "PoolExhaustedError";
    this.stats = stats;
    this.causes = causes;
  }
}

interface MutablePool<T> {
  readonly index: number;
  readonly id: string;
  readonly backend: T;
  readonly maxConcurrent: number;
  readonly priority: number;
  active: number;
  consecutiveFailures: number;
  circuitOpenUntil: number;
}

export class PoolRouter<T> {
  readonly #pools: MutablePool<T>[];
  readonly #maxTotal: number;
  readonly #failureThreshold: number;
  readonly #cooldownMs: number;
  readonly #now: () => number;
  #totalActive = 0;

  constructor(options: PoolRouterOptions<T>) {
    if (!Array.isArray(options.pools) || options.pools.length === 0) {
      throw new Error("PoolRouter requires at least one pool.");
    }
    const seen = new Set<string>();
    let capSum = 0;
    this.#pools = options.pools.map((entry, index) => {
      if (!entry.id || seen.has(entry.id)) {
        throw new Error(`Duplicate or empty pool id: "${entry.id}".`);
      }
      if (!Number.isSafeInteger(entry.maxConcurrent) || entry.maxConcurrent < 1) {
        throw new Error(`Pool "${entry.id}" maxConcurrent must be a positive integer.`);
      }
      const priority = entry.priority ?? 100;
      if (!Number.isSafeInteger(priority)) {
        throw new Error(`Pool "${entry.id}" priority must be a safe integer.`);
      }
      seen.add(entry.id);
      capSum += entry.maxConcurrent;
      return {
        index,
        id: entry.id,
        backend: entry.backend,
        maxConcurrent: entry.maxConcurrent,
        priority,
        active: 0,
        consecutiveFailures: 0,
        circuitOpenUntil: 0,
      };
    });

    const maxTotal = options.maxTotalConcurrent ?? capSum;
    if (!Number.isSafeInteger(maxTotal) || maxTotal < 1) {
      throw new Error("maxTotalConcurrent must be a positive integer.");
    }
    this.#maxTotal = Math.min(maxTotal, capSum);
    this.#failureThreshold = Math.max(1, options.circuitBreaker?.failureThreshold ?? 3);
    this.#cooldownMs = Math.max(0, options.circuitBreaker?.cooldownMs ?? 30_000);
    this.#now = options.now ?? Date.now;
  }

  stats(): PoolRouterStats {
    const now = this.#now();
    return {
      totalActive: this.#totalActive,
      maxTotalConcurrent: this.#maxTotal,
      pools: this.#pools.map((p) => ({
        id: p.id,
        priority: p.priority,
        active: p.active,
        maxConcurrent: p.maxConcurrent,
        consecutiveFailures: p.consecutiveFailures,
        circuitOpenUntil: p.circuitOpenUntil > now ? p.circuitOpenUntil : null,
      })),
    };
  }

  /**
   * Deterministic candidate order among healthy pools with spare capacity:
   * 1. Lowest `priority` number
   * 2. Lowest utilization ratio (`active / maxConcurrent`)
   * 3. Original declaration order (`index`)
   */
  #candidates(excluded: ReadonlySet<string>): MutablePool<T>[] {
    const now = this.#now();
    return this.#pools
      .filter((p) => !excluded.has(p.id) && p.active < p.maxConcurrent && p.circuitOpenUntil <= now)
      .sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        const utilDiff = a.active / a.maxConcurrent - b.active / b.maxConcurrent;
        if (utilDiff !== 0) return utilDiff;
        return a.index - b.index;
      });
  }

  /**
   * Reserves one slot and runs `allocateFn` against the chosen pool, failing over across
   * remaining healthy pools on retryable infrastructure errors. Guaranteed to release its
   * semaphore slot if `allocateFn` throws or if `signal` aborts before return.
   */
  async acquire<R>(
    allocateFn: (pool: { readonly id: string; readonly backend: T }) => Promise<R>,
    options: {
      readonly signal?: AbortSignal | undefined;
      /** Return false to stop failover immediately (e.g. caller abort or non-retryable policy error). */
      readonly isFailoverEligible?: ((error: unknown) => boolean) | undefined;
    } = {},
  ): Promise<AcquiredPoolSlot<T, R>> {
    options.signal?.throwIfAborted();
    if (this.#totalActive >= this.#maxTotal) {
      throw new PoolExhaustedError(
        `Global pool concurrency ceiling reached (${this.#totalActive}/${this.#maxTotal}).`,
        this.stats(),
      );
    }

    const tried = new Set<string>();
    const causes: unknown[] = [];
    const canFailover = options.isFailoverEligible ?? (() => true);

    while (true) {
      options.signal?.throwIfAborted();
      if (this.#totalActive >= this.#maxTotal) break;
      const next = this.#candidates(tried)[0];
      if (!next) break;

      tried.add(next.id);
      next.active += 1;
      this.#totalActive += 1;
      let transferred = false;

      const releaseSlot = (() => {
        let done = false;
        return () => {
          if (done) return;
          done = true;
          next.active = Math.max(0, next.active - 1);
          this.#totalActive = Math.max(0, this.#totalActive - 1);
        };
      })();

      try {
        const value = await allocateFn({ id: next.id, backend: next.backend });
        next.consecutiveFailures = 0;
        next.circuitOpenUntil = 0;
        transferred = true;
        return {
          poolId: next.id,
          backend: next.backend,
          value,
          release: releaseSlot,
        };
      } catch (error) {
        causes.push(error);
        if (options.signal?.aborted || !canFailover(error)) {
          throw error;
        }
        next.consecutiveFailures += 1;
        if (next.consecutiveFailures >= this.#failureThreshold && this.#cooldownMs > 0) {
          next.circuitOpenUntil = this.#now() + this.#cooldownMs;
        }
      } finally {
        if (!transferred) releaseSlot();
      }
    }

    throw new PoolExhaustedError(
      causes.length > 0
        ? `All ${causes.length} candidate pool(s) failed or exhausted capacity.`
        : "No healthy pool with available concurrency capacity.",
      this.stats(),
      causes,
    );
  }
}
