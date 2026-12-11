// An e2e `BrowserProvider` (https://e2e.com/docs/integrations) backed by ODR.
// Every lease is an ODR reservation: routed against the registry and budget,
// located before create, closed with provider-verified closure and receipted.
// Structural types only: ODR does not depend on e2e.
import type { Receipt } from "../session/receipt.js";
import type { SpendPolicy } from "../core/router.js";
import { PoolRouter, type CircuitBreakerConfig, type PoolRouterStats } from "../core/pool-router.js";
import { allocate, RouteRefusedError, sweepReservation, type OdrSession } from "../session/session.js";
import { loadState } from "../core/ledger.js";
import { createCloudBrowserDriver, type BrowserCloud } from "../session/drivers/cloud-browser.js";

export interface E2eBrowserRequest {
  readonly runId: string;
  readonly targetName: string;
  readonly attemptId?: string | undefined;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}
export interface E2eBrowserLease { readonly id: string; readonly cdpEndpoint: string }
export interface E2eReleaseContext { readonly runId: string; readonly targetName: string; readonly signal: AbortSignal; readonly log: (line: string) => void }

export interface OdrBrowserProviderOptions {
  /** The vendor API this provider leases from: `hyperbrowserCloud(key)` or `kernelCloud(key)`. */
  readonly cloud: BrowserCloud;
  /** ODR home holding the ledger for this run. */
  readonly home: string;
  /** Tenant the reservations belong to (a Workspace or attempt id). */
  readonly tenant: string;
  /** Lease length requested from the vendor, whole minutes. */
  readonly minutes: number;
  /** Paid clouds need a budget; the router refuses anything over it. */
  readonly spend: SpendPolicy;
  /** `attempt` (default): one fresh browser per e2e attempt. */
  readonly scope?: "worker" | "attempt";
  /** Called once per lease with the vendor's live-view URL. Treat it as a credential. */
  readonly onLiveView?: (lease: { id: string; url: string }) => void;
  /** Page capture over CDP for ODR's start and heartbeat frames. Defaults to `cdpScreenshot`. */
  readonly capture?: (cdpEndpoint: string) => Promise<Buffer>;
  /** Called with each closed lease's receipt. */
  readonly onReceipt?: (receipt: Receipt) => void;
}

export function odrBrowserProvider(options: OdrBrowserProviderOptions) {
  const held = new Map<string, OdrSession>();
  return {
    name: `odr:${options.cloud.provider}`,
    scope: options.scope ?? "attempt",
    async acquire(request: E2eBrowserRequest): Promise<E2eBrowserLease> {
      request.signal.throwIfAborted();
      let live: string | undefined;
      const driver = createCloudBrowserDriver(options.cloud, {
        tenant: options.tenant, runId: request.runId, onLiveView: (url) => { live = url; },
        ...(options.capture ? { capture: options.capture } : {}),
      });
      const session = await allocate(
        { provider: options.cloud.provider, platform: "web", kind: "browser", minutes: options.minutes, spend: options.spend },
        { home: options.home, tenant: options.tenant, runId: request.runId, drivers: { [options.cloud.provider]: driver },
          handleSignals: false, probeScreenshots: false, signal: request.signal },
      );
      const handle = session.handle() as { cdpEndpoint?: string };
      if (!handle.cdpEndpoint) {
        await session.release("failed");
        throw new Error("Browser lease has no CDP endpoint.");
      }
      held.set(session.id, session);
      // e2e logs this line; the live-view URL carries a token and goes only to the callback.
      request.log(`browser ${session.id} (${options.cloud.provider})`);
      if (live) options.onLiveView?.({ id: session.id, url: live });
      return { id: session.id, cdpEndpoint: handle.cdpEndpoint };
    },
    async release(lease: E2eBrowserLease, context: E2eReleaseContext): Promise<void> {
      const session = held.get(lease.id);
      if (!session) throw new Error("Unknown browser lease.");
      held.delete(lease.id);
      const receipt = await session.release(context.signal.aborted ? "cancelled" : "ok");
      options.onReceipt?.(receipt);
      if (receipt.closure.status !== "verified") throw new Error("Browser closure unconfirmed.");
    },
    /** Closes reservations a dead worker left open for this run, from their locators. */
    async sweep(context: E2eReleaseContext): Promise<readonly string[]> {
      const open = loadState(options.home).reservations.filter((r) =>
        r.provider === options.cloud.provider && r.status !== "closed" && r.locator?.run_id === context.runId &&
        r.locator?.tenant === options.tenant && !held.has(r.id));
      const driver = createCloudBrowserDriver(options.cloud, { tenant: options.tenant, runId: context.runId });
      const swept: string[] = [];
      for (const r of open) {
        await sweepReservation(r.id, { home: options.home, drivers: { [options.cloud.provider]: driver } });
        swept.push(r.id);
      }
      return swept;
    },
  };
}

export interface OdrCloudPoolEntry {
  /** Unique pool id (defaults to `<cloud.provider>#<index>`). */
  readonly id?: string | undefined;
  /** Host-bound browser cloud (`hyperbrowserCloud(...)`, `kernelCloud(...)`, etc.). */
  readonly cloud: BrowserCloud;
  /** Maximum concurrent sessions routed to this pool (>= 1). */
  readonly maxConcurrent: number;
  /** Lower runs first (default 100); ties break by lowest utilization ratio. */
  readonly priority?: number | undefined;
  /** Optional isolated ODR ledger home for this pool (defaults to `options.home`). */
  readonly home?: string | undefined;
  /** Optional per-pool spend policy override (defaults to `options.spend`). */
  readonly spend?: SpendPolicy | undefined;
}

