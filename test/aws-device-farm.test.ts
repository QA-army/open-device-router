import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { emptyState, loadState, saveState } from "../src/core/ledger.js";
import { loadRegistry } from "../src/registry/load.js";
import { allocate, sweep, RouteRefusedError, SessionError } from "../src/session/session.js";
import { createDeviceFarmCli, meteredDeviceMinutes, type DeviceFarmApi, type RemoteSession } from "../src/session/drivers/aws-device-farm-api.js";
import { createAwsDeviceFarmDriver, POLL_DEADLINE_MS, sweepDeviceFarm, type DeviceControls } from "../src/session/drivers/aws-device-farm.js";
import { reconcile } from "../src/session/reconcile.js";
import type { DriverModule } from "../src/session/types.js";
import { makePng } from "./fixtures/fake-driver.js";

const { providers } = loadRegistry();
const aws = providers.find((p) => p.id === "aws-device-farm")!;
const SECRET = "SECRET_VALUE_DO_NOT_LEAK";
const CREDS: NodeJS.ProcessEnv = {
  AWS_ACCESS_KEY_ID: "AKIA_TEST",
  AWS_SECRET_ACCESS_KEY: SECRET,
  AWS_DEVICE_FARM_PROJECT_ARN: "arn:aws:devicefarm:us-west-2:000000000000:project:11111111-1111-1111-1111-111111111111",
};

function homeWithReconcile(): string {
  const h = mkdtempSync(join(tmpdir(), "odr-aws-"));
  const s = emptyState();
  s.connections["aws-device-farm"] = { connected_at: new Date(Date.now() - 86_400_000).toISOString() };
  s.reconciliations.push({
    provider: "aws-device-farm",
    at: new Date().toISOString(),
    period: "one_time",
    provider_minutes: 0,
    local_minutes: 0,
    trial_total: 1000,
  });
  saveState(s, h);
  return h;
}

function controls(): DeviceControls {
  return {
    async screenshot() {
      const png = makePng(40, 80);
      return { png, width: 40, height: 80, input: { width: 20, height: 40 } };
    },
    async tap() {},
    async type() {},
    async swipe() {},
    async key() {},
    async launch() {},
    async close() {},
  };
}

interface Fake {
  api: DeviceFarmApi;
  calls: string[];
  status: string;
  metered?: number;
  devices: { arn: string; name: string; platform: string; os: string; availability: string; type: string; remoteAccessEnabled: boolean }[];
}

function fakeApi(): Fake {
  const calls: string[] = [];
  const fake: Fake = {
    calls,
    status: "RUNNING",
    metered: 1,
    devices: [{ arn: "device-1", name: "Pixel", platform: "ANDROID", os: "14", availability: "AVAILABLE", type: "PHYSICAL", remoteAccessEnabled: true }],
    api: {
      async getAccountSettings() { return { trialMinutes: { total: 1000, remaining: 1000 } }; },
      async listProjects() {
        calls.push("listProjects");
        return { projects: [{ arn: CREDS.AWS_DEVICE_FARM_PROJECT_ARN! }] };
      },
      async listDevices(input) {
        calls.push(`listDevices:${input.filters?.map((f) => f.values.join(",")).join("|")}`);
        return { devices: fake.devices };
      },
      async createUpload() {
        calls.push("createUpload");
        return { upload: { arn: "upload-1", url: `https://uploads.example/presigned?X-Amz-Signature=${SECRET}`, status: "INITIALIZED" } };
      },
      async getUpload(arn) {
        calls.push("getUpload");
        if (calls.includes(`deleteUpload:${arn}`)) throw Object.assign(new Error("not found"), { code: "provider_not_found" });
        return { upload: { arn: "upload-1", status: "SUCCEEDED" } };
      },
      async deleteUpload(arn) {
        calls.push(`deleteUpload:${arn}`);
      },
      async createRemoteAccessSession(input) {
        calls.push(`createSession:${input.configuration.billingMethod}:${input.deviceArn}:${input.appArn ?? ""}`);
        return { remoteAccessSession: { arn: "session-1", status: "PENDING", device: { name: "Pixel", os: "14" } } };
      },
      async getRemoteAccessSession() {
        calls.push("getSession");
        const row: RemoteSession = { arn: "session-1", status: fake.status, device: fake.devices[0], deviceMinutes: fake.metered === undefined ? undefined : { metered: fake.metered } };
        return { remoteAccessSession: row };
      },
      async stopRemoteAccessSession() {
        calls.push("stopSession");
        fake.status = "COMPLETED";
        return { remoteAccessSession: { arn: "session-1", status: fake.status, deviceMinutes: { metered: fake.metered } } };
      },
      async listRemoteAccessSessions() {
        return { remoteAccessSessions: [] };
      },
      async listRuns() {
        return { runs: [] };
      },
    },
  };
  return fake;
}

