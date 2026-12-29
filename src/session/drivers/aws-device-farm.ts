import { osMatches } from "../../core/router.js";
import { attachDeviceFarmAppium, loadDeviceFarmAppium, validateNativeTarget } from "./aws-device-farm-appium.js";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Key } from "../../core/types.js";
import type { AllocateContext, Allocated, BuildSource, ClosureResult, Driver, DriverModule, Locator, Point, Screenshot } from "../types.js";
import {
  awsCredentialGaps,
  createDeviceFarmCli,
  type DeviceFarmApi,
  type DeviceRow,
  type RemoteSession,
} from "./aws-device-farm-api.js";

/** Upload processing and session start. AWS documents waits of up to 10 minutes. */
export const POLL_DEADLINE_MS = 600_000;
const POLL_BACKOFF_MS = [250, 500, 1_000, 2_000, 2_500] as const;

// ODR owns a single Device Farm lease. WebdriverIO attaches to the managed endpoint from that lease's
// IAM-authenticated GetRemoteAccessSession response. https://docs.aws.amazon.com/devicefarm/latest/developerguide/appium-endpoint-interaction.html

export interface DeviceControls {
  screenshot(): Promise<Screenshot>;
  tap(p: Point, opts?: { durationMs?: number }): Promise<void>;
  type(text: string): Promise<void>;
  swipe(from: Point, to: Point, opts?: { durationMs?: number }): Promise<void>;
  key(k: Key): Promise<void>;
  launch(appId: string): Promise<void>;
  close(): Promise<void>;
}

