import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import {
  browserbaseCloud,
  hyperbrowserCloud,
  kernelCloud,
  odrBrowserProvider,
  odrMultiCloudBrowserProvider,
  steelCloud,
  type BrowserCloud,
  type LocalChromiumAttempt,
  type Receipt,
} from "../src/sdk/index.js";
import type { E2eReceiptContext } from "../src/sdk/e2e.js";
import { emptyState, loadState, saveState } from "../src/core/ledger.js";
import { makePng } from "./fixtures/fake-driver.js";

const SECRET = "scout-SECRET-TOKEN-xyz";
const capture = async () => makePng(64, 64);

const receiptSchema = JSON.parse(readFileSync(new URL("../schema/receipt.schema.json", import.meta.url), "utf8"));
const ajv = new (Ajv2020 as unknown as typeof Ajv2020.default)({ allErrors: true, strict: false });
const validateReceipt = ajv.compile(receiptSchema);

type CloudKind = "hyperbrowser" | "browserbase" | "steel" | "kernel";
type AllProviderKind = "local-chromium" | CloudKind;

function mockCloudVendor(kind: CloudKind) {
  const sessions = new Map<string, { open: boolean; tags?: Record<string, string>; userMetadata?: Record<string, string> }>();
  const calls: string[] = [];
  let seq = 0;
  const reply = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status });

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);

    if (kind === "kernel") {
      if (method === "POST" && url.pathname === "/browsers") {
        const body = JSON.parse(String(init!.body));
        const id = `kb${String(++seq).padStart(8, "0")}`;
        sessions.set(id, { open: true, tags: body.tags });
        return reply(200, {
          session_id: id,
          cdp_ws_url: `wss://k.example/cdp?jwt=${SECRET}`,
          browser_live_view_url: `https://k.example/live?jwt=${SECRET}`,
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
      return reply(200, { session_id: id, tags: s.tags, ...(s.open ? {} : { deleted_at: "2026-12-13T00:00:00Z" }) });
    }

    if (kind === "browserbase") {
      if (method === "POST" && url.pathname === "/v1/sessions") {
        const body = JSON.parse(String(init!.body));
        const id = `bb_${String(++seq).padStart(8, "0")}`;
        sessions.set(id, { open: true, userMetadata: body.userMetadata });
        return reply(200, { id, status: "RUNNING", connectUrl: `wss://bb.example/connect?signingKey=${SECRET}` });
      }
      if (method === "GET" && url.pathname === "/v1/sessions") {
        return reply(
          200,
          [...sessions].filter(([, s]) => s.open).map(([id, s]) => ({ id, status: "RUNNING", userMetadata: s.userMetadata })),
        );
      }
      const parts = url.pathname.split("/");
      const id = decodeURIComponent(parts[3] ?? "");
      const s = sessions.get(id);
      if (!s) return reply(404);
      if (method === "GET" && parts[4] === "debug") {
        return reply(200, { debuggerFullscreenUrl: `https://bb.example/debugger?token=${SECRET}` });
      }
      if (method === "POST" && parts.length === 4) {
        s.open = false;
        return reply(200, { id, status: "COMPLETED" });
      }
      return reply(200, { id, status: s.open ? "RUNNING" : "COMPLETED" });
    }

    if (kind === "steel") {
      if (method === "POST" && url.pathname === "/v1/sessions") {
        const id = `st_${String(++seq).padStart(8, "0")}`;
        sessions.set(id, { open: true });
        return reply(200, {
          id,
          status: "live",
          websocketUrl: `wss://st.example/cdp?apiKey=${SECRET}`,
          sessionViewerUrl: `https://st.example/viewer?token=${SECRET}`,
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

    // hyperbrowser
    if (method === "POST" && url.pathname === "/api/session") {
      const id = `12345678-1234-4321-abcd-${String(++seq).padStart(12, "0")}`;
      sessions.set(id, { open: true });
      return reply(200, {
        id,
        status: "active",
        wsEndpoint: `wss://h.example/?token=${SECRET}`,
        liveUrl: `https://h.example/live?token=${SECRET}`,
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
  };

  const cloud: BrowserCloud =
    kind === "kernel"
      ? kernelCloud("test-key", { fetch: fakeFetch })
      : kind === "browserbase"
        ? browserbaseCloud("test-key", { projectId: "proj_bb_scout", fetch: fakeFetch })
        : kind === "steel"
          ? steelCloud("test-key", { fetch: fakeFetch })
          : hyperbrowserCloud("test-key", { fetch: fakeFetch });

  return { cloud, sessions, calls };
}

function mockLocalChromium(home: string, runId: string, attemptId: string) {
  const open = new Set<string>();
  const attempt: LocalChromiumAttempt = {
    home,
    runId,
    attemptId,
    async start(reservation) {
      open.add(reservation);
    },
    async alive(reservation) {
      return open.has(reservation);
    },
    async stop(reservation) {
      open.delete(reservation);
      return true;
    },
    async absent(reservation) {
      return !open.has(reservation);
    },
    endpoint(reservation) {
      return `ws://127.0.0.1:9222/devtools/browser/${reservation}`;
    },
  };
  return { attempt, open };
}

function setupHarness(kind: AllProviderKind, home: string, runId: string) {
  if (kind === "local-chromium") {
    const open = new Set<string>();
    const makeAttempt = (attemptHome: string, reqRunId: string, attemptId: string): LocalChromiumAttempt => ({
      home: attemptHome,
      runId: reqRunId,
      attemptId,
      async start(reservation) {
        open.add(reservation);
      },
      async alive(reservation) {
        return open.has(reservation);
      },
      async stop(reservation) {
        open.delete(reservation);
        return true;
      },
      async absent(reservation) {
        return !open.has(reservation);
      },
      endpoint(reservation) {
        return `ws://127.0.0.1:9222/devtools/browser/${reservation}`;
      },
    });
    return {
      providerKind: kind,
      openCount: () => open.size,
      createProvider: (extra: {
        purpose?: "test" | "scout" | "explore";
        signalRef?: string;
        onReceipt?: (r: Receipt, ctx?: E2eReceiptContext) => void;
        onLiveView?: (lease: { id: string; url: string }) => void;
      } = {}) =>
        odrBrowserProvider({
          localChromium: (req) => {
            const attId = req.attemptId ?? req.runId;
            return makeAttempt(join(home, attId), req.runId, attId);
          },
          ...extra,
        }),
    };
  }

  const vendor = mockCloudVendor(kind);
  const state = emptyState();
  state.connections[kind] = {
    connected_at: new Date().toISOString(),
    ...(kind === "hyperbrowser" || kind === "kernel" ? { max_usd_month: 5 } : {}),
    ...(kind === "hyperbrowser" ? { plan: "startup" } : {}),
  };
  saveState(state, home);

  return {
    providerKind: kind,
    vendor,
    openCount: () => [...vendor.sessions.values()].filter((s) => s.open).length,
    createProvider: (extra: {
      purpose?: "test" | "scout" | "explore";
      signalRef?: string;
      onReceipt?: (r: Receipt, ctx?: E2eReceiptContext) => void;
      onLiveView?: (lease: { id: string; url: string }) => void;
    } = {}) =>
      odrBrowserProvider({
        cloud: vendor.cloud,
        home,
        tenant: "ws-scout",
        minutes: 5,
        spend: kind === "hyperbrowser" || kind === "kernel" ? { mode: "budget", max_usd: 0.5 } : { mode: "free-only" },
        capture,
        ...extra,
      }),
  };
}

const ALL_PROVIDERS: readonly AllProviderKind[] = [
  "local-chromium",
  "hyperbrowser",
  "browserbase",
  "steel",
  "kernel",
];

for (const kind of ALL_PROVIDERS) {
  test(`${kind}: scout withLease propagates purpose/signalRef, verifies odr.receipt/v1 closure, and releases in finally on failure and abort`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), `odr-scout-${kind}-`));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const runId = `run-scout-${kind}`;
    const harness = setupHarness(kind, home, runId);

    const receipts: Receipt[] = [];
    const contexts: (E2eReceiptContext | undefined)[] = [];
    const logs: string[] = [];

    const provider = harness.createProvider({
      purpose: "scout",
      signalRef: "sig_default",
      onReceipt: (receipt, ctx) => {
        receipts.push(receipt);
        contexts.push(ctx);
      },
    });
    assert.equal(provider.name, `odr:${kind}`);

    // 1. Happy path single-shot scout reproduction with per-request signalRef override.
    const result = await provider.withLease(
      {
        runId,
        targetName: "web",
        attemptId: `att-${kind}-1`,
        purpose: "scout",
        signalRef: "posthog:646378:issue-42",
        signal: new AbortController().signal,
        log: (line) => logs.push(line),
      },
      async (lease) => {
        assert.match(lease.cdpEndpoint, /^wss?:\/\//);
        assert.equal(harness.openCount(), 1);
        return "reproduced";
      },
    );
    assert.equal(result, "reproduced");
    assert.equal(harness.openCount(), 0);
    assert.equal(receipts.length, 1);

    const okReceipt = receipts[0]!;
    assert.ok(validateReceipt(okReceipt), JSON.stringify(validateReceipt.errors));
    assert.equal(okReceipt.outcome, "ok");
    assert.equal(okReceipt.closure.status, "verified");
    assert.match(okReceipt.route?.reason ?? "", /\[purpose=scout, signalRef=posthog:646378:issue-42\]$/);
    assert.deepEqual(contexts[0], {
      runId,
      targetName: "web",
      attemptId: `att-${kind}-1`,
      purpose: "scout",
      signalRef: "posthog:646378:issue-42",
    });
    assert.ok(logs.some((l) => l.includes("purpose=scout") && l.includes("signalRef=posthog:646378:issue-42")));

    // 2. Failure path: scout callback throws; session.release("failed") still executes in finally.
    await assert.rejects(
      provider.withLease(
        {
          runId,
          targetName: "web",
          attemptId: `att-${kind}-2`,
          purpose: "explore",
          signalRef: "sig_explore_fail",
          signal: new AbortController().signal,
          log: (line) => logs.push(line),
        },
        async () => {
          assert.equal(harness.openCount(), 1);
          throw new Error("scout navigation failed");
        },
      ),
      /scout navigation failed/,
    );
    assert.equal(harness.openCount(), 0);
    assert.equal(receipts.length, 2);
    const failedReceipt = receipts[1]!;
    assert.ok(validateReceipt(failedReceipt), JSON.stringify(validateReceipt.errors));
    assert.equal(failedReceipt.outcome, "failed");
    assert.equal(failedReceipt.closure.status, "verified");
    assert.match(failedReceipt.route?.reason ?? "", /\[purpose=explore, signalRef=sig_explore_fail\]$/);

    // 3. Abort path: signal aborts mid-scout; session.release("cancelled") runs in finally.
    const abortController = new AbortController();
    await assert.rejects(
      provider.withLease(
        {
          runId,
          targetName: "web",
          attemptId: `att-${kind}-3`,
          signal: abortController.signal,
          log: (line) => logs.push(line),
        },
        async () => {
          assert.equal(harness.openCount(), 1);
          abortController.abort(new Error("scout timed out"));
          throw new Error("scout aborted");
        },
      ),
      /scout aborted/,
    );
    assert.equal(harness.openCount(), 0);
    assert.equal(receipts.length, 3);
    const cancelledReceipt = receipts[2]!;
    assert.ok(validateReceipt(cancelledReceipt), JSON.stringify(validateReceipt.errors));
    assert.equal(cancelledReceipt.outcome, "cancelled");
    assert.equal(cancelledReceipt.closure.status, "verified");
    assert.match(cancelledReceipt.route?.reason ?? "", /\[purpose=scout, signalRef=sig_default\]$/);

    // Ensure zero secrets leaked to logs, receipts, or disk.
    assert.ok(logs.every((l) => !l.includes(SECRET)), "logs must never contain vendor tokens");
    assert.ok(!JSON.stringify(receipts).includes(SECRET), "receipts must never contain vendor tokens");
    for (const file of readdirSync(home, { recursive: true }) as string[]) {
      if (/\.json$/.test(file)) {
        assert.ok(!readFileSync(join(home, file), "utf8").includes(SECRET), `${file} must not persist vendor tokens`);
      }
    }
  });
}

for (const kind of ["hyperbrowser", "browserbase", "steel", "kernel"] as const) {
  test(`${kind}: acquire cleans up session in finally if onLiveView throws or signal aborts post-allocate`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), `odr-acquire-cleanup-${kind}-`));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const harness = setupHarness(kind, home, `run-abort-${kind}`);
    const receipts: Receipt[] = [];
    const provider = harness.createProvider({
      purpose: "scout",
      signalRef: "sig_post_alloc",
      onLiveView: () => {
        throw new Error("live view handler crashed");
      },
      onReceipt: (r) => receipts.push(r),
    });

    await assert.rejects(
      provider.acquire({
        runId: `run-abort-${kind}`,
        targetName: "web",
        signal: new AbortController().signal,
        log: () => {},
      }),
      /live view handler crashed/,
    );

    assert.equal(harness.openCount(), 0, "session must be released when post-allocate hook throws");
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]!.outcome, "failed");
    assert.equal(receipts[0]!.closure.status, "verified");
  });
}

