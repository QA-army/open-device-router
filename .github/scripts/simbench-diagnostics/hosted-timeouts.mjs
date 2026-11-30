import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const bootPhases = new Set(["Booting", "Waiting on Data Migration", "Waiting on System App", "Waiting on BackBoard"]);

/** A timed-out transport alone cannot establish where the hosted simulator was at the deadline. */
export function verifyHostedTimeouts(result, directory) {
  assert.equal(process.env.ODR_HOST_ENVIRONMENT, "github-hosted");
  assert.equal(result.platform, "ios");
  assert.equal(result.environment.os, "darwin");
  assert.equal(result.environment.arch, process.arch);
  assert(process.env.ImageVersion && result.environment.image_version === process.env.ImageVersion);
  assert.equal(result.environment.booted_simulators_before, 0);
  assert(result.samples.some(sample => sample.ok && Number.isFinite(sample.run_to_first_frame_ms)),
    "No measured cold or warm fixture reached its first frame");
  execFileSync("python3", [".github/scripts/simbench-diagnostics/boot.py", "--finish"]);
  const read = name => JSON.parse(readFileSync(join(directory, name), "utf8"));
  const observers = read("observers.json");
  assert(observers.started > 0 && observers.pending_after_trial === 0, "Incomplete boot observations");
  const failed = [];
  function inspect(sample, label) {
    if (sample.ok) return;
    assert.equal(sample.measurement?.status, "timeout", `Unclassified failure in ${label}`);
    assert.equal(sample.measurement.phase, "boot");
    const lines = readFileSync(join(directory, label + ".jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert(lines.length && lines.every(line => line.terminal === false), `Boot reported completion in ${label}`);
    const last = read(label + "-last.json");
    assert(last.terminal === false && bootPhases.has(last.phase), `No owned OS boot progress in ${label}`);
    // Apple reports status once per second with whole-second timestamps. Silence at the deadline
    // cannot distinguish host boot from a blocked transport. Keep that case red.
    const seconds = sample.measurement.limit_ms / 1000;
    assert(last.command_start_to_status_s >= sample.measurement.elapsed_ms / 1000 - 2 && last.command_start_to_status_s <= seconds + 1 &&
      last.observer_delay_s >= -1 && last.observer_delay_s <= 2, `No contemporary boot progress at the deadline in ${label}`);
    failed.push({ label, phase: last.phase, elapsed_ms: sample.measurement.elapsed_ms });
  }
  for (const sample of result.samples) inspect(sample, sample.kind === "warm" ? "warm" : "cold-" + sample.index);
  for (const level of result.parallel?.levels ?? []) {
    for (const sample of level.devices) inspect(sample, "p" + level.n + "-" + sample.index);
  }
  assert(failed.length, "Missing failed boot measurements");
  return failed;
}
