import type { Key } from "../../core/types.js";
import { pngSize } from "../png.js";
import type { AllocateContext, Point } from "../types.js";
import type { RemoteSession } from "./aws-device-farm-api.js";
import type { DeviceControls } from "./aws-device-farm.js";

// WebdriverIO is an optional dependency of the native route. Keep other ODR installations portable.
interface AppiumClient {
  capabilities: Record<string, unknown>;
  sessionId: string;
  takeScreenshot(): Promise<string>;
  getWindowRect(): Promise<{ width: number; height: number }>;
  performActions(actions: unknown[]): Promise<unknown>;
  releaseActions(): Promise<unknown>;
  getActiveElement(): Promise<Record<string, string>>;
  elementSendKeys(id: string, value: string): Promise<unknown>;
  executeScript(command: string, args: unknown[]): Promise<unknown>;
  deleteSession(): Promise<unknown>;
}
type Remote = (options: Record<string, unknown>) => Promise<AppiumClient>;
const unavailable = () => Object.assign(new Error("Device Farm needs the WebdriverIO 9 native client"), { code: "interaction_unavailable" });

export async function loadDeviceFarmAppium(): Promise<Remote> {
  const moduleName = "webdriverio";
  try {
    const { remote } = await import(moduleName);
    if (typeof remote === "function") return remote as Remote;
  } catch { /* The optional client must be present before staging a build or reserving a device. */ }
  throw unavailable();
}

export function validateNativeTarget(ctx: AllocateContext): void {
  const { platform, kind } = ctx.profile;
  if (kind !== "real" || (platform !== "android" && platform !== "ios") || (ctx.request.surface && ctx.request.surface !== `${platform}-real`)) {
    throw new Error("Device Farm requires a matching physical Android or iOS target");
  }
  if (platform === "ios" && ctx.request.keys?.includes("back")) throw new Error("iOS physical devices have no back hardware key");
  const build = ctx.build;
  if (build && (build.format !== (platform === "android" ? "apk" : "ipa")
    || (build.path && /\.(apk|ipa|zip|app|aab)$/i.test(build.path) && !build.path.toLowerCase().endsWith(`.${build.format}`)))) {
    throw new Error("Device Farm requires an APK for Android or a handset IPA for iOS");
  }
  if (build?.app_id !== undefined && !/^[A-Za-z][\w-]*(\.[A-Za-z0-9_-]+)+$/.test(build.app_id)) {
    throw new Error("Device Farm needs a native package or bundle identifier");
  }
}

async function command<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch { throw new Error("Device Farm Appium command failed"); }
}

function endpointFor(session: RemoteSession): URL {
  const invalid = () => new Error("Device Farm did not return its managed Appium endpoint for this session");
  let url: URL;
  try { url = new URL(session.endpoints?.remoteDriverEndpoint ?? ""); } catch { throw invalid(); }
  if (url.origin !== "https://devicefarm-interactive-global.us-west-2.api.aws" || url.username || url.password
    || url.search || url.hash || !/^\/remote-endpoint\/[A-Za-z0-9._~-]+\/?$/.test(url.pathname)) throw invalid();
  return url;
}