test("local-chromium: acquire cleans up session in finally if signal aborts during startup", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "odr-local-abort-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const runId = "run-local-abort";
  const attemptId = "att-local-abort";
  const ac = new AbortController();
  const open = new Set<string>();
  const attempt: LocalChromiumAttempt = {
    home,
    runId,
    attemptId,
    async start(reservation) {
      open.add(reservation);
      // Caller aborts while Chromium is launching.
      ac.abort(new Error("cancelled while launching"));
    },
    async alive(reservation) {
      return open.has(reservation);
    },
    async stop(reservation) {
      open.delete(reservation);
      return true;
    },
    async absent(reservation) {
      return !open.has(reservation);
    },
    endpoint(reservation) {
      return `ws://127.0.0.1:9222/devtools/browser/${reservation}`;
    },
  };

  const receipts: Receipt[] = [];
  const provider = odrBrowserProvider({
    localChromium: attempt,
    purpose: "scout",
    signalRef: "sig_local_abort",
    onReceipt: (r) => receipts.push(r),
  });

  await assert.rejects(
    provider.acquire({
      runId,
      targetName: "web",
      attemptId,
      signal: ac.signal,
      log: () => {},
    }),
    /cancelled while launching/,
  );
  assert.equal(open.size, 0);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]!.outcome, "cancelled");
  assert.equal(receipts[0]!.closure.status, "verified");
});

