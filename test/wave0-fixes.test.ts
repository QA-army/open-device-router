import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyState, loadState, remainingFor, saveState, withLock } from "../src/core/ledger.js";
import { loadRegistry, REPO_ROOT } from "../src/registry/load.js";
import { browserbaseCloud, createCloudBrowserDriver } from "../src/session/drivers/cloud-browser.js";
import type { Receipt } from "../src/session/receipt.js";
import { allocate, RouteRefusedError, SessionError } from "../src/session/session.js";
import type { DriverModule, Locator } from "../src/session/types.js";
import { fakeDriver, makePng, type FakeLog } from "./fixtures/fake-driver.js";

const { resolveSampleFailureReceipt } = (await import(
  new URL("../bench/runners/session.mjs", import.meta.url).href
)) as {
  resolveSampleFailureReceipt: (
    e: unknown,
    session: unknown,
    classes: { RouteRefusedError: typeof RouteRefusedError; SessionError: typeof SessionError },
  ) => Promise<Receipt | undefined>;
};

const { providers } = loadRegistry();
const CLI_PATH = join(REPO_ROOT, "src", "cli", "index.ts");

function makeHome(connect: string[] = ["local"]): string {
  const h = mkdtempSync(join(tmpdir(), "odr-wave0-"));
  const s = emptyState();
  for (const id of connect) {
    s.connections[id] = { connected_at: new Date(Date.now() - 86_400_000).toISOString() };
  }
  saveState(s, h);
  return h;
}

test("c206-B1: post-allocation SessionError releases the session and produces a receipt", async (t) => {
  const h = makeHome(["local"]);
  t.after(() => rmSync(h, { recursive: true, force: true }));
  const log: FakeLog = { calls: [], released: 0 };
  const session = await allocate(
    { platform: "ios", minutes: 5 },
    {
      home: h,
      providers,
      drivers: { "agent-device": fakeDriver(log, { failScreenshotsAfter: 1 }) },
      handleSignals: false,
      heartbeatMs: 50,
    },
  );

  // Two heartbeat failures mark the session dropped without releasing it yet.
  await session.heartbeat();
  await session.heartbeat();

  let caught: unknown;
  try {
    await session.tap(1, 1);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof SessionError);
  assert.equal(caught.code, "session_dropped");
  assert.equal(caught.receipt, undefined);
  assert.equal(session.released, false);

  const receipt = await resolveSampleFailureReceipt(caught, session, { RouteRefusedError, SessionError });
  assert.ok(receipt, "post-allocation SessionError must release session and return receipt");
  assert.equal(receipt.outcome, "failed");
  assert.equal(receipt.closure.status, "verified");
  assert.equal(session.released, true);
  assert.equal(log.released, 1);
  assert.equal(loadState(h).reservations[0]!.status, "closed");

  // Pre-allocation RouteRefusedError / SessionError with an existing receipt still uses e.receipt.
  const emptyHome = makeHome([]);
  t.after(() => rmSync(emptyHome, { recursive: true, force: true }));
  let refusedErr: unknown;
  try {
    await allocate(
      { platform: "ios", minutes: 5 },
      { home: emptyHome, providers, drivers: { "agent-device": fakeDriver(log) }, handleSignals: false },
    );
  } catch (err) {
    refusedErr = err;
  }
  assert.ok(refusedErr instanceof RouteRefusedError);
  const refusedReceipt = await resolveSampleFailureReceipt(refusedErr, undefined, { RouteRefusedError, SessionError });
  assert.equal(refusedReceipt?.outcome, "refused");
});

