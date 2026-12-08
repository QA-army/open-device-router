import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PoolRouter,
  PoolExhaustedError,
  hyperbrowserCloud,
  kernelCloud,
  browserbaseCloud,
  steelCloud,
  odrMultiCloudBrowserProvider,
  RouteRefusedError,
} from "../src/sdk/index.js";
import { emptyState, saveState } from "../src/core/ledger.js";
import { makePng } from "./fixtures/fake-driver.js";

const SECRET_TOKEN = "pool-SECRET-JWT-999";
const capture = async () => makePng(64, 64);

test("PoolRouter: sustains 5,000 concurrent leases across 5 pools, refuses #5,001, and releases cleanly to 0", async () => {
  const router = new PoolRouter({
    maxTotalConcurrent: 5_000,
    pools: [
      { id: "hb-1", backend: "hyperbrowser-1", maxConcurrent: 1_000, priority: 10 },
      { id: "hb-2", backend: "hyperbrowser-2", maxConcurrent: 1_000, priority: 10 },
      { id: "kr-1", backend: "kernel-1", maxConcurrent: 1_000, priority: 20 },
      { id: "kr-2", backend: "kernel-2", maxConcurrent: 1_000, priority: 20 },
      { id: "kr-3", backend: "kernel-3", maxConcurrent: 1_000, priority: 30 },
    ],
  });

  const held = await Promise.all(
    Array.from({ length: 5_000 }, (_, idx) => router.acquire(async ({ id }) => `${id}:${idx}`)),
  );

  assert.equal(held.length, 5_000);
  const fullStats = router.stats();
  assert.equal(fullStats.totalActive, 5_000);
  for (const p of fullStats.pools) {
    assert.equal(p.active, 1_000, `pool ${p.id} filled to 1,000`);
  }

  await assert.rejects(
    router.acquire(async () => "overflow"),
    (err: unknown) => err instanceof PoolExhaustedError && err.code === "ODR_POOL_EXHAUSTED",
  );

  for (const slot of held) {
    slot.release();
    slot.release(); // idempotent
  }
  assert.equal(router.stats().totalActive, 0);
});

test("PoolRouter: trips circuit breaker after consecutive failures, fails over deterministically, and recovers after cooldown", async () => {
  let clock = 1_000;
  let primaryFails = true;
  const router = new PoolRouter({
    now: () => clock,
    circuitBreaker: { failureThreshold: 2, cooldownMs: 10_000 },
    pools: [
      { id: "primary", backend: "p1", maxConcurrent: 10, priority: 1 },
      { id: "backup", backend: "p2", maxConcurrent: 10, priority: 2 },
    ],
  });

  const first = await router.acquire(async ({ id }) => {
    if (id === "primary" && primaryFails) throw new Error("503 vendor unavailable");
    return id;
  });
  assert.equal(first.poolId, "backup");
  first.release();

  const second = await router.acquire(async ({ id }) => {
    if (id === "primary" && primaryFails) throw new Error("503 vendor unavailable");
    return id;
  });
  assert.equal(second.poolId, "backup");
  second.release();

  // Circuit on primary is now open until clock + 10_000 (11_000).
  assert.equal(router.stats().pools[0]!.circuitOpenUntil, 11_000);

  let primaryTriedWhileOpen = false;
  const third = await router.acquire(async ({ id }) => {
    if (id === "primary") primaryTriedWhileOpen = true;
    return id;
  });
  assert.equal(primaryTriedWhileOpen, false);
  assert.equal(third.poolId, "backup");
  third.release();

  // Advance clock past cooldown; primary recovers and wins priority 1 again.
  clock = 12_000;
  primaryFails = false;
  const fourth = await router.acquire(async ({ id }) => id);
  assert.equal(fourth.poolId, "primary");
  fourth.release();
  assert.equal(router.stats().totalActive, 0);
});