function moduleFor(fake: Fake): DriverModule {
  return {
    create: () =>
      createAwsDeviceFarmDriver({
        api: fake.api,
        env: CREDS,
        sleep: async () => {},
        putFile: async (url) => {
          fake.calls.push(`put:${url.includes(SECRET) ? "secret-url" : "url"}`);
        },
        controls: () => controls(),
      }),
    sweep: (locator, env) => sweepDeviceFarm(locator, env, fake.api),
  };
}

test("AWS free-only allocate is refused before any Device Farm call when minutes are unconfirmed", async () => {
  const h = mkdtempSync(join(tmpdir(), "odr-aws-"));
  const s = emptyState();
  s.connections["aws-device-farm"] = { connected_at: new Date().toISOString() };
  saveState(s, h);
  const fake = fakeApi();
  await assert.rejects(
    allocate({ surface: "android-real", minutes: 5 }, { home: h, providers, drivers: { "aws-device-farm": moduleFor(fake) }, handleSignals: false }),
    (e: RouteRefusedError) => e.code === "route_refused",
  );
  assert.deepEqual(fake.calls, []);
  assert.equal(loadState(h).reservations.length, 0);
});

test("a mocked Device Farm session uploads, starts metered, stops, deletes, and writes a receipt", async () => {
  const h = homeWithReconcile();
  const fake = fakeApi();
  const s = await allocate(
    { surface: "android-real", minutes: 5, build_format: "apk" },
    {
      home: h,
      providers,
      drivers: { "aws-device-farm": moduleFor(fake) },
      handleSignals: false,
      launch: false,
      build: { format: "apk", path: "/tmp/app.apk", app_id: "com.example.app" },
    },
  );
  assert.equal(s.device.model, "Pixel");
  assert.equal(s.device.confirmed_by, "provider_api");
  assert.ok(fake.calls.indexOf("createUpload") < fake.calls.indexOf("createSession:METERED:device-1:upload-1"));
  const locator = loadState(h).reservations[0]!.locator!;
  assert.equal(locator.session_arn, "session-1");
  assert.equal(locator.upload_arn, "upload-1");
  assert.equal(JSON.stringify(locator).includes(SECRET), false);
  const receipt = await s.release();
  assert.equal(receipt.outcome, "ok");
  assert.equal(receipt.closure.status, "verified");
  assert.equal(receipt.usage?.provider_minutes, 1);
  assert.equal(receipt.schema, "odr.receipt/v1");
  const text = JSON.stringify(receipt) + readFileSync(s.receiptFile, "utf8");
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes("presigned"), false);
  assert.ok(fake.calls.includes("stopSession"));
  assert.ok(fake.calls.includes("deleteUpload:upload-1"));
  assert.equal(loadState(h).reservations[0]!.status, "closed");
});

test("an unavailable physical device is refused before build upload", async () => {
  const h = homeWithReconcile();
  const fake = fakeApi();
  // No physical match. Even an otherwise matching emulator must never produce a physical receipt.
  fake.devices[0]!.type = "VIRTUAL";
  await assert.rejects(
    allocate(
      { surface: "android-real", minutes: 5, build_format: "apk" },
      { home: h, providers, drivers: { "aws-device-farm": moduleFor(fake) }, handleSignals: false, build: { format: "apk", path: "/tmp/app.apk" } },
    ),
    (e: SessionError) => e.receipt?.outcome === "failed",
  );
  assert.equal(fake.calls.includes("createSession:METERED:device-1:upload-1"), false);
  assert.ok(!fake.calls.includes("createUpload"));
  assert.ok(!fake.calls.includes("deleteUpload:upload-1"));
  assert.notEqual(loadState(h).reservations[0]!.status, "active");
});

