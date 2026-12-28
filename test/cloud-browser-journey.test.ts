import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  hyperbrowserCloud,
  kernelCloud,
  browserbaseCloud,
  steelCloud,
  odrBrowserProvider,
  odrMultiCloudBrowserProvider,
  createCloudBrowserDriver,
  RouteRefusedError,
} from "../src/sdk/index.js";
import { emptyState, saveState, loadState } from "../src/core/ledger.js";
import { makePng } from "./fixtures/fake-driver.js";

const secret = "jwt-SECRET-TOKEN";

/** In-memory vendor: answers the documented REST shapes of Kernel, Hyperbrowser, Browserbase, or Steel. */
function vendor(kind: "kernel" | "hyperbrowser" | "browserbase" | "steel") {
  const sessions = new Map<string, { open: boolean; tags?: Record<string, string>; userMetadata?: Record<string, string> }>();
  const calls: string[] = [];
  let n = 0;
  const reply = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const fake: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = kind === "kernel"
      ? headers.authorization
      : kind === "browserbase"
        ? headers["x-bb-api-key"]
        : kind === "steel"
          ? headers["steel-api-key"]
          : headers["x-api-key"];
    if (!auth?.includes("test-key")) return reply(401);
    if (kind === "kernel") {
      if (method === "POST" && url.pathname === "/browsers") {
        const body = JSON.parse(String(init!.body));
        assert.equal(body.headless, false);
        const id = `kb${String(++n).padStart(8, "0")}`;
        sessions.set(id, { open: true, tags: body.tags });
        return reply(200, { session_id: id, cdp_ws_url: `wss://k.example/cdp?jwt=${secret}`, browser_live_view_url: `https://k.example/live?jwt=${secret}` });
      }
      const id = decodeURIComponent(url.pathname.split("/")[2] ?? "");
      if (method === "GET" && url.pathname === "/browsers") {
        // Real Kernel API ignores unknown tags[...] query params and returns active browsers with tags.
        return reply(200, [...sessions].filter(([, s]) => s.open).map(([session_id, s]) => ({ session_id, tags: s.tags })));
      }
      const s = sessions.get(id);
      if (!s) return reply(404);
      if (method === "DELETE") { s.open = false; return reply(204); }
      return reply(200, { session_id: id, tags: s.tags, ...(s.open ? {} : { deleted_at: "2026-12-01T00:00:00Z" }) });
    }
    if (kind === "browserbase") {
      if (method === "POST" && url.pathname === "/v1/sessions") {
        const body = JSON.parse(String(init!.body));
        assert.equal(body.projectId, "proj_bb_123");
        assert.equal(body.timeout, 300);
        const id = `bb_${String(++n).padStart(8, "0")}`;
        sessions.set(id, { open: true, userMetadata: body.userMetadata });
        return reply(200, { id, status: "RUNNING", connectUrl: `wss://bb.example/connect?signingKey=${secret}` });
      }
      if (method === "GET" && url.pathname === "/v1/sessions") {
        return reply(200, [...sessions].filter(([, s]) => s.open).map(([id, s]) => ({ id, status: "RUNNING", userMetadata: s.userMetadata })));
      }
      const parts = url.pathname.split("/");
      const id = decodeURIComponent(parts[3] ?? "");
      const s = sessions.get(id);
      if (!s) return reply(404);
      if (method === "GET" && parts[4] === "debug") {
        return reply(200, { debuggerFullscreenUrl: `https://bb.example/debugger?token=${secret}` });
      }
      if (method === "POST" && parts.length === 4) {
        const body = JSON.parse(String(init!.body));
        assert.equal(body.status, "REQUEST_RELEASE");
        s.open = false;
        return reply(200, { id, status: "COMPLETED" });
      }
      return reply(200, { id, status: s.open ? "RUNNING" : "COMPLETED" });
    }
    if (kind === "steel") {
      if (method === "POST" && url.pathname === "/v1/sessions") {
        const body = JSON.parse(String(init!.body));
        assert.equal(body.timeout, 300_000);
        const id = `st_${String(++n).padStart(8, "0")}`;
        sessions.set(id, { open: true });
        return reply(200, {
          id,
          status: "live",
          websocketUrl: `wss://st.example/cdp?apiKey=${secret}`,
          sessionViewerUrl: `https://st.example/viewer?token=${secret}`,
        });
      }
      const parts = url.pathname.split("/");
      const id = decodeURIComponent(parts[3] ?? "");
      const s = sessions.get(id);
      if (!s) return reply(404);
      if (method === "POST" && parts[4] === "release") {
        s.open = false;
        return reply(200, { id, status: "released" });
      }
      return reply(200, { id, status: s.open ? "live" : "released" });
    }
    if (method === "POST" && url.pathname === "/api/session") {
      const id = `12345678-1234-4321-abcd-${String(++n).padStart(12, "0")}`;
      sessions.set(id, { open: true });
      return reply(200, { id, status: "active", wsEndpoint: `wss://h.example/?token=${secret}`, liveUrl: `https://h.example/live?token=${secret}` });
    }
    const id = decodeURIComponent(url.pathname.split("/")[3] ?? "");
    const s = sessions.get(id);
    if (!s) return reply(404);
    if (method === "PUT") { s.open = false; return reply(200, {}); }
    return reply(200, { id, status: s.open ? "active" : "closed" });
  };
  return { fake, sessions, calls };
}