test("NB-0686: cmdConnect --done preserves reconciliation_failed_at", (t) => {
  const h = makeHome([]);
  t.after(() => rmSync(h, { recursive: true, force: true }));
  const now = new Date();
  const connectedAt = new Date(now.getTime() - 2 * 86_400_000).toISOString();
  const reconciledAt = new Date(now.getTime() - 10 * 60_000).toISOString();
  const failedAt = new Date(now.getTime() - 2 * 60_000).toISOString();

  const st = loadState(h);
  st.connections["aws-device-farm"] = {
    connected_at: connectedAt,
    reconciliation_failed_at: failedAt,
  };
  st.reconciliations.push({
    provider: "aws-device-farm",
    at: reconciledAt,
    period: "one_time",
    provider_minutes: 0,
    local_minutes: 0,
    trial_total: 1000,
  });
  saveState(st, h);

  const res = spawnSync(
    process.execPath,
    ["--import", "tsx", CLI_PATH, "connect", "aws-device-farm", "--done", "--max-usd-month", "5", "--skip-env-check"],
    { env: { ...process.env, ODR_HOME: h }, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const after = loadState(h);
  const conn = after.connections["aws-device-farm"]!;
  assert.equal(conn.connected_at, connectedAt);
  assert.equal(conn.reconciliation_failed_at, failedAt);
  assert.equal(conn.max_usd_month, 5);

  const aws = providers.find((p) => p.id === "aws-device-farm")!;
  const left = remainingFor(after, "aws-device-farm", 0, aws.allowances[0]!, conn, now);
  assert.notEqual(left.basis, "provider_reconciled");
});

test("NB-0689 / c208-B1: CLI connect, disconnect, and record serialize via withLock and clean up locks", async (t) => {
  const h = makeHome(["revyl"]);
  t.after(() => rmSync(h, { recursive: true, force: true }));

  const runCliAsync = (args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", CLI_PATH, ...args], {
        env: { ...process.env, ODR_HOME: h },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });

  // Helper: spawn a lock-holding child that writes a reservation while holding state.lock for 200ms.
  const holdLockAndAddReservation = (reservationId: string) =>
    new Promise<void>((resolve, reject) => {
      const script = `
        import { withLock } from ${JSON.stringify(join(REPO_ROOT, "src", "core", "ledger.ts"))};
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        withLock(${JSON.stringify(h)}, (state) => {
          process.stdout.write("LOCKED\\n");
          Atomics.wait(sleeper, 0, 0, 200);
          state.reservations.push({
            id: ${JSON.stringify(reservationId)},
            provider: "revyl",
            allowance: 0,
            surface: "ios-simulator",
            minutes: 5,
            amount: 5,
            usd: 0,
            created_at: new Date().toISOString(),
            heartbeat_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 60000).toISOString(),
            owner: { pid: process.pid, host: "test" },
            status: "reserved",
          });
        });
      `;
      const holder = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        env: { ...process.env, ODR_HOME: h },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      holder.stderr.on("data", (d) => { stderr += d; });
      holder.stdout.on("data", (d) => {
        if (String(d).includes("LOCKED")) resolve();
      });
      holder.on("error", reject);
      holder.on("close", (code) => {
        if (code !== 0) reject(new Error(`lock holder exited ${code}: ${stderr}`));
      });
    });

  // 1. connect --done waits for lock and preserves the concurrent reservation
  await holdLockAndAddReservation("r_0000000000000001");
  const connectRes = await runCliAsync(["connect", "local", "--done", "--skip-env-check"]);
  assert.equal(connectRes.status, 0, connectRes.stderr);
  assert.ok(loadState(h).connections.local);
  assert.ok(loadState(h).reservations.some((r) => r.id === "r_0000000000000001"));

  // 2. record waits for lock and preserves the concurrent reservation
  await holdLockAndAddReservation("r_0000000000000002");
  const recordRes = await runCliAsync(["record", "revyl", "--surface", "ios-simulator", "--minutes", "5"]);
  assert.equal(recordRes.status, 0, recordRes.stderr);
  assert.equal(loadState(h).usage.length, 1);
  assert.ok(loadState(h).reservations.some((r) => r.id === "r_0000000000000002"));

  // 3. disconnect waits for lock and preserves the concurrent reservation
  await holdLockAndAddReservation("r_0000000000000003");
  const disconnectRes = await runCliAsync(["disconnect", "local"]);
  assert.equal(disconnectRes.status, 0, disconnectRes.stderr);
  assert.equal(loadState(h).connections.local, undefined);
  assert.ok(loadState(h).reservations.some((r) => r.id === "r_0000000000000003"));

  // 4. Error paths do not leak state.lock
  const badDisconnect = await runCliAsync(["disconnect", "local"]);
  assert.notEqual(badDisconnect.status, 0);
  assert.equal(existsSync(join(h, "state.lock")), false);

  const badRecord = await runCliAsync(["record", "local", "--surface", "ios-simulator", "--minutes", "5"]);
  assert.notEqual(badRecord.status, 0);
  assert.equal(existsSync(join(h, "state.lock")), false);

  // Verify withLock still acquires cleanly
  withLock(h, () => {});
});

test("NB-0698: late cloud.create() resolution after release() 2s timeout calls cloud.stop()", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resolveCreate!: (value: { id: string; cdpEndpoint: string; liveViewUrl: string }) => void;
  const stopped: string[] = [];
  const liveViews: string[] = [];
  const locators: Locator[] = [];

  const cloud = {
    provider: "browserbase" as const,
    create() {
      return new Promise<{ id: string; cdpEndpoint: string; liveViewUrl: string }>((resolve) => {
        resolveCreate = resolve;
      });
    },
    async state() {
      return "active" as const;
    },
    async stop(id: string) {
      stopped.push(id);
    },
  };

  const driver = createCloudBrowserDriver(cloud, {
    tenant: "ws-late",
    runId: "run-late",
    capture: async () => makePng(64, 64),
    onLiveView: (url) => liveViews.push(url),
  }).create();

  const allocPromise = driver.allocate({
    reservation: "r_0000000000000011",
    request: { minutes: 5 },
    provider: providers.find((p) => p.id === "browserbase")!,
    control: providers.find((p) => p.id === "browserbase")!.control!,
    profile: providers.find((p) => p.id === "browserbase")!.profiles![0]!,
    minutes: 5,
    tenant: "ws-late",
    run_id: "run-late",
    env: {},
    log: () => {},
    onLocator: (l) => locators.push(l),
  });

  // Start release while cloud.create() is still pending, then trigger the 2s timeout.
  const releasePromise = driver.release();
  t.mock.timers.tick(2005);
  await releasePromise;
  assert.deepEqual(stopped, []);
  const midClosure = await driver.verifyClosed();
  assert.equal(midClosure.status, "unverified");

  // Now cloud.create() resolves late: driver must immediately stop the leaked browser.
  resolveCreate({
    id: "bb_late_00000001",
    cdpEndpoint: "wss://bb.example/late",
    liveViewUrl: "https://bb.example/live",
  });
  await assert.rejects(allocPromise, /cancelled/i);
  assert.deepEqual(stopped, ["bb_late_00000001"]);
  assert.deepEqual(liveViews, []);
  assert.equal(locators.at(-1)?.session_id, "bb_late_00000001");
});

