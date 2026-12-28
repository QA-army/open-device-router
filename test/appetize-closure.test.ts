import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { appetizeDriver, killOwned } from "../src/session/drivers/appetize.js";
import type { ClosureResult, Locator } from "../src/session/types.js";

const start = Date.parse("2026-01-08T15:00:00Z");
const iso = (time: number) => new Date(time).toISOString();
const live = { targetId: "fixture-target", sessionToken: "synthetic-owner", sessionRequestedTime: iso(start),
  startTime: iso(start + 1000), endTime: null, closeTime: null };
const stopped = { ...live, endTime: iso(start + 2000), closeTime: iso(start + 3000) };
const owned = { build_id: live.targetId, uploaded_by_odr: true, started_at: iso(start) };
const shared = { ...owned, uploaded_by_odr: false };
const exact = { ...shared, provider_session_hash: createHash("sha256").update(live.sessionToken).digest("hex") };
const foreign = { ...stopped, targetId: "other-target", sessionToken: "synthetic-neighbor" };

function page(results: unknown[], nextPage: number | null = null, total = results.length) {
  return { results, nextPage, total };
}

// Drive the same module used by odr sweep on a recovered reservation. Every provider reply is local.
async function verify(t: TestContext, owner: Locator, read: (number: number) => unknown,
  status: ClosureResult["status"]): Promise<number[]> {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start + 5000 });
  const requested: number[] = [];
  t.mock.method(globalThis, "fetch", async (address: string | URL, init: RequestInit = {}) => {
    const url = new URL(address);
    assert.equal(url.origin, "https://api.appetize.io");
    if (init.method === "DELETE") {
      assert.equal(owner.uploaded_by_odr, true);
      assert.equal(url.pathname, `/v1/apps/${live.targetId}`);
      return Response.json({});
    }
    assert.equal(url.pathname, "/v2/sessions");
    assert.equal(url.searchParams.get("targetId"), live.targetId);
    const number = Number(url.searchParams.get("page"));
    requested.push(number);
    return Response.json(read(number));
  });
  let result: ClosureResult | undefined;
  const done = appetizeDriver.sweep(owner, { APPETIZE_API_TOKEN: "synthetic" }).then((r) => { result = r; });
  for (let i = 0; i < 18 && !result; i++) {
    await setImmediate();
    t.mock.timers.tick(5000);
  }
  assert.ok(result, "bounded history verification must settle");
  await done;
  assert.equal(result.status, status);
  assert.ok(!JSON.stringify(result).includes("synthetic"));
  return requested;
}

test("Appetize sweep verifies closure only from complete, owned history", async (t) => {
  await t.test("owned target ignores an unrelated open session and verifies its closed session", async (t) => {
    await verify(t, owned, () => page([stopped, { ...foreign, endTime: null, closeTime: null }]), "verified");
  });
  await t.test("all owned sessions from a retry must have closed", async (t) => {
    const requests = await verify(t, owned, (n) => n < 6
      ? page([{ ...stopped, sessionToken: `synthetic-${n}` }], n + 1, 6) : page([live], null, 6), "unverified");
    assert.ok(requests.includes(6));
  });
  await t.test("follows provider nextPage rather than guessing a page number", async (t) => {
    const requests = await verify(t, owned, (n) => n === 1 ? page([foreign], 7, 2) : page([stopped], null, 2), "verified");
    assert.deepEqual(requests, [1, 7]);
  });
  await t.test("shared build with independently matched session hash", async (t) => {
    await verify(t, exact, () => page([stopped, { ...live, sessionToken: "synthetic-unrelated" }]), "verified");
  });
  await t.test("shared build or missing target without session identity", async (t) => {
    assert.deepEqual(await verify(t, shared, () => page([stopped]), "unverified"), []);
  });
  const rejected: [string, Locator, (n: number) => unknown][] = [
    ["shared build with only a neighbor's session", exact, () => page([{ ...stopped, sessionToken: "synthetic-neighbor" }])],
    ["the witnessed session disappeared from its owned target", { ...owned, provider_session_hash: exact.provider_session_hash },
      () => page([{ ...stopped, sessionToken: "synthetic-neighbor" }])],
    ["only a different target returned", owned, () => page([foreign])],
    ["history has no rows yet", owned, () => page([])],
    ["missing identity", owned, () => page([{ ...stopped, sessionToken: null }])],
    ["same provider identity on multiple pages", owned, (n) => page([stopped], n === 1 ? 2 : null, 2)],
    ["nextPage cycle", owned, () => page([foreign], 1, 2)],
    ["total changes during pagination", owned, (n) => n === 1 ? page([foreign], 2, 2) : page([stopped], null, 3)],
    ["truncated last page", owned, () => page([stopped], null, 2)],
    ["missing terminal marker", owned, () => ({ results: [stopped], total: 1 })],
    ["end without close", owned, () => page([{ ...stopped, closeTime: null }])],
    ["future close", owned, () => page([{ ...stopped, closeTime: iso(start + 240_000) }])],
    ["end after close", owned, () => page([{ ...stopped, endTime: iso(start + 4000) }])],
    ["row predates reservation", owned, () => page([{ ...stopped, sessionRequestedTime: iso(start - 120_000) }])],
  ];
  for (const [name, owner, rows] of rejected) {
    await t.test(name, async (t) => { await verify(t, owner, rows, "unverified"); });
  }
});

