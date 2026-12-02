import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hyperbrowserCloud, kernelCloud, odrBrowserProvider, createCloudBrowserDriver } from "../src/sdk/index.js";
import { emptyState, saveState, loadState } from "../src/core/ledger.js";
import { makePng } from "./fixtures/fake-driver.js";

const secret = "jwt-SECRET-TOKEN";

/** In-memory vendor: answers the documented REST shapes of Kernel or Hyperbrowser. */
function vendor(kind: "kernel" | "hyperbrowser") {
  const sessions = new Map<string, { open: boolean; tags?: Record<string, string> }>();
  const calls: string[] = [];
  let n = 0;
  const reply = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const fake: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const auth = kind === "kernel" ? (init?.headers as Record<string, string>).authorization : (init?.headers as Record<string, string>)["x-api-key"];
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
