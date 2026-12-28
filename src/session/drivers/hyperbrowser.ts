// A hosted executor owns the authorized attempt and the provider credential. Its
// durable mapping is the authority for every operation, including crash recovery.
import type { DriverModule, Locator, ClosureResult, Screenshot } from "../types.js";

interface BrowserBinding {
  readonly tenant: string;
  readonly runId: string;
  readonly reservation: string;
  readonly sessionId: string;
}

export interface HyperbrowserAttempt {
  readonly tenant: string;
  readonly runId: string;
  /** The approved executor persists the attempt before allocation, bounds session
   * timeout and outbound hosts, disables proxy/add-ons, and records the returned
   * session ID before handing control to the journey runner. Acquire is idempotent
   * per admitted attempt. An ambiguous create remains outstanding for reconciliation. */
  acquire(reservation: string, timeoutMinutes: number): Promise<void>;
  /** Read from trusted storage, never from a caller-supplied provider session ID. */
  lookup(reservation: string): Promise<BrowserBinding | undefined>;
  /** Capture the current page through the attempt's existing scoped CDP client. */
  screenshot(reservation: string): Promise<Screenshot>;
  /** A private connection handle for the in-process runner. Never persisted by ODR. */
  handle(reservation: string): Record<string, unknown>;
}

export interface HyperbrowserSessions {
  stop(id: string): Promise<unknown>;
  get(id: string): Promise<{ id: string; status: string }>;
}

const reservationId = /^r_[0-9a-f]{16}$/;
const sessionId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const INSPECT_TIMEOUT_MS = 9_500;
const INSPECT_POLL_BACKOFF_MS = [50, 100, 200, 400, 500] as const;
const unknownClosure: ClosureResult = { status: "unverified", method: "provider_api", detail: "Provider closure unconfirmed." };

export function createHyperbrowserDriver(attempt: HyperbrowserAttempt, sessions: HyperbrowserSessions): DriverModule {
  const { tenant, runId } = attempt;
  async function bound(reservation: string, expectedId?: string): Promise<BrowserBinding> {
    const value = await attempt.lookup(reservation);
    if (!value || value.tenant !== tenant || value.runId !== runId ||
        value.reservation !== reservation || !sessionId.test(value.sessionId) ||
        (expectedId !== undefined && value.sessionId !== expectedId)) {
      throw new Error("Missing authorized browser session binding.");
    }
    return value;
  }

  async function inspect(reservation: string, expectedId?: string): Promise<ClosureResult> {
    try {
      const binding = await bound(reservation, expectedId);
      const until = Date.now() + INSPECT_TIMEOUT_MS;
      let attempt = 0;
      for (;;) {
        const state = await sessions.get(binding.sessionId);
        if (state.id !== binding.sessionId) break;
        if (state.status === "closed") return { status: "verified", method: "provider_api" };
        if (state.status !== "active") break;
        const remaining = until - Date.now();
        if (remaining <= 0) break;
        const waitMs = INSPECT_POLL_BACKOFF_MS[Math.min(attempt++, INSPECT_POLL_BACKOFF_MS.length - 1)]!;
        await new Promise(resolve => setTimeout(resolve, Math.min(waitMs, remaining)));
      }
    } catch { /* A missing binding, 404 or disconnect cannot establish closure. */ }
    return { ...unknownClosure };
  }

  async function stop(reservation: string, expectedId?: string): Promise<void> {
    const binding = await bound(reservation, expectedId);
    await sessions.stop(binding.sessionId);
  }

  function unsupported(): Promise<never> {
    return Promise.reject(new Error("Use the admitted browser connection for journey controls."));
  }

  return {
    create() {
      let reservation: string | undefined;
      let expectedId: string | undefined;
      let released = false;
      return {
        name: "hyperbrowser",
        async allocate(ctx) {
          if (!ctx.tenant || ctx.tenant !== tenant || !ctx.run_id || ctx.run_id !== runId ||
              !reservationId.test(ctx.reservation) || !Number.isSafeInteger(ctx.minutes) || ctx.minutes < 1 || ctx.minutes > 720) {
            throw new Error("Browser lease does not match the admitted attempt or timeout.");
          }
          reservation = ctx.reservation;
          ctx.onLocator({ tenant: ctx.tenant, run_id: ctx.run_id, reservation });
          try {
            await attempt.acquire(reservation, ctx.minutes);
            expectedId = (await bound(reservation)).sessionId;
            ctx.onLocator({ tenant, run_id: runId, reservation, session_id: expectedId });
            const state = await sessions.get(expectedId);
            if (state.id !== expectedId || state.status !== "active") throw new Error();
          } catch { throw new Error("Browser allocation or binding unconfirmed."); }
          return { device: { provider: "hyperbrowser", platform: "web", kind: "browser", confirmed_by: "provider_api" }, phases: {} };
        },
        async screenshot() {
          if (!reservation) throw new Error("Browser lease unavailable.");
          try {
            await bound(reservation, expectedId);
            return await attempt.screenshot(reservation);
          } catch { throw new Error("Browser capture unavailable."); }
        },
        async heartbeat() {
          if (!expectedId) throw new Error("Browser lease unavailable.");
          try {
            const state = await sessions.get(expectedId);
            if (state.id !== expectedId || state.status !== "active") throw new Error();
          } catch { throw new Error("Browser heartbeat unconfirmed."); }
        },
        handle() {
          if (released || !reservation || !expectedId) return {};
          return attempt.handle(reservation);
        },
        launch: unsupported, install: unsupported, key: unsupported, swipe: unsupported, tap: unsupported, type: unsupported,
        async release() {
          released = true;
          if (!reservation) return;
          try { await stop(reservation, expectedId); } catch { throw new Error("Browser stop unconfirmed."); }
        },
        async verifyClosed() {
          return reservation ? inspect(reservation, expectedId) : { status: "verified", method: "driver", detail: "Allocation was never requested." };
        },
      };
    },
    async sweep(locator: Locator) {
      if (locator.tenant !== tenant || locator.run_id !== runId ||
          typeof locator.reservation !== "string" || !reservationId.test(locator.reservation)) return { ...unknownClosure };
      const expectedId = locator.session_id;
      if (expectedId !== undefined && typeof expectedId !== "string") return { ...unknownClosure };
      try { await stop(locator.reservation, expectedId); } catch { /* Always check the provider's final state. */ }
      return inspect(locator.reservation, expectedId);
    },
  };
}