const capture = async () => makePng(64, 64);

for (const kind of ["kernel", "hyperbrowser"] as const) {
  test(`${kind}: e2e lease through ODR is budgeted, receipted, token-free on disk and closed by the vendor`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), `odr-${kind}-`));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const v = vendor(kind);
    const cloud = kind === "kernel" ? kernelCloud("test-key", { fetch: v.fake }) : hyperbrowserCloud("test-key", { fetch: v.fake });
    const state = emptyState();
    state.connections[kind] = { connected_at: new Date().toISOString(), max_usd_month: 1, ...(kind === "hyperbrowser" ? { plan: "startup" } : {}) };
    saveState(state, home);

    const lives: { id: string; url: string }[] = [];
    const receipts: unknown[] = [];
    const lines: string[] = [];
    // A fixture capture keeps this journey off the network; cdpScreenshot is the default.
    const base = { cloud, capture, home, tenant: "ws-fixture", minutes: 5, onLiveView: (l: { id: string; url: string }) => lives.push(l), onReceipt: (r: unknown) => receipts.push(r) };
    const request = { runId: "run-fixture", targetName: "web", signal: new AbortController().signal, log: (l: string) => lines.push(l) };

    // Free-only routing refuses a metered cloud browser before anything is created.
    await assert.rejects(odrBrowserProvider({ ...base, spend: { mode: "free-only" } }).acquire(request));
    assert.equal(v.calls.filter((c) => c.startsWith("POST")).length, 0);

    const provider = odrBrowserProvider({ ...base, spend: { mode: "budget", max_usd: 0.5 } });
    const lease = await provider.acquire(request);
    assert.match(lease.cdpEndpoint, /^wss:\/\//);
    assert.equal(lives.length, 1);
    assert.ok(lives[0]!.url.startsWith("https://"));
    assert.ok(lines.every((l) => !l.includes(secret)), "e2e log line carries no token");
    assert.equal([...v.sessions.values()].filter((s) => s.open).length, 1);

    await provider.release(lease, { ...request });
    assert.equal([...v.sessions.values()].filter((s) => s.open).length, 0);
    const receipt = receipts[0] as { closure: { status: string; method: string }; route: { provider: string } };
    assert.equal(receipt.closure.status, "verified");
    assert.equal(receipt.closure.method, "provider_api");
    assert.equal(receipt.route.provider, kind);
    for (const file of readdirSync(home, { recursive: true }) as string[]) {
      if (/\.json$/.test(file)) assert.ok(!readFileSync(join(home, file), "utf8").includes(secret), `${file} holds no token`);
    }
  });
}

