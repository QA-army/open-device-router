import assert from "node:assert/strict";
import { hasUnverifiedTeardown } from "../../bench/schema/diagnostics.mjs";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
    && /^(?:control|warm|cold-\d+|p\d+-\d+)$/.test(device.name.slice(prefix.length));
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
  const collect = process.argv[2] === "--collect";
  const [directory, runtime, ...args] = process.argv.slice(collect ? 3 : 2);
  if (collect) {
    assert(!existsSync(directory) || readdirSync(directory).length === 0, "Expected a fresh measurement directory");
    const { cmdBench } = await import("../../src/cli/bench-command.ts");
    // A thrown error or crash never reaches the collection check. The standalone CLI retains its exit.
    await cmdBench(args);
  }
  const files = readdirSync(directory).filter(name => name.endsWith(".json"));
  assert.equal(files.length, 1, "A completed trial must produce exactly one result");
  const result = JSON.parse(readFileSync(join(directory, files[0]), "utf8"));
  assert.deepEqual(validateSimbench(result), []);
  assert.equal(result.target.runtime, runtime);
  assert.equal(result.environment.runner_label, process.env.ODR_BENCH_RUNNER_LABEL);
  assert.equal(result.harness.commit, process.env.ODR_HARNESS_COMMIT);
  assert.equal(result.harness.run_url, `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`);
  assert.equal(result.tier, "ci-verified");
  const requested = process.env.PARALLEL ? [...new Set(process.env.PARALLEL.split(",").map(Number))].sort((a, b) => a - b) : [];
  assert(!hasUnverifiedTeardown(result), "Trial could not verify removal of an owned simulator");
  const missingMode = ["cold", "warm"].some(mode => result.summary[mode].n > 0 && result.summary[mode].ok === 0);
  const missingSingle = requested[0] === 1 && result.parallel?.levels[0]?.ok === 0;
  const needsHostedProof = collect && process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_EVENT_NAME === "pull_request"
    && (missingMode || missingSingle);
  if (collect) assert.equal(process.exitCode ?? 0, missingMode ? 1 : 0, "Unexpected benchmark exit");
  for (const mode of ["cold", "warm"]) {
    const expected = Number(process.env[mode.toUpperCase()]);
    assert.equal(result.summary[mode].n, expected, `${mode} samples incomplete`);
    assert.deepEqual(result.samples.filter(s => s.kind === mode).map(s => s.index), Array.from({ length: expected }, (_, i) => i));
    if (expected > 0 && !needsHostedProof) assert(result.summary[mode].ok > 0, `No ${mode} fixture frames observed`);
  }

  let capacity = null;
  if (requested.length) {
    let baseline;
    const attempted = [];
    for (const level of result.parallel.levels) {
      assert.equal(level.n, requested[attempted.length], "A requested level was skipped or repeated");
      assert(level.devices.every((device, i) => device.kind === "cold" && device.index === i), "Invalid parallel device index");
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
    if (requested[0] === 1 && !needsHostedProof) assert(capacity >= 1, "N=1 did not reach the fixture");
    assert.equal(capacity, result.parallel.max_ok_n);
    if (capacity === attempted.at(-1)) {
      assert.deepEqual(attempted, requested, "Incomplete capacity ramp");
      assert.equal(result.parallel.stop_reason, "all levels passed");
    }
  } else {
    assert.equal(result.parallel, undefined);
  }
  let collection = "";
  if (needsHostedProof) {
    const diagnostics = process.env.ODR_SIMBENCH_DIAGNOSTICS;
    assert(diagnostics && process.env.ODR_SIMBENCH_OWNER);
    assert.equal(inventory().filter(d => d.name.startsWith("odr-simbench-")).length, 0, "Measured job leaked a device");
    const { verifyHostedTimeouts } = await import("./simbench-diagnostics/hosted-timeouts.mjs");
    const timeouts = verifyHostedTimeouts(result, diagnostics);
    const { deviceControls } = await import("./simbench-diagnostics/device-controls.mjs");
    await deviceControls(result, diagnostics);
    assert.equal(inventory().filter(d => d.name.startsWith("odr-simbench-")).length, 0, "Functional controls leaked a device");
    writeFileSync(join(diagnostics, "hosted-timeouts.json"), JSON.stringify({
      head: result.harness.commit, run: result.harness.run_url, runtime, original_cli_exit: process.exitCode ?? 0, timeouts
    }) + "\n");
    collection = " · verified hosted boot timeout(s): " + timeouts.length + " · independent device controls passed";
    process.exitCode = 0;
  }
  const summary = `${result.environment.runner_label} / ${result.target.runtime_version}: cold ${result.summary.cold.ok}/${result.summary.cold.n}, warm ${result.summary.warm.ok}/${result.summary.warm.n}`
    + (capacity === null ? "" : `, measured concurrency ${capacity}; ${result.parallel.stop_reason}`) + collection;
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
}
