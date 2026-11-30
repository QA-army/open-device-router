// BrowserStack App Automate. The host supplies its scoped authenticated transport
// and durable admission journal. ODR owns the lifecycle of exactly one session.
import { createHash } from "node:crypto";
import type { ClosureResult, DriverModule, Locator, Point, Screenshot } from "../types.js";
import { pngSize } from "../png.js";

export interface BrowserStackAttempt {
  readonly tenant: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly platform: "android" | "ios";
  readonly device: string;
  readonly osVersion: string;
  /** Immutable provider upload ID, resolved by the host from its authorized build binding. */
  readonly app: string;
  readonly minutes: number;
  readonly ceilingUsd: number;
  /** Commit once for this tenant + Run + attempt. Reject duplicates even on a new reservation ID. */
  claim(reservation: string): Promise<boolean>;
  bind(reservation: string, sessionId: string): Promise<void>;
  lookup(
    reservation: string,
  ): Promise<
    { tenant: string; runId: string; attemptId: string; reservation: string; sessionId: string } | undefined
  >;
}

interface WebDriver {
  sessionId: string;
  takeScreenshot(): Promise<string>;
  getWindowRect(): Promise<{ width: number; height: number }>;
  performActions(actions: object[]): Promise<unknown>;
  releaseActions(): Promise<unknown>;
}
export interface BrowserStackTransport {
  /** WebdriverIO remote; host supplies authentication and preserves the fixed hub, capabilities and retry settings. */
  remote(options: Record<string, unknown>): Promise<WebDriver>;
  /** Authenticated fetch for the host account. BrowserStack origin and paths are selected here. */
  fetch(url: string, init: RequestInit): Promise<Response>;
}

/** Build the host-side transport. The credentials and private session details stay in-process. */
export function browserStackTransport(
  credentials: { username: string; accessKey: string },
  remote: BrowserStackTransport["remote"],
  request: typeof fetch = fetch,
): BrowserStackTransport {
  const { username, accessKey } = credentials;
  if (!username || !accessKey || username.includes(":"))
    throw new TypeError("Invalid BrowserStack credentials.");
  const authorization = "Basic " + Buffer.from(username + ":" + accessKey).toString("base64");
  return {
    remote(options) {
      if (
        options.hostname !== "hub-cloud.browserstack.com" ||
        options.protocol !== "https" ||
        options.port !== 443 ||
        options.path !== "/wd/hub"
      )
        throw new TypeError("Invalid BrowserStack hub.");
      return remote({ ...options, user: username, key: accessKey });
    },
    fetch(url, init) {
      const endpoint = new URL(url);
      const permittedRead =
        init.method === "GET" &&
        endpoint.origin === "https://api-cloud.browserstack.com" &&
        /^\/app-automate\/(?:plan|sessions\/[a-f0-9]{40})\.json$/.test(endpoint.pathname);
      const permittedQuit =
        init.method === "DELETE" &&
        endpoint.origin === "https://hub-cloud.browserstack.com" &&
        /^\/wd\/hub\/session\/[a-f0-9]{40}$/.test(endpoint.pathname);
      if (
        (!permittedRead && !permittedQuit) ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash
      ) {
        throw new TypeError("Invalid BrowserStack operation.");
      }
      return request(endpoint, {
        method: init.method,
        redirect: "error",
        signal: init.signal,
        headers: { authorization },
      });
    },
  };
}