for (const kind of ALL_PROVIDERS) {
  test(`${kind}: sweep() closes dead-worker orphan reservations for the run without touching foreign runs`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), `odr-sweep-${kind}-`));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const runId = `run-sweep-${kind}`;
    const attemptId = `att-sweep-${kind}`;

    if (kind === "local-chromium") {
      const local = mockLocalChromium(home, runId, attemptId);
      const staleReservation = "r_00000000000000a1";
      await local.attempt.start(staleReservation);
      const state = emptyState();
      state.connections["local-chromium"] = {
        connected_at: new Date().toISOString(),
        surfaces: ["desktop-browser"],
      };
      state.reservations.push({
        id: staleReservation,
        provider: "local-chromium",
        allowance: 0,
        surface: "desktop-browser",
        minutes: 5,
        amount: 0,
        usd: 0,
        created_at: new Date(Date.now() - 120_000).toISOString(),
        heartbeat_at: new Date(Date.now() - 120_000).toISOString(),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        owner: { pid: 999_999, host: "dead-worker" },
        status: "active",
        locator: {
          reservation: staleReservation,
          run_id: runId,
          attempt_id: attemptId,
        },
      });
      saveState(state, home);

      const provider = odrBrowserProvider({ localChromium: local.attempt, purpose: "scout" });
      const swept = await provider.sweep({
        runId,
        targetName: "web",
        attemptId,
        signal: new AbortController().signal,
        log: () => {},
      });
      assert.deepEqual(swept, [staleReservation]);
      assert.equal(local.open.size, 0);
      const saved = loadState(home).reservations.find((r) => r.id === staleReservation)!;
      assert.equal(saved.status, "closed");
      assert.equal(saved.closure, "verified:driver");
      return;
    }

    const vendor = mockCloudVendor(kind);
    const ownedSession = await vendor.cloud.create({
      tenant: "ws-scout",
      runId,
      reservation: "r_00000000000000b1",
      timeoutMinutes: 5,
    });
    const foreignSession = await vendor.cloud.create({
      tenant: "ws-other",
      runId: "run-foreign",
      reservation: "r_00000000000000b2",
      timeoutMinutes: 5,
    });

    const state = emptyState();
    state.connections[kind] = {
      connected_at: new Date().toISOString(),
      ...(kind === "hyperbrowser" || kind === "kernel" ? { max_usd_month: 5 } : {}),
      ...(kind === "hyperbrowser" ? { plan: "startup" } : {}),
    };
    state.reservations.push(
      {
        id: "r_00000000000000b1",
        provider: kind,
        allowance: 0,
        surface: "desktop-browser",
        minutes: 5,
        amount: 5,
        usd: 0,
        created_at: new Date(Date.now() - 120_000).toISOString(),
        heartbeat_at: new Date(Date.now() - 120_000).toISOString(),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        owner: { pid: 999_999, host: "dead-worker" },
        status: "active",
        locator: {
          tenant: "ws-scout",
          run_id: runId,
          reservation: "r_00000000000000b1",
          session_id: ownedSession.id,
        },
      },
      {
        id: "r_00000000000000b2",
        provider: kind,
        allowance: 0,
        surface: "desktop-browser",
        minutes: 5,
        amount: 5,
        usd: 0,
        created_at: new Date(Date.now() - 120_000).toISOString(),
        heartbeat_at: new Date(Date.now() - 120_000).toISOString(),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        owner: { pid: 999_999, host: "dead-worker" },
        status: "active",
        locator: {
          tenant: "ws-other",
          run_id: "run-foreign",
          reservation: "r_00000000000000b2",
          session_id: foreignSession.id,
        },
      },
    );
    saveState(state, home);

    const provider = odrBrowserProvider({
      cloud: vendor.cloud,
      home,
      tenant: "ws-scout",
      minutes: 5,
      spend: kind === "hyperbrowser" || kind === "kernel" ? { mode: "budget", max_usd: 0.5 } : { mode: "free-only" },
      purpose: "scout",
    });

    const swept = await provider.sweep({
      runId,
      targetName: "web",
      signal: new AbortController().signal,
      log: () => {},
    });
    assert.deepEqual(swept, ["r_00000000000000b1"]);
    assert.equal(vendor.sessions.get(ownedSession.id)!.open, false);
    assert.equal(vendor.sessions.get(foreignSession.id)!.open, true);
    const ledger = loadState(home);
    assert.equal(ledger.reservations.find((r) => r.id === "r_00000000000000b1")!.status, "closed");
    assert.equal(ledger.reservations.find((r) => r.id === "r_00000000000000b2")!.status, "active");
  });
}

