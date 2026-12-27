// Bugs where a hosted browser was billed wrongly, probed needlessly or left open.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { emptyState, saveState } from "../../src/core/ledger.js";
import { route } from "../../src/core/router.js";
import { loadRegistry } from "../../src/registry/load.js";
import { createCloudBrowserDriver, kernelCloud, odrBrowserProvider, odrMultiCloudBrowserProvider, type BrowserCloud } from "../../src/sdk/index.js";
import type { AllocateContext } from "../../src/session/types.js";

const now = new Date("2026-12-10T00:00:00Z");
const { providers } = loadRegistry();
const reservation = fc.stringMatching(/^[0-9a-f]{16}$/).map((hex) => `r_${hex}`);

/** An in-memory vendor. `opened` lets a test hold a create back until it chooses to finish it. */
function memoryCloud(provider: BrowserCloud["provider"], opened: () => Promise<void> = async () => {}) {
  const sessions = new Map<string, boolean>();
  const cloud: BrowserCloud = {
    provider,
    async create() {
      const id = `session_${sessions.size + 1}`;
      await opened();
      sessions.set(id, true);
      return { id, cdpEndpoint: `wss://browser.example/${id}` };
    },
    async state(id) { return sessions.has(id) ? (sessions.get(id) ? "active" : "closed") : "unknown"; },
    async stop(id) { sessions.set(id, false); },
    async openFor() { return [...sessions].filter(([, open]) => open).map(([id]) => id); },
  };
  return { cloud, open: () => [...sessions.values()].filter(Boolean).length };
}

test("d42dac0: a hosted browser is never screenshotted to prove it is alive, however long it is held", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const home = mkdtempSync(join(tmpdir(), "odr-property-")); // One folder; every case starts by resetting its ledger.
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("hyperbrowser", "kernel", "browserbase", "steel"), fc.boolean(), fc.integer({ min: 0, max: 4 }), fc.boolean(),
    async (kind, pooled, heartbeats, throws) => {
      const paid = kind === "hyperbrowser" || kind === "kernel";
      const state = emptyState();
      state.connections[kind] = { connected_at: now.toISOString(), ...(paid ? { max_usd_month: 1 } : {}), ...(kind === "hyperbrowser" ? { plan: "startup" } : {}) };
      saveState(state, home);
      let captures = 0;
      const receipts: { closure: { status: string }; health: Record<string, unknown> }[] = [];
      const { cloud, open } = memoryCloud(kind);
      const base = {
        home, tenant: "ws-property", minutes: 5, spend: paid ? { mode: "budget" as const, max_usd: 0.5 } : { mode: "free-only" as const },
        capture: async () => { captures += 1; if (throws) throw new Error("CDP connection closed."); return Buffer.alloc(0); },
        onReceipt: (receipt: unknown) => receipts.push(receipt as (typeof receipts)[number]),
      };
      const provider = pooled
        ? odrMultiCloudBrowserProvider({ ...base, pools: [{ id: "one", cloud, home, maxConcurrent: 1, priority: 1 }] })
        : odrBrowserProvider({ ...base, cloud });
      const request = { runId: "run-property", targetName: "web", signal: new AbortController().signal, log: () => {} };
      const lease = await provider.acquire(request);
      for (let i = 0; i < heartbeats; i += 1) { t.mock.timers.tick(20_000); await settle(); }
      await provider.release(lease, request);
      assert.equal(captures, 0);
      assert.equal(open(), 0);
      const { closure, health } = receipts[0]!;
      assert.equal(closure.status, "verified");
      assert.deepEqual([health.heartbeat_failures, health.screenshots_ok, health.screenshots_failed, health.dropped], [0, 0, 0, false]);
      assert.ok(Number(health.heartbeats) >= heartbeats);
    },
  ), { numRuns: 25 });
});

/** Every plan in the registry that bills a known rate per minute once its allowance runs out. */
const billed = providers.flatMap((provider) => provider.allowances
  .filter((allowance) => allowance.overage === "bills" && allowance.overage_usd_per_minute !== undefined && provider.control)
  .flatMap((allowance) => (allowance.surfaces ?? provider.surfaces).map((surface) => ({ provider, plan: allowance.plan, surface, rate: allowance.overage_usd_per_minute! }))));

