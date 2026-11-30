// An embedded runner provides its pinned Chromium runtime. ODR owns a free,
// attempt-scoped reservation, the cleanup locator and verified closure.
import { loadState, withLock } from "../core/ledger.js";
import type { Provider } from "../core/types.js";
import { allocate, loadValidProviders, sweepReservation } from "../session/session.js";
import type { ClosureResult, DriverModule } from "../session/types.js";

export interface LocalChromiumAttempt {
  /** A private directory dedicated to exactly one Run and attempt. */
  home: string;
  runId: string;
  attemptId: string;
  start(reservation: string): Promise<void>;
  alive(reservation: string): Promise<boolean>;
  stop(reservation: string): Promise<boolean>;
  absent(reservation: string): Promise<boolean>;
  /** Private in-process loopback endpoint. Never written to the ledger or receipt. */
  endpoint(reservation: string): string;
}

const id = "local-chromium";
const reservationId = /^r_[0-9a-f]{16}$/;
const unsupported = async (): Promise<never> => { throw new Error("The embedding runner owns browser input and evidence."); };
const closure = (verified: boolean): ClosureResult => ({ method: "driver", status: verified ? "verified" : "unverified" });

function options(attempt: LocalChromiumAttempt) {
  const local = loadValidProviders().find(p => p.id === "local");
  if (!local) throw new Error("The local ODR provider is unavailable.");
  const provider: Provider = { ...local, id, name: "Local Chromium", surfaces: ["desktop-browser"],
    allowances: local.allowances.map(a => ({ ...a, max_parallel: 1 })),
    hands: { kind: "cdp-passthrough", surfaces: ["desktop-browser"] },
    profiles: [{ id: "local-chromium", platform: "web", kind: "browser", model: "Chromium", os: "*", evidence: "observed" }],
    control: { driver: id, inputs: [], screenshot: "unknown", build_formats: [], install: "none",
      closure_check: "driver", evidence: "observed", source: "https://playwright.dev/docs/api/class-browsertype" } };
  const driver: DriverModule = {
    create() {
      let reservation: string | undefined;
      return {
        name: id,
        async allocate(ctx) {
          if (ctx.tenant !== attempt.attemptId || ctx.run_id !== attempt.runId) throw new Error("Local browser ownership differs.");
          reservation = ctx.reservation;
          ctx.onLocator({ reservation, run_id: attempt.runId, attempt_id: attempt.attemptId });
          try { await attempt.start(reservation); } catch { throw new Error("Local Chromium could not be acquired."); }
          return { device: { provider: id, platform: "web", kind: "browser", model: "Chromium", confirmed_by: "driver" }, phases: {} };
        },
        async heartbeat() {
          if (!reservation || !await attempt.alive(reservation).catch(() => false)) throw new Error("Local Chromium ownership unconfirmed.");
        },
        async release() { if (reservation && !await attempt.stop(reservation).catch(() => false)) throw new Error("Local Chromium stop unconfirmed."); },
        async verifyClosed() { return closure(!reservation || await attempt.absent(reservation).catch(() => false)); },
        handle: () => reservation ? { cdpEndpoint: attempt.endpoint(reservation) } : {},
        screenshot: unsupported, tap: unsupported, key: unsupported, type: unsupported,
        swipe: unsupported, install: unsupported, launch: unsupported,
      };
    },
    async sweep(locator) {
      if (locator.run_id !== attempt.runId || locator.attempt_id !== attempt.attemptId ||
          typeof locator.reservation !== "string" || !reservationId.test(locator.reservation)) return closure(false);
      await attempt.stop(locator.reservation).catch(() => false);
      return closure(await attempt.absent(locator.reservation).catch(() => false));
    },
  };
  return { home: attempt.home, tenant: attempt.attemptId, runId: attempt.runId, providers: [provider],
    drivers: { [id]: driver }, handleSignals: false, probeScreenshots: false };
}

export async function openLocalChromium(attempt: LocalChromiumAttempt) {
  const opts = options(attempt);
  withLock(attempt.home, state => {
    state.connections[id] = { connected_at: new Date().toISOString(), surfaces: ["desktop-browser"] };
  });
  return allocate({ provider: id, platform: "web", kind: "browser", minutes: 5, spend: { mode: "free-only" } }, opts);
}

export type LocalChromiumRecovery = { state: "absent" | "unverified" } | {
  state: "closed"; reservation: string; provider: "local-chromium"; closure: "verified:driver";
};

export async function recoverLocalChromium(attempt: LocalChromiumAttempt): Promise<LocalChromiumRecovery> {
  const reservations = loadState(attempt.home).reservations;
  if (!reservations.length) return { state: "absent" }; // The locator precedes any launch.
  const entry = reservations[0];
  if (reservations.length !== 1 || !entry || entry.provider !== id || !reservationId.test(entry.id)) return { state: "unverified" };
  if (entry.locator && (entry.locator.reservation !== entry.id || entry.locator.run_id !== attempt.runId ||
      entry.locator.attempt_id !== attempt.attemptId)) return { state: "unverified" };
  if (entry.status !== "closed") await sweepReservation(entry.id, options(attempt));
  const saved = loadState(attempt.home).reservations.find(r => r.id === entry.id);
  if (saved?.status !== "closed") return { state: "unverified" };
  if (!saved.locator && saved.closure === "never_allocated") return { state: "absent" };
  if (saved.closure !== "verified:driver" || !await attempt.absent(entry.id)) return { state: "unverified" };
  return { state: "closed", reservation: entry.id, provider: id, closure: "verified:driver" };
}