export interface DeviceFarmDriverDeps {
  api?: DeviceFarmApi;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  putFile?: (url: string, file: string, contentType: string) => Promise<void>;
  /** Optional injected interactor. Explicit null disables interaction and refuses before staging. */
  controls?: ((session: RemoteSession) => DeviceControls) | null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function putFile(url: string, file: string, contentType: string): Promise<void> {
  const body = readFileSync(file);
  const target = new URL(url);
  if (target.protocol !== "https:" || target.username || target.password || target.hash || !/(^|\.)s3(?:\.dualstack\.[a-z0-9-]+|[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(target.hostname)) {
    throw new Error("Device Farm did not return an HTTPS S3 upload destination");
  }
  const res = await fetch(target, { method: "PUT", redirect: "error", body, headers: { "Content-Type": contentType }, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`Device Farm upload PUT returned ${res.status}`);
}

function contentType(format: string): string {
  return format === "apk" ? "application/vnd.android.package-archive" : "application/octet-stream";
}

function uploadType(format: string): "ANDROID_APP" | "IOS_APP" {
  if (format === "apk") return "ANDROID_APP";
  if (format === "ipa") return "IOS_APP";
  throw new Error(`Device Farm remote access accepts apk or ipa, not ${format}`);
}

function platformFilter(platform: string): "ANDROID" | "IOS" {
  return platform === "android" ? "ANDROID" : "IOS";
}

function projectOwns(project: string, arn: string | undefined, kind: "upload" | "session"): boolean {
  if (!/^arn:aws:devicefarm:us-west-2:\d{12}:project:[A-Za-z0-9-]+$/.test(project)) return false;
  const prefix = project.replace(":project:", `:${kind}:`) + "/";
  const suffix = kind === "session" ? /^[A-Za-z0-9-]+(?:\/[0-9]+)?$/ : /^[A-Za-z0-9-]+$/;
  return typeof arn === "string" && arn.startsWith(prefix) && suffix.test(arn.slice(prefix.length));
}

async function removeOwnedUpload(api: DeviceFarmApi, arn: string): Promise<boolean> {
  try {
    await api.deleteUpload(arn);
    await api.getUpload(arn);
  } catch (error) { return (error as { code?: string }).code === "provider_not_found"; }
  return false;
}

export function createAwsDeviceFarmDriver(deps: DeviceFarmDriverDeps = {}): Driver {
  let env = deps.env ?? process.env;
  let appium: Awaited<ReturnType<typeof loadDeviceFarmAppium>> | undefined;
  const now = deps.now ?? Date.now;
  const wait = deps.sleep ?? sleep;
  const send = deps.putFile ?? putFile;
  let api = deps.api;
  let uploadArn: string | undefined;
  let ownsUpload = false;
  let unknownUpload = false;
  let uncertainSession = false;
  let sessionArn: string | undefined;
  let deviceArn: string | undefined;
  let selected: DeviceRow | undefined;
  let projectArn = "";
  let controls: DeviceControls | undefined;
  let finalSession: RemoteSession | undefined;
  let startedAt = 0;
  let minutes = 0;
  let released = false;
  let sawCompleted = false;
  let uploadRemoved = true;
  let sessionName: string | undefined;

  const client = (): DeviceFarmApi => {
    api ??= createDeviceFarmCli(env);
    return api;
  };

  const requireCreds = () => {
    const missing = awsCredentialGaps(env);
    if (missing.length) {
      throw Object.assign(new Error(`AWS Device Farm credentials are incomplete (${missing.join(", ")}). odr does not read credential values.`), { code: "missing_credentials" });
    }
    projectArn = env.AWS_DEVICE_FARM_PROJECT_ARN ?? "";
  };

  const locator = (extra: Locator = {}): Locator => ({
    driver: "aws-device-farm",
    project_arn: projectArn,
    region: env.AWS_DEVICE_FARM_REGION || "us-west-2",
    ...(uploadArn ? { upload_arn: uploadArn, uploaded_by_odr: ownsUpload } : {}),
    ...(uncertainSession ? { session_pending: true } : {}),
    ...(unknownUpload ? { upload_pending: true } : {}),
    ...(sessionName ? { session_name: sessionName } : {}),
    ...(sessionArn ? { session_arn: sessionArn } : {}),
    ...(deviceArn ? { device_arn: deviceArn } : {}),
    ...extra,
  });

  const preflight = async (ctx: AllocateContext) => {
    env = deps.env ?? ctx.env;
    requireCreds();
    validateNativeTarget(ctx);
    if (deps.controls === null) throw Object.assign(new Error("Device Farm interaction is disabled"), { code: "interaction_unavailable" });
    if (!deps.controls) {
      if (!/^arn:aws:devicefarm:us-west-2:\d{12}:project:[A-Za-z0-9-]+$/.test(projectArn) || (env.AWS_DEVICE_FARM_REGION && env.AWS_DEVICE_FARM_REGION !== "us-west-2")) {
        throw new Error("Device Farm requires its scoped mobile project in us-west-2");
      }
      if (ctx.build && !ctx.build.app_id) throw new Error("Device Farm needs the frozen app package or bundle ID, passed as --app-id");
      appium ??= await loadDeviceFarmAppium();
    }
  };

  const selectDevice = async (ctx: AllocateContext): Promise<DeviceRow> => {
    const want = platformFilter(ctx.profile.platform);
    const model = ctx.profile.model !== "*" ? ctx.profile.model.toLowerCase() : ctx.request.model?.toLowerCase();
    const tokens = new Set<string>();
    let cursor: string | undefined;
    let partialMatch: DeviceRow | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await client().listDevices({ arn: projectArn, filters: [
        { attribute: "PLATFORM", operator: "EQUALS", values: [want] },
        { attribute: "DEVICE_TYPE", operator: "EQUALS", values: ["PHYSICAL"] },
        // AVAILABILITY accepts one value per filter. Keep HIGHLY_AVAILABLE devices by checking it below.
        { attribute: "REMOTE_ACCESS_ENABLED", operator: "EQUALS", values: ["TRUE"] },
      ] }, cursor);
      // The documented DEVICE_TYPE filter establishes physical inventory even when the returned row omits type.
      const matching = page.devices.filter(d => d.arn && d.platform === want && (!d.type || d.type === "PHYSICAL")
        && (d.availability === "AVAILABLE" || d.availability === "HIGHLY_AVAILABLE") && d.remoteAccessEnabled === true
        && (!model || (d.name ?? d.model ?? "").toLowerCase().includes(model)) && osMatches(d.os ?? "", ctx.request.os));
      const exact = matching.find(d => !model || (d.name ?? d.model ?? "").toLowerCase() === model);
      if (exact) return exact;
      partialMatch ??= matching[0];
      if (!page.nextToken || tokens.has(page.nextToken)) break;
      tokens.add(page.nextToken);
      cursor = page.nextToken;
    }
    if (partialMatch) return partialMatch;
    throw new Error(`Device Farm found no available matching physical ${want} device`);
  };

  const poll = async (read: () => Promise<string | undefined>, want: string, label: string): Promise<void> => {
    // Device Farm can take several minutes to process an upload or start a session.
    const deadline = now() + POLL_DEADLINE_MS;
    let status: string | undefined;
    let attempt = 0;
    for (;;) {
      status = await read();
      if (status === want) return;
      if (status === "FAILED" || status === "ERRORED") throw new Error(`${label} ${status}`);
      const remaining = deadline - now();
      if (remaining <= 0) break;
      const waitMs = POLL_BACKOFF_MS[Math.min(attempt++, POLL_BACKOFF_MS.length - 1)]!;
      await wait(Math.min(waitMs, remaining));
    }
    throw new Error(`${label} did not reach ${want} (last status ${status ?? "unknown"})`);
  };

  return {
    name: "aws-device-farm",

    async prepareBuild(build, ctx) {
      await preflight(ctx);
      if (!build.path) throw new Error("Device Farm upload needs a local apk or ipa path");
      selected = await selectDevice(ctx);
      unknownUpload = true;
      ctx.onLocator(locator());
      const created = await client().createUpload({
        projectArn,
        name: basename(build.path),
        type: uploadType(build.format),
        contentType: contentType(build.format),
      });
      if (!deps.controls && !projectOwns(projectArn, created.upload?.arn, "upload")) throw new Error("Device Farm returned an upload outside the owned project");
      uploadArn = created.upload?.arn;
      ownsUpload = true;
      unknownUpload = !uploadArn;
      ctx.onLocator(locator());
      if (!uploadArn || !created.upload?.url) throw new Error("Device Farm CreateUpload did not return an upload ARN and URL");
      await send(created.upload.url, build.path, contentType(build.format));
      await poll(async () => (await client().getUpload(uploadArn!)).upload?.status, "SUCCEEDED", "upload");
      return uploadArn;
    },

    async allocate(ctx: AllocateContext): Promise<Allocated> {
      await preflight(ctx);
      minutes = ctx.minutes;
      if (ctx.prepared_build) uploadArn = ctx.prepared_build;
      ctx.onLocator(locator());
      if (uploadArn && !deps.controls) {
        if (!projectOwns(projectArn, uploadArn, "upload")) throw new Error("Device Farm build is outside the owned project");
        const { upload } = await client().getUpload(uploadArn);
        if (upload?.arn !== uploadArn || upload.status !== "SUCCEEDED" || upload.type !== uploadType(ctx.build?.format ?? "")) {
          throw new Error("Device Farm did not confirm the frozen build for the requested platform");
        }
      }
      const want = platformFilter(ctx.profile.platform);
      const device = selected ?? await selectDevice(ctx);
      deviceArn = device.arn;
      ctx.onLocator(locator());
      sessionName = `odr-${ctx.reservation}`;
      uncertainSession = true;
      ctx.onLocator(locator());
      // Count from the create request once Device Farm returns a session: pending time and a session
      // that later fails identity checks may bill. A create that throws leaves closure unverified.
      const requestedAt = now();
      const created = await client().createRemoteAccessSession({
        projectArn,
        deviceArn,
        ...(uploadArn ? { appArn: uploadArn } : {}),
        name: sessionName,
        interactionMode: "INTERACTIVE",
        configuration: { billingMethod: "METERED" },
      });
      if (!deps.controls && !projectOwns(projectArn, created.remoteAccessSession?.arn, "session")) throw new Error("Device Farm did not return the owned project session");
      sessionArn = created.remoteAccessSession?.arn;
      if (!sessionArn) throw new Error("Device Farm did not return a remote access session ARN");
      startedAt = requestedAt;
      uncertainSession = false;
      ctx.onLocator(locator());
      await poll(async () => (await client().getRemoteAccessSession(sessionArn!)).remoteAccessSession?.status, "RUNNING", "remote access session");
      const live = (await client().getRemoteAccessSession(sessionArn)).remoteAccessSession;
      if (live.arn !== sessionArn || live.status !== "RUNNING" || live.device?.arn !== deviceArn || (live.device.type !== undefined && live.device.type !== "PHYSICAL")
        || live.device.os !== device.os || live.device.platform !== want || (!deps.controls && (live.name !== `odr-${ctx.reservation}` || live.billingMethod !== "METERED"
        || (uploadArn && live.appUpload !== uploadArn)))) {
        throw new Error("Device Farm did not confirm the selected physical device for this session");
      }
      controls = deps.controls ? deps.controls(live) : await attachDeviceFarmAppium(appium!, live, ctx.build?.app_id);
      const reported = live.device;
      return {
        device: {
          provider: ctx.provider.id,
          platform: ctx.profile.platform,
          kind: "real",
          ...(reported?.name || reported?.model ? { model: reported.name ?? reported.model } : { model: device.name ?? device.model }),
          ...(reported?.os || device.os ? { os_version: reported?.os ?? device.os } : {}),
          provider_device: deviceArn,
          device_id: sessionArn,
          confirmed_by: "provider_api",
        },
        phases: {},
      };
    },

    async install() {
      return undefined;
    },

    async launch(appId: string) {
      await controls?.launch(appId);
    },

    async screenshot() {
      if (!controls) throw new Error("remote session has no interactor");
      return controls.screenshot();
    },

    async tap(p, opts) {
      await controls?.tap(p, opts);
    },

    async type(text) {
      await controls?.type(text);
    },

    async swipe(from, to, opts) {
      await controls?.swipe(from, to, opts);
    },

    async key(k) {
      await controls?.key(k);
    },

    async heartbeat() {
      if (!startedAt || released) return;
      if (now() - startedAt >= minutes * 60_000) {
        await this.release();
        throw Object.assign(new Error("reserved free minutes are used up; the remote session was stopped"), { code: "free_minutes_cap" });
      }
    },

    async release() {
      if (released) return;
      released = true;
      await controls?.close().catch(() => undefined);
      if (sessionArn) {
        await client().stopRemoteAccessSession(sessionArn).catch(() => undefined);
        const deadline = now() + 60_000;
        for (let i = 0; i < 40; i++) {
          finalSession = (await client().getRemoteAccessSession(sessionArn).catch(() => ({ remoteAccessSession: undefined }))).remoteAccessSession;
          if (finalSession?.arn === sessionArn && finalSession.status === "COMPLETED") {
            sawCompleted = true;
            break;
          }
          if (now() > deadline) break;
          await wait(1_000);
        }
      }
      if (ownsUpload && uploadArn) uploadRemoved = await removeOwnedUpload(client(), uploadArn);
    },

    async verifyClosed(): Promise<ClosureResult> {
      if (unknownUpload) return { status: "unverified", method: "provider_api", detail: "Device Farm upload identity is unconfirmed" };
      if (!uploadRemoved) return { status: "unverified", method: "provider_api", detail: "Owned upload deletion was not confirmed" };
      if (uncertainSession) return { status: "unverified", method: "provider_api", detail: "Device Farm allocation identity is unconfirmed" };
      if (!sessionArn) return { status: "verified", method: "provider_api", detail: "no remote session was created" };
      if (sawCompleted) {
        return { status: "verified", method: "provider_api", detail: "GetRemoteAccessSession status COMPLETED" };
      }
      return { status: "unverified", method: "provider_api", detail: `session status ${finalSession?.status ?? "unknown"}` };
    },

    async providerMinutes() {
      const metered = finalSession?.deviceMinutes?.metered;
      if (metered !== undefined && Number.isFinite(metered)) return metered;
      if (!startedAt) return undefined;
      return Math.ceil(Math.max(0, now() - startedAt) / 60_000);
    },

    handle() {
      return { session_arn: sessionArn, device_arn: deviceArn, upload_arn: uploadArn, project_arn: projectArn };
    },
  };
}

export async function sweepDeviceFarm(locator: Locator, env: NodeJS.ProcessEnv, api?: DeviceFarmApi): Promise<ClosureResult> {
  const client = api ?? createDeviceFarmCli(env);
  const sessionArn = locator.session_arn ? String(locator.session_arn) : "";
  const uploadArn = locator.upload_arn ? String(locator.upload_arn) : "";
  const unverified = (detail: string): ClosureResult => ({ status: "unverified", method: "provider_api", detail });
  if (locator.upload_pending && !uploadArn) return unverified("Device Farm upload identity is unconfirmed");
  if (locator.session_pending && !sessionArn) {
    // Create may have succeeded before its ARN was recorded. Stop a running session with this
    // reservation's unique name in the owned project; closure stays unverified until it completes.
    const project = env.AWS_DEVICE_FARM_PROJECT_ARN;
    const name = locator.session_name ? String(locator.session_name) : "";
    if (!project || project !== locator.project_arn || !name) return unverified("Device Farm allocation identity is unconfirmed");
    const found: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < 20; page++) {
      const batch = await client.listRemoteAccessSessions(project, token).catch(() => undefined);
      if (!batch) return unverified("Device Farm allocation identity is unconfirmed");
      for (const s of batch.remoteAccessSessions) if (s.name === name && s.arn && projectOwns(project, s.arn, "session")) found.push(s.arn);
      if (!batch.nextToken) { token = undefined; break; }
      token = batch.nextToken;
    }
    if (token !== undefined) return unverified("Device Farm allocation identity is unconfirmed");
    if (!found.length) return unverified("Device Farm allocation identity is unconfirmed");
    for (const arn of found) await client.stopRemoteAccessSession(arn).catch(() => undefined);
    return unverified("Stopped a pending Device Farm session by its reservation name; closure is unverified");
  }
  if (!sessionArn && !uploadArn) return { status: "verified", method: "provider_api", detail: "nothing was created" };
  const project = env.AWS_DEVICE_FARM_PROJECT_ARN;
  if (!project || project !== locator.project_arn || (sessionArn && !projectOwns(project, sessionArn, "session"))
    || (uploadArn && !projectOwns(project, uploadArn, "upload"))) return unverified("Device Farm project ownership is unconfirmed");
  if (sessionArn) {
    const previous = (await client.getRemoteAccessSession(sessionArn).catch(() => ({ remoteAccessSession: undefined }))).remoteAccessSession;
    if (previous?.arn !== sessionArn || (!locator.session_name && !locator.device_arn)
      || (locator.session_name && previous.name !== locator.session_name)
      || (locator.device_arn && previous.device?.arn !== locator.device_arn)) return unverified("Device Farm session ownership is unconfirmed");
    if (previous.status !== "COMPLETED") await client.stopRemoteAccessSession(sessionArn).catch(() => undefined);
  }
  if (uploadArn && locator.uploaded_by_odr === true && !(await removeOwnedUpload(client, uploadArn))) {
    return unverified("Owned upload deletion was not confirmed");
  }
  if (!sessionArn) return { status: "verified", method: "provider_api", detail: "No session was created" };
  const session = (await client.getRemoteAccessSession(sessionArn).catch(() => ({ remoteAccessSession: undefined }))).remoteAccessSession;
  return session?.arn === sessionArn && session.status === "COMPLETED"
    ? { status: "verified", method: "provider_api", detail: "remote session completed" }
    : unverified("Device Farm did not confirm the owned session completed");
}

export const awsDeviceFarmDriver: DriverModule = {
  create: () => createAwsDeviceFarmDriver(),
  sweep: (locator, env) => sweepDeviceFarm(locator, env),
};
