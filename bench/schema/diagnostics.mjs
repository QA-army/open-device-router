// Shareable measurements should describe the failing phase without copying command arguments,
// simulator identifiers, local filenames or emulator logs into a result file or issue.
const operations = [
  [/\bbootstatus\b|boot did not complete/i, "Simulator boot"],
  [/\bscreenshot\b|\bscreencap\b/i, "Screenshot capture"],
  [/\binstall\b/i, "App installation"],
  [/\blaunch\b|\bmonkey\b|\bam start\b/i, "App launch"],
];

export function sampleDiagnostic(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "Simulator cleanup unverified") return message;
  const frame = /^(?:frame did not appear|First frame unavailable) within (\d{1,4}) s\b/i.exec(message);
  if (frame) return `First frame unavailable within ${frame[1]} s`;
  if (/^warm device setup failed/i.test(message)) return "Warm device setup failed";
  if (/^(Simulator boot|Screenshot capture|App installation|App launch|Device measurement) (failed|timed out after \d{1,4} s)$/.test(message)) return message;
  const operation = operations.find(([pattern]) => pattern.test(message))?.[1] ?? "Device measurement";
  const timeout = /timed out after (\d{1,4}) s\b/i.exec(message);
  return timeout ? `${operation} timed out after ${timeout[1]} s` : `${operation} failed`;
}

export function cleanSampleDiagnostics(result) {
  const clean = structuredClone(result);
  const samples = Array.isArray(clean.samples) ? [...clean.samples] : [];
  for (const level of Array.isArray(clean.parallel?.levels) ? clean.parallel.levels : []) {
    if (Array.isArray(level?.devices)) samples.push(...level.devices);
  }
  for (const sample of samples) {
    if (sample && typeof sample.error === "string") sample.error = sampleDiagnostic(sample.error);
  }
  return clean;
}

export function hasUnverifiedTeardown(result) {
  const unverified = sample => sample.teardown_verified === false;
  return result.samples.some(unverified) || (result.parallel?.levels.some(level => level.devices.some(unverified)) ?? false);
}
