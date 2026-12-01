import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withLock } from "../../core/ledger.js";

// Native attachments from separate ODR ledgers on this host share one per-device owner.
function lockPath(key: string): string {
  const uid = process.getuid?.();
  if (uid === undefined || !/^[a-f0-9]{64}$/.test(key)) throw new Error("Local device locking is unavailable.");
  const directory = join(realpathSync("/tmp"), `odr-native-bindings-${uid}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) throw new Error("Local device lock ownership could not be confirmed.");
  return join(directory, key);
}

export function localDeviceLockKey(platform: string, device: string): string {
  return createHash("sha256").update(platform + "\0" + device).digest("hex");
}

export function lockLocalDevice(key: string, reservation: string): void {
  try {
    const path = lockPath(key);
    withLock(dirname(path), () => writeFileSync(path, reservation, { flag: "wx", mode: 0o600 }));
  }
  catch { throw new Error("This local device already has an attachment or its lock is unavailable."); }
}

export function ownsLocalDevice(key: string, reservation: string): boolean {
  try { return readFileSync(lockPath(key), "utf8") === reservation; }
  catch { return false; }
}

export function unlockLocalDevice(key: string, reservation: string): void {
  const path = lockPath(key);
  withLock(dirname(path), () => {
    if (ownsLocalDevice(key, reservation)) unlinkSync(path);
  });
}