function mockVendor(kind: "hyperbrowser" | "kernel", opts: { failCreate?: boolean } = {}) {
  const sessions = new Map<string, { open: boolean; tags?: Record<string, string> }>();
  let seq = 0;
  const reply = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status });

  const fake: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (kind === "hyperbrowser") {
      if (method === "POST" && url.pathname === "/api/session") {
        if (opts.failCreate) return reply(503);
        const id = `12345678-1234-4321-abcd-${String(++seq).padStart(12, "0")}`;
        sessions.set(id, { open: true });
        return reply(200, {
          id,
          status: "active",
          wsEndpoint: `wss://hb.example/?token=${SECRET_TOKEN}`,
          liveUrl: `https://hb.example/live?token=${SECRET_TOKEN}`,
        });
      }
      const id = decodeURIComponent(url.pathname.split("/")[3] ?? "");
      const s = sessions.get(id);
      if (!s) return reply(404);
      if (method === "PUT") {
        s.open = false;
        return reply(200, {});
      }
      return reply(200, { id, status: s.open ? "active" : "closed" });
    }

    if (method === "POST" && url.pathname === "/browsers") {
      if (opts.failCreate) return reply(503);
      const body = JSON.parse(String(init!.body));
      const id = `kb${String(++seq).padStart(8, "0")}`;
      sessions.set(id, { open: true, tags: body.tags });
      return reply(200, {
        session_id: id,
        cdp_ws_url: `wss://kr.example/cdp?jwt=${SECRET_TOKEN}`,
        browser_live_view_url: `https://kr.example/live?jwt=${SECRET_TOKEN}`,
      });
    }
    if (method === "GET" && url.pathname === "/browsers") {
      return reply(
        200,
        [...sessions].filter(([, s]) => s.open).map(([session_id, s]) => ({ session_id, tags: s.tags })),
      );
    }
    const id = decodeURIComponent(url.pathname.split("/")[2] ?? "");
    const s = sessions.get(id);
    if (!s) return reply(404);
    if (method === "DELETE") {
      s.open = false;
      return reply(204);
    }
    return reply(200, { session_id: id, tags: s.tags, ...(s.open ? {} : { deleted_at: "2026-12-05T00:00:00Z" }) });
  };

  return { fake, sessions };
}