test("kernel: a create whose id never reached the locator is found by tags and swept without touching foreign sessions", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "odr-kernel-sweep-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const v = vendor("kernel");
  const cloud = kernelCloud("test-key", { fetch: v.fake });
  const foreign = await cloud.create({ tenant: "other-ws", runId: "other-run", reservation: "r_00000000000000bb", timeoutMinutes: 5 });
  const created = await cloud.create({ tenant: "ws-fixture", runId: "run-fixture", reservation: "r_00000000000000aa", timeoutMinutes: 5 });
  const driver = createCloudBrowserDriver(cloud, { tenant: "ws-fixture", runId: "run-fixture" });
  const closure = await driver.sweep({ tenant: "ws-fixture", run_id: "run-fixture", reservation: "r_00000000000000aa" }, {});
  assert.equal(closure.status, "verified");
  assert.equal(v.sessions.get(created.id)!.open, false);
  assert.equal(v.sessions.get(foreign.id)!.open, true);
  assert.equal((await driver.sweep({ tenant: "other", run_id: "run-fixture", reservation: "r_00000000000000aa" }, {})).status, "unverified");
  assert.equal(loadState(home).reservations.length, 0);
});

test("kernel: usd allowance is not multiplied twice by per-minute rate", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "odr-kernel-usd-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const v = vendor("kernel");
  const cloud = kernelCloud("test-key", { fetch: v.fake });
  const state = emptyState();
  state.connections.kernel = { connected_at: new Date().toISOString(), max_usd_month: 1 };
  saveState(state, home);
  const request = { runId: "run-usd", targetName: "web", signal: new AbortController().signal, log: () => {} };
  // 10 minutes at $0.008000016/min = $0.08000016 -> ceil to $0.09, must fail a $0.05 budget.
  await assert.rejects(
    odrBrowserProvider({ cloud, capture, home, tenant: "ws-usd", minutes: 10, spend: { mode: "budget", max_usd: 0.05 } }).acquire(request),
  );
  assert.equal(v.calls.filter((c) => c.startsWith("POST")).length, 0);
});

for (const kind of ["browserbase", "steel"] as const) {
  test(`${kind}: free-only lease through ODR routes free allowance, captures live view, verifies closure, and stops on exhaustion`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), `odr-${kind}-`));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const v = vendor(kind);
    const cloud = kind === "browserbase"
      ? browserbaseCloud("test-key", { projectId: "proj_bb_123", fetch: v.fake })
      : steelCloud("test-key", { fetch: v.fake });
    const state = emptyState();
    state.connections[kind] = { connected_at: new Date().toISOString() };
    saveState(state, home);

    const lives: { id: string; url: string }[] = [];
    const receipts: unknown[] = [];
    const lines: string[] = [];
    const provider = odrBrowserProvider({
      cloud,
      capture,
      home,
      tenant: "ws-free",
      minutes: 5,
      spend: { mode: "free-only" },
      onLiveView: (l) => lives.push(l),
      onReceipt: (r) => receipts.push(r),
    });
    const request = { runId: "run-free", targetName: "web", signal: new AbortController().signal, log: (l: string) => lines.push(l) };

    const lease = await provider.acquire(request);
    assert.match(lease.cdpEndpoint, /^wss:\/\//);
    assert.equal(lives.length, 1);
    assert.ok(lives[0]!.url.startsWith("https://"));
    assert.ok(lines.every((l) => !l.includes(secret)), "e2e log line carries no token");

    await provider.release(lease, request);
    assert.equal([...v.sessions.values()].filter((s) => s.open).length, 0);
    const receipt = receipts[0] as { closure: { status: string; method: string }; route: { provider: string; usd_reserved: number } };
    assert.equal(receipt.closure.status, "verified");
    assert.equal(receipt.closure.method, "provider_api");
    assert.equal(receipt.route.provider, kind);
    assert.equal(receipt.route.usd_reserved, 0);

    // Exhaust free allowance in ledger and verify free-only refuses before hitting vendor API.
    const exhausted = loadState(home);
    exhausted.usage.push({
      provider: kind,
      allowance: 0,
      amount: kind === "browserbase" ? 60 : 30,
      minutes: 5,
      surface: "desktop-browser",
      at: new Date().toISOString(),
    });
    saveState(exhausted, home);
    const beforeCalls = v.calls.length;
    await assert.rejects(provider.acquire(request), (err: unknown) => err instanceof RouteRefusedError);
    assert.equal(v.calls.length, beforeCalls);

    for (const file of readdirSync(home, { recursive: true }) as string[]) {
      if (/\.json$/.test(file)) assert.ok(!readFileSync(join(home, file), "utf8").includes(secret), `${file} holds no token`);
    }
  });
}

