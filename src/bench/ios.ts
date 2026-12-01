import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BOOT_TIMEOUT_MS, FRAME_POLL_MS, FRAME_TIMEOUT_MS, compareVersions, sh, trySh } from "./util.js";

// iOS Simulator operations through `xcrun simctl`. No other tools needed, so this runs on any Mac
// with Xcode. Input (taps) is not available through simctl; see SimBench notes.

export interface IosTarget {
  runtime: { identifier: string; version: string; buildversion?: string; name?: string };
  type: { identifier: string; name: string };
}

/** A screenshot command reached its own deadline without writing any image bytes. */
export class IosScreenshotStalled extends Error {
  constructor() {
    super("Simulator screenshot produced no bytes before its deadline");
  }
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

export const IOS_CLEANUP_UNVERIFIED = "Simulator cleanup unverified";

async function deleteOwnedDevice(udid: string): Promise<boolean> {
  // simctl also accepts bulk selectors. A benchmark owns only the UUID returned by create.
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(udid)) return false;
  const deadline = performance.now() + 240_000;
  const command = (args: string[], maximum: number) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) return undefined;
    return trySh("xcrun", ["simctl", ...args], { timeout: Math.min(maximum, remaining) });
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await command(["shutdown", udid], 120_000);
    await command(["delete", udid], 120_000);
    // An exit code alone does not prove removal. Retry only after seeing this exact device again.
    const inventory = await command(["list", "devices", "-j"], 30_000);
    if (!inventory) return false;
    try {
      const groups = Object.values(JSON.parse(inventory).devices) as Array<Array<{ udid: string }>>;
      if (!groups.length || !groups.every(group => Array.isArray(group) && group.every(d => typeof d?.udid === "string"))) return false;
      if (!groups.some(group => group.some(d => d.udid.toLowerCase() === udid.toLowerCase()))) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** Reconcile an interrupted allocation whose create command may have lost its output. */
export async function retireInterruptedIosDevices(allocations: ReadonlyMap<string, string | undefined>, privateOwner: boolean): Promise<void> {
  if (!allocations.size) return;
  const known = new Set(allocations.values());
  const inventory = async () => {
    const data = JSON.parse(await sh("xcrun", ["simctl", "list", "devices", "-j"], { timeout: 30_000 }));
    const groups = Object.values(data.devices) as Array<Array<{ name: string; udid: string }>>;
    if (!groups.length || !groups.every(group => Array.isArray(group) &&
      group.every(device => typeof device?.name === "string" && typeof device.udid === "string"))) {
      throw new Error(IOS_CLEANUP_UNVERIFIED);
    }
    return groups.flat().filter(device => known.has(device.udid) ||
      (allocations.has(device.name) && allocations.get(device.name) === undefined));
  };
  const remaining = await inventory();
  if (remaining.length) {
    // A caller-chosen name cannot identify a lost UUID. Still retire every individually known device.
    const owned = remaining.filter(device => known.has(device.udid) || privateOwner);
    await Promise.all(owned.map(device => deleteOwnedDevice(device.udid)));
    if ((await inventory()).length) throw new Error(IOS_CLEANUP_UNVERIFIED);
  }
}

export const ios = {
  create: (name: string, t: IosTarget) => sh("xcrun", ["simctl", "create", name, t.type.identifier, t.runtime.identifier]),
  /** Boots if needed and returns once the system reports boot complete. */
  bootWait,
  install: (udid: string, app: string) => sh("xcrun", ["simctl", "install", udid, app]),
  launch: (udid: string, bundleId: string) => sh("xcrun", ["simctl", "launch", udid, bundleId]),
  terminate: (udid: string, bundleId: string) => trySh("xcrun", ["simctl", "terminate", udid, bundleId]),
  uninstall: (udid: string, bundleId: string) => trySh("xcrun", ["simctl", "uninstall", udid, bundleId]),
  screenshot: async (udid: string, timeout = FRAME_TIMEOUT_MS, signal?: AbortSignal) =>
    (await readScreenshot(udid, timeout, signal)).png,
  teardown: deleteOwnedDevice,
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

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");
const SCREENSHOT_CLOSE_MS = 10_000;

/** simctl may finish writing its image before its command returns. Watch only its private output. */
function completePng(file: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    if (size < PNG_SIGNATURE.length + PNG_END.length) return;
    const tail = Buffer.alloc(PNG_END.length);
    if (readSync(fd, tail, 0, tail.length, size - tail.length) !== tail.length || !tail.equals(PNG_END)) return;
    const png = readFileSync(fd);
    if (png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) && png.subarray(-PNG_END.length).equals(PNG_END)) return png;
  } catch {
    // A file being created or renamed may be absent. A successful command must still yield a readable file.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function readScreenshot(udid: string, timeout: number, signal?: AbortSignal): Promise<CapturedFrame> {
  const directory = mkdtempSync(join(tmpdir(), "odr-shot-"));
  const file = join(directory, "s.png");
  const deadline = performance.now() + timeout;
  const controller = new AbortController();
  const commandSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let observed: CapturedFrame | undefined;
  const observe = () => {
    if (observed || performance.now() > deadline) return;
    const png = completePng(file);
    const at = performance.now();
    if (png && at <= deadline) observed = { png, at };
  };
  // A command that has delivered all its bytes can finish normally during a bounded cleanup window.
  // Its exit must still succeed, and those same bytes must be present when it exits.
  const timer = setTimeout(() => { if (!observed) controller.abort(); }, timeout);
  let observer: ReturnType<typeof watch> | undefined;
  try {
    try {
      observer = watch(directory, { persistent: false }, (_event, name) => { if (name === null || name === "s.png") observe(); });
      observer.on("error", () => observer?.close());
    } catch {
      // Filesystems that cannot be watched still timestamp the image on successful command exit.
    }
    try {
      await sh("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", file], {
        timeout: timeout + SCREENSHOT_CLOSE_MS, signal: commandSignal,
      });
    } catch (error) {
      let bytes = 0;
      try { bytes = statSync(file).size; } catch { /* never created */ }
      if (controller.signal.aborted && !signal?.aborted && bytes === 0) throw new IosScreenshotStalled();
      throw error;
    }
    const png = readFileSync(file);
    return observed && observed.png.equals(png) ? observed : { png, at: performance.now() };
  } finally {
    clearTimeout(timer);
    observer?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Keep the primary read alive for the full observation window while recovering stalled transports. */
export async function captureIosFrame(
  udid: string, remainingMs: number, fallbackAfterMs = FRAME_TIMEOUT_MS / 2,
  accept?: (frame: CapturedFrame) => boolean,
): Promise<CapturedFrame> {
  const read = async (timeout: number, signal?: AbortSignal, pollStale = false): Promise<CapturedFrame> => {
    const until = performance.now() + timeout;
    let remaining = timeout;
    while (remaining > 0) {
      const frame = await readScreenshot(udid, remaining, signal);
      if (!accept || accept(frame)) return frame;
      // Keep the primary alive. A completed recovery read of an old screen can poll again.
      const left = until - performance.now();
      if (!pollStale || left <= 0) break;
      await delay(Math.min(FRAME_POLL_MS, left), undefined, { signal });
      remaining = Math.ceil(until - performance.now());
    }
    throw new Error("Simulator screenshot did not match the requested frame");
  };
  if (remainingMs <= fallbackAfterMs) return read(remainingMs);
  const deadline = performance.now() + remainingMs;
  const controller = new AbortController();
  const first = read(remainingMs, controller.signal);
  const reads = [first];
  try {
    const result = await Promise.race([first, delay(fallbackAfterMs, undefined, { signal: controller.signal })]);
    if (result) return result;
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) return await first;
    // A home-frame observation can restart one stalled recovery transport.
    const recover = async () => {
      try {
        return await read(Math.min(remaining, FRAME_TIMEOUT_MS), controller.signal, true);
      } catch (error) {
        const left = Math.ceil(deadline - performance.now());
        if (remaining <= FRAME_TIMEOUT_MS || left <= 0 || controller.signal.aborted) throw error;
        return read(left, controller.signal, true);
      }
    };
    reads.push(recover());
    try {
      return await Promise.any(reads);
    } catch (error) {
      // A read that failed for another reason outranks a stalled transport.
      throw error instanceof AggregateError ? (error.errors.find(e => !(e instanceof IosScreenshotStalled)) ?? error.errors.at(-1)) : error;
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
