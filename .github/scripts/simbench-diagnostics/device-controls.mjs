import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isAppFrame, isFixtureFirstFrame } from "../../../src/bench/frames.ts";
import { ios, pickIosTarget, simbenchDevicePrefix } from "../../../src/bench/ios.ts";
import { FIXTURE_ID, pollIosFrame } from "../../../src/bench/simbench.ts";
import { BOOT_FRAME_TIMEOUT_MS, sh, SHOT_BOOT_TIMEOUT_MS } from "../../../src/bench/util.ts";
import { frameProblem } from "../../../src/session/png.ts";

const here = dirname(fileURLToPath(import.meta.url));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const build = (script, out) => execFileSync("bash", [script, out], { encoding: "utf8", timeout: 600_000 }).trim().split("\n").at(-1);

async function stalledRead(udid, directory) {
  const oldPath = process.env.PATH;
  const child = { ODR_CONTROL_DEVICE: udid, ODR_CONTROL_DIR: directory,
    ODR_CONTROL_XCRUN: execFileSync("which", ["xcrun"], { encoding: "utf8" }).trim() };
  const before = Object.fromEntries(Object.keys(child).map(key => [key, process.env[key]]));
  copyFileSync(join(here, "stall-first-read"), join(directory, "xcrun"));
  Object.assign(process.env, child, { PATH: directory + delimiter + oldPath });
  try {
    const first = await pollIosFrame(udid, isFixtureFirstFrame);
    const pid = Number(readFileSync(join(directory, "first", "pid"), "utf8").trim());
    assert(Number.isSafeInteger(pid) && pid > 1);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "Stalled transport still exists");
    return hash(first.png);
  } finally {
    process.env.PATH = oldPath;
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

/** Execute on the measured VM and runtime after all measured samples. No control changes a sample. */
export async function deviceControls(result, directory) {
  const target = await pickIosTarget({ runtime: result.target.runtime, deviceType: result.target.device_type });
  assert.equal(target.runtime.buildversion, result.target.runtime_build);
  const scratch = mkdtempSync(join(tmpdir(), "odr-frame-controls-"));
  const owner = process.env.ODR_SIMBENCH_OWNER;
  assert(owner);
  let device;
  try {
    const original = resolve(here, "../../../bench/fixtures/ios");
    const fixture = build(join(original, "build.sh"), join(scratch, "fixture"));
    for (const file of ["build.sh", "Info.plist"]) copyFileSync(join(original, file), join(scratch, file));
    copyFileSync(join(here, "blank-control.swift"), join(scratch, "OdrFixture.swift"));
    const blank = build(join(scratch, "build.sh"), join(scratch, "blank"));
    device = await ios.create(simbenchDevicePrefix(owner) + "control", target);
    await ios.bootWait(device, SHOT_BOOT_TIMEOUT_MS);
    const home = await pollIosFrame(device, png => frameProblem(png) === undefined, BOOT_FRAME_TIMEOUT_MS);
    await ios.install(device, fixture);
    await ios.launch(device, FIXTURE_ID);
    const cold = await pollIosFrame(device, png => isFixtureFirstFrame(png) && isAppFrame(png, home.png));
    await sh("xcrun", ["simctl", "terminate", device, FIXTURE_ID]);
    await sh("xcrun", ["simctl", "uninstall", device, FIXTURE_ID]);
    await ios.install(device, fixture);
    await ios.launch(device, FIXTURE_ID);
    const warmSha256 = await stalledRead(device, scratch);
    await sh("xcrun", ["simctl", "terminate", device, FIXTURE_ID]);
    await sh("xcrun", ["simctl", "uninstall", device, FIXTURE_ID]);
    await ios.install(device, blank);
    await ios.launch(device, FIXTURE_ID);
    const isBlack = png => frameProblem(png)?.startsWith("flat colour 0,0,0 at") === true;
    const black = await pollIosFrame(device, isBlack);
    let blackFrames = 0;
    await assert.rejects(pollIosFrame(device, png => {
      if (isBlack(png)) blackFrames++;
      return isFixtureFirstFrame(png) || isAppFrame(png, home.png);
    }), /frame did not appear within 60 s/);
    assert(blackFrames > 0, "Blank control produced no actual black frames during the deadline");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "functional-controls.json"), JSON.stringify({ head: result.harness.commit,
      runner: result.environment.runner_label, runtime: result.target.runtime, build: result.target.runtime_build,
      device: result.target.device_type, coldFrameSha256: hash(cold.png), warmFallbackFrameSha256: warmSha256,
      stalledProcessClosed: true, blankFrameSha256: hash(black.png), blankFrames: blackFrames, blankFrameRefused: true }) + "\n");
  } finally {
    if (device) await ios.teardown(device);
    rmSync(scratch, { recursive: true, force: true });
  }
}
