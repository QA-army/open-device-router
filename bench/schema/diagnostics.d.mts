export function sampleDiagnostic(error: unknown): string;
export function cleanSampleDiagnostics<T>(result: T): T;
type CleanupSample = { teardown_verified?: boolean };
export function hasUnverifiedTeardown(result: {
  samples: CleanupSample[];
  parallel?: { levels: { devices: CleanupSample[] }[] };
}): boolean;