test("c210-B3: browserbaseCloud.openFor queries RUNNING and PENDING and fails closed on missing userMetadata", async (t) => {
  await t.test("finds PENDING session across status queries and sweeps it", async () => {
    const queriedStatuses: string[] = [];
    const stopped: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "POST" && url.pathname.startsWith("/v1/sessions/")) {
        const id = url.pathname.split("/")[3]!;
        stopped.push(id);
        return new Response(JSON.stringify({ id, status: "COMPLETED" }), { status: 200 });
      }
      if (url.pathname === "/v1/sessions") {
        const status = url.searchParams.get("status") ?? "";
        queriedStatuses.push(status);
        if (status === "RUNNING") return new Response(JSON.stringify([]), { status: 200 });
        if (status === "PENDING") {
          return new Response(
            JSON.stringify([
              {
                id: "bb_pending_01",
                status: "PENDING",
                userMetadata: {
                  odr_tenant: "ws-bb",
                  odr_run: "run-bb",
                  odr_reservation: "r_0000000000000022",
                },
              },
            ]),
            { status: 200 },
          );
        }
      }
      if (url.pathname === "/v1/sessions/bb_pending_01") {
        return new Response(
          JSON.stringify({ id: "bb_pending_01", status: stopped.includes("bb_pending_01") ? "COMPLETED" : "PENDING" }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    };

    const cloud = browserbaseCloud("test-key", { fetch: fakeFetch });
    const driver = createCloudBrowserDriver(cloud, { tenant: "ws-bb", runId: "run-bb" });
    const closure = await driver.sweep({ tenant: "ws-bb", run_id: "run-bb", reservation: "r_0000000000000022" }, {});
    assert.deepEqual(queriedStatuses.sort(), ["PENDING", "RUNNING"]);
    assert.deepEqual(stopped, ["bb_pending_01"]);
    assert.equal(closure.status, "verified");
  });

  await t.test("throws on missing or non-object userMetadata so sweep reports unverified", async () => {
    for (const badMeta of [undefined, null, "not-an-object", ["bad"]]) {
      const fakeFetch: typeof fetch = async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/sessions") {
          return new Response(
            JSON.stringify([{ id: "bb_nometa_01", status: "RUNNING", ...(badMeta !== undefined ? { userMetadata: badMeta } : {}) }]),
            { status: 200 },
          );
        }
        return new Response(null, { status: 404 });
      };
      const cloud = browserbaseCloud("test-key", { fetch: fakeFetch });
      await assert.rejects(
        () => cloud.openFor!({ tenant: "ws-bb", runId: "run-bb", reservation: "r_0000000000000033" }),
        /userMetadata/i,
      );
      const driver = createCloudBrowserDriver(cloud, { tenant: "ws-bb", runId: "run-bb" });
      const closure = await driver.sweep({ tenant: "ws-bb", run_id: "run-bb", reservation: "r_0000000000000033" }, {});
      assert.equal(closure.status, "unverified");
    }
  });
});