export async function attachDeviceFarmAppium(remote: Remote, session: RemoteSession, frozenApp?: string): Promise<DeviceControls> {
  const url = endpointFor(session);
  const android = session.device?.platform === "ANDROID";
  const platform = android ? "Android" : "iOS";
  const automation = android ? "UiAutomator2" : "XCUITest";
  const appCapability = android ? "appium:appPackage" : "appium:bundleId";
  // The IAM-authenticated session response supplies this private URL. It never leaves the control path.
  const client = await command(() => remote({ protocol: "https", hostname: url.hostname, port: 443, path: url.pathname,
    logLevel: "silent", connectionRetryCount: 0, connectionRetryTimeout: 90_000,
    transformRequest: (request: RequestInit) => ({ ...request, redirect: "error" }),
    capabilities: { platformName: platform, "appium:automationName": automation, "appium:newCommandTimeout": 120,
      "wdio:enforceWebDriverClassic": true, ...(frozenApp ? { [appCapability]: frozenApp } : {}) } }));
  const caps = client.capabilities;
  const reportedDriver = caps["appium:automationName"] ?? caps.automationName;
  const reportedApp = caps[appCapability] ?? caps[android ? "appPackage" : "bundleId"];
  if (!client.sessionId || String(caps.platformName).toLowerCase() !== platform.toLowerCase()
    || String(reportedDriver).toLowerCase() !== automation.toLowerCase() || (frozenApp && reportedApp != null && reportedApp !== frozenApp)) {
    await client.deleteSession().catch(() => undefined);
    throw new Error("Managed Appium session returned a different platform, driver or app");
  }
  const mobile = (name: string, args: Record<string, unknown>) => command(() => client.executeScript(`mobile: ${name}`, [args]));
  function position(point: Point) {
    if (![point.x, point.y].every(n => Number.isFinite(n) && n >= 0)) throw new Error("Invalid Device Farm gesture position");
    return { x: Math.round(point.x), y: Math.round(point.y), origin: "viewport" };
  }
  async function touch(from: Point, to?: Point, duration = 100): Promise<void> {
    if (!Number.isFinite(duration) || duration < 0 || duration > 60_000) throw new Error("Invalid Device Farm gesture duration");
    const actions = [{ type: "pointerMove", duration: 0, ...position(from) }, { type: "pointerDown", button: 0 },
      to ? { type: "pointerMove", duration: Math.round(duration), ...position(to) } : { type: "pause", duration: Math.round(duration) },
      { type: "pointerUp", button: 0 }];
    try {
      await command(() => client.performActions([{ type: "pointer", id: "finger", parameters: { pointerType: "touch" }, actions }]));
    } finally { await command(() => client.releaseActions()); }
  }
  async function type(text: string): Promise<void> {
    const element = await command(() => client.getActiveElement());
    const id = element["element-6066-11e4-a52e-4f735466cecf"];
    if (!id) throw new Error("Device Farm has no focused editable element");
    await command(() => client.elementSendKeys(id, text));
  }
  return {
    async screenshot() {
      const encoded = await command(() => client.takeScreenshot());
      if (typeof encoded !== "string" || encoded.length > 32 * 1024 * 1024) throw new Error("Invalid Device Farm screenshot");
      const png = Buffer.from(encoded, "base64");
      const size = pngSize(png);
      const { width, height } = await command(() => client.getWindowRect());
      if (!size?.width || !size.height || !Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
        throw new Error("Invalid Device Farm screenshot or input geometry");
      }
      return { png, ...size, input: { width, height } };
    },
    tap: (p, opts) => touch(p, undefined, opts?.durationMs),
    swipe: (from, to, opts) => touch(from, to, opts?.durationMs ?? 300),
    type,
    async key(key: Key) {
      if (android) {
        const codes: Record<Key, number> = { enter: 66, backspace: 67, tab: 61, home: 3, back: 4 };
        await mobile("pressKey", { keycode: codes[key] });
      } else if (key === "home") {
        await mobile("pressButton", { name: "home" });
      } else if (key === "back") {
        throw new Error("iOS physical devices have no back hardware key");
      } else {
        await type(({ enter: "\n", tab: "\t", backspace: "\b" } as const)[key]);
      }
    },
    async launch(app) {
      if (!frozenApp || app !== frozenApp) throw new Error("Device Farm can launch only the frozen package or bundle");
      const id = android ? { appId: app } : { bundleId: app };
      await mobile("activateApp", id);
      if (await mobile("queryAppState", id) !== 4) throw new Error("Device Farm did not confirm the requested app in the foreground");
    },
    close: async () => { await command(() => client.deleteSession()); },
  };
}