export interface OdrMultiCloudBrowserProviderOptions {
  readonly pools: readonly OdrCloudPoolEntry[];
  readonly home: string;
  readonly tenant: string;
  readonly minutes: number;
  readonly spend: SpendPolicy;
  readonly maxTotalConcurrent?: number | undefined;
  readonly circuitBreaker?: CircuitBreakerConfig | undefined;
  readonly scope?: "worker" | "attempt" | undefined;
  readonly onLiveView?: ((lease: { id: string; url: string; poolId: string; provider: string }) => void) | undefined;
  readonly capture?: ((cdpEndpoint: string) => Promise<Buffer>) | undefined;
  readonly onReceipt?: ((receipt: Receipt) => void) | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Multi-cloud e2e `BrowserProvider` (compatible with both `e2e run` and `e2e explore`) pooling
 * concurrency across multiple `BrowserCloud` backends up to 5,000+ concurrent sessions with
 * deterministic least-loaded routing, circuit-breaker failover, and provider-verified closure.
 */
export function odrMultiCloudBrowserProvider(options: OdrMultiCloudBrowserProviderOptions) {
  const entries = options.pools.map((entry, idx) => ({
    id: entry.id ?? `${entry.cloud.provider}#${idx}`,
    backend: {
      cloud: entry.cloud,
      home: entry.home ?? options.home,
      spend: entry.spend ?? options.spend,
    },
    maxConcurrent: entry.maxConcurrent,
    priority: entry.priority,
  }));

  const router = new PoolRouter({
    pools: entries,
    maxTotalConcurrent: options.maxTotalConcurrent,
    circuitBreaker: options.circuitBreaker,
    now: options.now,
  });

  const held = new Map<string, { session: OdrSession; releaseSlot: () => void }>();

  return {
    name: "odr:multi-cloud",
    scope: options.scope ?? "attempt",
    stats(): PoolRouterStats {
      return router.stats();
    },
    async acquire(request: E2eBrowserRequest): Promise<E2eBrowserLease> {
      request.signal.throwIfAborted();
      let routeRefused: RouteRefusedError | undefined;

      const acquired = await router.acquire(
        async ({ id: poolId, backend }) => {
          let live: string | undefined;
          const driver = createCloudBrowserDriver(backend.cloud, {
            tenant: options.tenant,
            runId: request.runId,
            onLiveView: (url) => { live = url; },
            ...(options.capture ? { capture: options.capture } : {}),
          });
          const session = await allocate(
            {
              provider: backend.cloud.provider,
              platform: "web",
              kind: "browser",
              minutes: options.minutes,
              spend: backend.spend,
            },
            {
              home: backend.home,
              tenant: options.tenant,
              runId: request.runId,
              drivers: { [backend.cloud.provider]: driver },
              handleSignals: false,
              probeScreenshots: false,
              signal: request.signal,
            },
          );
          const handle = session.handle() as { cdpEndpoint?: string };
          if (!handle.cdpEndpoint) {
            await session.release("failed");
            throw new Error("Browser lease has no CDP endpoint.");
          }
          return { session, cdpEndpoint: handle.cdpEndpoint, live, poolId, provider: backend.cloud.provider };
        },
        {
          signal: request.signal,
          isFailoverEligible: (err) => {
            if (err instanceof RouteRefusedError) {
              routeRefused ??= err;
              // Another pool may still have free/budgeted allowance; try remaining pools without tripping circuit breaker.
              return true;
            }
            return true;
          },
        },
      ).catch((err) => {
        // If every candidate refused on spend/routing policy (zero infra crashes), surface the RouteRefusedError cleanly.
        if (routeRefused && err && typeof err === "object" && "causes" in err) {
          const causes = (err as { causes: readonly unknown[] }).causes;
          if (causes.length > 0 && causes.every((c) => c instanceof RouteRefusedError)) {
            throw routeRefused;
          }
        }
        throw err;
      });

      const { session, cdpEndpoint, live, poolId, provider } = acquired.value;
      held.set(session.id, { session, releaseSlot: acquired.release });
      request.log(`browser ${session.id} (${provider} via ${poolId})`);
      if (live) options.onLiveView?.({ id: session.id, url: live, poolId, provider });
      return { id: session.id, cdpEndpoint };
    },
    async release(lease: E2eBrowserLease, context: E2eReleaseContext): Promise<void> {
      const entry = held.get(lease.id);
      if (!entry) throw new Error("Unknown browser lease.");
      held.delete(lease.id);
      try {
        const receipt = await entry.session.release(context.signal.aborted ? "cancelled" : "ok");
        options.onReceipt?.(receipt);
        if (receipt.closure.status !== "verified") throw new Error("Browser closure unconfirmed.");
      } finally {
        entry.releaseSlot();
      }
    },
    /** Sweeps dead-worker reservations for this run across every configured pool. */
    async sweep(context: E2eReleaseContext): Promise<readonly string[]> {
      const swept: string[] = [];
      const seenHomes = new Set<string>();
      for (const entry of entries) {
        const key = `${entry.backend.home}::${entry.backend.cloud.provider}`;
        if (seenHomes.has(key)) continue;
        seenHomes.add(key);
        const open = loadState(entry.backend.home).reservations.filter(
          (r) =>
            r.provider === entry.backend.cloud.provider &&
            r.status !== "closed" &&
            r.locator?.run_id === context.runId &&
            r.locator?.tenant === options.tenant &&
            !held.has(r.id),
        );
        if (open.length === 0) continue;
        const driver = createCloudBrowserDriver(entry.backend.cloud, { tenant: options.tenant, runId: context.runId });
        for (const r of open) {
          await sweepReservation(r.id, { home: entry.backend.home, drivers: { [entry.backend.cloud.provider]: driver } });
          swept.push(r.id);
        }
      }
      return swept;
    },
  };
}