test("browserbase: orphan create is swept via userMetadata without touching foreign sessions", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "odr-bb-sweep-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const v = vendor("browserbase");
  const cloud = browserbaseCloud("test-key", { projectId: "proj_bb_123", fetch: v.fake });
  const foreign = await cloud.create({ tenant: "other-ws", runId: "other-run", reservation: "r_00000000000000bb", timeoutMinutes: 5 });
  const created = await cloud.create({ tenant: "ws-fixture", runId: "run-fixture", reservation: "r_00000000000000aa", timeoutMinutes: 5 });
  const driver = createCloudBrowserDriver(cloud, { tenant: "ws-fixture", runId: "run-fixture" });
  const closure = await driver.sweep({ tenant: "ws-fixture", run_id: "run-fixture", reservation: "r_00000000000000aa" }, {});
  assert.equal(closure.status, "verified");
  assert.equal(v.sessions.get(created.id)!.open, false);
  assert.equal(v.sessions.get(foreign.id)!.open, true);
  assert.equal(loadState(home).reservations.length, 0);
});

for (const kind of ["hyperbrowser", "kernel", "browserbase", "steel"] as const) {
  test(`${kind}: odrBrowserProvider skips CDP capture during allocate and periodic heartbeats even when capture throws`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), `odr-${kind}-nocdp-`));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    t.mock.timers.enable({ apis: ["setInterval"] });
    const v = vendor(kind);
    const cloud = kind === "kernel"
      ? kernelCloud("test-key", { fetch: v.fake })
      : kind === "browserbase"
        ? browserbaseCloud("test-key", { projectId: "proj_bb_123", fetch: v.fake })
        : kind === "steel"
          ? steelCloud("test-key", { fetch: v.fake })
          : hyperbrowserCloud("test-key", { fetch: v.fake });
    const state = emptyState();
    state.connections[kind] = {
      connected_at: new Date().toISOString(),
      ...(kind === "hyperbrowser" || kind === "kernel" ? { max_usd_month: 1 } : {}),
      ...(kind === "hyperbrowser" ? { plan: "startup" } : {}),
    };
    saveState(state, home);

    let captureCalls = 0;
    const failingCapture = async () => {
      captureCalls++;
      throw new Error("CDP connection closed.");
    };
    const receipts: unknown[] = [];
    const provider = odrBrowserProvider({
      cloud,
      capture: failingCapture,
      home,
      tenant: "ws-nocdp",
      minutes: 5,
      spend: kind === "hyperbrowser" || kind === "kernel" ? { mode: "budget", max_usd: 0.5 } : { mode: "free-only" },
      onReceipt: (r) => receipts.push(r),
    });
    const request = { runId: "run-nocdp", targetName: "web", signal: new AbortController().signal, log: () => {} };

    const lease = await provider.acquire(request);
    assert.match(lease.cdpEndpoint, /^wss:\/\//);
    assert.equal(captureCalls, 0);

    // Advance past the 20s heartbeat interval and let the async heartbeat complete.
    t.mock.timers.tick(25_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(captureCalls, 0);

    await provider.release(lease, request);
    assert.equal(captureCalls, 0);
    const receipt = receipts[0] as {
      closure: { status: string };
      health: { heartbeats: number; heartbeat_failures: number; screenshots_ok: number; screenshots_failed: number; dropped: boolean };
    };
    assert.equal(receipt.closure.status, "verified");
    assert.ok(receipt.health.heartbeats >= 1);
    assert.equal(receipt.health.heartbeat_failures, 0);
    assert.equal(receipt.health.screenshots_ok, 0);
    assert.equal(receipt.health.screenshots_failed, 0);
    assert.equal(receipt.health.dropped, false);
  });
}