test("NB-0704 / c210-B1: abort during driver.allocate() does not overwrite closed reservation back to active", async (t) => {
  const h = makeHome(["local"]);
  t.after(() => rmSync(h, { recursive: true, force: true }));

  let resolveAllocate!: () => void;
  let allocateStarted!: () => void;
  const allocateStartedPromise = new Promise<void>((r) => { allocateStarted = r; });
  const calls: string[] = [];

  const slowDriver: DriverModule = {
    create() {
      let reservation = "";
      return {
        name: "agent-device",
        async allocate(ctx) {
          reservation = ctx.reservation;
          ctx.onLocator({ driver: "fake-slow", reservation });
          calls.push("allocate:start");
          allocateStarted();
          await new Promise<void>((r) => { resolveAllocate = r; });
          calls.push("allocate:done");
          return {
            device: { provider: "local", platform: "ios", kind: "simulator", model: "Fake", confirmed_by: "driver" },
            phases: {},
          };
        },
        async prepareBuild() { return "b"; },
        async install() { calls.push("install"); return "com.example.app"; },
        async launch() { calls.push("launch"); },
        async screenshot() { calls.push("screenshot"); return { png: makePng(20, 40), width: 20, height: 40, input: { width: 20, height: 40 } }; },
        async tap() {},
        async type() {},
        async swipe() {},
        async key() {},
        async heartbeat() { calls.push("heartbeat"); },
        handle() { return {}; },
        async release() { calls.push("release"); },
        async verifyClosed() { return { status: "verified", method: "driver" }; },
      };
    },
    async sweep() {
      return { status: "verified", method: "driver" };
    },
  };

  const ac = new AbortController();
  const allocPromise = allocate(
    { platform: "ios", minutes: 5 },
    {
      home: h,
      providers,
      drivers: { "agent-device": slowDriver },
      signal: ac.signal,
      handleSignals: false,
      build: { format: "app", path: "/tmp/Fake.app", app_id: "com.example.app" },
    },
  );

  await allocateStartedPromise;
  ac.abort();

  // Wait for onAbort -> session.release("cancelled") to finish closing the reservation before allocate resolves.
  for (let i = 0; i < 50; i++) {
    if (loadState(h).reservations[0]?.status === "closed") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(loadState(h).reservations[0]!.status, "closed");

  // Now let driver.allocate() resolve. It must NOT overwrite "closed" back to "active" or run install/launch.
  resolveAllocate();
  await assert.rejects(allocPromise, (err: unknown) => err instanceof SessionError && err.code === "cancelled");
  assert.equal(loadState(h).reservations[0]!.status, "closed");
  assert.equal(calls.includes("install"), false);
  assert.equal(calls.includes("launch"), false);
  assert.equal(calls.includes("heartbeat"), false);
});
