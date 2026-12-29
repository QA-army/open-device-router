import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  costInUnits,
  newReservationId,
  odrHome,
  pidAlive,
  withLock,
  type Reservation,
  type State,
} from "../core/ledger.js";
import { HOSTED_BROWSER_DRIVERS, resolveSurface, route, type Candidate, type Decision, type RouteRequest } from "../core/router.js";
import type { DeviceProfile, Input, Key, Provider, Size } from "../core/types.js";
import { loadRegistry } from "../registry/load.js";
import { frameProblem, pngSize } from "./png.js";
import { RECEIPT_SCHEMA, type Outcome, type Receipt } from "./receipt.js";
import type {
  AllocateContext,
  BuildSource,
  ClosureResult,
  DeviceIdentity,
  Driver,
  DriverModule,
  LocalAgentDeviceBinding,
  Locator,
  Point,
  Screenshot,
} from "./types.js";
import { VERSION } from "../version.js";

export class RouteRefusedError extends Error {
  readonly code = "route_refused";
  constructor(readonly decision: Decision, readonly receipt: Receipt) {
    super(decision.reason);
  }
}

export class SessionError extends Error {
  constructor(readonly code: string, message: string, readonly receipt?: Receipt) {
    super(message);
  }
}

export interface AllocateOptions {
  /** Ledger directory. Defaults to ODR_HOME or ~/.opendevicerouter. */
  home?: string;
  providers?: Provider[];
  /** Build to install. Required format must be offered by the provider. */
  build?: BuildSource;
  /** App to launch after install: a bundle id/package, or true to launch the installed build. Default true when a build is given. */
  launch?: string | boolean;
  /** Name the session for an in-process attachment to one explicitly selected local device. */
  localAgentDeviceSession?: string;
  tenant?: string;
  runId?: string;
  /** Heartbeat interval. Each heartbeat renews the reservation and takes a probe screenshot. Default 20 s. */
  heartbeatMs?: number;
  /** Give up on the first usable frame after this long. Default 180 s. */
  firstFrameTimeoutMs?: number;
  /** Take a screenshot on each heartbeat to prove the device can still be captured. Default true. */
  probeScreenshots?: boolean;
  /** Release on SIGINT, SIGTERM, uncaught exceptions and process exit. Default true. */
  handleSignals?: boolean;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** Driver modules by control driver name. Tests inject fakes here. */
  drivers?: Partial<Record<string, DriverModule>>;
}

async function builtinDriver(name: string): Promise<DriverModule> {
  if (name === "agent-device") return (await import("./drivers/agent-device.js")).agentDeviceDriver;
  if (name === "appetize-cli") return (await import("./drivers/appetize.js")).appetizeDriver;
  if (name === "aws-device-farm") return (await import("./drivers/aws-device-farm.js")).awsDeviceFarmDriver;
  if (name === "stub") return (await import("./drivers/stub.js")).stubDriver;
  throw new SessionError("no_driver", `no driver named ${name}`);
}

export async function driverModule(name: string, drivers?: AllocateOptions["drivers"]): Promise<DriverModule> {
  return drivers?.[name] ?? (await builtinDriver(name));
}

const live = new Set<OdrSession>();
let hooked = false;

function hookProcess(): void {
  if (hooked) return;
  hooked = true;
  const releaseAll = async (outcome: Outcome) => {
    await Promise.allSettled([...live].map((s) => s.release(outcome)));
  };
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.once(sig, () => {
      void releaseAll("cancelled").finally(() => process.exit(code));
    });
  }
  process.on("uncaughtException", (error) => {
    console.error(error);
    void releaseAll("failed").finally(() => process.exit(1));
  });
  process.on("beforeExit", () => {
    if (live.size) void releaseAll("cancelled");
  });
}

