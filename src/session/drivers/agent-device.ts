import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Key } from "../../core/types.js";
import type { AllocateContext, Allocated, BuildSource, ClosureResult, Driver, DriverModule, LocalAgentDeviceBinding, Locator, Point, Screenshot } from "../types.js";
import { androidAvdName, recoverAndroidBoot } from "./android-boot-recovery.js";
import { localDeviceLockKey, lockLocalDevice, ownsLocalDevice, unlockLocalDevice } from "./local-device-lock.js";

const run = promisify(execFile);
const SHUTDOWN_TIMEOUT_MS = 60_000;
const SHUTDOWN_POLL_BACKOFF_MS = [100, 200, 400, 800, 1_600, 2_000] as const;

export async function waitForDeviceShutdown(
  checkOff: () => Promise<boolean | undefined>,
  attachable: boolean,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
): Promise<boolean | undefined> {
  const until = Date.now() + timeoutMs;
  let off = await checkOff();
  let attempt = 0;
  while (off === false || (attachable && off === undefined)) {
    const remaining = until - Date.now();
    if (remaining <= 0) break;
    const waitMs = SHUTDOWN_POLL_BACKOFF_MS[Math.min(attempt++, SHUTDOWN_POLL_BACKOFF_MS.length - 1)]!;
    await new Promise((r) => setTimeout(r, Math.min(waitMs, remaining)));
    off = await checkOff();
  }
  return off;
}

// Drives local simulators/emulators and agent-device cloud backends (Limrun, Revyl) through the
// agent-device Node client, in an in-process daemon this driver owns. agent-device is an optional
// peer dependency, loaded on first use.

/* eslint-disable @typescript-eslint/no-explicit-any */
type Client = any;

async function loadAgentDevice(): Promise<any> {
  try {
    return await import("agent-device" as string);
  } catch {
    const e = new Error("agent-device is not installed. Run: npm i agent-device") as Error & { code: string };
    e.code = "driver_missing";
    throw e;
  }
}

class AgentDeviceDriver implements Driver {
  readonly name = "agent-device" as const;
  #host: any;
  #client!: Client;
  #ov: Record<string, unknown> = {};
  #lease?: { leaseId: string; tenant: string; runId: string; leaseBackend: string; leaseProvider?: string };
  #dir = "";
  #shots = 0;
  #platform: "ios" | "android" = "ios";
  #bootedByUs = false;
  #bootPending = false;
  #session = "";
  #deviceId?: string;
  #released = false;
  #binding?: LocalAgentDeviceBinding;
  #attachable = false;
  #localOwner?: { key: string; reservation: string; model: string; device: string };
  #closeReport?: { released?: boolean; closed?: boolean };

