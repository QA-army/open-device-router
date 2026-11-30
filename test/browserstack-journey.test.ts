import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allocate,
  sweep,
  createBrowserStackDriver,
  RouteRefusedError,
  type BrowserStackAttempt,
} from "../src/sdk/index.js";
import { emptyState, loadState, saveState } from "../src/core/ledger.js";
import { makePng } from "./fixtures/fake-driver.js";

const request = {
  provider: "browserstack",
  platform: "android",
  kind: "real",
  model: "Google Pixel 8",
  os: "14.0",
  minutes: 1,
  spend: { mode: "budget", max_usd: 0.05 },
} as const;

function journey(t: { after(fn: () => void): unknown }) {
  const home = mkdtempSync(join(tmpdir(), "odr-app-automate-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = emptyState();
  state.connections.browserstack = {
    connected_at: new Date().toISOString(),
    plan: "app-automate-funded",
    max_usd_month: 0.1,
  };
  saveState(state, home);
  const sessionId = "a".repeat(40);
  const log = {
    created: 0,
    stops: 0,
    touched: 0,
    slot: true,
    providerLost: false,
    foreign: false,
    journalUnavailable: false,
    endConfirmed: true,
    readable: true,
    stopped: false,
  };
  let reservation: string | undefined, owned: string | undefined;
  const attempt: BrowserStackAttempt = {
    tenant: "ws-sample",
    runId: "run-sample",
    attemptId: "attempt-sample",
    platform: "android",
    device: request.model,
    osVersion: request.os,
    app: "bs://" + "b".repeat(40),
    minutes: request.minutes,
    ceilingUsd: request.spend.max_usd,
    async claim(id) {
      if (reservation) return false;
      reservation = id;
      return true;
    },
    async bind(id, session) {
      assert.equal(id, reservation);
      owned = session;
    },
    async lookup(id) {
      if (log.journalUnavailable) throw new Error("private-journal-detail");
      return id === reservation && owned
        ? {
            tenant: this.tenant,
            runId: this.runId,
            attemptId: this.attemptId,
            reservation: id,
            sessionId: owned,
          }
        : undefined;
    },
  };
  const driver = createBrowserStackDriver(attempt, {
    async remote(options) {
      assert.equal(options.connectionRetryCount, 0);
      assert.equal((options.transformRequest as (req: RequestInit) => RequestInit)({}).redirect, "error");
      assert.equal((options.capabilities as Record<string, unknown>)["appium:app"], attempt.app);
      log.created++;
      if (log.providerLost) throw new Error("private-provider-response");
      return {
        sessionId,
        takeScreenshot: async () => makePng(40, 60).toString("base64"),
        getWindowRect: async () => ({ width: 40, height: 60 }),
        performActions: async () => {
          log.touched++;
        },
        releaseActions: async () => {},
      };
    },
    async fetch(url, init) {
      if (new URL(url).pathname === "/app-automate/plan.json") {
        return Response.json({
          automate_plan: "App Automate",
          parallel_sessions_running: log.slot ? 0 : 1,
          team_parallel_sessions_max_allowed: 1,
          parallel_sessions_max_allowed: 1,
          queued_sessions: 0,
        });
      }
      if (init.method === "DELETE") {
        assert.equal(url, "https://hub-cloud.browserstack.com/wd/hub/session/" + sessionId);
        log.stops++;
        log.stopped = true;
        return Response.json({ value: null });
      }
      assert.equal(url, "https://api-cloud.browserstack.com/app-automate/sessions/" + sessionId + ".json");
      if (!log.readable) return new Response(null, { status: 404 });
      return Response.json({
        automation_session: {
          hashed_id: sessionId,
          name: "odr-" + reservation,
          os: "android",
          os_version: request.os,
          device: log.foreign ? "different device" : request.model,
          app_details: { app_url: attempt.app },
          status: log.stopped ? (log.endConfirmed ? "done" : "passed") : "running",
        },
      });
    },
  });
  const opts = {
    home,
    drivers: { browserstack: driver },
    tenant: attempt.tenant,
    runId: attempt.runId,
    handleSignals: false,
  };
  return { home, opts, driver, log };
}

test("a bounded native Run drives its uploaded app and verifies exact session closure", async (t) => {
  const { opts, log } = journey(t);
  await assert.rejects(allocate(request, { ...opts, drivers: {} }), RouteRefusedError);
  await assert.rejects(allocate({ ...request, spend: { mode: "free-only" } }, opts), RouteRefusedError);
  await assert.rejects(
    allocate({ ...request, spend: { mode: "budget", max_usd: 0.12 } }, opts),
    RouteRefusedError,
  );
  await assert.rejects(allocate({ ...request, model: "Other phone" }, opts), /approved target/);
  log.slot = false;
  await assert.rejects(allocate(request, opts), /slot unconfirmed/);
  assert.equal(log.created, 0);
  log.slot = true;
  const session = await allocate(request, opts);
  log.journalUnavailable = true;
  await assert.rejects(session.screenshot(), /BrowserStack lease unavailable/);
  assert.equal(log.touched, 0);
  log.journalUnavailable = false;
  const shot = await session.screenshot();
  assert.equal(shot.width, 40);
  await session.tap(8, 12);
  await session.swipe({ x: 8, y: 12 }, { x: 9, y: 25 });
  assert.equal(log.touched, 2);
  const [receipt, duplicate] = await Promise.all([session.release(), session.release()]);
  assert.equal(receipt.id, duplicate.id);
  assert.equal(receipt.closure.status, "verified");
  assert.equal(receipt.usage?.usd_estimate, 0.05);
  assert.deepEqual([log.created, log.stops], [1, 1]);
  await assert.rejects(allocate(request, opts), /unconfirmed/);
  assert.equal(log.created, 1);
});

test("lost create and conflicting identity retain the gross ceiling without stopping another device", async (t) => {
  const lost = journey(t);
  lost.log.providerLost = true;
  await assert.rejects(allocate(request, lost.opts), /allocation or attempt binding unconfirmed/);
  const state = loadState(lost.home),
    row = state.reservations[0]!;
  assert.equal(row.status, "closure_unverified");
  assert.equal(state.usage[0]?.usd, 0.05);
  await assert.rejects(allocate(request, lost.opts));
  assert.equal(lost.log.created, 1);
  assert.ok(!JSON.stringify(state).includes("private-provider-response"));
  const env = journey(t);
  const session = await allocate(request, env.opts);
  env.log.foreign = true;
  const receipt = await session.release();
  assert.equal(receipt.closure.status, "unverified");
  assert.equal(env.log.stops, 0);
  env.log.foreign = false;
  env.log.readable = false;
  const now = new Date(Date.now() + 1800000);
  assert.equal((await sweep({ ...env.opts, now }))[0]?.action, "closure_unverified");
  assert.equal(env.log.stops, 0);
  env.log.readable = true;
  assert.equal((await sweep({ ...env.opts, now }))[0]?.action, "closed");
  assert.equal(env.log.stops, 1);
});

test("an unconfirmed test label preserves the reservation for the recovery sweep", async (t) => {
  const env = journey(t);
  const session = await allocate(request, env.opts);
  env.log.endConfirmed = false;
  const receipt = await session.release();
  assert.equal(receipt.closure.status, "unverified");
  env.log.endConfirmed = true;
  const repaired = await sweep({
    ...env.opts,
    now: new Date(Date.now() + 1800000),
  });
  assert.equal(repaired[0]?.action, "closed");
  assert.equal(env.log.stops, 1);
});
