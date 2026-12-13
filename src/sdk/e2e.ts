// An e2e `BrowserProvider` (https://e2e.com/docs/integrations) backed by ODR.
// Every lease is an ODR reservation: routed against the registry and budget,
// located before create, closed with provider-verified closure and receipted.
// Structural types only: ODR does not depend on e2e.
import type { Outcome, Receipt } from "../session/receipt.js";
import type { SpendPolicy } from "../core/router.js";
import { PoolRouter, type CircuitBreakerConfig, type PoolRouterStats } from "../core/pool-router.js";
import { allocate, RouteRefusedError, sweepReservation, type OdrSession } from "../session/session.js";
import { loadState } from "../core/ledger.js";
import { createCloudBrowserDriver, type BrowserCloud } from "../session/drivers/cloud-browser.js";
import { openLocalChromium, recoverLocalChromium, type LocalChromiumAttempt } from "./local-chromium.js";

export type E2eBrowserPurpose = "test" | "scout" | "explore";

export interface E2eReceiptContext {
  readonly runId: string;
  readonly targetName: string;
  readonly attemptId?: string | undefined;
  readonly purpose?: E2eBrowserPurpose | undefined;
  readonly signalRef?: string | undefined;
}

export interface E2eBrowserRequest {
  readonly runId: string;
  readonly targetName: string;
  readonly attemptId?: string | undefined;
  readonly purpose?: E2eBrowserPurpose | undefined;
  readonly signalRef?: string | undefined;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}