test("odrMultiCloudBrowserProvider skips CDP capture during acquire and periodic heartbeats", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "odr-mc-nocdp-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setInterval"] });
  const v = vendor("hyperbrowser");
  const state = emptyState();
  state.connections.hyperbrowser = { connected_at: new Date().toISOString(), max_usd_month: 1, plan: "startup" };
  saveState(state, home);

  let captureCalls = 0;
  const receipts: unknown[] = [];
  const provider = odrMultiCloudBrowserProvider({
    home,
    tenant: "ws-mc-nocdp",
    minutes: 5,
    spend: { mode: "budget", max_usd: 0.5 },
    capture: async () => {
      captureCalls++;
      return makePng(64, 64, true); // flat blank frame that would fail frameProblem if ever called
    },
    onReceipt: (r) => receipts.push(r),
    pools: [
      { id: "hb-1", cloud: hyperbrowserCloud("test-key", { fetch: v.fake }), home, maxConcurrent: 2, priority: 1 },
    ],
  });
  const request = { runId: "run-mc-nocdp", targetName: "web", signal: new AbortController().signal, log: () => {} };
  const lease = await provider.acquire(request);
  assert.equal(captureCalls, 0);

  t.mock.timers.tick(25_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(captureCalls, 0);

  await provider.release(lease, request);
  assert.equal(captureCalls, 0);
  const receipt = receipts[0] as {
    closure: { status: string };
    health: { heartbeats: number; heartbeat_failures: number; screenshots_ok: number; screenshots_failed: number; dropped: boolean };
  };
  assert.equal(receipt.closure.status, "verified");
  assert.ok(receipt.health.heartbeats >= 1);
  assert.equal(receipt.health.heartbeat_failures, 0);
  assert.equal(receipt.health.screenshots_ok, 0);
  assert.equal(receipt.health.screenshots_failed, 0);
  assert.equal(receipt.health.dropped, false);
});

