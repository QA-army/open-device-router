import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isAppFrame, isFixtureFirstFrame, redShare } from "../../../../dist/bench/frames.js";
import { ios, IosBootTimeout, pickIosTarget } from "../../../../dist/bench/ios.js";
import { FIXTURE_ID, pollIosFrame } from "../../../../dist/bench/simbench.js";
import { BOOT_FRAME_TIMEOUT_MS } from "../../../../dist/bench/util.js";
import { decodePng, frameProblem } from "../../../../dist/session/png.js";

const command = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const [runtime, model, destination] = process.argv.slice(2);
assert(runtime && model && destination, "Supply a runtime, device type and new report directory");
const output = resolve(destination);
await mkdir(output, { mode: 0o700 });
const scratch = await mkdtemp(join(tmpdir(), "odr-frame-transport-"));
const deviceSet = join(scratch, "set");
const tools = join(scratch, "bin");
const state = join(scratch, "agent");
const diagnostics = join(scratch, "observer");
const captureMap = join(scratch, "capture-map");
const owner = randomUUID();
for (const directory of [deviceSet, tools, state, diagnostics, captureMap]) await mkdir(directory, { mode: 0o700 });
await writeFile(join(tools, "xcrun"), `#!/bin/sh
if [ "$1" = simctl ] && [ "$2" != --set ]; then
  shift
  set -- simctl --set "$AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET" "$@"
fi
exec "$ODR_TRANSPORT_XCRUN" "$@"
`, { mode: 0o700 });
Object.assign(process.env, {
  PATH: tools + ":" + process.env.PATH,
  ODR_TRANSPORT_XCRUN: resolve(here, "../xcrun"),
  ODR_SIMBENCH_OWNER: owner,
  ODR_SIMBENCH_DIAGNOSTICS: diagnostics,
  ODR_SIMBENCH_CAPTURE_MAP: captureMap,
  AGENT_DEVICE_STATE_DIR: state,
  AGENT_DEVICE_HOME: state,
  AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET: deviceSet,
  AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH: join(scratch, "runner"),
  AGENT_DEVICE_IOS_RUNNER_LEASE_DIR: join(scratch, "leases"),
});
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const elapsed = start => Math.round(performance.now() - start);
const run = async (exe, args, timeout = 180_000) => (await command(exe, args, { timeout, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
const git = (...args) => run("git", args);
const probe = {
  head: await git("rev-parse", "HEAD"), product: await git("log", "-1", "--format=%H", "--", "src/bench"),
  run: process.env.GITHUB_RUN_ID ?? null, image: process.env.ImageVersion ?? null,
  xcode: await run("xcodebuild", ["-version"]), arch: process.arch, hostBuild: await run("sw_vers", ["-buildVersion"]),
  agentDevice: "0.21.42", phases: {}, closure: {},
};
const save = () => writeFile(join(output, "transport.json"), JSON.stringify(probe, null, 2) + "\n");
const inventory = async () => Object.values(JSON.parse(await run("xcrun", ["simctl", "list", "devices", "-j"])).devices).flat();
const executable = join(here, "node_modules", ".bin", "agent-device");
const agent = async (args, timeout) => JSON.parse(await run(executable, [...args, "--state-dir", state, "--json"], timeout)).data;
const pidIdentity = async pid => hash(await run("/bin/ps", ["-p", String(pid), "-o", "lstart=,comm="]));
const name = "odr-simbench-" + owner + "-cold-0";
let device, session, home;
const pixels = (png, baseline) => {
  const { width, height } = decodePng(png);
  return { width, height, sha256: hash(png), problem: frameProblem(png) ?? null, fixture: isFixtureFirstFrame(png),
    appAgainstBaseline: isAppFrame(png, baseline), fixtureRedShare: redShare(png) };
};
const black = png => frameProblem(png)?.startsWith("flat colour 0,0,0 at") === true;
async function buildFixtures() {
  const original = resolve("bench/fixtures/ios");
  const blank = join(scratch, "blank-source");
  await mkdir(blank);
  for (const file of ["Info.plist", "build.sh"]) await copyFile(join(original, file), join(blank, file));
  await copyFile(resolve(here, "../blank-control.swift"), join(blank, "OdrFixture.swift"));
  const build = async (source, directory) =>
    (await run("bash", [join(source, "build.sh"), join(scratch, directory)], 360_000)).split("\n").at(-1);
  return { fixture: await build(original, "fixture"), blank: await build(blank, "blank") };
}

async function inspect(stateName, app) {
  const row = probe.phases[stateName] = {};
  probe.stage = stateName + "-installation";
  await ios.install(device, app);
  const launch = await ios.launch(device, FIXTURE_ID);
  const pid = Number(launch.match(/: (\d+)$/)?.[1]);
  assert(Number.isSafeInteger(pid) && pid > 1, "App launch did not return a PID");
  const originalPid = await pidIdentity(pid);
  const accept = stateName === "fixture" ? isFixtureFirstFrame : black;
  probe.stage = stateName + "-direct";
  const start = performance.now();
  let direct;
  try {
    const frame = await pollIosFrame(device, accept);
    direct = frame.png;
    row.direct = { observedMs: Math.round(frame.at - start), returnedMs: elapsed(start), pixels: pixels(direct, home) };
    await writeFile(join(output, stateName + "-direct.png"), direct);
  } catch {
    row.direct = { returnedMs: elapsed(start), observedMs: null, pixels: null };
  }
  // The direct observation is final. Nothing collected below can replace its missing pixels or its time.
  await save();
  if (stateName === "fixture") {
    await run("node", [resolve(here, "../frames.mjs")]);
    probe.directCaptureObservations = JSON.parse(await readFile(join(diagnostics, "captures.json"), "utf8"));
  }
  probe.stage = stateName + "-attach";
  assert.deepEqual((await inventory()).filter(d => d.state === "Booted").map(d => d.udid), [device]);
  assert.equal(await pidIdentity(pid), originalPid);
  session = "odr-frame-" + randomUUID();
  const attachStart = performance.now();
  const attach = await agent(["open", FIXTURE_ID, "--platform", "ios", "--udid", device, "--session", session], 245_000);
  row.attachMs = elapsed(attachStart);
  assert.equal(attach.device, name);
  assert.equal(attach.device_udid, device);
  assert.equal(attach.appBundleId, FIXTURE_ID);
  assert.equal(await pidIdentity(pid), originalPid, "Foreground attachment changed the original app process");
  const path = join(scratch, stateName + "-runner.png");
  probe.stage = stateName + "-xcui";
  const captureStart = performance.now();
  await agent(["screenshot", path, "--capture-backend", "runner", "--platform", "ios", "--udid", device, "--session", session], 150_000);
  const deliveredMs = elapsed(captureStart);
  const png = await readFile(path);
  assert.equal(await pidIdentity(pid), originalPid, "Runner changed the original app process");
  row.originalAppProcessPreserved = true;
  row.runner = { deliveredMs, msSinceDirectWindowBegan: elapsed(start), withinSeparate60s: deliveredMs <= 60_000, pixels: pixels(png, home) };
  if (direct) row.runner.sameSceneReportedDifferent = isAppFrame(png, direct);
  if (accept(png)) await writeFile(join(output, stateName + "-runner.png"), png);
  await save();
  await agent(["close", "--session", session], 120_000);
  session = undefined;
  row.agentClosed = true;
}
try {
  assert.equal((await inventory()).length, 0);
  probe.stage = "runtime";
  const target = await pickIosTarget({ runtime, deviceType: model });
  probe.target = target;
  const apps = await buildFixtures();
  probe.stage = "boot";
  device = await ios.create(name, target);
  let start = performance.now();
  await ios.bootWait(device);
  probe.bootMs = elapsed(start);
  start = performance.now();
  probe.stage = "home";
  home = (await pollIosFrame(device, png => frameProblem(png) === undefined, BOOT_FRAME_TIMEOUT_MS)).png;
  probe.home = { returnedMs: elapsed(start), pixels: pixels(home, home) };
  await inspect("fixture", apps.fixture);
  await ios.uninstall(device, FIXTURE_ID);
  await inspect("blank", apps.blank);
  probe.stage = "complete";
} catch (error) {
  if (error instanceof IosBootTimeout) probe.bootTimeout = { limitMs: error.limitMs, elapsedMs: error.elapsedMs };
  probe.error = error instanceof assert.AssertionError ? "ownership, process or app identity check failed" :
    error?.killed ? "child command deadline" : error instanceof IosBootTimeout ? "simulator boot deadline" : "phase did not complete";
  process.exitCode = 1;
} finally {
  try {
    if (session) await agent(["close", "--session", session], 100_000);
  } catch { probe.closure.sessionCloseError = true; }
  try {
    if (await stat(join(state, "daemon.json")).catch(() => undefined)) {
      const stopped = await agent(["daemon", "stop", "--clean"], 100_000);
      probe.closure.daemonStopped = stopped.stopped === true;
      probe.closure.orphanClaims = stopped.claimsOrphaned?.length ?? null;
    }
  } catch { probe.closure.daemonStopped = false; }
  try {
    if (device) probe.closure.teardownVerified = await ios.teardown(device);
    probe.closure.remainingDevices = (await inventory()).length;
  } catch { probe.closure.remainingDevices = null; }
  try {
    await run("python3", [resolve(here, "../boot.py"), "--finish"], 45_000);
    probe.closure.observers = JSON.parse(await readFile(join(diagnostics, "observers.json"), "utf8"));
    const last = await readFile(join(diagnostics, "cold-0-last.json"), "utf8").catch(() => undefined);
    if (last) probe.lastBootStatus = JSON.parse(last);
  } catch { probe.closure.observers = null; }
  await save();
  if (probe.closure.remainingDevices === 0) await rm(scratch, { recursive: true, force: true });
}
const { fixture, blank } = probe.phases;
if (!fixture?.direct?.pixels?.fixture || !fixture?.runner?.pixels?.fixture || !fixture?.runner?.withinSeparate60s ||
  !blank?.direct?.pixels?.problem?.startsWith("flat colour 0,0,0") || !blank?.runner?.pixels?.problem?.startsWith("flat colour 0,0,0") ||
  blank.runner.pixels.appAgainstBaseline || !fixture.agentClosed || !blank.agentClosed || !probe.closure.daemonStopped ||
  probe.closure.orphanClaims !== 0 || probe.closure.observers?.pending_after_trial !== 0 || !probe.closure.teardownVerified || probe.closure.remainingDevices !== 0) process.exitCode = 1;
console.log(JSON.stringify({ source: probe.head, outcome: process.exitCode || 0, closure: probe.closure }));