test("signalRef sanitization strips control chars/secrets/length and invalid purpose is rejected", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "odr-sanitize-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const harness = setupHarness("steel", home, "run-sanitize");

  assert.throws(
    () => harness.createProvider({ purpose: "invalid-purpose" as never }),
    /Invalid browser session purpose/,
  );

  const receipts: Receipt[] = [];
  const contexts: (E2eReceiptContext | undefined)[] = [];
  const logs: string[] = [];
  const provider = harness.createProvider({
    onReceipt: (r, ctx) => {
      receipts.push(r);
      contexts.push(ctx);
    },
  });

  await provider.withLease(
    {
      runId: "run-sanitize",
      targetName: "web",
      purpose: "scout",
      signalRef:
        "  sig_ok\r\nFAKE_LINE Bearer secretTok123 token=secretVal api_key=phx_superSecretKey999 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sigXYZ " +
        "x".repeat(200),
      signal: new AbortController().signal,
      log: (l) => logs.push(l),
    },
    async () => {},
  );

  const ctx = contexts[0]!;
  assert.ok(ctx.signalRef);
  assert.ok(ctx.signalRef.length <= 128);
  assert.ok(!/[\r\n]/.test(ctx.signalRef));
  assert.ok(!ctx.signalRef.includes("secretTok123"));
  assert.ok(!ctx.signalRef.includes("secretVal"));
  assert.ok(!ctx.signalRef.includes("phx_superSecretKey999"));
  assert.ok(!ctx.signalRef.includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.ok(ctx.signalRef.includes("sig_ok"));
  assert.ok(!logs.join("\n").includes("secretTok123"));
  assert.ok(!JSON.stringify(receipts).includes("secretTok123"));

  // Whitespace-only signalRef is omitted cleanly.
  await provider.withLease(
    {
      runId: "run-sanitize",
      targetName: "web",
      purpose: "test",
      signalRef: "   \t\n  ",
      signal: new AbortController().signal,
      log: () => {},
    },
    async () => {},
  );
  assert.equal(contexts[1]!.signalRef, undefined);
  assert.match(receipts[1]!.route?.reason ?? "", /\[purpose=test\]$/);
});