test("kernel: openFor fetches missing tags with bounded concurrency, preserves order, skips inline tags, caps pages, and fails closed on errors", async (t) => {
  const target = { tenant: "ws-k", runId: "run-k", reservation: "r_0123456789abcdef" };
  const matchTags = { odr_tenant: target.tenant, odr_run: target.runId, odr_reservation: target.reservation };

  await t.test("parallel detail fetch (<= 8 in-flight) preserves row order despite out-of-order responses and skips 404", async () => {
    const rows = Array.from({ length: 24 }, (_, i) => ({ session_id: `kb_${String(i).padStart(4, "0")}` }));
    let inFlight = 0;
    let maxInFlight = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const u = new URL(String(input));
      if (u.pathname === "/browsers") return new Response(JSON.stringify(rows), { status: 200 });
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const id = u.pathname.split("/").pop()!;
      const idx = Number(id.slice(3));
      // Earlier rows resolve slower than later rows to verify order preservation.
      await new Promise((r) => setTimeout(r, (24 - idx) * 2));
      inFlight--;
      if (idx === 5) return new Response(null, { status: 404 });
      const tags = idx % 6 === 0 ? matchTags : { odr_tenant: "other" };
      return new Response(JSON.stringify({ session_id: id, tags }), { status: 200 });
    };
    const ids = await kernelCloud("test-key", { fetch: fakeFetch }).openFor!(target);
    assert.deepEqual(ids, ["kb_0000", "kb_0006", "kb_0012", "kb_0018"]);
    assert.ok(maxInFlight > 1, `expected parallel detail fetches, got maxInFlight=${maxInFlight}`);
    assert.ok(maxInFlight <= 8, `expected bounded concurrency <= 8, got maxInFlight=${maxInFlight}`);
  });

  await t.test("inline tags skip detail GETs entirely", async () => {
    let detailCalls = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const u = new URL(String(input));
      if (u.pathname === "/browsers") {
        return new Response(JSON.stringify([
          { session_id: "kb_a", tags: { odr_tenant: "other" } },
          { session_id: "kb_b", tags: matchTags },
        ]), { status: 200 });
      }
      detailCalls++;
      return new Response(null, { status: 500 });
    };
    const ids = await kernelCloud("test-key", { fetch: fakeFetch }).openFor!(target);
    assert.deepEqual(ids, ["kb_b"]);
    assert.equal(detailCalls, 0);
  });

  await t.test("MAX_PAGES cap prevents infinite pagination and fails closed in sweep", async () => {
    let listCalls = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const u = new URL(String(input));
      assert.equal(u.pathname, "/browsers");
      listCalls++;
      const offset = Number(u.searchParams.get("offset") ?? 0);
      const pageRows = Array.from({ length: 100 }, (_, i) => ({
        session_id: `kb_${offset + i}`,
        tags: { odr_tenant: "other" },
      }));
      return new Response(JSON.stringify(pageRows), { status: 200 });
    };
    const cloud = kernelCloud("test-key", { fetch: fakeFetch });
    await assert.rejects(() => cloud.openFor!(target), /page limit/i);
    assert.equal(listCalls, 20);
    const driver = createCloudBrowserDriver(cloud, { tenant: target.tenant, runId: target.runId });
    const closure = await driver.sweep({ tenant: target.tenant, run_id: target.runId, reservation: target.reservation }, {});
    assert.equal(closure.status, "unverified");
  });

  await t.test("transient 429 and dropped connection stop remaining fetches and reject", async () => {
    for (const mode of ["429", "drop"] as const) {
      const rows = Array.from({ length: 30 }, (_, i) => ({ session_id: `kb_${String(i).padStart(4, "0")}` }));
      let detailCalls = 0;
      const fakeFetch: typeof fetch = async (input) => {
        const u = new URL(String(input));
        if (u.pathname === "/browsers") return new Response(JSON.stringify(rows), { status: 200 });
        detailCalls++;
        const id = u.pathname.split("/").pop()!;
        await new Promise((r) => setTimeout(r, 10));
        if (id === "kb_0002") {
          if (mode === "429") return new Response(null, { status: 429 });
          throw new Error("socket hang up");
        }
        return new Response(JSON.stringify({ session_id: id, tags: {} }), { status: 200 });
      };
      const cloud = kernelCloud("test-key", { fetch: fakeFetch });
      await assert.rejects(
        () => cloud.openFor!(target),
        mode === "429" ? /Vendor API 429/ : /socket hang up/,
      );
      // Bounded concurrency (8) + fail-fast means we do not issue all 30 detail calls.
      assert.ok(detailCalls < 20, `expected fail-fast on ${mode}, got ${detailCalls} calls`);
    }
  });
});

test("cloud-browser sweepFor stops and settles sessions with bounded concurrency and stops all even if one stays unverified", async () => {
  const ids = Array.from({ length: 16 }, (_, i) => `kb_${String(i).padStart(8, "0")}`);
  let stopInFlight = 0;
  let maxStopInFlight = 0;
  let settleInFlight = 0;
  let maxSettleInFlight = 0;
  const stopped = new Set<string>();
  const cloud = {
    provider: "kernel" as const,
    async create() { throw new Error("unused"); },
    async openFor() { return ids; },
    async stop(id: string) {
      stopInFlight++;
      maxStopInFlight = Math.max(maxStopInFlight, stopInFlight);
      await new Promise((r) => setTimeout(r, 15));
      stopped.add(id);
      stopInFlight--;
    },
    async state(id: string) {
      settleInFlight++;
      maxSettleInFlight = Math.max(maxSettleInFlight, settleInFlight);
      await new Promise((r) => setTimeout(r, 15));
      settleInFlight--;
      return stopped.has(id) ? "closed" as const : "active" as const;
    },
  };
  const driver = createCloudBrowserDriver(cloud, { tenant: "ws-s", runId: "run-s" });
  const closure = await driver.sweep({ tenant: "ws-s", run_id: "run-s", reservation: "r_0123456789abcdef" }, {});
  assert.equal(closure.status, "verified");
  assert.equal(stopped.size, ids.length);
  assert.ok(maxStopInFlight > 1 && maxStopInFlight <= 8, `stop maxInFlight=${maxStopInFlight}`);
  assert.ok(maxSettleInFlight > 1 && maxSettleInFlight <= 8, `settle maxInFlight=${maxSettleInFlight}`);

  // When one session fails to settle, every session was still stopped and closure is unverified.
  const stopped2 = new Set<string>();
  const cloud2 = {
    provider: "kernel" as const,
    async create() { throw new Error("unused"); },
    async openFor() { return ids; },
    async stop(id: string) { stopped2.add(id); },
    async state(id: string) { return id === ids[3] ? "unknown" as const : "closed" as const; },
  };
  const driver2 = createCloudBrowserDriver(cloud2, { tenant: "ws-s", runId: "run-s" });
  const closure2 = await driver2.sweep({ tenant: "ws-s", run_id: "run-s", reservation: "r_0123456789abcdef" }, {});
  assert.equal(closure2.status, "unverified");
  assert.equal(stopped2.size, ids.length);
});

