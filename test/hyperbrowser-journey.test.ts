import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allocate, createHyperbrowserDriver, RouteRefusedError, type HyperbrowserAttempt } from "../src/sdk/index.js";
import { emptyState, saveState, loadState } from "../src/core/ledger.js";
import { makePng } from "./fixtures/fake-driver.js";

const id = "12345678-1234-4321-abcd-123456789abc";
const request = { provider: "hyperbrowser", platform: "web", minutes: 1, spend: { mode: "budget", max_usd: 0.01 } } as const;

test("host-bound browser journey checks budget, attempt identity, real frame and provider closure", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "odr-hyperbrowser-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let reservation: string | undefined;
  let stopped = false;
  let creates = 0;
  const stopIds: string[] = [];
  const attempt: HyperbrowserAttempt = {
    tenant: "fixture-workspace", runId: "fixture-run",
    async acquire(key, minutes) { assert.equal(minutes, 1); reservation = key; creates++; },
    async lookup(key) { return key === reservation ? { tenant: this.tenant, runId: this.runId, reservation: key, sessionId: id } : undefined; },
    async screenshot() { return { png: makePng(64, 64), width: 64, height: 64, input: { width: 64, height: 64 } }; },
    handle() { return { opaque: "in-process-only" }; },
  };
  const provider = {
    async stop(key: string) { stopIds.push(key); stopped = true; },
    async get(key: string) { assert.equal(key, id); return { id, status: stopped ? "closed" : "active" }; },
  };
  const driver = createHyperbrowserDriver(attempt, provider);
  const opts = { home, drivers: { hyperbrowser: driver }, tenant: attempt.tenant, runId: attempt.runId, handleSignals: false };
  const state = emptyState();
  state.connections.hyperbrowser = { connected_at: new Date().toISOString(), plan: "startup" };
  saveState(state, home);
  await assert.rejects(allocate(request, opts), RouteRefusedError);
  state.connections.hyperbrowser.max_usd_month = 0.01;
  saveState(state, home);
  await assert.rejects(allocate(request, { ...opts, drivers: {} }), RouteRefusedError);
  await assert.rejects(allocate({ ...request, spend: { mode: "free-only" } }, opts), RouteRefusedError);
  await assert.rejects(allocate({ ...request, spend: { mode: "budget", max_usd: 0 } }, opts), RouteRefusedError);
  await assert.rejects(allocate(request, { ...opts, tenant: "different" }), /does not match/);
  assert.equal(creates, 0);

  assert.equal(loadState(home).usage.at(-1)?.usd, 0);
  const session = await allocate(request, opts);
  assert.equal(creates, 1);
  assert.equal((await session.screenshot()).width, 64);
  assert.deepEqual(session.handle(), { opaque: "in-process-only" });
  await assert.rejects(allocate(request, opts), RouteRefusedError);
  const locator = loadState(home).reservations.find(r => r.id === session.id)!.locator!;
  assert.equal((await driver.sweep({ ...locator, tenant: "different" }, {})).status, "unverified");
  assert.equal((await driver.sweep({ ...locator, session_id: "different" }, {})).status, "unverified");
  assert.deepEqual(stopIds, []);
  const receipt = await session.release("cancelled");
  assert.deepEqual(stopIds, [id]);
  assert.equal(receipt.closure.status, "verified");
  assert.equal(receipt.route?.usd_reserved, 0.01);
  assert.equal(receipt.usage?.usd_estimate, 0.01);
  assert.deepEqual(session.handle(), {});
  assert.ok(!JSON.stringify(receipt).includes("in-process-only"));
  assert.equal((await driver.sweep(locator, {})).status, "verified");

  const unavailable = createHyperbrowserDriver(attempt, {
    stop: provider.stop,
    async get() { throw new Error("private-upstream-body"); },
  });
  assert.deepEqual(await unavailable.sweep(locator, {}), {
    status: "unverified", method: "provider_api", detail: "Provider closure unconfirmed.",
  });
});

test("an ambiguous create retains its reservation for recovery and omits upstream bodies from the receipt", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "odr-hyperbrowser-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = emptyState();
  state.connections.hyperbrowser = { connected_at: new Date().toISOString(), plan: "startup", max_usd_month: 0.01 };
  saveState(state, home);
  let creates = 0;
  const unavailable = async (): Promise<never> => { throw new Error("private-upstream-body"); };
  const driver = createHyperbrowserDriver({
    tenant: "fixture-workspace", runId: "fixture-run", async acquire() { creates++; await unavailable(); },
    async lookup() { return undefined; }, screenshot: unavailable, handle() { return {}; },
  }, { get: unavailable, stop: unavailable });
  const opts = { home, drivers: { hyperbrowser: driver }, tenant: "fixture-workspace", runId: "fixture-run", handleSignals: false };
  await assert.rejects(allocate(request, opts), /allocation or binding unconfirmed/);
  const pending = loadState(home).reservations[0]!;
  assert.equal(pending.status, "closure_unverified");
  assert.ok(pending.locator);
  assert.equal((await driver.sweep(pending.locator, {})).status, "unverified");
  await assert.rejects(allocate(request, opts), RouteRefusedError);
  assert.equal(creates, 1);
});
