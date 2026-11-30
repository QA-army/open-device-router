import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BOOT_TIMEOUT_MS, FRAME_TIMEOUT_MS, compareVersions, sh, trySh } from "./util.js";

// iOS Simulator operations through `xcrun simctl`. No other tools needed, so this runs on any Mac
// with Xcode. Input (taps) is not available through simctl; see SimBench notes.

export interface IosTarget {
  runtime: { identifier: string; version: string; buildversion?: string; name?: string };
  type: { identifier: string; name: string };
}

export class IosBootTimeout extends Error {
  constructor(readonly limitMs: number, readonly elapsedMs: number) {
    super(`Simulator boot timed out after ${Math.round(limitMs / 1000)} s`);
  }
}

async function bootWait(udid: string, timeoutMs = BOOT_TIMEOUT_MS): Promise<void> {
  const start = performance.now();
  const controller = new AbortController();
  const expire = () => {
    const elapsed = Math.floor(performance.now() - start);
    if (elapsed < timeoutMs) timer = setTimeout(expire, timeoutMs - elapsed);
    else controller.abort(new IosBootTimeout(timeoutMs, elapsed));
  };
  let timer = setTimeout(expire, timeoutMs);
  try {
    await sh("xcrun", ["simctl", "bootstatus", udid, "-b"], { timeout: 0, signal: controller.signal });
  } catch (error) {
    const reason = controller.signal.reason;
    if (reason instanceof IosBootTimeout && error instanceof Error && error.cause === reason) throw reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

interface SimRuntime {
  identifier: string;
  version: string;
  buildversion?: string;
  name?: string;
  platform?: string;
  isAvailable: boolean;
  supportedDeviceTypes?: { identifier: string; name: string; productFamily?: string }[];
}

export async function iosRuntimes(): Promise<SimRuntime[]> {
  const { runtimes } = JSON.parse(await sh("xcrun", ["simctl", "list", "runtimes", "-j"])) as { runtimes: SimRuntime[] };
  return runtimes
    .filter((r) => r.isAvailable && (r.platform === "iOS" || /iOS/.test(r.identifier)))
    .sort((a, b) => compareVersions(b.version, a.version));
}

/** Newest runtime (or the one asked for) and the newest plain "iPhone <n>" it supports. */
export async function pickIosTarget(want: { runtime?: string; deviceType?: string } = {}): Promise<IosTarget> {
  const ios = await iosRuntimes();
  const runtime = want.runtime
    ? ios.find((r) => r.identifier === want.runtime || r.version === want.runtime || r.version.startsWith(`${want.runtime}.`))
    : ios[0];
  if (!runtime) throw new Error(want.runtime ? `iOS runtime ${want.runtime} is not installed` : "no available iOS Simulator runtime. Install one in Xcode > Settings > Components");
  const phones = (runtime.supportedDeviceTypes ?? []).filter((d) => d.productFamily === "iPhone");
  const plain = phones.filter((d) => /^iPhone \d+$/.test(d.name)).sort((a, b) => Number(b.name.split(" ")[1]) - Number(a.name.split(" ")[1]));
  const type = want.deviceType ? phones.find((d) => d.identifier === want.deviceType || d.name === want.deviceType) : (plain[0] ?? phones[0]);
  if (!type) throw new Error(`no iPhone device type for runtime ${runtime.identifier}`);
  return { runtime: { identifier: runtime.identifier, version: runtime.version, buildversion: runtime.buildversion, name: runtime.name }, type: { identifier: type.identifier, name: type.name } };
}

/** Hosted trials allocate under a per-job UUID so cancellation can recover only that trial's devices. */
export function simbenchDevicePrefix(owner: string | undefined): string {
  if (owner === undefined) return "odr-simbench-";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(owner)) {
    throw new Error("Invalid SimBench job owner");
  }
  return `odr-simbench-${owner}-`;
}

export const ios = {
  create: (name: string, t: IosTarget) => sh("xcrun", ["simctl", "create", name, t.type.identifier, t.runtime.identifier]),
  /** Boots if needed and returns once the system reports boot complete. */
  bootWait,
  install: (udid: string, app: string) => sh("xcrun", ["simctl", "install", udid, app]),
  launch: (udid: string, bundleId: string) => sh("xcrun", ["simctl", "launch", udid, bundleId]),
  terminate: (udid: string, bundleId: string) => trySh("xcrun", ["simctl", "terminate", udid, bundleId]),
  uninstall: (udid: string, bundleId: string) => trySh("xcrun", ["simctl", "uninstall", udid, bundleId]),
  async screenshot(udid: string, timeout = 60_000, signal?: AbortSignal): Promise<Buffer> {
    const dir = mkdtempSync(join(tmpdir(), "odr-shot-"));
    const file = join(dir, "s.png");
    try {
      await sh("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", file], { timeout, signal });
      return readFileSync(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  async teardown(udid: string): Promise<void> {
    await trySh("xcrun", ["simctl", "shutdown", udid], { timeout: 120_000 });
    await trySh("xcrun", ["simctl", "delete", udid], { timeout: 120_000 });
  },
  async bootedCount(): Promise<number> {
    const out = await trySh("xcrun", ["simctl", "list", "devices", "booted", "-j"]);
    if (!out) return 0;
    const devices = Object.values((JSON.parse(out) as { devices: Record<string, unknown[]> }).devices).flat();
    return devices.length;
  },
};

export interface CapturedFrame {
  png: Buffer;
  /** Monotonic time when the complete PNG was read, before cleanup of competing reads. */
  at: number;
}

/** A slow framebuffer read can still finish while a single fallback checks for a stalled transport. */
export async function captureIosFrame(udid: string, remainingMs: number): Promise<CapturedFrame> {
  const read = async (timeout: number, signal?: AbortSignal): Promise<CapturedFrame> => {
    const png = await ios.screenshot(udid, timeout, signal);
    return { png, at: performance.now() };
  };
  const halfway = FRAME_TIMEOUT_MS / 2;
  if (remainingMs <= halfway) return read(remainingMs);
  const deadline = performance.now() + remainingMs;
  const controller = new AbortController();
  const first = read(remainingMs, controller.signal);
  const reads = [first];
  try {
    const result = await Promise.race([first, delay(halfway, undefined, { signal: controller.signal })]);
    if (result) return result;
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) return await first;
    reads.push(read(remaining, controller.signal));
    try {
      return await Promise.any(reads);
    } catch (error) {
      throw error instanceof AggregateError ? error.errors.at(-1) : error;
    }
  } finally {
    controller.abort();
    await Promise.allSettled(reads);
  }
}

/** Reads the bundle id from an .app's Info.plist (binary or XML) with plutil. */
export async function bundleIdOf(app: string): Promise<string> {
  const id = await sh("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Info.plist")]);
  if (!id) throw new Error(`no CFBundleIdentifier in ${app}/Info.plist`);
  return id;
}
