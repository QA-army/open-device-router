// Bugs where a broken harness or a leftover device looked like a benchmark result.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { parse } from "yaml";
import { matchProfile } from "../../src/core/router.js";
import { loadRegistry } from "../../src/registry/load.js";
import { shutdownClean } from "../../src/session/drivers/agent-device.js";

const github = loadRegistry().providers.find((provider) => provider.id === "github-actions")!;

test("913b304: an agent-device shutdown is clean exactly when nothing is still running or in flight", () => {
  const ids = fc.array(fc.string({ minLength: 1 }), { maxLength: 3 });
  const none = fc.constant([] as string[]);
  const leftovers = fc.record({ pending: fc.oneof(none, ids), unknown: fc.oneof(none, ids), handedOff: fc.oneof(none, ids), plugins: fc.oneof(none, ids), abandoned: fc.oneof(fc.constant(0), fc.nat(3)) });
  const finished = fc.record({ completed: ids, stopped: ids, disposed: ids, drained: fc.nat(5) });
  fc.assert(fc.property(leftovers, finished, fc.constantFrom("closed", "closed", "pending", "failed", undefined), (left, done, platformOwners) => {
    const report = {
      platformOwners,
      providerReleases: { completed: done.completed, pending: left.pending, unknown: left.unknown },
      runners: { stopped: done.stopped, handedOff: left.handedOff },
      requests: { drained: done.drained, abandoned: left.abandoned },
      sessions: { closed: 1, failed: 0 },
      plugins: { disposed: done.disposed, failed: [], pending: left.plugins },
    };
    const remaining = left.pending.length + left.unknown.length + left.handedOff.length + left.plugins.length + left.abandoned;
    assert.equal(shutdownClean(report), platformOwners === "closed" && remaining === 0);
  }));
});

test("913b304: a session result is publishable only if at least one sample reached a device", () => {
  // A copy of the bench folder holding one result at a time; the real summarizer judges it.
  const root = mkdtempSync(join(tmpdir(), "odr-summarize-"));
  cpSync("bench/summarize.mjs", join(root, "bench/summarize.mjs"), { recursive: true });
  cpSync("bench/schema", join(root, "bench/schema"), { recursive: true });
  symlinkSync(resolve("registry"), join(root, "registry"), "junction");
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "junction");
  const published = readdirSync("bench/results", { recursive: true }).map(String)
    .filter((file) => file.endsWith(".json"))
    .map((file) => JSON.parse(readFileSync(join("bench/results", file), "utf8")) as { schema: string; provider: string; platform: string; samples: { device?: unknown }[] })
    .filter((result) => result.schema === "odr.bench.session/v1");
  assert.ok(published.length > 0);
  fc.assert(fc.property(fc.constantFrom(...published), fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }), fc.boolean(), (result, reached, nothingStarted) => {
    const samples = result.samples.map((sample, index) => (reached[index % 10] && !nothingStarted ? sample : { ...sample, device: null }));
    const file = join(root, "bench/results", result.provider, "session", result.platform, "result.json");
    for (const platform of ["android", "ios"]) {
      const other = join(root, "bench/results", result.provider, "session", platform, "result.json");
      mkdirSync(dirname(other), { recursive: true });
      // The other platform always holds a good result, so only this one is judged.
      writeFileSync(other, JSON.stringify(published.find((item) => item.platform === platform && item.samples.some((sample) => sample.device))));
    }
    writeFileSync(file, JSON.stringify({ ...result, samples }));
    const { status, stderr } = spawnSync(process.execPath, [join(root, "bench/summarize.mjs")], { encoding: "utf8" });
    const refused = samples.every((sample) => !sample.device);
    assert.equal(status, refused ? 1 : 0, stderr);
    assert.equal(/no sample reached a device/.test(stderr), refused);
  }), { numRuns: 5, examples: [[published[0]!, Array(10).fill(true), true], [published[0]!, Array(10).fill(true), false]] });
});

test("5b5478d: a run where no sample started is set aside and fails the job; any started sample publishes", async () => {
  // @ts-expect-error The bench runners are plain JavaScript.
  const { finish } = await import("../../bench/runners/lib.mjs") as { finish(outDir: string, result: unknown): void };
  const root = mkdtempSync(join(tmpdir(), "odr-finish-"));
  const before = process.exitCode;
  const quiet = { log: console.log, error: console.error };
  let run = 0;
  try {
    console.log = console.error = () => {};
    fc.assert(fc.property(fc.constantFrom("ios-simulator", "android-emulator"), fc.array(fc.record({ ok: fc.boolean() }), { maxLength: 8 }), (target, samples) => {
      process.exitCode = undefined;
      const home = join(root, String(run += 1));
      finish(join(home, "out"), { provider: "local", target, started_at: "2026-11-22T22:18:23.000Z", samples });
      const started = samples.some((sample) => sample.ok);
      assert.deepEqual([existsSync(join(home, "out")), existsSync(join(home, "rejected")), process.exitCode], started ? [true, false, undefined] : [false, true, 1]);
    }));
  } finally {
    Object.assign(console, quiet);
    process.exitCode = before;
  }
});

test("a7aafbf, 5b5478d: every Android device the GitHub profile asks for is one the session workflow creates and lists", () => {
  const workflow = parse(readFileSync(".github/workflows/bench-sessions.yml", "utf8")) as { jobs: Record<string, { steps: { run?: string }[] }> };
  const scripts = Object.values(workflow.jobs).flatMap((job) => job.steps.map((step) => step.run ?? ""));
  const named = (pattern: RegExp) => new Set(scripts.flatMap((script) => [...script.matchAll(pattern)].map((match) => match[1])));
  const created = named(/create avd [^\n]*-n (\S+)/g);
  const checked = named(/-list-avds \| grep -qx (\S+)/g);
  const android = github.profiles!.filter((profile) => profile.platform === "android");
  assert.ok(android.length > 0);
  fc.assert(fc.property(fc.constantFrom(...android), fc.boolean(), fc.boolean(), (profile, byModel, byOs) => {
    // The same lookup the benchmark's request goes through, however precisely it names the device.
    const found = matchProfile(github, { platform: "android", kind: profile.kind, minutes: 5, ...(byModel ? { model: profile.model } : {}), ...(byOs ? { os: profile.os } : {}) }, `android-${profile.kind}` as never);
    const device = found?.provider_device ?? found?.model;
    assert.ok(created.has(device), `the workflow never creates ${device}`);
    assert.ok(checked.has(device), `the workflow never checks that the emulator lists ${device}`);
  }));
});