test("cancel releases the remote session", async () => {
  const h = homeWithReconcile();
  const fake = fakeApi();
  fake.devices[0] = { ...fake.devices[0]!, name: "iPhone", platform: "IOS", os: "18" };
  const s = await allocate({ surface: "ios-real", minutes: 5 }, { home: h, providers, drivers: { "aws-device-farm": moduleFor(fake) }, handleSignals: false });
  const receipt = await s.release("cancelled");
  assert.equal(receipt.outcome, "cancelled");
  assert.ok(fake.calls.includes("stopSession"));
  assert.ok(fake.calls.some((c) => c.startsWith("listDevices:IOS")));
});

test("unverified closure keeps the reservation when Device Farm never reports COMPLETED", async () => {
  const h = homeWithReconcile();
  const fake = fakeApi();
  fake.api.stopRemoteAccessSession = async () => {
    fake.calls.push("stopSession");
    return { remoteAccessSession: { arn: "session-1", status: "RUNNING" } };
  };
  const s = await allocate({ surface: "android-real", minutes: 5 }, { home: h, providers, drivers: { "aws-device-farm": moduleFor(fake) }, handleSignals: false });
  const receipt = await s.release();
  assert.equal(receipt.closure.status, "unverified");
  assert.equal(loadState(h).reservations[0]!.status, "closure_unverified");
});

test("without an interactor the driver does not create a metered session", async () => {
  const fake = fakeApi();
  const driver = createAwsDeviceFarmDriver({ api: fake.api, env: CREDS, sleep: async () => {}, controls: null });
  await assert.rejects(
    driver.allocate({
      reservation: "r_test",
      request: { surface: "android-real", minutes: 5 },
      provider: aws,
      control: aws.control!,
      profile: aws.profiles![1]!,
      minutes: 5,
      tenant: "t",
      run_id: "run",
      env: CREDS,
      log: () => {},
      onLocator: () => {},
    }),
    (e: Error & { code?: string }) => e.code === "interaction_unavailable",
  );
  assert.equal(fake.calls.includes("createSession:METERED:device-1:"), false);
});

test("heartbeat stops the session when the reserved minutes are used up", async () => {
  let t = 1_000_000;
  const fake = fakeApi();
  const driver = createAwsDeviceFarmDriver({
    api: fake.api,
    env: CREDS,
    sleep: async () => {},
    now: () => t,
    controls: () => controls(),
  });
  await driver.allocate({
    reservation: "r_cap",
    request: { surface: "android-real", minutes: 10 },
    provider: aws,
    control: aws.control!,
    profile: aws.profiles![1]!,
    minutes: 10,
    tenant: "t",
    run_id: "run",
    env: CREDS,
    log: () => {},
    onLocator: () => {},
  });
  t += 10 * 60_000;
  await assert.rejects(driver.heartbeat(), (e: Error & { code?: string }) => e.code === "free_minutes_cap");
  assert.ok(fake.calls.includes("stopSession"));
});

test("metered minutes sum sessions and runs, and refuse when a session is still open or unmetered-unknown", async () => {
  const api = fakeApi().api;
  api.listProjects = async () => ({ projects: [{ arn: "p1" }] });
  api.listRemoteAccessSessions = async () => ({
    remoteAccessSessions: [
      { arn: "s1", status: "COMPLETED", billingMethod: "METERED", deviceMinutes: { metered: 4 } },
      { arn: "s2", status: "COMPLETED", billingMethod: "UNMETERED", deviceMinutes: { metered: 0, unmetered: 80 } },
    ],
  });
  api.listRuns = async () => ({ runs: [{ arn: "run-1", status: "COMPLETED", deviceMinutes: { metered: 6 } }] });
  assert.equal(await meteredDeviceMinutes(api), 10);

  api.listRemoteAccessSessions = async () => ({ remoteAccessSessions: [{ arn: "s3", status: "RUNNING", deviceMinutes: { metered: 1 } }] });
  await assert.rejects(meteredDeviceMinutes(api), (e: Error & { code?: string }) => e.code === "usage_unconfirmed");

  api.listRemoteAccessSessions = async () => ({ remoteAccessSessions: [{ arn: "s4", status: "COMPLETED" }] });
  await assert.rejects(meteredDeviceMinutes(api), (e: Error) => /no metered deviceMinutes/.test(e.message));
});

