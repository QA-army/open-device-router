// An e2e `BrowserProvider` (https://e2e.com/docs/integrations) backed by ODR.
// Every lease is an ODR reservation: routed against the registry and budget,
// located before create, closed with provider-verified closure and receipted.
// Structural types only: ODR does not depend on e2e.
import type { Receipt } from "../session/receipt.js";
import type { SpendPolicy } from "../core/router.js";
import { allocate, sweepReservation, type OdrSession } from "../session/session.js";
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
          handleSignals: false, signal: request.signal },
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
