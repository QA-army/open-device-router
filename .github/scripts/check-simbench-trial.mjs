import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function inventory() {
  const data = JSON.parse(execFileSync("xcrun", ["simctl", "list", "devices", "-j"], {
    encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL",
  }));
  return Object.values(data.devices).flat();
}

if (process.argv[2] === "--inventory") {
  assert.equal(inventory().filter(device => device.name.startsWith("odr-simbench-")).length, 0,
    "Expected zero SimBench devices on this hosted runner");
} else if (process.argv[2] === "--verify-release") {
  const { ios, simbenchDevicePrefix } = await import("../../src/bench/ios.ts");
  assert(process.env.ODR_SIMBENCH_OWNER, "Recovery requires a job owner");
  const prefix = simbenchDevicePrefix(process.env.ODR_SIMBENCH_OWNER);
  const isOwned = device => device.name.startsWith(prefix)
    && /^(?:warm|cold-\d+|p\d+-\d+)$/.test(device.name.slice(prefix.length));
  const remaining = inventory().filter(isOwned);
  for (const device of remaining) {
    assert.match(device.udid, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i, "Invalid simulator identifier");
  }
  await Promise.all(remaining.map(device => ios.teardown(device.udid)));
  const after = inventory();
  assert.equal(after.filter(isOwned).length, 0, "SimBench recovery did not release every owned simulator");
  assert.equal(remaining.length, 0, `Recovered ${remaining.length} simulator(s) left by the trial`);
  assert.equal(after.filter(device => device.name.startsWith("odr-simbench-")).length, 0,
    "Other SimBench devices remain on this runner");
} else {
  const { validateSimbench } = await import("../../src/bench/validate.ts");
  const { median } = await import("../../src/bench/util.ts");
  const [directory, runtime] = process.argv.slice(2);
  const files = readdirSync(directory).filter(name => name.endsWith(".json"));
  assert.equal(files.length, 1, "A completed trial must produce exactly one result");
  const result = JSON.parse(readFileSync(join(directory, files[0]), "utf8"));
  assert.deepEqual(validateSimbench(result), []);
  assert.equal(result.target.runtime, runtime);
  assert.equal(result.environment.runner_label, process.env.ODR_BENCH_RUNNER_LABEL);
  assert.equal(result.harness.commit, process.env.ODR_HARNESS_COMMIT);
  assert.equal(result.harness.run_url, `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`);
  assert.equal(result.tier, "ci-verified");
  for (const mode of ["cold", "warm"]) {
    const expected = Number(process.env[mode.toUpperCase()]);
    assert.equal(result.summary[mode].n, expected, `${mode} samples incomplete`);
    if (expected > 0) assert(result.summary[mode].ok > 0, `No ${mode} fixture frames observed`);
  }

  const requested = process.env.PARALLEL ? [...new Set(process.env.PARALLEL.split(",").map(Number))].sort((a, b) => a - b) : [];
  let capacity = null;
  if (requested.length) {
    let baseline;
    const attempted = [];
    for (const level of result.parallel.levels) {
      assert.equal(level.n, requested[attempted.length], "A requested level was skipped or repeated");
      attempted.push(level.n);
      const times = level.devices.filter(d => d.ok).map(d => d.run_to_first_frame_ms);
      assert(times.every(Number.isFinite), "Successful devices must have a measured fixture frame");
      assert(level.devices.every(d => d.ok || d.error), "Failed devices must retain their outcome");
      assert.equal(times.length, level.ok);
      const measured = median(times);
      assert.equal(measured, level.median_run_to_first_frame_ms);
      if (attempted.length === 1) baseline = measured;
      if (level.failed || measured > 2 * baseline) {
        assert.equal(attempted.length, result.parallel.levels.length, "Unexpected trial after the capacity limit");
        assert(result.parallel.stop_reason.startsWith(`N=${level.n}:`), "Missing measured limit");
        break;
      }
      capacity = level.n;
    }
    if (requested[0] === 1) assert(capacity >= 1, "N=1 did not reach the fixture");
    assert.equal(capacity, result.parallel.max_ok_n);
    if (capacity === attempted.at(-1)) {
      assert.deepEqual(attempted, requested, "Incomplete capacity ramp");
      assert.equal(result.parallel.stop_reason, "all levels passed");
    }
  } else {
    assert.equal(result.parallel, undefined);
  }
  const summary = `${result.environment.runner_label} / ${result.target.runtime_version}: cold ${result.summary.cold.ok}/${result.summary.cold.n}, warm ${result.summary.warm.ok}/${result.summary.warm.n}`
    + (capacity === null ? "" : `, measured concurrency ${capacity}; ${result.parallel.stop_reason}`);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
}