test("reconcile records the Device Farm total and a later route sees the reduced trial", async () => {
  const h = mkdtempSync(join(tmpdir(), "odr-aws-"));
  const s = emptyState();
  s.connections["aws-device-farm"] = { connected_at: "2026-11-01T00:00:00.000Z" };
  saveState(s, h);
  const api = fakeApi().api;
  api.listProjects = async () => ({ projects: [{ arn: "p1" }] });
  api.listRemoteAccessSessions = async () => ({
    remoteAccessSessions: [{ arn: "s1", status: "COMPLETED", billingMethod: "METERED", deviceMinutes: { metered: 40 } }],
  });
  api.listRuns = async () => ({ runs: [] });
  const rec = await reconcile(aws, { home: h, deviceFarm: api, now: new Date("2026-11-26T12:00:00Z") });
  assert.equal(rec.provider_minutes, 40);
  assert.equal(rec.trial_total, 1000);
  assert.equal(rec.period, "one_time");
  assert.equal(rec.added_minutes, 40);
  const state = loadState(h);
  assert.equal(state.usage[0]!.source, "provider");
  assert.equal(state.usage[0]!.amount, 40);
  api.getAccountSettings = async () => ({ trialMinutes: { total: 250, remaining: 6 } });
  const refreshed = await reconcile(aws, { home: h, deviceFarm: api, now: new Date("2026-11-26T12:01:00Z") });
  assert.equal(refreshed.provider_minutes, 244);
  assert.equal(refreshed.trial_total, 250);
  api.getAccountSettings = async () => ({});
  await assert.rejects(reconcile(aws, { home: h, deviceFarm: api, now: new Date("2026-11-26T12:02:00Z") }), /trial total/);
  assert.equal(loadState(h).connections[aws.id]?.reconciliation_failed_at, "2026-11-26T12:02:00.000Z");
});

test("the AWS CLI client puts no credential in the argument list", async () => {
  let seen: string[] = [];
  const cli = createDeviceFarmCli(CREDS, async (args) => {
    seen = args;
    return { projects: [], nextToken: undefined };
  });
  await cli.listProjects();
  assert.deepEqual(seen.slice(0, 6), ["devicefarm", "list-projects", "--region", "us-west-2", "--output", "json"]);
  assert.equal(seen.join(" ").includes(SECRET), false);
  assert.equal(seen.join(" ").includes("AKIA_TEST"), false);
});

test("sweep stops a session left in the locator", async () => {
  const h = homeWithReconcile();
  const fake = fakeApi();
  const project = CREDS.AWS_DEVICE_FARM_PROJECT_ARN!;
  const session = project.replace(":project:", ":session:") + "/fixture-session";
  const upload = project.replace(":project:", ":upload:") + "/fixture-upload";
  fake.api.getRemoteAccessSession = async () => ({ remoteAccessSession: { arn: session, name: "owned", status: fake.status } });
  const state = loadState(h);
  state.reservations.push({
    id: "r_00000000000000cc",
    provider: "aws-device-farm",
    allowance: 0,
    surface: "android-real",
    minutes: 5,
    amount: 5,
    usd: 0,
    created_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
    expires_at: new Date(Date.now() - 1000).toISOString(),
    owner: { pid: 999999, host: "elsewhere" },
    status: "active",
    locator: { driver: "aws-device-farm", session_arn: session, session_name: "owned", upload_arn: upload, uploaded_by_odr: true, project_arn: project },
  });
  saveState(state, h);
  const res = await sweep({ home: h, env: CREDS, providers, drivers: { "aws-device-farm": moduleFor(fake) } });
  assert.equal(res[0]!.action, "closed");
  assert.ok(fake.calls.includes("stopSession"));
  assert.ok(fake.calls.includes(`deleteUpload:${upload}`));
});

test("Device Farm does not stage a simulator or a cross-platform app for a physical iPhone", async () => {
  const h = homeWithReconcile();
  const fake = fakeApi();
  await assert.rejects(allocate(
    { surface: "ios-real", minutes: 5 },
    { home: h, providers, drivers: { "aws-device-farm": moduleFor(fake) }, handleSignals: false,
      build: { format: "apk", path: "/fixture/sample.apk" } },
  ));
  assert.deepEqual(fake.calls, []);
});