test("odrMultiCloudBrowserProvider propagates scout metadata and guarantees release/slot cleanup in finally", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "odr-mc-scout-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const vendor = mockCloudVendor("steel");
  const state = emptyState();
  state.connections.steel = { connected_at: new Date().toISOString() };
  saveState(state, home);

  const receipts: Receipt[] = [];
  const contexts: (E2eReceiptContext | undefined)[] = [];
  const logs: string[] = [];

  const provider = odrMultiCloudBrowserProvider({
    home,
    tenant: "ws-mc-scout",
    minutes: 5,
    spend: { mode: "free-only" },
    capture,
    purpose: "scout",
    onReceipt: (r, ctx) => {
      receipts.push(r);
      contexts.push(ctx);
    },
    pools: [{ id: "st-scout", cloud: vendor.cloud, home, maxConcurrent: 1, priority: 1 }],
  });

  await assert.rejects(
    provider.withLease(
      {
        runId: "run-mc-scout",
        targetName: "web",
        signalRef: "posthog:funnel:drop-9",
        signal: new AbortController().signal,
        log: (l) => logs.push(l),
      },
      async () => {
        assert.equal(provider.stats().totalActive, 1);
        throw new Error("multi-cloud scout boom");
      },
    ),
    /multi-cloud scout boom/,
  );

  assert.equal(provider.stats().totalActive, 0);
  assert.equal([...vendor.sessions.values()].filter((s) => s.open).length, 0);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]!.outcome, "failed");
  assert.equal(receipts[0]!.closure.status, "verified");
  assert.match(receipts[0]!.route?.reason ?? "", /\[purpose=scout, signalRef=posthog:funnel:drop-9\]$/);
  assert.equal(contexts[0]?.purpose, "scout");
  assert.equal(contexts[0]?.signalRef, "posthog:funnel:drop-9");
  assert.ok(logs[0]?.includes("(steel via st-scout) [purpose=scout, signalRef=posthog:funnel:drop-9]"));
});