test("Appetize closedAtProvider uses exponential backoff (250->500->1000->2000->5000ms) within 60s ceiling", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start + 5000 });
  const callTimes: number[] = [];
  t.mock.method(globalThis, "fetch", async (address: string | URL, init: RequestInit = {}) => {
    const url = new URL(address);
    if (init.method === "DELETE") return Response.json({});
    assert.equal(url.pathname, "/v2/sessions");
    callTimes.push(Date.now() - (start + 5000));
    // Close after 5 unsuccessful polls so we observe the full 250, 500, 1000, 2000, 5000 sequence.
    return Response.json(callTimes.length <= 5 ? page([live]) : page([stopped]));
  });
  let result: ClosureResult | undefined;
  const done = appetizeDriver.sweep(owned, { APPETIZE_API_TOKEN: "synthetic" }).then((r) => { result = r; });
  for (const step of [250, 500, 1000, 2000, 5000]) {
    await setImmediate();
    assert.equal(result, undefined);
    t.mock.timers.tick(step);
  }
  await setImmediate();
  await done;
  assert.equal(result?.status, "verified");
  assert.deepEqual(callTimes, [0, 250, 750, 1750, 3750, 8750]);
});

test("Appetize killOwned polls 50ms for fast SIGTERM exit, SIGKILLs stubborn daemons at 3s, and handles ESRCH", async (t) => {
  await t.test("clean SIGTERM exit returns quickly without waiting 3s", async (t) => {
    const home = mkdtempSync("/tmp/odr-a-test-");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)", "appetize-test-daemon"], {
      env: { ...process.env, APPETIZE_CLI_HOME: home },
      stdio: "ignore",
    });
    t.after(() => {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      rmSync(home, { recursive: true, force: true });
    });
    await new Promise((r) => setTimeout(r, 40));
    const t0 = performance.now();
    const left = await killOwned(home);
    const elapsed = performance.now() - t0;
    assert.equal(left, 0);
    assert.equal(child.signalCode, "SIGTERM");
    assert.ok(elapsed < 1500, `expected fast SIGTERM cleanup, got ${elapsed.toFixed(1)}ms`);
  });

  await t.test("stubborn SIGTERM-ignoring daemon is SIGKILLed after the 3s grace ceiling", async (t) => {
    const home = mkdtempSync("/tmp/odr-a-test-");
    const child = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);", "appetize-stubborn-daemon"],
      { env: { ...process.env, APPETIZE_CLI_HOME: home }, stdio: "ignore" },
    );
    t.after(() => {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      rmSync(home, { recursive: true, force: true });
    });
    await new Promise((r) => setTimeout(r, 40));
    const t0 = performance.now();
    const left = await killOwned(home);
    const elapsed = performance.now() - t0;
    assert.equal(left, 0);
    assert.equal(child.signalCode, "SIGKILL");
    assert.ok(elapsed >= 2900, `expected ~3000ms grace before SIGKILL, got ${elapsed.toFixed(1)}ms`);
  });

  await t.test("already-dead ESRCH PID exits immediately without waiting", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const deadPid = child.pid!;
    let calls = 0;
    const t0 = performance.now();
    const left = await killOwned("/tmp/odr-a-esrch", async () => (calls++ === 0 ? [deadPid] : []));
    const elapsed = performance.now() - t0;
    assert.equal(left, 0);
    assert.ok(elapsed < 200, `expected immediate ESRCH return, got ${elapsed.toFixed(1)}ms`);
  });
});