test("a borrowed native build survives normal release", async () => {
  const h = homeWithReconcile();
  const fake = fakeApi();
  const s = await allocate({ surface: "android-real", minutes: 1 }, {
    home: h, providers, drivers: { "aws-device-farm": moduleFor(fake) }, handleSignals: false,
    build: { format: "apk", provider_build_id: "upload-1", app_id: "army.qa.fixture" },
  });
  const receipt = await s.release();
  assert.equal(receipt.closure.status, "verified");
  assert.ok(!fake.calls.some(c => c.startsWith("deleteUpload")));
});

test("an upload still present after deletion keeps cleanup unverified", async () => {
  const h = homeWithReconcile();
  const fake = fakeApi();
  fake.api.getUpload = async () => ({ upload: { arn: "upload-1", status: "SUCCEEDED" } });
  const s = await allocate({ surface: "android-real", minutes: 1 }, {
    home: h, providers, drivers: { "aws-device-farm": moduleFor(fake) }, handleSignals: false,
    build: { format: "apk", path: "/fixture/sample.apk", app_id: "army.qa.fixture" },
  });
  assert.equal((await s.release()).closure.status, "unverified");
  assert.ok(fake.calls.includes("stopSession"));
});

test("Device Farm sweeper makes no mutation for a foreign project or different device", async () => {
  const fake = fakeApi();
  const project = CREDS.AWS_DEVICE_FARM_PROJECT_ARN!;
  const session = project.replace(":project:", ":session:") + "/fixture-session";
  for (const owner of [project.replace("11111111", "22222222"), project]) {
    const result = await sweepDeviceFarm({ project_arn: owner, session_arn: session, device_arn: "different-device" }, CREDS, fake.api);
    assert.equal(result.status, "unverified");
  }
  assert.ok(!fake.calls.some(c => c.startsWith("stop") || c.startsWith("delete")));
});

test("Device Farm sweeper stops only an owned pending session found by its reservation name", async () => {
  const fake = fakeApi();
  const project = CREDS.AWS_DEVICE_FARM_PROJECT_ARN!;
  const mine = project.replace(":project:", ":session:") + "/pending";
  const foreign = project.replace("11111111", "22222222").replace(":project:", ":session:") + "/other";
  const stopped: string[] = [];
  fake.api.listRemoteAccessSessions = async () => ({ remoteAccessSessions: [
    { arn: mine, status: "RUNNING", name: "odr-r_1" }, { arn: foreign, status: "RUNNING", name: "odr-r_1" },
    { arn: project.replace(":project:", ":session:") + "/else", status: "RUNNING", name: "odr-r_2" },
  ] });
  fake.api.stopRemoteAccessSession = async (arn: string) => { stopped.push(arn); return { remoteAccessSession: { arn, status: "STOPPING" } }; };
  const result = await sweepDeviceFarm({ project_arn: project, session_pending: true, session_name: "odr-r_1" }, CREDS, fake.api);
  assert.equal(result.status, "unverified");
  assert.deepEqual(stopped, [mine]);
  const nameless = await sweepDeviceFarm({ project_arn: project, session_pending: true }, CREDS, fake.api);
  assert.equal(nameless.status, "unverified");
  assert.deepEqual(stopped, [mine]);
});

function allocateCtx() {
  return {
    reservation: "r_poll",
    request: { surface: "android-real" as const, minutes: 5 },
    provider: aws,
    control: aws.control!,
    profile: aws.profiles![1]!,
    minutes: 5,
    tenant: "t",
    run_id: "run",
    env: CREDS,
    log: () => {},
    onLocator: () => {},
  };
}