export interface E2eBrowserLease { readonly id: string; readonly cdpEndpoint: string }
export interface E2eReleaseContext {
  readonly runId: string;
  readonly targetName: string;
  readonly attemptId?: string | undefined;
  readonly purpose?: E2eBrowserPurpose | undefined;
  readonly signalRef?: string | undefined;
  readonly outcome?: Extract<Outcome, "ok" | "failed" | "cancelled"> | undefined;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

interface OdrBaseBrowserProviderOptions {
  /** `attempt` (default): one fresh browser per e2e attempt. */
  readonly scope?: "worker" | "attempt" | undefined;
  /** Optional non-secret session purpose metadata (`test`, `scout`, or `explore`). */
  readonly purpose?: E2eBrowserPurpose | undefined;
  /** Optional non-secret signal reference (sanitized before inclusion in logs/receipts). */
  readonly signalRef?: string | undefined;
  /** Called once per lease with the vendor's live-view URL. Treat it as a credential. */
  readonly onLiveView?: ((lease: { id: string; url: string }) => void) | undefined;
  /** Page capture over CDP for ODR's start and heartbeat frames. Defaults to `cdpScreenshot`. */
  readonly capture?: ((cdpEndpoint: string) => Promise<Buffer>) | undefined;
  /** Called with each closed lease's receipt and non-secret request context. */
  readonly onReceipt?: ((receipt: Receipt, context?: E2eReceiptContext) => void) | undefined;
}

export interface OdrCloudBrowserProviderOptions extends OdrBaseBrowserProviderOptions {
  /** The vendor API this provider leases from: `hyperbrowserCloud(key)`, `kernelCloud(key)`, `browserbaseCloud(key)`, or `steelCloud(key)`. */
  readonly cloud: BrowserCloud;
  readonly localChromium?: never;
  /** ODR home holding the ledger for this run. */
  readonly home: string;
  /** Tenant the reservations belong to (a Workspace or attempt id). */
  readonly tenant: string;
  /** Lease length requested from the vendor, whole minutes. */
  readonly minutes: number;
  /** Paid clouds need a budget; the router refuses anything over it. */
  readonly spend: SpendPolicy;
}

export interface OdrLocalChromiumBrowserProviderOptions extends OdrBaseBrowserProviderOptions {
  readonly cloud?: never;
  /** Local Chromium attempt descriptor or per-request factory for `$0` self-hosted execution. */
  readonly localChromium: LocalChromiumAttempt | ((request: E2eBrowserRequest) => LocalChromiumAttempt);
  /** Optional ODR home (defaults to `attempt.home`). */
  readonly home?: string | undefined;
  /** Optional tenant label (local-chromium binds reservations to `attempt.attemptId`). */
  readonly tenant?: string | undefined;
  /** Optional lease length hint (defaults to `5`). */
  readonly minutes?: number | undefined;
  /** Optional spend hint (local-chromium is always `free-only`). */
  readonly spend?: SpendPolicy | undefined;
}

export type OdrBrowserProviderOptions =
  | OdrCloudBrowserProviderOptions
  | OdrLocalChromiumBrowserProviderOptions;

interface ResolvedMetadata {
  readonly attemptId?: string | undefined;
  readonly purpose?: E2eBrowserPurpose | undefined;
  readonly signalRef?: string | undefined;
}

const MAX_SIGNAL_REF_LEN = 128;

function validatePurpose(raw: unknown): E2eBrowserPurpose | undefined {
  if (raw === undefined) return undefined;
  if (raw === "test" || raw === "scout" || raw === "explore") return raw;
  throw new Error(`Invalid browser session purpose: ${String(raw)}`);
}

function sanitizeSignalRef(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  // Redact URL userinfo, Bearer tokens, JWTs, known vendor key prefixes, and secret key=value pairs.
  cleaned = cleaned
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@]+@/g, "$1[REDACTED]@")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED]")
    .replace(/\b(?:phx|phc|sk|rk|pk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|AKIA)[_-]?[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b(token|secret|password|passwd|api_?key|apikey|jwt|auth|bearer|credential|signingKey|access_token|refresh_token)\s*([:=])\s*[^\s&;,"']+/gi, "$1$2[REDACTED]");
  if (cleaned.length > MAX_SIGNAL_REF_LEN) {
    cleaned = cleaned.slice(0, MAX_SIGNAL_REF_LEN);
  }
  return cleaned;
}

function resolveMetadata(
  base: { purpose?: unknown; signalRef?: string | undefined },
  req?: { attemptId?: string | undefined; purpose?: unknown; signalRef?: string | undefined },
): ResolvedMetadata {
  const purpose = validatePurpose(req?.purpose ?? base.purpose);
  const signalRef = sanitizeSignalRef(req?.signalRef ?? base.signalRef);
  return {
    ...(req?.attemptId ? { attemptId: req.attemptId } : {}),
    ...(purpose ? { purpose } : {}),
    ...(signalRef ? { signalRef } : {}),
  };
}

function formatContextSuffix(meta: ResolvedMetadata): string {
  const parts: string[] = [];
  if (meta.purpose) parts.push(`purpose=${meta.purpose}`);
  if (meta.signalRef) parts.push(`signalRef=${meta.signalRef}`);
  return parts.join(", ");
}

function withReceiptContext(receipt: Receipt, meta: ResolvedMetadata): Receipt {
  const suffix = formatContextSuffix(meta);
  if (!suffix || !receipt.route) return receipt;
  return {
    ...receipt,
    route: {
      ...receipt.route,
      reason: `${receipt.route.reason} [${suffix}]`,
    },
  };
}

function buildReceiptContext(
  context: { runId: string; targetName: string; attemptId?: string | undefined },
  meta: ResolvedMetadata,
): E2eReceiptContext {
  const attemptId = context.attemptId ?? meta.attemptId;
  return {
    runId: context.runId,
    targetName: context.targetName,
    ...(attemptId ? { attemptId } : {}),
    ...(meta.purpose ? { purpose: meta.purpose } : {}),
    ...(meta.signalRef ? { signalRef: meta.signalRef } : {}),
  };
}

function isLocalChromiumOptions(
  options: OdrBrowserProviderOptions,
): options is OdrLocalChromiumBrowserProviderOptions {
  return "localChromium" in options && options.localChromium !== undefined;
}

export function odrBrowserProvider(options: OdrBrowserProviderOptions) {
  const defaultPurpose = validatePurpose(options.purpose);
  const defaultSignalRef = sanitizeSignalRef(options.signalRef);
  const localMode = isLocalChromiumOptions(options);
  const providerName = localMode ? "local-chromium" : options.cloud.provider;
  const held = new Map<string, { session: OdrSession; meta: ResolvedMetadata }>();

  const provider = {
    name: `odr:${providerName}`,
    scope: options.scope ?? "attempt",
    async acquire(request: E2eBrowserRequest): Promise<E2eBrowserLease> {
      request.signal.throwIfAborted();
      const meta = resolveMetadata({ purpose: defaultPurpose, signalRef: defaultSignalRef }, request);
      let live: string | undefined;
      let session: OdrSession;

      if (localMode) {
        const attempt = typeof options.localChromium === "function"
          ? options.localChromium(request)
          : options.localChromium;
        if (options.home !== undefined && options.home !== attempt.home) {
          throw new Error("Local Chromium home differs from provider options.");
        }
        if (attempt.runId !== request.runId) {
          throw new Error("Local Chromium runId differs from request.");
        }
        if (request.attemptId !== undefined && request.attemptId !== attempt.attemptId) {
          throw new Error("Local Chromium attemptId differs from request.");
        }
        session = await openLocalChromium(attempt);
      } else {
        const driver = createCloudBrowserDriver(options.cloud, {
          tenant: options.tenant,
          runId: request.runId,
          onLiveView: (url) => { live = url; },
          ...(options.capture ? { capture: options.capture } : {}),
        });
        session = await allocate(
          { provider: options.cloud.provider, platform: "web", kind: "browser", minutes: options.minutes, spend: options.spend },
          {
            home: options.home,
            tenant: options.tenant,
            runId: request.runId,
            drivers: { [options.cloud.provider]: driver },
            handleSignals: false,
            probeScreenshots: false,
            signal: request.signal,
          },
        );
      }

      let committed = false;
      try {
        request.signal.throwIfAborted();
        const handle = session.handle() as { cdpEndpoint?: string };
        if (!handle.cdpEndpoint) {
          throw new Error("Browser lease has no CDP endpoint.");
        }
        // e2e logs this line; the live-view URL carries a token and goes only to the callback.
        const suffix = formatContextSuffix(meta);
        request.log(suffix ? `browser ${session.id} (${providerName}) [${suffix}]` : `browser ${session.id} (${providerName})`);
        if (live) options.onLiveView?.({ id: session.id, url: live });
        request.signal.throwIfAborted();
        held.set(session.id, { session, meta });
        committed = true;
        return { id: session.id, cdpEndpoint: handle.cdpEndpoint };
      } finally {
        if (!committed) {
          held.delete(session.id);
          const outcome: Outcome = request.signal.aborted ? "cancelled" : "failed";
          const receipt = await session.release(outcome).catch(() => undefined);
          if (receipt && options.onReceipt) {
            try {
              options.onReceipt(withReceiptContext(receipt, meta), buildReceiptContext(request, meta));
            } catch {
              // Preserve the original acquire/abort failure.
            }
          }
        }
      }
    },
    async release(lease: E2eBrowserLease, context: E2eReleaseContext): Promise<void> {
      const entry = held.get(lease.id);
      if (!entry) throw new Error("Unknown browser lease.");
      held.delete(lease.id);
      const outcome: Outcome = context.outcome ?? (context.signal.aborted ? "cancelled" : "ok");
      const receipt = withReceiptContext(await entry.session.release(outcome), entry.meta);
      options.onReceipt?.(receipt, buildReceiptContext(context, entry.meta));
      if (receipt.closure.status !== "verified") throw new Error("Browser closure unconfirmed.");
    },
    /** Single-shot lease wrapper: guarantees `release()` in `finally` on success, throw, or abort. */
    async withLease<T>(request: E2eBrowserRequest, fn: (lease: E2eBrowserLease) => Promise<T>): Promise<T> {
      const lease = await provider.acquire(request);
      let failed = false;
      try {
        return await fn(lease);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        const outcome: Extract<Outcome, "ok" | "failed" | "cancelled"> =
          request.signal.aborted ? "cancelled" : failed ? "failed" : "ok";
        try {
          await provider.release(lease, { ...request, outcome });
        } catch (releaseError) {
          if (!failed) throw releaseError;
        }
      }
    },
    /** Closes reservations a dead worker left open for this run, from their locators. */
    async sweep(context: E2eReleaseContext): Promise<readonly string[]> {
      if (localMode) {
        const attempt = typeof options.localChromium === "function"
          ? options.localChromium({ ...context })
          : options.localChromium;
        const open = loadState(attempt.home).reservations.filter(
          (r) =>
            r.provider === "local-chromium" &&
            r.status !== "closed" &&
            r.locator?.run_id === context.runId &&
            !held.has(r.id),
        );
        if (open.length === 0) return [];
        await recoverLocalChromium(attempt);
        const after = loadState(attempt.home).reservations;
        return open
          .filter((r) => after.find((x) => x.id === r.id)?.status === "closed")
          .map((r) => r.id);
      }

      const open = loadState(options.home).reservations.filter((r) =>
        r.provider === options.cloud.provider && r.status !== "closed" && r.locator?.run_id === context.runId &&
        r.locator?.tenant === options.tenant && !held.has(r.id));
      if (open.length === 0) return [];
      const driver = createCloudBrowserDriver(options.cloud, { tenant: options.tenant, runId: context.runId });
      const swept: string[] = [];
      for (const r of open) {
        const results = await sweepReservation(r.id, { home: options.home, drivers: { [options.cloud.provider]: driver } });
        if (results.some((res) => res.id === r.id && res.action !== "closure_unverified")) {
          swept.push(r.id);
        }
      }
      return swept;
    },
  };
  return provider;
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
  readonly purpose?: E2eBrowserPurpose | undefined;
  readonly signalRef?: string | undefined;
  readonly onLiveView?: ((lease: { id: string; url: string; poolId: string; provider: string }) => void) | undefined;
  readonly capture?: ((cdpEndpoint: string) => Promise<Buffer>) | undefined;
  readonly onReceipt?: ((receipt: Receipt, context?: E2eReceiptContext) => void) | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Multi-cloud e2e `BrowserProvider` (compatible with both `e2e run` and `e2e explore`) pooling
 * concurrency across multiple `BrowserCloud` backends up to 5,000+ concurrent sessions with
 * deterministic least-loaded routing, circuit-breaker failover, and provider-verified closure.
 */
export function odrMultiCloudBrowserProvider(options: OdrMultiCloudBrowserProviderOptions) {
  const defaultPurpose = validatePurpose(options.purpose);
  const defaultSignalRef = sanitizeSignalRef(options.signalRef);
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

  const held = new Map<string, { session: OdrSession; releaseSlot: () => void; meta: ResolvedMetadata }>();

  const provider = {
    name: "odr:multi-cloud",
    scope: options.scope ?? "attempt",
    stats(): PoolRouterStats {
      return router.stats();
    },
    async acquire(request: E2eBrowserRequest): Promise<E2eBrowserLease> {
      request.signal.throwIfAborted();
      const meta = resolveMetadata({ purpose: defaultPurpose, signalRef: defaultSignalRef }, request);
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

      const { session, cdpEndpoint, live, poolId, provider: backendProvider } = acquired.value;
      let committed = false;
      try {
        request.signal.throwIfAborted();
        const suffix = formatContextSuffix(meta);
        request.log(
          suffix
            ? `browser ${session.id} (${backendProvider} via ${poolId}) [${suffix}]`
            : `browser ${session.id} (${backendProvider} via ${poolId})`,
        );
        if (live) options.onLiveView?.({ id: session.id, url: live, poolId, provider: backendProvider });
        request.signal.throwIfAborted();
        held.set(session.id, { session, releaseSlot: acquired.release, meta });
        committed = true;
        return { id: session.id, cdpEndpoint };
      } finally {
        if (!committed) {
          held.delete(session.id);
          const outcome: Outcome = request.signal.aborted ? "cancelled" : "failed";
          try {
            const receipt = await session.release(outcome).catch(() => undefined);
            if (receipt && options.onReceipt) {
              try {
                options.onReceipt(withReceiptContext(receipt, meta), buildReceiptContext(request, meta));
              } catch {
                // Preserve the original acquire/abort failure.
              }
            }
          } finally {
            acquired.release();
          }
        }
      }
    },
    async release(lease: E2eBrowserLease, context: E2eReleaseContext): Promise<void> {
      const entry = held.get(lease.id);
      if (!entry) throw new Error("Unknown browser lease.");
      held.delete(lease.id);
      try {
        const outcome: Outcome = context.outcome ?? (context.signal.aborted ? "cancelled" : "ok");
        const receipt = withReceiptContext(await entry.session.release(outcome), entry.meta);
        options.onReceipt?.(receipt, buildReceiptContext(context, entry.meta));
        if (receipt.closure.status !== "verified") throw new Error("Browser closure unconfirmed.");
      } finally {
        entry.releaseSlot();
      }
    },
    /** Single-shot lease wrapper: guarantees `release()` in `finally` on success, throw, or abort. */
    async withLease<T>(request: E2eBrowserRequest, fn: (lease: E2eBrowserLease) => Promise<T>): Promise<T> {
      const lease = await provider.acquire(request);
      let failed = false;
      try {
        return await fn(lease);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        const outcome: Extract<Outcome, "ok" | "failed" | "cancelled"> =
          request.signal.aborted ? "cancelled" : failed ? "failed" : "ok";
        try {
          await provider.release(lease, { ...request, outcome });
        } catch (releaseError) {
          if (!failed) throw releaseError;
        }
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
          const results = await sweepReservation(r.id, { home: entry.backend.home, drivers: { [entry.backend.cloud.provider]: driver } });
          if (results.some((res) => res.id === r.id && res.action !== "closure_unverified")) {
            swept.push(r.id);
          }
        }
      }
      return swept;
    },
  };
  return provider;
}