const api = "https://api-cloud.browserstack.com/app-automate";
const hub = "https://hub-cloud.browserstack.com/wd/hub";
const reservationId = /^r_[a-f0-9]{16}$/;
const sessionId = /^[a-f0-9]{40}$/;
const unknown = (): ClosureResult => ({
  status: "unverified",
  method: "provider_api",
  detail: "BrowserStack session closure unconfirmed.",
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noControl = async (): Promise<never> => {
  throw new Error("Unsupported BrowserStack operation.");
};

export function createBrowserStackDriver(
  attempt: BrowserStackAttempt,
  transport: BrowserStackTransport,
): DriverModule {
  // Freeze scalar policy so a change to host configuration cannot retarget an admitted session.
  const { tenant, runId, attemptId, platform, device, osVersion, app, minutes, ceilingUsd } = attempt;
  const cleanDevice = typeof device === "string" && /^[A-Za-z0-9][A-Za-z0-9 ().+-]{0,95}$/.test(device);
  if (
    !tenant ||
    !runId ||
    !attemptId ||
    !["android", "ios"].includes(platform) ||
    !cleanDevice ||
    !/^\d+(?:\.\d+){0,2}$/.test(osVersion) ||
    !/^bs:\/\/[a-f0-9]{40}$/.test(app) ||
    !Number.isSafeInteger(minutes) ||
    minutes < 1 ||
    minutes > 120 ||
    !Number.isFinite(ceilingUsd) ||
    ceilingUsd <= 0
  )
    throw new TypeError("Invalid BrowserStack attempt approval.");

  async function read(url: string) {
    const response = await transport.fetch(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("BrowserStack account read unavailable.");
    return response.json();
  }
  async function available() {
    const plan = await read(api + "/plan.json");
    const counts = [
      plan.parallel_sessions_running,
      plan.parallel_sessions_max_allowed,
      plan.team_parallel_sessions_max_allowed,
      plan.queued_sessions,
    ];
    if (
      typeof plan.automate_plan !== "string" ||
      !/app automate/i.test(plan.automate_plan) ||
      /free|trial/i.test(plan.automate_plan) ||
      !counts.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      plan.queued_sessions !== 0 ||
      plan.parallel_sessions_running >=
        Math.min(plan.parallel_sessions_max_allowed, plan.team_parallel_sessions_max_allowed)
    ) {
      throw new Error("BrowserStack has no confirmed App Automate slot.");
    }
  }
  function bindingMatches(
    binding: Awaited<ReturnType<BrowserStackAttempt["lookup"]>>,
    reservation: string,
    expected?: string,
  ) {
    return (
      binding &&
      binding.tenant === tenant &&
      binding.runId === runId &&
      binding.attemptId === attemptId &&
      binding.reservation === reservation &&
      sessionId.test(binding.sessionId) &&
      (expected === undefined || binding.sessionId === expected)
    );
  }
  async function accountSession(reservation: string, expected?: string) {
    const binding = await attempt.lookup(reservation);
    if (!bindingMatches(binding, reservation, expected)) throw new Error("Unconfirmed BrowserStack binding.");
    const row = (await read(api + "/sessions/" + binding!.sessionId + ".json")).automation_session;
    if (
      row?.hashed_id !== binding!.sessionId ||
      row.name !== "odr-" + reservation ||
      row.device !== device ||
      row.os?.toLowerCase() !== platform ||
      row.os_version !== osVersion ||
      row.app_details?.app_url !== app
    )
      throw new Error("BrowserStack returned a different native session.");
    return row as {
      hashed_id: string;
      status: string;
      reason?: string;
      duration?: number;
    };
  }
  function terminal(state: { status: string; reason?: string }) {
    // A custom passed/failed test label can be set while a session is active.
    return state.status === "done" || state.status === "timeout";
  }
  async function stop(reservation: string, expected?: string) {
    const row = await accountSession(reservation, expected);
    if (terminal(row)) return;
    if (!["running", "passed", "failed"].includes(row.status))
      throw new Error("BrowserStack session state unconfirmed.");
    const r = await transport.fetch(hub + "/session/" + row.hashed_id, {
      method: "DELETE",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok && r.status !== 404) throw new Error("BrowserStack stop unconfirmed.");
  }
  async function closure(
    reservation: string,
    expected?: string,
    observed?: (seconds: number) => void,
  ): Promise<ClosureResult> {
    try {
      for (let i = 0; i < 5; i++) {
        const row = await accountSession(reservation, expected);
        if (terminal(row)) {
          if (typeof row.duration === "number" && Number.isFinite(row.duration) && row.duration >= 0)
            observed?.(row.duration);
          return {
            status: "verified",
            method: "provider_api",
            detail: "Owned App Automate session is terminal.",
          };
        }
        if (i < 4) await wait(250 * (i + 1));
      }
    } catch {
      /* A missing, mismatched or unreadable session does not establish closure. */
    }
    return unknown();
  }
  return {
    create() {
      let reservation: string | undefined, expected: string | undefined, client: WebDriver | undefined;
      let creating: Promise<void> | undefined,
        releasing = false,
        until = 0;
      let providerSeconds: number | undefined;
      let expiry: NodeJS.Timeout | undefined;
      let closing: Promise<void> | undefined;
      function closeOwned() {
        releasing = true;
        clearTimeout(expiry);
        return (closing ??= (async () => {
          await creating?.catch(() => {});
          if (reservation) {
            try {
              await stop(reservation, expected);
            } catch {
              throw new Error("BrowserStack stop unconfirmed.");
            }
          }
        })());
      }
      async function active() {
        if (
          releasing ||
          !client ||
          !reservation ||
          Date.now() >= until ||
          !bindingMatches(await attempt.lookup(reservation).catch(() => undefined), reservation, expected)
        )
          throw new Error("BrowserStack lease unavailable.");
        return client;
      }
      async function pointGesture(from: Point, to: Point, duration: number, hold: boolean) {
        const owned = await active();
        try {
          await owned.performActions([
            {
              type: "pointer",
              id: "finger",
              parameters: { pointerType: "touch" },
              actions: [
                {
                  type: "pointerMove",
                  duration: 0,
                  x: Math.round(from.x),
                  y: Math.round(from.y),
                },
                { type: "pointerDown", button: 0 },
                hold
                  ? { type: "pause", duration }
                  : {
                      type: "pointerMove",
                      duration,
                      x: Math.round(to.x),
                      y: Math.round(to.y),
                    },
                { type: "pointerUp", button: 0 },
              ],
            },
          ]);
          await owned.releaseActions();
        } catch {
          throw new Error("BrowserStack gesture unavailable.");
        }
      }
      return {
        name: "browserstack",
        async allocate(ctx) {
          if (
            releasing ||
            ctx.tenant !== tenant ||
            ctx.run_id !== runId ||
            ctx.profile.platform !== platform ||
            ctx.request.model !== device ||
            ctx.request.os !== osVersion ||
            ctx.minutes !== minutes ||
            ctx.build ||
            !reservationId.test(ctx.reservation) ||
            ctx.request.spend?.mode !== "budget" ||
            ctx.request.spend.max_usd !== ceilingUsd
          )
            throw new Error("BrowserStack admission does not match the approved target.");
          try {
            await available();
          } catch {
            throw new Error("App Automate entitlement or free slot unconfirmed.");
          }
          if (releasing) throw new Error("BrowserStack allocation cancelled.");
          const id = ctx.reservation;
          creating = (async () => {
            if (!(await attempt.claim(id))) throw new Error("Native attempt is already owned.");
            if (releasing) throw new Error("BrowserStack allocation cancelled.");
            reservation = id;
            ctx.onLocator({
              driver: "browserstack",
              tenant,
              run_id: runId,
              attempt_id: attemptId,
              reservation: id,
            });
            until = Date.now() + minutes * 60000;
            expiry = setTimeout(() => void closeOwned().catch(() => {}), minutes * 60000);
            expiry.unref();
            client = await transport.remote({
              protocol: "https",
              hostname: "hub-cloud.browserstack.com",
              port: 443,
              path: "/wd/hub",
              logLevel: "silent",
              connectionRetryCount: 0,
              connectionRetryTimeout: 30000,
              transformRequest: (request: RequestInit) => ({ ...request, redirect: "error" }),
              capabilities: {
                platformName: platform === "ios" ? "iOS" : "Android",
                "appium:automationName": platform === "ios" ? "XCUITest" : "UiAutomator2",
                "appium:deviceName": device,
                "appium:platformVersion": osVersion,
                "appium:app": app,
                "bstack:options": {
                  deviceName: device,
                  osVersion,
                  sessionName: "odr-" + id,
                  appiumLogs: false,
                  deviceLogs: false,
                  debug: false,
                  video: false,
                  networkLogs: false,
                  idleTimeout: Math.min(90, minutes * 60),
                },
              },
            });
            if (!sessionId.test(client.sessionId)) throw new Error("Native session identity missing.");
            expected = client.sessionId;
            await attempt.bind(id, expected);
            const row = await accountSession(id, expected);
            if (row.status !== "running" || releasing) throw new Error("Native session is unavailable.");
          })();
          try {
            await creating;
          } catch {
            throw new Error("BrowserStack allocation or attempt binding unconfirmed.");
          }
          return {
            device: {
              provider: "browserstack",
              platform,
              kind: "real",
              model: device,
              os_version: osVersion,
              confirmed_by: "provider_api",
            },
            phases: {},
          };
        },
        async screenshot(): Promise<Screenshot> {
          const owned = await active();
          try {
            const data = await owned.takeScreenshot(),
              input = await owned.getWindowRect();
            if (typeof data !== "string" || data.length > 32 * 1024 * 1024) throw new Error();
            const png = Buffer.from(data, "base64"),
              size = pngSize(png);
            if (
              !size ||
              !Number.isInteger(input.width) ||
              !Number.isInteger(input.height) ||
              input.width < 1 ||
              input.height < 1
            )
              throw new Error();
            return {
              png,
              ...size,
              input: { width: input.width, height: input.height },
            };
          } catch {
            throw new Error("BrowserStack screenshot unavailable.");
          }
        },
        tap(p, options) {
          return pointGesture(p, p, options?.durationMs ?? 50, true);
        },
        swipe(from, to, options) {
          return pointGesture(from, to, options?.durationMs ?? 300, false);
        },
        install: noControl,
        launch: noControl,
        key: noControl,
        type: noControl,
        async heartbeat() {
          await active();
        },
        handle() {
          if (!expected || releasing) return {};
          const digest = (value: string) => createHash("sha256").update(value).digest("hex");
          return { attempt_id: attemptId, app_sha256: digest(app), session_sha256: digest(expected) };

        },
        release: closeOwned,
        async providerMinutes() {
          return providerSeconds === undefined ? undefined : providerSeconds / 60;
        },
        async verifyClosed() {
          return reservation
            ? closure(reservation, expected, (seconds) => {
                providerSeconds = seconds;
              })
            : {
                status: "verified",
                method: "driver",
                detail: "Provider creation was never requested.",
              };
        },
      };
    },
    async sweep(locator: Locator) {
      if (
        locator.driver !== "browserstack" ||
        locator.attempt_id !== attemptId ||
        locator.tenant !== tenant ||
        locator.run_id !== runId ||
        typeof locator.reservation !== "string" ||
        !reservationId.test(locator.reservation)
      )
        return unknown();
      try {
        await stop(locator.reservation);
      } catch {
        /* Verify independently. */
      }
      return closure(locator.reservation);
    },
  };
}