test("cloud-browser settled uses exponential backoff (50->100->200->400->500ms), clamps to 9.5s ceiling, and returns unverified on timeout", async (t) => {
  await t.test("backoff progression reaches 500ms cap and verifies closure on transition", async (t) => {
    const start = Date.parse("2026-01-08T15:00:00Z");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    const callTimes: number[] = [];
    const cloud = {
      provider: "hyperbrowser" as const,
      async create() { return { id: "sess_12345678", cdpEndpoint: "wss://example.test/cdp" }; },
      async stop() {},
      async state() {
        callTimes.push(Date.now() - start);
        // After allocate resets callTimes, return "active" for 6 polls then "closed" on the 7th.
        return callTimes.length >= 7 ? "closed" as const : "active" as const;
      },
    };
    const driver = createCloudBrowserDriver(cloud, { tenant: "ws-b", runId: "run-b" }).create();
    await driver.allocate({ tenant: "ws-b", run_id: "run-b", reservation: "r_0123456789abcdef", minutes: 5, onLocator: () => {} } as never);
    await driver.release();
    callTimes.length = 0;

    let result: { status: string } | undefined;
    const pending = driver.verifyClosed().then((r) => { result = r; });
    for (const step of [50, 100, 200, 400, 500, 500]) {
      await setImmediate();
      assert.equal(result, undefined);
      t.mock.timers.tick(step);
    }
    await setImmediate();
    await pending;
    assert.equal(result?.status, "verified");
    assert.deepEqual(callTimes, [0, 50, 150, 350, 750, 1250, 1750]);
  });

  await t.test("clamps final sleep to exact 9.5s ceiling with bounded poll count when session never closes", async (t) => {
    const start = Date.parse("2026-01-08T15:00:00Z");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    const callTimes: number[] = [];
    const cloud = {
      provider: "kernel" as const,
      async create() { return { id: "sess_12345678", cdpEndpoint: "wss://example.test/cdp" }; },
      async stop() {},
      async state() {
        callTimes.push(Date.now() - start);
        return "active" as const;
      },
    };
    const driver = createCloudBrowserDriver(cloud, { tenant: "ws-b", runId: "run-b" }).create();
    await driver.allocate({ tenant: "ws-b", run_id: "run-b", reservation: "r_0123456789abcdef", minutes: 5, onLocator: () => {} } as never);
    await driver.release();
    callTimes.length = 0;

    let result: { status: string } | undefined;
    const pending = driver.verifyClosed().then((r) => { result = r; });
    // 50+100+200+400 = 750; 17 * 500 = 8500 (total 9250); final clamped sleep = 250 (total 9500).
    const steps = [50, 100, 200, 400, ...Array.from({ length: 17 }, () => 500), 250];
    for (const step of steps) {
      await setImmediate();
      assert.equal(result, undefined);
      t.mock.timers.tick(step);
    }
    await setImmediate();
    await pending;
    assert.equal(result?.status, "unverified");
    assert.equal(Date.now() - start, 9_500);
    assert.equal(callTimes.at(-1), 9_500);
    assert.equal(callTimes.length, 23);
  });
});
