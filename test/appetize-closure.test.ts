import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { appetizeDriver } from "../src/session/drivers/appetize.js";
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