test("58d2e3b: a paid session reserves its real price in dollars, and is refused when that is over budget", () => {
  let priced = 0;
  fc.assert(fc.property(fc.constantFrom(...billed), fc.integer({ min: 1, max: 720 }), fc.integer({ min: 1, max: 3000 }), ({ provider, plan, surface, rate }, minutes, cents) => {
    const state = emptyState();
    state.connections[provider.id] = { connected_at: now.toISOString(), max_usd_month: 1000, ...(plan ? { plan } : {}) };
    const budget = cents / 100;
    const decision = route({ surface, provider: provider.id, minutes, spend: { mode: "budget", max_usd: budget } }, providers, state, now, ["hyperbrowser", "kernel"]);
    const price = minutes * rate;
    const candidate = decision.chosen ?? decision.considered.find((item) => item.skip === "over_budget");
    if (!candidate) return; // Refused for a reason that is not about money.
    if (provider.id === "kernel") priced += 1;
    assert.ok(Math.abs(candidate.usd - price) <= 0.01 + 1e-9, `${provider.id}: ${minutes} min cost $${price}, reserved $${candidate.usd}`);
    if (decision.chosen) assert.ok(price <= budget + 0.005 + 1e-9);
    else assert.ok(price + 0.01 > budget - 1e-9);
  }), { numRuns: 500, examples: billed.map((plan) => [plan, 30, 3000] as [(typeof billed)[number], number, number]) });
  assert.ok(priced > 0, "Kernel, which bills in dollars, was priced");
});

test("58d2e3b: Kernel's list finds exactly this reservation's browsers, on any page, and never a foreign one", async () => {
  const mine = { tenant: "ws-mine", runId: "run-mine", reservation: "r_00000000000000aa" };
  const own: Record<string, string> = { odr_tenant: mine.tenant, odr_run: mine.runId, odr_reservation: mine.reservation };
  const foreign: Record<string, string>[] = [{}, { ...own, odr_tenant: "ws-other" }, { ...own, odr_run: "run-other" }, { ...own, odr_reservation: "r_00000000000000bb" }, { odr_tenant: mine.tenant }];
  const tags = fc.oneof({ weight: 1, arbitrary: fc.constant(own) }, { weight: 3, arbitrary: fc.constantFrom(...foreign) });
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ tags, listedWithTags: fc.boolean() }), { maxLength: 230, size: "max" }), async (rows) => {
    const browsers = rows.map((row, index) => ({ ...row, id: `kernel_${String(index).padStart(6, "0")}` }));
    // Like the real API: unknown query parameters are ignored, so filtering is the client's job.
    const fake: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const id = url.pathname.split("/")[2];
      if (id) return Response.json({ session_id: id, tags: browsers.find((browser) => browser.id === id)!.tags });
      const offset = Number(url.searchParams.get("offset") ?? 0);
      return Response.json(browsers.slice(offset, offset + Number(url.searchParams.get("limit"))).map((row) => ({ session_id: row.id, ...(row.listedWithTags ? { tags: row.tags } : {}) })));
    };
    const found = await kernelCloud("test-key", { fetch: fake }).openFor!(mine);
    assert.deepEqual(found, browsers.filter((row) => row.tags === own).map((row) => row.id));
  }), { numRuns: 40, endOnFailure: true }); // Shrinking would replay long waits.
});

test("58d2e3b: a browser still being created is never reported closed, and none stays open once release returns", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("kernel" as const, "hyperbrowser" as const, "browserbase" as const, "steel" as const), reservation, fc.boolean(), async (kind, id, checkWhilePending) => {
    let finish!: () => void;
    const { cloud, open } = memoryCloud(kind, () => new Promise<void>((resolve) => { finish = resolve; }));
    const driver = createCloudBrowserDriver(cloud, { tenant: "ws", runId: "run" }).create();
    const context = { tenant: "ws", run_id: "run", reservation: id, minutes: 5, onLocator: () => {} } as unknown as AllocateContext;
    const allocating = driver.allocate(context).then(() => {}, () => {});
    if (checkWhilePending) assert.equal((await driver.verifyClosed()).status, "unverified");
    const releasing = driver.release();
    if (checkWhilePending) assert.equal((await driver.verifyClosed()).status, "unverified");
    finish();
    await Promise.all([allocating, releasing]);
    assert.equal((await driver.verifyClosed()).status, "verified");
    assert.equal(open(), 0);
  }), { numRuns: 40, endOnFailure: true }); // Shrinking would replay long waits.
});