  async allocate(ctx: AllocateContext): Promise<Allocated> {
    const ad = await loadAgentDevice();
    const { profile, control } = ctx;
    this.#platform = profile.platform === "android" ? "android" : "ios";
    this.#attachable = ctx.localAgentDeviceSession !== undefined;
    if (this.#attachable && (ctx.provider.id !== "local" || control.lease_backend || control.lease_provider)) {
      throw new Error("Agent-device attachment requires the local driver.");
    }
    this.#dir = mkdtempSync(join(tmpdir(), "odr-ad-"));
    this.#session = ctx.localAgentDeviceSession ?? `odr-${ctx.reservation.slice(2, 10)}`;
    const locator: Locator = {
      driver: "agent-device",
      session: this.#session,
      platform: this.#platform,
      ...(control.lease_provider ? { lease_provider: control.lease_provider } : {}),
    };
    ctx.onLocator(locator);
    const stateDir = join(this.#dir, "state");
    this.#host = await ad.startAgentDevice({ stateDir });
    this.#client = this.#host.client;
    if (this.#attachable) {
      const config = this.#host.clientConfig;
      if (config?.stateDir !== stateDir || config.daemonLifecycle !== "attach" || config.daemonTransport !== "socket") {
        throw new Error("The installed agent-device does not support attaching to this local daemon.");
      }
    }
    // Tenant isolation in agent-device is bound to a provider lease, so it is only set for lease backends.
    this.#ov = control.lease_backend
      ? { session: this.#session, tenant: ctx.tenant, runId: ctx.run_id, sessionIsolation: "tenant" }
      : { session: this.#session };

    if (control.lease_backend) {
      const lease = await this.#client.leases.allocate({
        ...this.#ov,
        tenant: ctx.tenant,
        runId: ctx.run_id,
        leaseBackend: control.lease_backend,
        ...(control.lease_provider ? { leaseProvider: control.lease_provider } : {}),
        platform: this.#platform,
        ttlMs: Math.max(120_000, ctx.minutes * 60_000 + 120_000),
        retainOnClose: true,
        ...(ctx.request.os && !/[<>*]/.test(ctx.request.os) ? { osVersion: ctx.request.os } : {}),
      });
      this.#lease = {
        leaseId: lease.leaseId,
        tenant: ctx.tenant,
        runId: ctx.run_id,
        leaseBackend: control.lease_backend,
        ...(control.lease_provider ? { leaseProvider: control.lease_provider } : {}),
      };
      this.#ov.leaseId = lease.leaseId;
      ctx.onLocator({ driver: "agent-device", session: this.#session, platform: this.#platform, lease_id: lease.leaseId, tenant: ctx.tenant, run_id: ctx.run_id, ...(control.lease_provider ? { lease_provider: control.lease_provider } : {}) });
    }

    const wanted = profile.model !== "*" ? (profile.provider_device ?? profile.model) : ctx.request.model;
    const pinned = this.#attachable ? await this.#selectStoppedDevice(wanted) : undefined;
    if (pinned) {
      const key = localDeviceLockKey(this.#platform, this.#platform === "ios" ? pinned.id : pinned.name);
      Object.assign(locator, { binding_key: key, binding_reservation: ctx.reservation, binding_model: pinned.name, binding_device: pinned.id });
      ctx.onLocator(locator);
      lockLocalDevice(key, ctx.reservation);
      this.#localOwner = { key, reservation: ctx.reservation, model: pinned.name, device: pinned.id };
      // Repeat the precheck after taking the lock, since another worker could have booted meanwhile.
      if ((await this.#selectStoppedDevice(wanted)).id !== pinned.id) throw new Error("The selected local device changed before boot.");
    }
    const before = await this.#listBooted();
    if (!this.#lease) {
      // The daemon can launch a local device before returning its identifier.
      ctx.onLocator({ ...locator, boot_pending: true });
      this.#bootPending = true;
    }
    const boot = await this.#client.devices.boot({
      ...this.#ov,
      platform: this.#platform,
      ...(pinned && this.#platform === "ios" ? { udid: pinned.id } : wanted ? { device: pinned?.name ?? wanted } : {}),
      pick: "newest",
      // No display (CI, containers): start emulators with -no-window. ODR_HEADLESS=1|0 overrides.
      headless: ctx.env.ODR_HEADLESS ? ctx.env.ODR_HEADLESS === "1" : process.platform === "linux" && !ctx.env.DISPLAY && !ctx.env.WAYLAND_DISPLAY,
      timeoutMs: 600_000,
    }).catch((error: unknown) => {
      const owner = this.#localOwner;
      if (!pinned || this.#platform !== "android" || !owner) throw error;
      return recoverAndroidBoot(error, pinned.name, () => ownsLocalDevice(owner.key, owner.reservation));
    });
    this.#deviceId = boot.id;
    this.#bootedByUs = !before.has(boot.id);
    ctx.onLocator({
      ...locator,
      device_id: boot.id,
      booted_by_odr: this.#bootedByUs,
      ...(this.#lease ? { lease_id: this.#lease.leaseId, tenant: ctx.tenant, run_id: ctx.run_id } : {}),
      ...(control.lease_provider ? { lease_provider: control.lease_provider } : {}),
    });
    this.#bootPending = false;
    const d = pinned && this.#platform === "ios"
      ? (boot.id === pinned.id && this.#bootedByUs ? await this.#confirmBootedIosDevice(pinned.id) : undefined)
      : (await this.#devices()).find(device => device.id === boot.id);
    if (pinned) {
      const correctDevice = this.#platform === "ios" ? boot.id === pinned.id : await androidAvdName(boot.id) === pinned.name;
      if (!correctDevice || !this.#bootedByUs || !d?.booted) throw new Error("The selected local device could not be confirmed.");
      this.#binding = { deviceId: boot.id, session: this.#session, client: { stateDir, daemonLifecycle: "attach" } };
    }
    return {
      device: {
        provider: ctx.provider.id,
        platform: profile.platform,
        kind: profile.kind,
        model: d?.model ?? boot.device,
        ...(d?.osVersion ? { os_version: String(d.osVersion) } : {}),
        provider_device: boot.device,
        device_id: boot.id,
        confirmed_by: "driver",
      },
      phases: {},
    };
  }

  async #devices(signal?: AbortSignal): Promise<any[]> {
    return this.#client.devices.list({ ...this.#ov, platform: this.#platform, ...(signal ? { signal } : {}) }).catch(() => []);
  }

  async #confirmBootedIosDevice(udid: string): Promise<any | undefined> {
    const owner = this.#localOwner;
    if (!owner) return undefined;
    const signal = AbortSignal.timeout(60_000);
    // agent-device 0.21.42 can report an earlier boot for five seconds in this process.
    const retryAfter = performance.now() + 5_250;
    let retried = false;
    while (!signal.aborted && ownsLocalDevice(owner.key, owner.reservation)) {
      const device = (await this.#devices(signal)).find(item => item.id === udid && item.kind === "simulator" && item.booted === true);
      if (device && !signal.aborted && ownsLocalDevice(owner.key, owner.reservation)) return device;
      if (!retried && performance.now() >= retryAfter &&
          await iosSimulatorState(udid, signal).catch(() => undefined) === "Shutdown" &&
          !signal.aborted && ownsLocalDevice(owner.key, owner.reservation)) {
        retried = true;
        const boot = await this.#client.devices.boot({ ...this.#ov, platform: "ios", udid, timeoutMs: 40_000, signal }).catch(() => undefined);
        if (boot?.id !== udid) return undefined;
      }
      await delay(250, undefined, { signal }).catch(() => undefined);
    }
    return undefined;
  }

  async #selectStoppedDevice(wanted: string | undefined): Promise<{ id: string; name: string }> {
    if (!wanted) throw new Error("An exact local device is required.");
    const devices: any[] = await this.#client.devices.list({ ...this.#ov, platform: this.#platform });
    const matches = devices.filter(device => device.id === wanted || device.name === wanted);
    const device = matches.length === 1 ? matches[0] : undefined;
    const kind = this.#platform === "ios" ? "simulator" : "emulator";
    if (!device || device.kind !== kind || device.booted !== false) {
      throw new Error("Choose one powered-off local simulator or emulator by exact name or ID.");
    }
    return device;
  }

  localAgentDeviceBinding(): LocalAgentDeviceBinding | undefined {
    const owner = this.#localOwner;
    if (this.#platform === "ios" && (!owner || !ownsLocalDevice(owner.key, owner.reservation))) return undefined;
    return this.#released || !this.#binding ? undefined : structuredClone(this.#binding);
  }

  async #listBooted(): Promise<Set<string>> {
    try {
      const list: any[] = await this.#client.devices.list({ ...this.#ov, platform: this.#platform });
      return new Set(list.filter((d) => d.booted).map((d) => d.id));
    } catch {
      return new Set();
    }
  }

  async install(build: BuildSource): Promise<string | undefined> {
    if (build.url) {
      const r = await this.#client.apps.installFromSource({ ...this.#ov, platform: this.#platform, source: { kind: "url", url: build.url } });
      return r.bundleId ?? r.packageName ?? r.appId ?? r.launchTarget;
    }
    if (!build.path) throw new Error("build needs a path or url");
    const r = await this.#client.apps.install({ ...this.#ov, platform: this.#platform, appPath: build.path, ...(build.app_id ? { app: build.app_id } : {}) });
    return r.bundleId ?? r.package ?? r.appId ?? build.app_id;
  }

  async launch(appId: string): Promise<void> {
    await this.#client.apps.open({ ...this.#ov, platform: this.#platform, app: appId, relaunch: !this.#attachable, timeoutMs: 600_000 });
  }

  async screenshot(): Promise<Screenshot> {
    const path = join(this.#dir, `s${this.#shots++ % 4}.png`);
    const r = await this.#client.capture.screenshot({ ...this.#ov, path });
    const png = readFileSync(r.path ?? path);
    const width = r.width ?? png.readUInt32BE(16);
    const height = r.height ?? png.readUInt32BE(20);
    return { png, width, height, input: { width: r.logicalWidth ?? width, height: r.logicalHeight ?? height } };
  }

  async tap(p: Point): Promise<void> {
    await this.#client.interactions.press({ ...this.#ov, x: Math.round(p.x), y: Math.round(p.y) });
  }

  async type(text: string): Promise<void> {
    await this.#client.interactions.type({ ...this.#ov, text });
  }

  async swipe(from: Point, to: Point, opts?: { durationMs?: number }): Promise<void> {
    await this.#client.interactions.swipe({
      ...this.#ov,
      from: { x: Math.round(from.x), y: Math.round(from.y) },
      to: { x: Math.round(to.x), y: Math.round(to.y) },
      ...(opts?.durationMs ? { pauseMs: opts.durationMs } : {}),
    });
  }

  async key(k: Key): Promise<void> {
    if (k === "enter") await this.#client.command.keyboard({ ...this.#ov, action: "enter" });
    else if (k === "home") await this.#client.command.home({ ...this.#ov });
    else if (k === "back") await this.#client.command.back({ ...this.#ov });
    else throw new Error(`agent-device driver has no ${k} key`);
  }

  async heartbeat(): Promise<void> {
    if (this.#lease) await this.#client.leases.heartbeat({ ...this.#ov, ...this.#lease, ttlMs: 180_000 });
  }

  async release(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    const report: { released?: boolean; closed?: boolean } = {};
    if (this.#client) {
      await this.#client.sessions.close({ ...this.#ov, shutdown: this.#bootedByUs && !this.#attachable }).catch(() => undefined);
      // An attached engine can close the shared session first. Shut down only the device ODR booted.
      if (this.#localOwner && this.#bootedByUs && this.#deviceId &&
          await deviceIsOff(this.#platform, this.#deviceId, this.#localOwner.model) === false) {
        const selection = this.#platform === "ios" ? { udid: this.#deviceId } : { serial: this.#deviceId };
        await this.#client.devices.shutdown({ platform: this.#platform, ...selection }).catch(() => undefined);
      }
      if (this.#lease) {
        const r = await this.#client.leases.release({ ...this.#ov, ...this.#lease }).catch(() => ({ released: false }));
        report.released = r.released;
      }
    }
    if (this.#host) {
      const shut = await this.#host.close().catch(() => undefined);
      report.closed = shut ? shutdownClean(shut) : false;
    }
    this.#closeReport = report;
    if (this.#dir) rmSync(this.#dir, { recursive: true, force: true });
  }

  async verifyClosed(): Promise<ClosureResult> {
    const r = this.#closeReport ?? {};
    if (!this.#host) return { status: "verified", method: "driver", detail: "no daemon was started" };
    if (this.#bootPending) {
      // A pinned device was stopped when this reservation locked it, so whatever runs now came from this boot.
      const owner = this.#localOwner;
      if (owner && await stopPendingLocalBoot(this.#platform, owner.device, owner.model)) {
        unlockLocalDevice(owner.key, owner.reservation);
        return { status: "verified", method: "driver", detail: "boot did not complete; the pinned local device is off" };
      }
      return unresolvedBootClosure();
    }
    if (this.#lease && r.released !== true) return { status: "unverified", method: "driver", detail: "lease release not confirmed" };
    if (r.closed === false) return { status: "unverified", method: "driver", detail: "daemon shutdown pending" };
    if (this.#bootedByUs && this.#deviceId) {
      // Shutdown is asynchronous on both platforms; give it up to 60 s before calling it unverified.
      const off = await waitForDeviceShutdown(
        () => deviceIsOff(this.#platform, this.#deviceId!, this.#localOwner?.model),
        this.#attachable,
      );
      if (off === false) return { status: "unverified", method: "driver", detail: "device still booted 60 s after shutdown" };
      if (this.#attachable && off !== true) return { status: "unverified", method: "driver", detail: "device shutdown could not be confirmed" };
    }
    if (this.#localOwner) unlockLocalDevice(this.#localOwner.key, this.#localOwner.reservation);
    return { status: "verified", method: "driver", detail: this.#lease ? "lease released, daemon closed" : "session closed, daemon closed" };
  }

  handle(): Record<string, unknown> {
    return { session: this.#session, device_id: this.#deviceId, lease_id: this.#lease?.leaseId };
  }
}

/**
 * Stop the pinned device a failed boot may have started, and confirm it is off. A boot can surface
 * late, so "off" must hold for a settle window, and an iOS device must be listed as Shutdown.
 */
const PENDING_BOOT_SETTLE_CHECKS = 15;
async function stopPendingLocalBoot(platform: "ios" | "android", device: string, model: string): Promise<boolean> {
  let stable = 0;
  for (let i = 0; i < 60; i += 1) {
    let off: boolean;
    if (platform === "ios") {
      const state = await iosSimulatorState(device).catch(() => null);
      if (state === null || state === undefined) return false; // unreadable or no longer listed: cannot confirm
      if (state !== "Shutdown") await run("xcrun", ["simctl", "shutdown", device]).catch(() => undefined);
      off = state === "Shutdown";
    } else {
      // Android: the pinned AVD name identifies the emulator; its serial was never returned.
      let serials: string[];
      try {
        const { stdout } = await run("adb", ["devices"]);
        serials = stdout.split("\n").map(line => line.trim().split(/\s+/)[0] ?? "").filter(id => /^emulator-\d+$/.test(id));
      } catch {
        return false;
      }
      const mine: string[] = [];
      for (const serial of serials) {
        const name = await androidAvdName(serial).catch(() => undefined);
        if (name === undefined) return false;
        if (name === model) mine.push(serial);
      }
      for (const serial of mine) await run("adb", ["-s", serial, "emu", "kill"]).catch(() => undefined);
      off = mine.length === 0;
    }
    stable = off ? stable + 1 : 0;
    if (stable >= PENDING_BOOT_SETTLE_CHECKS) return true;
    await delay(2000);
  }
  return false;
}

function unresolvedBootClosure(): ClosureResult {
  return { status: "unverified", method: "driver", detail: "local boot did not return a device ID; check the local device inventory" };
}

async function iosSimulatorState(id: string, signal?: AbortSignal): Promise<string | undefined> {
  const set = process.env.AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET?.trim();
  const { stdout } = await run("xcrun", ["simctl", ...(set ? ["--set", set] : []), "list", "devices", "-j"],
    signal ? { signal, timeout: 2000 } : {});
  const devices = Object.values(JSON.parse(stdout).devices as Record<string, { udid: string; state: string }[]>).flat();
  return devices.find(device => device.udid === id)?.state;
}

async function deviceIsOff(platform: "ios" | "android", id: string, expectedModel?: string): Promise<boolean | undefined> {
  try {
    if (platform === "ios") {
      const state = await iosSimulatorState(id);
      return state === undefined || (expectedModel ? state === "Shutdown" : state !== "Booted");
    }
    const { stdout } = await run("adb", ["devices"]);
    if (expectedModel) {
      const present = stdout.split("\n").some(line => line.trim().split(/\s+/)[0] === id);
      if (!present) return true;
      return await androidAvdName(id) === expectedModel ? false : undefined;
    }
    return !stdout.split("\n").some((l) => l.startsWith(id));
  } catch {
    return undefined;
  }
}

async function sweep(locator: Locator, env: NodeJS.ProcessEnv): Promise<ClosureResult> {
  const platform = locator.platform === "android" ? "android" : "ios";
  if (locator.lease_provider) {
    // The dead worker's daemon held the provider connection. A new daemon cannot adopt its runner;
    // the provider's own TTL ends the instance. Report honestly instead of guessing.
    void env;
    return { status: "unverified", method: "driver", detail: `${locator.lease_provider} lease ${locator.lease_id ?? "?"} ends at the provider TTL; check the provider dashboard` };
  }
  const native = typeof locator.binding_key === "string" && typeof locator.binding_reservation === "string" && typeof locator.binding_model === "string"
    ? { key: locator.binding_key, reservation: locator.binding_reservation, model: locator.binding_model } : undefined;
  if (native && !ownsLocalDevice(native.key, native.reservation)) {
    return locator.booted_by_odr === true || locator.boot_pending === true
      ? { status: "unverified", method: "driver", detail: "local device ownership could not be confirmed" }
      : { status: "verified", method: "driver", detail: "no local device was booted by this reservation" };
  }
  if (locator.boot_pending === true) {
    if (native && typeof locator.binding_device === "string" && await stopPendingLocalBoot(platform, locator.binding_device, native.model)) {
      unlockLocalDevice(native.key, native.reservation);
      return { status: "verified", method: "driver", detail: "boot did not complete; the pinned local device is off" };
    }
    return unresolvedBootClosure();
  }
  if (!locator.device_id || locator.booted_by_odr !== true) {
    if (native) unlockLocalDevice(native.key, native.reservation);
    return { status: "verified", method: "driver", detail: "odr did not boot this device; left running" };
  }
  const id = String(locator.device_id);
  try {
    if (platform === "ios") await run("xcrun", ["simctl", "shutdown", id]);
    else if (!native || await androidAvdName(id) === native.model) await run("adb", ["-s", id, "emu", "kill"]);
  } catch {
    /* already off */
  }
  const off = await deviceIsOff(platform, id, native?.model);
  if (off && native) unlockLocalDevice(native.key, native.reservation);
  return off ? { status: "verified", method: "driver", detail: "device shut down" } : { status: "unverified", method: "driver", detail: "could not confirm shutdown" };
}

export const agentDeviceDriver: DriverModule = { create: () => new AgentDeviceDriver(), sweep };

/** True when agent-device's ShutdownReport shows nothing left running or in flight. */
export function shutdownClean(r: any): boolean {
  return (
    r?.platformOwners === "closed" &&
    (r.providerReleases?.pending?.length ?? 0) === 0 &&
    (r.providerReleases?.unknown?.length ?? 0) === 0 &&
    (r.requests?.abandoned ?? 0) === 0 &&
    (r.plugins?.pending?.length ?? 0) === 0 &&
    (r.runners?.handedOff?.length ?? 0) === 0
  );
}
