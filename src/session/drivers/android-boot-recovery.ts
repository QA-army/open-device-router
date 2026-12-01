import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function androidAvdName(serial: string): Promise<string | undefined> {
  if (!/^emulator-\d+$/.test(serial)) return undefined;
  try {
    const { stdout } = await run("adb", ["-s", serial, "emu", "avd", "name"], { timeout: 2000 });
    const lines = stdout.trim().split(/\r?\n/);
    return lines.length === 2 && lines[1] === "OK" ? lines[0] : undefined;
  } catch {
    return undefined;
  }
}

// The emulator process may start before its ADB transport appears. Only resume
// the exact boot which agent-device started while this reservation held the AVD.
export async function recoverAndroidBoot(
  error: unknown, avdName: string, ownsReservation: () => boolean,
): Promise<{ id: string; device: string }> {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "COMMAND_FAILED") throw error;
  const match = /^Android boot probe failed: device '(emulator-\d+)' not found$/.exec(error.message.trim());
  if (!match) throw error;
  const serial = match[1]!;
  const deadline = performance.now() + 90_000;
  while (performance.now() < deadline && ownsReservation()) {
    const name = await androidAvdName(serial);
    if (name !== undefined && name !== avdName) throw error;
    if (name === avdName) {
      let completed: string | undefined;
      try {
        const { stdout } = await run("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], { timeout: 2000 });
        completed = stdout.trim();
      } catch { /* The transport can still be connecting. */ }
      if (completed === "1" && ownsReservation() && await androidAvdName(serial) === avdName) {
        return { id: serial, device: avdName };
      }
    }
    await delay(500);
  }
  throw error;
}