test("odrMultiCloudBrowserProvider: fails over from degraded Hyperbrowser pool to Kernel, verifies closure, sweeps orphans, and writes zero secrets to disk", async (t) => {
  const homeHb = mkdtempSync(join(tmpdir(), "odr-mc-hb-"));
  const homeKr = mkdtempSync(join(tmpdir(), "odr-mc-kr-"));
  t.after(() => {
    rmSync(homeHb, { recursive: true, force: true });
    rmSync(homeKr, { recursive: true, force: true });
  });

  const sHb = emptyState();
  sHb.connections.hyperbrowser = { connected_at: new Date().toISOString(), max_usd_month: 5, plan: "startup" };
  saveState(sHb, homeHb);

  const sKr = emptyState();
  sKr.connections.kernel = { connected_at: new Date().toISOString(), max_usd_month: 5 };
  saveState(sKr, homeKr);

  const hbDown = mockVendor("hyperbrowser", { failCreate: true });
  const krUp = mockVendor("kernel");

  const receipts: { provider?: string; closure?: string }[] = [];
  const logs: string[] = [];

  // Free-only refuses across all metered pools cleanly with RouteRefusedError and 0 vendor sessions.
  const freeOnlyProvider = odrMultiCloudBrowserProvider({
    home: homeHb,
    tenant: "ws-scale",
    minutes: 5,
    spend: { mode: "free-only" },
    capture,
    pools: [
      { id: "hb-primary", cloud: hyperbrowserCloud("k1", { fetch: hbDown.fake }), home: homeHb, maxConcurrent: 2, priority: 1 },
      { id: "kr-fallback", cloud: kernelCloud("k2", { fetch: krUp.fake }), home: homeKr, maxConcurrent: 2, priority: 2 },
    ],
  });

  const req = { runId: "run-5000", targetName: "web", signal: new AbortController().signal, log: (l: string) => logs.push(l) };
  await assert.rejects(freeOnlyProvider.acquire(req), (err: unknown) => err instanceof RouteRefusedError);
  assert.equal(krUp.sessions.size, 0);

  // Budgeted provider fails over automatically from 503 Hyperbrowser to healthy Kernel.
  const provider = odrMultiCloudBrowserProvider({
    home: homeHb,
    tenant: "ws-scale",
    minutes: 5,
    spend: { mode: "budget", max_usd: 0.5 },
    capture,
    onReceipt: (r) => receipts.push({ provider: r.route?.provider, closure: r.closure.status }),
    pools: [
      { id: "hb-primary", cloud: hyperbrowserCloud("k1", { fetch: hbDown.fake }), home: homeHb, maxConcurrent: 2, priority: 1 },
      { id: "kr-fallback", cloud: kernelCloud("k2", { fetch: krUp.fake }), home: homeKr, maxConcurrent: 2, priority: 2 },
    ],
  });

  const lease = await provider.acquire(req);
  assert.match(lease.cdpEndpoint, /^wss:\/\/kr\.example\//);
  assert.equal(provider.stats().totalActive, 1);
  assert.equal([...krUp.sessions.values()].filter((s) => s.open).length, 1);
  assert.ok(logs.every((l) => !l.includes(SECRET_TOKEN)), "log lines contain no token");

  await provider.release(lease, req);
  assert.equal(provider.stats().totalActive, 0);
  assert.equal([...krUp.sessions.values()].filter((s) => s.open).length, 0);
  assert.deepEqual(receipts, [{ provider: "kernel", closure: "verified" }]);

  for (const dir of [homeHb, homeKr]) {
    for (const file of readdirSync(dir, { recursive: true }) as string[]) {
      if (/\.json$/.test(file)) {
        assert.ok(!readFileSync(join(dir, file), "utf8").includes(SECRET_TOKEN), `${file} contains zero secrets`);
      }
    }
  }
});

test("odrMultiCloudBrowserProvider: free-tier failover cascades across browserbase -> steel when primary fails", async (t) => {
  const homeBb = mkdtempSync(join(tmpdir(), "odr-mc-bb-"));
  const homeSt = mkdtempSync(join(tmpdir(), "odr-mc-st-"));
  t.after(() => {
    rmSync(homeBb, { recursive: true, force: true });
    rmSync(homeSt, { recursive: true, force: true });
  });

  const sBb = emptyState();
  sBb.connections.browserbase = { connected_at: new Date().toISOString() };
  saveState(sBb, homeBb);

  const sSt = emptyState();
  sSt.connections.steel = { connected_at: new Date().toISOString() };
  saveState(sSt, homeSt);

  const bbDown: typeof fetch = async () => new Response(null, { status: 429 });
  const steelSessions = new Map<string, boolean>();
  const stUp: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "POST" && url.pathname === "/v1/sessions") {
      const id = "st_failover_1";
      steelSessions.set(id, true);
      return new Response(
        JSON.stringify({ id, status: "live", websocketUrl: `wss://st.example/cdp?k=${SECRET_TOKEN}` }),
        { status: 200 },
      );
    }
    const parts = url.pathname.split("/");
    const id = decodeURIComponent(parts[3] ?? "");
    if (!steelSessions.has(id)) return new Response(null, { status: 404 });
    if (method === "POST" && parts[4] === "release") {
      steelSessions.set(id, false);
      return new Response(JSON.stringify({ id, status: "released" }), { status: 200 });
    }
    return new Response(JSON.stringify({ id, status: steelSessions.get(id) ? "live" : "released" }), { status: 200 });
  };

  const receipts: { provider?: string; closure?: string; usd: number }[] = [];
  const provider = odrMultiCloudBrowserProvider({
    home: homeBb,
    tenant: "ws-free-pool",
    minutes: 5,
    spend: { mode: "free-only" },
    capture,
    onReceipt: (r) => receipts.push({ provider: r.route?.provider, closure: r.closure.status, usd: r.route?.usd_reserved ?? -1 }),
    pools: [
      { id: "bb-free", cloud: browserbaseCloud("bb-key", { fetch: bbDown }), home: homeBb, maxConcurrent: 3, priority: 1 },
      { id: "st-free", cloud: steelCloud("st-key", { fetch: stUp }), home: homeSt, maxConcurrent: 10, priority: 2 },
    ],
  });

  const req = { runId: "run-free-pool", targetName: "web", signal: new AbortController().signal, log: () => {} };
  const lease = await provider.acquire(req);
  assert.match(lease.cdpEndpoint, /^wss:\/\/st\.example\//);
  await provider.release(lease, req);
  assert.deepEqual(receipts, [{ provider: "steel", closure: "verified", usd: 0 }]);
  assert.equal(steelSessions.get("st_failover_1"), false);
});