test("Device Farm session poll uses exponential backoff (250->500->1000->2000->2500ms), clamps to the 10 min deadline, and fails closed", async (t) => {
  await t.test("backoff progression reaches the 2500ms cap and stops as soon as the session is RUNNING", async (t) => {
    const start = Date.parse("2026-01-08T15:00:00Z");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    const fake = fakeApi();
    const callTimes: number[] = [];
    fake.api.getRemoteAccessSession = async () => {
      callTimes.push(Date.now() - start);
      fake.calls.push("getSession");
      const ready = callTimes.length >= 6;
      return { remoteAccessSession: { arn: "session-1", status: ready ? "RUNNING" : "PENDING", device: fake.devices[0] } };
    };
    const driver = createAwsDeviceFarmDriver({ api: fake.api, env: CREDS, controls: () => controls() });
    let settled = false;
    const pending = driver.allocate(allocateCtx()).then((allocated) => { settled = true; return allocated; });
    for (const step of [250, 500, 1000, 2000, 2500]) {
      await setImmediate();
      assert.equal(settled, false);
      t.mock.timers.tick(step);
    }
    await setImmediate();
    const allocated = await pending;
    assert.equal(allocated.device.confirmed_by, "provider_api");
    assert.deepEqual(callTimes.slice(0, 6), [0, 250, 750, 1750, 3750, 6250]);
  });

  await t.test("clamps the final sleep to the exact 10 min deadline with bounded polls when the session never starts", async (t) => {
    const start = Date.parse("2026-01-08T15:00:00Z");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    const fake = fakeApi();
    fake.status = "PENDING";
    const callTimes: number[] = [];
    fake.api.getRemoteAccessSession = async () => {
      callTimes.push(Date.now() - start);
      fake.calls.push("getSession");
      return { remoteAccessSession: { arn: "session-1", status: "PENDING", device: fake.devices[0] } };
    };
    const driver = createAwsDeviceFarmDriver({ api: fake.api, env: CREDS, controls: () => controls() });
    let caught: unknown;
    const pending = driver.allocate(allocateCtx()).catch((e) => { caught = e; });
    // 250+500+1000+2000 = 3750; 238 * 2500 = 595000 (total 598750); final clamped sleep = 1250 (total 600000).
    const steps = [250, 500, 1000, 2000, ...Array.from({ length: 238 }, () => 2500), 1250];
    for (const step of steps) {
      await setImmediate();
      assert.equal(caught, undefined);
      t.mock.timers.tick(step);
    }
    await setImmediate();
    await pending;
    assert.ok(caught instanceof Error);
    assert.match((caught as Error).message, /remote access session did not reach RUNNING/);
    assert.equal(Date.now() - start, POLL_DEADLINE_MS);
    assert.equal(callTimes.at(-1), POLL_DEADLINE_MS);
    assert.equal(callTimes.length, 244);
  });

  await t.test("FAILED and ERRORED stop immediately without another sleep", async (t) => {
    for (const status of ["FAILED", "ERRORED"] as const) {
      const fake = fakeApi();
      fake.status = status;
      const driver = createAwsDeviceFarmDriver({ api: fake.api, env: CREDS, sleep: async () => { throw new Error("slept after terminal status"); }, controls: () => controls() });
      await assert.rejects(driver.allocate(allocateCtx()), (e: Error) => e.message === `remote access session ${status}`);
    }
  });

  await t.test("a RUNNING session on a different device still fails closed", async () => {
    const fake = fakeApi();
    fake.api.getRemoteAccessSession = async () => ({
      remoteAccessSession: { arn: "session-1", status: "RUNNING", device: { ...fake.devices[0]!, arn: "other-device" } },
    });
    const driver = createAwsDeviceFarmDriver({ api: fake.api, env: CREDS, sleep: async () => {}, controls: () => controls() });
    await assert.rejects(driver.allocate(allocateCtx()), /did not confirm the selected physical device/);
  });
});

test("Device Farm upload poll uses the same exponential backoff and deadline clamp", async (t) => {
  await t.test("upload backoff reaches SUCCEEDED on the 2500ms cap", async (t) => {
    const start = Date.parse("2026-01-08T15:00:00Z");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    const fake = fakeApi();
    const callTimes: number[] = [];
    fake.api.getUpload = async () => {
      callTimes.push(Date.now() - start);
      fake.calls.push("getUpload");
      return { upload: { arn: "upload-1", status: callTimes.length >= 6 ? "SUCCEEDED" : "PROCESSING" } };
    };
    const driver = createAwsDeviceFarmDriver({
      api: fake.api,
      env: CREDS,
      putFile: async () => {},
      controls: () => controls(),
    });
    let settled = false;
    const pending = driver.prepareBuild!(
      { format: "apk", path: "/tmp/app.apk", app_id: "com.example.app" },
      allocateCtx(),
    ).then((arn) => { settled = true; return arn; });
    for (const step of [250, 500, 1000, 2000, 2500]) {
      await setImmediate();
      assert.equal(settled, false);
      t.mock.timers.tick(step);
    }
    await setImmediate();
    assert.equal(await pending, "upload-1");
    assert.deepEqual(callTimes, [0, 250, 750, 1750, 3750, 6250]);
  });
});