function writeReceipt(home: string, receipt: Receipt): string {
  const dir = join(home, "receipts");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${receipt.id}.json`);
  writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return file;
}

function updateReservation(home: string, id: string, patch: (r: Reservation, s: State) => void): void {
  withLock(home, (state) => {
    const r = state.reservations.find((x) => x.id === id);
    if (r) patch(r, state);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FIRST_FRAME_POLL_BACKOFF_MS = [150, 300, 600, 1_000] as const;

/** A device session. Every input goes through the provider's own control path. */
export class OdrSession {
  readonly id: string;
  readonly provider: string;
  device!: DeviceIdentity;
  readonly profile: DeviceProfile;
  readonly receiptFile: string;
  #driver: Driver;
  #home: string;
  #receipt: Receipt;
  #candidate: Candidate;
  #provider: Provider;
  #timer?: NodeJS.Timeout;
  #releasing?: Promise<Receipt>;
  #activeAt?: number;
  #misses = 0;
  #size?: Size;
  #opts: AllocateOptions;

  constructor(args: {
    id: string;
    provider: Provider;
    profile: DeviceProfile;
    driver: Driver;
    home: string;
    receipt: Receipt;
    candidate: Candidate;
    opts: AllocateOptions;
  }) {
    this.id = args.id;
    this.provider = args.provider.id;
    this.#provider = args.provider;
    this.profile = args.profile;
    this.#driver = args.driver;
    this.#home = args.home;
    this.#receipt = args.receipt;
    this.#candidate = args.candidate;
    this.#opts = args.opts;
    this.receiptFile = join(args.home, "receipts", `${args.id}.json`);
  }

  /** Private provider handle (session id, viewer URL, adb serial). Never written to the receipt. */
  handle(): Record<string, unknown> {
    return this.#driver.handle();
  }

  /** Attach within this worker. ODR owns release. The binding carries no network address or token. */
  localAgentDeviceBinding(): LocalAgentDeviceBinding | undefined {
    if (!this.#opts.localAgentDeviceSession || this.released || this.#receipt.health.dropped) return undefined;
    return this.#driver.localAgentDeviceBinding?.();
  }

  /** A copy of the receipt so far. */
  receipt(): Receipt {
    return structuredClone(this.#receipt);
  }

  get released(): boolean {
    return this.#releasing !== undefined;
  }

  #guard(input: Input): void {
    if (this.#releasing) throw new SessionError("released", "session already released");
    if (this.#receipt.health.dropped) throw new SessionError("session_dropped", this.#receipt.health.dropped_reason ?? "session dropped");
    const c = this.#provider.control!;
    if (!c.inputs.includes(input)) throw new SessionError("input_not_supported", `${this.provider} does not support ${input}`);
  }

  async screenshot(): Promise<Screenshot> {
    this.#guard("screenshot");
    try {
      const shot = await this.#driver.screenshot();
      if (!pngSize(shot.png)) throw new Error("provider returned a non-PNG screenshot");
      this.#receipt.health.screenshots_ok++;
      this.#size = shot.input;
      return shot;
    } catch (error) {
      this.#receipt.health.screenshots_failed++;
      throw error;
    }
  }

  /** Input coordinate space. Taken from the last screenshot, else the device profile. */
  async size(): Promise<Size> {
    if (this.#size) return this.#size;
    if (this.profile.logical) return this.profile.logical;
    return (await this.screenshot()).input;
  }

  async tap(x: number, y: number, opts?: { durationMs?: number }): Promise<void> {
    this.#guard("tap");
    await this.#driver.tap({ x, y }, opts);
  }

  async type(text: string): Promise<void> {
    this.#guard("type");
    await this.#driver.type(text);
  }

  async swipe(from: Point, to: Point, opts?: { durationMs?: number }): Promise<void> {
    this.#guard("swipe");
    await this.#driver.swipe(from, to, opts);
  }

  async key(k: Key): Promise<void> {
    this.#guard("key");
    if (!(this.#provider.control!.keys ?? []).includes(k)) throw new SessionError("key_not_supported", `${this.provider} does not support key ${k}`);
    await this.#driver.key(k);
  }

  async install(build: BuildSource): Promise<string | undefined> {
    this.#guard("install");
    return this.#driver.install(build);
  }

  async launch(appId: string): Promise<void> {
    this.#guard("launch");
    await this.#driver.launch(appId);
  }

  async heartbeat(): Promise<void> {
    if (this.#releasing) return;
    const h = this.#receipt.health;
    try {
      await this.#driver.heartbeat();
      if (this.#opts.probeScreenshots !== false) await this.screenshot();
      h.heartbeats++;
      this.#misses = 0;
      const ttl = Math.max((this.#opts.heartbeatMs ?? 20_000) * 3, 60_000);
      updateReservation(this.#home, this.id, (r) => {
        r.heartbeat_at = new Date().toISOString();
        r.expires_at = new Date(Date.now() + ttl).toISOString();
      });
    } catch (error) {
      h.heartbeat_failures++;
      this.#misses++;
      // The provider already stopped the device because its reserved free minutes ran out.
      if ((error as { code?: string }).code === "free_minutes_cap" && !h.dropped) {
        h.dropped = true;
        h.dropped_reason = `free_minutes_cap: ${(error as Error).message}`;
        return;
      }
      if (this.#misses >= 2 && !h.dropped) {
        h.dropped = true;
        h.dropped_reason = `screenshot_lost: ${(error as Error).message}`;
      }
    }
  }

  /** @internal */
  _startHeartbeat(): void {
    this.#activeAt = Date.now();
    const every = this.#opts.heartbeatMs ?? 20_000;
    this.#timer = setInterval(() => void this.heartbeat(), every);
    this.#timer.unref();
  }

  /** Stops the device and verifies closure. Safe to call more than once; later calls return the same receipt. */
  release(outcome: Outcome = "ok", error?: unknown): Promise<Receipt> {
    if (this.#releasing) return this.#releasing;
    this.#releasing = this.#release(outcome, error);
    return this.#releasing;
  }

  async #release(outcome: Outcome, error?: unknown): Promise<Receipt> {
    if (this.#timer) clearInterval(this.#timer);
    const rc = this.#receipt;
    if (error && !rc.error) {
      rc.error = { code: (error as { code?: string }).code ?? "error", message: (error as Error).message ?? String(error) };
    }
    if (rc.health.dropped && outcome === "ok") outcome = "failed";
    rc.outcome = outcome;
    updateReservation(this.#home, this.id, (r) => {
      r.status = "releasing";
    });
    const t = Date.now();
    let closure: ClosureResult;
    try {
      await this.#driver.release();
    } catch (e) {
      rc.error ??= { code: "release_failed", message: (e as Error).message };
    }
    try {
      closure = await this.#driver.verifyClosed();
    } catch (e) {
      closure = { status: "failed", method: "none", detail: (e as Error).message };
    }
    rc.timings_ms.teardown = Date.now() - t;
    rc.closure = closure;
    const ended = Date.now();
    const minutes = this.#activeAt ? Math.round(((ended - this.#activeAt) / 60_000) * 100) / 100 : 0;
    rc.timings_ms.session = this.#activeAt ? ended - this.#activeAt : 0;
    let providerMinutes: number | undefined;
    try {
      providerMinutes = await this.#driver.providerMinutes?.();
    } catch {
      providerMinutes = undefined;
    }
    const a = this.#provider.allowances[this.#candidate.allowance]!;
    const surface = rc.route!.surface;
    const billed = providerMinutes ?? minutes;
    const amount = costInUnits(a, surface, billed) ?? 0;
    const rate = a.overage === "bills" ? (a.overage_usd_per_minute ?? 0) : 0;
    const overageAmount = Math.max(0, amount - this.#candidate.remaining);
    // The host reserves an entire base-only Hyperbrowser timeout. The wall clock
    // after the first screenshot cannot establish actual billed provider time.
    let usd = a.unit === "usd"
      ? Math.round(overageAmount * 100) / 100
      : Math.round(overageAmount * rate * 100) / 100;
    if (this.#provider.control && HOSTED_BROWSER_DRIVERS.has(this.#provider.control.driver)) {
      // This driver uses "driver" verification only for a pre-allocation refusal.
      const neverStarted = closure.method === "driver" && closure.status === "verified";
      usd = neverStarted ? 0 : this.#candidate.usd;
    }
    if (this.#provider.control?.driver === "browserstack") {
      // The subscription price is external. Retain the host-approved gross ceiling once create was attempted.
      usd = closure.method === "driver" && closure.status === "verified" ? 0 : this.#candidate.usd;
    }
    rc.usage = {
      minutes,
      amount,
      unit: a.unit,
      usd_estimate: usd,
      ...(providerMinutes !== undefined ? { provider_minutes: providerMinutes } : {}),
      source: providerMinutes !== undefined ? "provider" : "odr",
    };
    rc.closed_at = new Date().toISOString();
    updateReservation(this.#home, this.id, (r, state) => {
      r.status = closure.status === "verified" ? "closed" : "closure_unverified";
      r.closed_at = rc.closed_at;
      r.closure = `${closure.status}:${closure.method}`;
      state.usage.push({
        provider: this.provider,
        allowance: this.#candidate.allowance,
        amount,
        minutes: billed,
        surface,
        at: rc.closed_at!,
        source: providerMinutes !== undefined ? "provider" : "odr",
        reservation: this.id,
        usd,
      });
    });
    writeReceipt(this.#home, rc);
    live.delete(this);
    return structuredClone(rc);
  }
}

function withDefaultNeeds(req: RouteRequest, opts: AllocateOptions): RouteRequest {
  const needs = new Set<Input>(req.needs ?? []);
  if (!(req.provider === "local-chromium" && opts.drivers?.["local-chromium"])) needs.add("screenshot");
  if (opts.build) needs.add("install");
  if (opts.launch || opts.build) needs.add("launch");
  return {
    ...req,
    needs: [...needs],
    build_format: req.build_format ?? opts.build?.format,
    require_control: true,
  };
}

function baseReceipt(id: string, request: RouteRequest): Receipt {
  return {
    schema: RECEIPT_SCHEMA,
    id,
    odr_version: VERSION,
    created_at: new Date().toISOString(),
    request,
    timings_ms: {},
    health: { heartbeats: 0, heartbeat_failures: 0, screenshots_ok: 0, screenshots_failed: 0, dropped: false },
    closure: { status: "not_started", method: "none" },
    outcome: "failed",
  };
}

/**
 * Reserves capacity, allocates a device, optionally installs and launches a build, and waits for
 * the first usable screenshot. If any step fails, the device is released before the error is thrown.
 */
export async function allocate(request: RouteRequest, opts: AllocateOptions = {}): Promise<OdrSession> {
  if (opts.localAgentDeviceSession !== undefined && (!/^[a-zA-Z0-9_-]{1,62}-0$/.test(opts.localAgentDeviceSession) ||
      request.provider !== "local" || !request.model?.trim() || (request.platform !== "ios" && request.platform !== "android"))) {
    throw new SessionError("unsupported_local_binding", "Agent-device attachment needs an exact local iOS simulator or Android emulator.");
  }
  const t0 = Date.now();
  const env = opts.env ?? process.env;
  const home = opts.home ?? odrHome(env);
  const log = opts.log ?? (() => {});
  const providers = opts.providers ?? loadValidProviders();
  const req = withDefaultNeeds(request, opts);
  const surface = resolveSurface(req);
  const id = newReservationId();
  const receipt = baseReceipt(id, request);

  let decision!: Decision;
  withLock(home, (state) => {
    if (req.provider === "local-chromium" && opts.drivers?.["local-chromium"] && state.reservations.length) {
      throw new SessionError("already_reserved", "This local attempt already owns a reservation.");
    }
    decision = route(req, providers, state, new Date(),
      [...HOSTED_BROWSER_DRIVERS].filter((name) => opts.drivers?.[name]), !!opts.drivers?.browserstack);
    const c = decision.chosen;
    if (!c) return;
    const now = new Date();
    state.reservations.push({
      id,
      provider: c.provider,
      allowance: c.allowance,
      surface,
      minutes: req.minutes,
      amount: c.cost,
      usd: c.usd,
      created_at: now.toISOString(),
      heartbeat_at: now.toISOString(),
      // Allocation and upload get 15 minutes before a sweeper may treat this worker as lost.
      expires_at: new Date(now.getTime() + 15 * 60_000).toISOString(),
      owner: { pid: process.pid, host: hostname() },
      status: "reserved",
    });
  });
  receipt.timings_ms.queue = Date.now() - t0;
  const chosen = decision.chosen;
  if (!chosen) {
    receipt.outcome = "refused";
    receipt.error = { code: "route_refused", message: decision.reason };
    writeReceipt(home, receipt);
    throw new RouteRefusedError(decision, receipt);
  }
  const provider = providers.find((p) => p.id === chosen.provider)!;
  const control = provider.control!;
  const profile = provider.profiles!.find((p) => p.id === chosen.profile)!;
  receipt.route = {
    provider: provider.id,
    allowance: chosen.allowance,
    ...(chosen.plan ? { plan: chosen.plan } : {}),
    profile: profile.id,
    surface,
    ...(chosen.basis ? { basis: chosen.basis } : {}),
    usd_reserved: chosen.usd,
    reason: decision.reason,
  };

  let mod: DriverModule;
  try {
    mod = await driverModule(control.driver, opts.drivers);
  } catch (error) {
    updateReservation(home, id, (r) => {
      r.status = "refused";
    });
    receipt.error = { code: "no_driver", message: (error as Error).message };
    writeReceipt(home, receipt);
    throw error;
  }
  const driver = mod.create();
  const session = new OdrSession({ id, provider, profile, driver, home, receipt, candidate: chosen, opts });
  live.add(session);
  if (opts.handleSignals !== false) hookProcess();
  const onAbort = () => void session.release("cancelled", new SessionError("cancelled", "aborted by caller"));
  // Native boot has to finish reporting its device before its owner can verify or recover shutdown.
  if (!opts.localAgentDeviceSession) opts.signal?.addEventListener("abort", onAbort, { once: true });

  const ctx: AllocateContext = {
    reservation: id,
    request: req,
    provider,
    control,
    profile,
    build: opts.build,
    localAgentDeviceSession: opts.localAgentDeviceSession,
    minutes: req.minutes,
    tenant: opts.tenant ?? env.ODR_TENANT ?? "odr",
    run_id: opts.runId ?? env.ODR_RUN_ID ?? id,
    signal: opts.signal,
    env,
    log,
    onLocator: (locator: Locator) =>
      updateReservation(home, id, (r) => {
        r.locator = locator;
      }),
  };

  try {
    if (opts.build && control.install === "upload_before_allocation" && !opts.build.provider_build_id) {
      const t = Date.now();
      ctx.prepared_build = await driver.prepareBuild!(opts.build, ctx);
      receipt.timings_ms.upload = Date.now() - t;
    } else if (opts.build?.provider_build_id) {
      ctx.prepared_build = opts.build.provider_build_id;
    }
    if (opts.signal?.aborted) throw new SessionError("cancelled", "aborted by caller");
    const t = Date.now();
    const allocated = await driver.allocate(ctx);
    receipt.timings_ms.allocate = Date.now() - t;
    if (allocated.phases.provider_queue_ms !== undefined) receipt.timings_ms.provider_queue = allocated.phases.provider_queue_ms;
    if (allocated.phases.install_ms !== undefined) receipt.timings_ms.install = allocated.phases.install_ms;
    if (allocated.phases.launch_ms !== undefined) receipt.timings_ms.launch = allocated.phases.launch_ms;
    session.device = allocated.device;
    receipt.device = allocated.device;
    if (opts.signal?.aborted || session.released) throw new SessionError("cancelled", "aborted by caller");
    let activated = false;
    updateReservation(home, id, (r) => {
      if (r.status === "reserved") {
        r.status = "active";
        activated = true;
      }
    });
    if (!activated || opts.signal?.aborted || session.released) {
      throw new SessionError("cancelled", "aborted by caller");
    }

    let appId = allocated.launched_app ?? opts.build?.app_id;
    if (opts.build && control.install === "after_allocation") {
      const ti = Date.now();
      appId = (await driver.install(opts.build)) ?? appId;
      receipt.timings_ms.install = Date.now() - ti;
    }
    const target = typeof opts.launch === "string" ? opts.launch : opts.launch !== false && opts.build ? appId : undefined;
    if (opts.build && opts.launch !== false && !target) {
      throw new SessionError("launch_target_unknown", "installed the build but the app id is unknown; pass build.app_id");
    }
    if (target && !allocated.launched_app) {
      const tl = Date.now();
      await driver.launch(target);
      receipt.timings_ms.launch = Date.now() - tl;
    }

    // Local Chromium and hosted CDP browser providers own page media; confirm
    // readiness over the driver's private control/status path without opening a
    // disposable CDP WebSocket to capture an about:blank first frame.
    if (control.driver === "local-chromium" || HOSTED_BROWSER_DRIVERS.has(control.driver)) {
      if (opts.signal?.aborted || session.released) throw new SessionError("cancelled", "aborted by caller");
      await driver.heartbeat();
      if (opts.signal?.aborted || session.released) throw new SessionError("cancelled", "aborted by caller");
      session._startHeartbeat();
      return session;
    }

    const tf = Date.now();
    const deadline = tf + (opts.firstFrameTimeoutMs ?? 180_000);
    let lastError = "no usable frame";
    let attempt = 0;
    for (;;) {
      if (opts.signal?.aborted) throw new SessionError("cancelled", "aborted by caller");
      try {
        const shot = await session.screenshot();
        const problem = frameProblem(shot.png);
        if (!problem) break;
        lastError = `frame not usable: ${problem}`;
      } catch (error) {
        lastError = (error as Error).message;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new SessionError("first_frame_timeout", `no usable screenshot: ${lastError}`);
      const waitMs = FIRST_FRAME_POLL_BACKOFF_MS[Math.min(attempt++, FIRST_FRAME_POLL_BACKOFF_MS.length - 1)]!;
      await sleep(Math.min(waitMs, remaining));
    }
    receipt.timings_ms.first_frame = Date.now() - tf;
    receipt.timings_ms.run_to_first_frame = Date.now() - t0;
    if (opts.signal?.aborted || session.released) throw new SessionError("cancelled", "aborted by caller");
    session._startHeartbeat();
    log(`odr: ${provider.id} ${allocated.device.model ?? profile.model} ready in ${receipt.timings_ms.run_to_first_frame} ms`);
    return session;
  } catch (error) {
    const cancelled = (error as { code?: string }).code === "cancelled";
    const rc = await session.release(cancelled ? "cancelled" : "failed", error);
    if (error instanceof SessionError) throw new SessionError(error.code, error.message, rc);
    throw new SessionError("allocate_failed", (error as Error).message ?? String(error), rc);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

export function loadValidProviders(): Provider[] {
  const { providers, issues } = loadRegistry();
  const errors = issues.filter((i) => i.level === "error");
  if (errors.length) throw new SessionError("registry_invalid", `registry has ${errors.length} error(s); run odr validate`);
  return providers;
}

/** Runs fn with a session and always releases it, with outcome failed if fn throws. */
export async function withSession<T>(
  request: RouteRequest,
  fn: (s: OdrSession) => Promise<T>,
  opts: AllocateOptions = {},
): Promise<{ result: T; receipt: Receipt }> {
  const s = await allocate(request, opts);
  try {
    const result = await fn(s);
    return { result, receipt: await s.release("ok") };
  } catch (error) {
    const rc = await s.release("failed", error);
    (error as { receipt?: Receipt }).receipt ??= rc;
    throw error;
  }
}

export interface SweepResult {
  id: string;
  provider: string;
  action: "closed" | "closure_unverified" | "never_allocated";
  closure?: ClosureResult;
}

/**
 * Finds reservations whose worker is gone (heartbeat lapsed, or owner pid dead on this host) and
 * stops their devices from the stored locator. Reservations held by sessions in this process are skipped.
 */
type SweepOptions = { home?: string; providers?: Provider[]; drivers?: AllocateOptions["drivers"]; env?: NodeJS.ProcessEnv; now?: Date };

export function sweep(opts: SweepOptions = {}): Promise<SweepResult[]> {
  return sweepCandidates(opts);
}

/** Recover one trusted locator in a shared ledger without touching sibling attempts. */
export function sweepReservation(reservation: string, opts: SweepOptions = {}): Promise<SweepResult[]> {
  if (!/^r_[0-9a-f]{16}$/.test(reservation)) throw new Error("Invalid ODR reservation id.");
  return sweepCandidates(opts, reservation);
}

const SWEEP_CONCURRENCY = 8;

async function sweepCandidates(opts: SweepOptions, reservation?: string): Promise<SweepResult[]> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? odrHome(env);
  const providers = opts.providers ?? loadValidProviders();
  const now = opts.now ?? new Date();
  const mine = new Set([...live].map((s) => s.id));
  const host = hostname();
  const stale: Reservation[] = [];
  withLock(home, (state) => {
    for (const r of state.reservations) {
      if (reservation !== undefined && r.id !== reservation) continue;
      if (mine.has(r.id)) continue;
      if (!(r.status === "reserved" || r.status === "active" || r.status === "releasing" || r.status === "closure_unverified")) continue;
      const ownerGone = r.owner.host === host ? !pidAlive(r.owner.pid) : false;
      const lapsed = Date.parse(r.expires_at) < now.getTime();
      if (ownerGone || lapsed || (r.status === "closure_unverified" && (ownerGone || r.owner.pid !== process.pid))) {
        r.status = "releasing";
        stale.push(structuredClone(r));
      }
    }
  });
  if (stale.length === 0) return [];

  const providersById = new Map(providers.map((p) => [p.id, p]));
  type SweepOutcome = { r: Reservation; action: SweepResult["action"]; closure?: ClosureResult };
  const outcomes = new Array<SweepOutcome>(stale.length);
  let cursor = 0;
  const workerCount = Math.min(SWEEP_CONCURRENCY, stale.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < stale.length) {
        const idx = cursor++;
        const r = stale[idx]!;
        const p = providersById.get(r.provider);
        let closure: ClosureResult | undefined;
        let action: SweepResult["action"];
        if (!r.locator) {
          action = "never_allocated";
        } else if (!p?.control) {
          closure = { status: "unverified", method: "none", detail: "provider has no control path" };
          action = "closure_unverified";
        } else {
          try {
            closure = await (await driverModule(p.control.driver, opts.drivers)).sweep(r.locator, env);
          } catch (error) {
            closure = { status: "failed", method: "none", detail: error instanceof Error ? error.message : String(error) };
          }
          action = closure.status === "verified" ? "closed" : "closure_unverified";
        }
        outcomes[idx] = { r, action, closure };
      }
    }),
  );

  withLock(home, (state) => {
    const reservationsById = new Map<string, Reservation>();
    for (const y of state.reservations) {
      if (!reservationsById.has(y.id)) reservationsById.set(y.id, y);
    }
    const usedReservations = new Set<string>();
    for (const u of state.usage) {
      if (u.reservation) usedReservations.add(u.reservation);
    }
    for (const { r, action, closure } of outcomes) {
      const x = reservationsById.get(r.id);
      if (!x) continue;
      x.status = action === "closure_unverified" ? "closure_unverified" : "closed";
      x.closed_at = new Date().toISOString();
      x.closure = action === "never_allocated" ? "never_allocated" : `${closure!.status}:${closure!.method}`;
      if (action !== "never_allocated" && !usedReservations.has(r.id)) {
        usedReservations.add(r.id);
        // The worker died before measuring; charge the full reservation.
        state.usage.push({
          provider: r.provider,
          allowance: r.allowance,
          amount: r.amount,
          minutes: r.minutes,
          surface: r.surface,
          at: x.closed_at,
          source: "odr",
          reservation: r.id,
          usd: r.usd,
          note: "sweep: worker lost, charged full reservation",
        });
      }
    }
  });

  return outcomes.map(({ r, action, closure }) => ({ id: r.id, provider: r.provider, action, ...(closure ? { closure } : {}) }));
}
