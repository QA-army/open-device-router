// One driver for hosted cloud browsers. Each vendor implements `BrowserCloud`
// (create, get, stop, list by run); the driver adds ODR's lease rules: locator
// before create, provider-verified closure, sweep from the locator alone.
// Connection and live-view URLs carry vendor tokens: they stay in `handle()`
// and are never written to the ledger, locator or receipt.
import type { ClosureResult, DriverModule, Locator, Screenshot } from "../types.js";
import { pngSize } from "../png.js";

export interface CloudBrowserSession {
  /** Vendor session id. Not a credential. */
  readonly id: string;
  /** CDP WebSocket URL. May embed a token: in-process only. */
  readonly cdpEndpoint: string;
  /** Read-only real-time view of the browser, when the vendor offers one. May embed a token. */
  readonly liveViewUrl?: string;
}

export interface CloudBrowserCreate {
  readonly tenant: string;
  readonly runId: string;
  readonly reservation: string;
  readonly timeoutMinutes: number;
}

export interface BrowserCloud {
  /** Registry provider id and control driver name: `hyperbrowser`, `kernel`, `browserbase`, `steel`. */
  readonly provider: "hyperbrowser" | "kernel" | "browserbase" | "steel";
  create(input: CloudBrowserCreate, signal?: AbortSignal): Promise<CloudBrowserSession>;
  /** `closed` only when the vendor reports the session ended. */
  state(id: string): Promise<"active" | "closed" | "unknown">;
  stop(id: string): Promise<void>;
  /** Session ids the vendor still holds open for this run and reservation, when it can tag sessions. */
  openFor?(input: { tenant: string; runId: string; reservation: string }): Promise<string[]>;
}

export interface CloudBrowserOptions {
  readonly tenant: string;
  readonly runId: string;
  /** Captures the page over CDP. Defaults to a minimal CDP client over the global WebSocket. */
  readonly capture?: (cdpEndpoint: string) => Promise<Buffer>;
  /** Receives the live-view URL once per lease. Never logged by ODR. */
  readonly onLiveView?: (url: string) => void;
}

const reservationId = /^r_[0-9a-f]{16}$/;
const vendorId = /^[A-Za-z0-9_-]{6,128}$/;
const SWEEP_CONCURRENCY = 8;
const KERNEL_DETAIL_CONCURRENCY = 8;
const KERNEL_MAX_PAGES = 20;
const SETTLE_TIMEOUT_MS = 9_500;
const SETTLE_POLL_BACKOFF_MS = [50, 100, 200, 400, 500] as const;
const unverified = (detail = "Provider closure unconfirmed."): ClosureResult => ({ status: "unverified", method: "provider_api", detail });

async function settled(cloud: BrowserCloud, id: string): Promise<ClosureResult> {
  const until = Date.now() + SETTLE_TIMEOUT_MS;
  let attempt = 0;
  for (;;) {
    try {
      const state = await cloud.state(id);
      if (state === "closed") return { status: "verified", method: "provider_api" };
      if (state === "unknown") break;
    } catch { break; }
    const remaining = until - Date.now();
    if (remaining <= 0) break;
    const waitMs = SETTLE_POLL_BACKOFF_MS[Math.min(attempt++, SETTLE_POLL_BACKOFF_MS.length - 1)]!;
    await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, remaining)));
  }
  return unverified();
}

export function createCloudBrowserDriver(cloud: BrowserCloud, options: CloudBrowserOptions): DriverModule {
  const { tenant, runId } = options;
  const capture = options.capture ?? cdpScreenshot;
  return {
    create() {
      let reservation: string | undefined;
      let session: CloudBrowserSession | undefined;
      let creating: Promise<CloudBrowserSession> | undefined;
      let createPending = false;
      let released = false;
      let releaseTimedOut = false;
      return {
        name: cloud.provider,
        async allocate(ctx) {
          if (released) throw new Error("Browser allocation cancelled.");
          if (ctx.tenant !== tenant || ctx.run_id !== runId || !reservationId.test(ctx.reservation) ||
              !Number.isSafeInteger(ctx.minutes) || ctx.minutes < 1 || ctx.minutes > 720) {
            throw new Error("Browser lease does not match the attempt or timeout.");
          }
          reservation = ctx.reservation;
          // The locator precedes create so a crash still leaves a sweepable trail.
          ctx.onLocator({ tenant, run_id: runId, reservation });
          if (released) throw new Error("Browser allocation cancelled.");
          let created: CloudBrowserSession;
          createPending = true;
          creating = cloud.create({ tenant, runId, reservation, timeoutMinutes: ctx.minutes }, ctx.signal);
          try {
            created = await creating;
          } catch {
            throw new Error("Browser allocation unconfirmed.");
          } finally {
            createPending = false;
          }
          if (released) {
            if (vendorId.test(created.id)) {
              session = created;
              ctx.onLocator({ tenant, run_id: runId, reservation, session_id: created.id });
              if (releaseTimedOut) {
                await cloud.stop(created.id).catch(() => {});
              }
            }
            throw new Error("Browser allocation cancelled.");
          }
          if (!vendorId.test(created.id) || !/^wss?:\/\//.test(created.cdpEndpoint)) throw new Error("Browser allocation returned an invalid session.");
          session = created;
          ctx.onLocator({ tenant, run_id: runId, reservation, session_id: created.id });
          if (await cloud.state(created.id).catch(() => "unknown") !== "active") throw new Error("Browser allocation unconfirmed.");
          if (released) throw new Error("Browser allocation cancelled.");
          if (created.liveViewUrl) options.onLiveView?.(created.liveViewUrl);
          return { device: { provider: cloud.provider, platform: "web", kind: "browser", device_id: created.id, confirmed_by: "provider_api" }, phases: {} };
        },
        async screenshot(): Promise<Screenshot> {
          if (!session || released) throw new Error("Browser lease unavailable.");
          let png: Buffer;
          try { png = await capture(session.cdpEndpoint); } catch { throw new Error("Browser capture unavailable."); }
          const size = pngSize(png);
          if (!size) throw new Error("Browser capture unavailable.");
          return { png, ...size, input: size };
        },
        async heartbeat() {
          if (released || !session || await cloud.state(session.id).catch(() => "unknown") !== "active") throw new Error("Browser heartbeat unconfirmed.");
        },
        handle() {
          if (released || !session) return {};
          return { cdpEndpoint: session.cdpEndpoint, ...(session.liveViewUrl ? { liveViewUrl: session.liveViewUrl } : {}) };
        },
        launch: unsupported, install: unsupported, key: unsupported, swipe: unsupported, tap: unsupported, type: unsupported,
        async release() {
          released = true;
          if (!session && creating) {
            try {
              const created = await Promise.race([creating, new Promise<undefined>((r) => setTimeout(() => r(undefined), 2000))]);
              if (created && vendorId.test(created.id)) session = created;
              else releaseTimedOut = true;
            } catch { /* Create failed or was aborted; verifyClosed still checks via sweepFor. */ }
          }
          if (!session) return;
          try { await cloud.stop(session.id); } catch { throw new Error("Browser stop unconfirmed."); }
        },
        async verifyClosed() {
          if (!reservation) return { status: "verified", method: "driver", detail: "Allocation was never requested." };
          if (createPending) return unverified("Browser allocation is still in flight.");
          if (!session) return sweepFor({ tenant, run_id: runId, reservation });
          return settled(cloud, session.id);
        },
      };
    },
    sweep: (locator) => sweepFor(locator),
  };

  async function sweepFor(locator: Locator): Promise<ClosureResult> {
    if (locator.tenant !== tenant || locator.run_id !== runId ||
        typeof locator.reservation !== "string" || !reservationId.test(locator.reservation)) return unverified();
    const known = locator.session_id;
    if (known !== undefined && (typeof known !== "string" || !vendorId.test(known))) return unverified();
    let ids: string[] = known ? [known] : [];
    if (!known) {
      // Create may have succeeded before its id reached the locator: find it by the reservation's tags.
      if (!cloud.openFor) return unverified("Session id unknown and the vendor cannot list by reservation.");
      try { ids = await cloud.openFor({ tenant, runId, reservation: locator.reservation }); }
      catch { return unverified(); }
      if (!ids.length) return { status: "verified", method: "provider_api", detail: "No open session for this reservation." };
    }
    if (ids.length === 1) {
      await cloud.stop(ids[0]!).catch(() => {});
      return settled(cloud, ids[0]!);
    }
    let stopCursor = 0;
    const stopWorkers = Math.min(SWEEP_CONCURRENCY, ids.length);
    await Promise.all(
      Array.from({ length: stopWorkers }, async () => {
        while (stopCursor < ids.length) {
          const id = ids[stopCursor++]!;
          await cloud.stop(id).catch(() => {});
        }
      }),
    );
    const closures = new Array<ClosureResult | undefined>(ids.length);
    let settleCursor = 0;
    let unverifiedFound = false;
    const settleWorkers = Math.min(SWEEP_CONCURRENCY, ids.length);
    await Promise.all(
      Array.from({ length: settleWorkers }, async () => {
        while (!unverifiedFound && settleCursor < ids.length) {
          const idx = settleCursor++;
          const closure = await settled(cloud, ids[idx]!);
          closures[idx] = closure;
          if (closure.status !== "verified") unverifiedFound = true;
        }
      }),
    );
    for (const closure of closures) {
      if (closure && closure.status !== "verified") return closure;
    }
    return { status: "verified", method: "provider_api" };
  }
}

function unsupported(): Promise<never> {
  return Promise.reject(new Error("Drive the browser through its CDP connection."));
}

/** Captures the first page target with Page.captureScreenshot over a short-lived CDP connection. */
export async function cdpScreenshot(endpoint: string, timeoutMs = 15_000): Promise<Buffer> {
  const Socket = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (!Socket) throw new Error("This Node.js has no WebSocket client.");
  const socket = new Socket(endpoint);
  let next = 0;
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const timer = setTimeout(() => socket.close(), timeoutMs);
  const closed = new Promise<never>((_, reject) => socket.addEventListener("close", () => reject(new Error("CDP connection closed."))));
  closed.catch(() => {});
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
    const waiter = message.id === undefined ? undefined : pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id!);
    if (message.error) waiter.reject(new Error(message.error.message ?? "CDP error."));
    else waiter.resolve(message.result ?? {});
  });
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
    const id = ++next;
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return Promise.race([new Promise<Record<string, unknown>>((resolve, reject) => pending.set(id, { resolve, reject })), closed]);
  };
  try {
    await Promise.race([new Promise((resolve) => socket.addEventListener("open", resolve, { once: true })), closed]);
    const { targetInfos } = await send("Target.getTargets") as { targetInfos: { targetId: string; type: string }[] };
    const page = targetInfos.find((t) => t.type === "page");
    if (!page) throw new Error("No page target.");
    const { sessionId } = await send("Target.attachToTarget", { targetId: page.targetId, flatten: true }) as { sessionId: string };
    const { data } = await send("Page.captureScreenshot", { format: "png" }, sessionId) as { data: string };
    return Buffer.from(data, "base64");
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

type Fetch = typeof fetch;
const json = async (response: Response) => {
  if (!response.ok) throw new Error(`Vendor API ${response.status}.`); // Bodies stay out of errors and receipts.
  return response.status === 204 ? {} : await response.json() as Record<string, unknown>;
};

/** Hyperbrowser sessions API. https://hyperbrowser.ai/docs/api-reference/create-new-session.md */
export function hyperbrowserCloud(apiKey: string, opts: { fetch?: Fetch; baseUrl?: string } = {}): BrowserCloud {
  const call = opts.fetch ?? fetch;
  const base = opts.baseUrl ?? "https://api.hyperbrowser.ai";
  const headers = { "x-api-key": apiKey, "content-type": "application/json" };
  return {
    provider: "hyperbrowser",
    async create({ timeoutMinutes }, signal) {
      const body = await json(await call(`${base}/api/session`, { method: "POST", headers, signal,
        body: JSON.stringify({ timeoutMinutes, enableWebRecording: true, enableVideoWebRecording: true, viewOnlyLiveView: true }) }));
      return { id: String(body.id), cdpEndpoint: String(body.wsEndpoint), ...(typeof body.liveUrl === "string" ? { liveViewUrl: body.liveUrl } : {}) };
    },
    async state(id) {
      const body = await json(await call(`${base}/api/session/${encodeURIComponent(id)}`, { headers }));
      if (body.id !== id) return "unknown";
      return body.status === "active" ? "active" : body.status === "closed" ? "closed" : "unknown";
    },
    async stop(id) { await json(await call(`${base}/api/session/${encodeURIComponent(id)}/stop`, { method: "PUT", headers })); },
  };
}

/** Kernel browsers API. https://www.kernel.sh/docs/api-reference/browsers/create-a-browser-session.md */
export function kernelCloud(apiKey: string, opts: { fetch?: Fetch; baseUrl?: string } = {}): BrowserCloud {
  const call = opts.fetch ?? fetch;
  const base = opts.baseUrl ?? "https://api.onkernel.com";
  const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
  const tags = (input: { tenant: string; runId: string; reservation: string }) =>
    ({ odr_tenant: input.tenant, odr_run: input.runId, odr_reservation: input.reservation });
  return {
    provider: "kernel",
    async create(input, signal) {
      // Headful: Kernel offers live view and replays only for headful browsers.
      const body = await json(await call(`${base}/browsers`, { method: "POST", headers, signal,
        body: JSON.stringify({ headless: false, timeout_seconds: input.timeoutMinutes * 60, tags: tags(input) }) }));
      return { id: String(body.session_id), cdpEndpoint: String(body.cdp_ws_url),
        ...(typeof body.browser_live_view_url === "string" ? { liveViewUrl: body.browser_live_view_url } : {}) };
    },
    async state(id) {
      const response = await call(`${base}/browsers/${encodeURIComponent(id)}?include_deleted=true`, { headers });
      if (response.status === 404) return "unknown";
      const body = await json(response);
      if (body.session_id !== id) return "unknown";
      return body.deleted_at ? "closed" : "active";
    },
    async stop(id) {
      const response = await call(`${base}/browsers/${encodeURIComponent(id)}`, { method: "DELETE", headers });
      if (response.status !== 404) await json(response);
    },
    async openFor(input) {
      const want = tags(input);
      const matches = (tagObj: unknown) => {
        if (!tagObj || typeof tagObj !== "object") return false;
        const record = tagObj as Record<string, unknown>;
        return record.odr_tenant === want.odr_tenant && record.odr_run === want.odr_run && record.odr_reservation === want.odr_reservation;
      };
      const ids: string[] = [];
      for (let page = 0; page < KERNEL_MAX_PAGES; page++) {
        const offset = page * 100;
        const rows = await json(await call(`${base}/browsers?status=active&limit=100&offset=${offset}`, { headers })) as unknown;
        if (!Array.isArray(rows)) throw new Error("Kernel list response is not an array.");
        const entries: Array<{ id: string; tags: unknown }> = [];
        const missingIndices: number[] = [];
        for (const entry of rows) {
          const row = entry as { session_id?: unknown; tags?: unknown };
          const id = typeof row?.session_id === "string" ? row.session_id : "";
          if (!id) continue;
          const idx = entries.length;
          entries.push({ id, tags: row.tags });
          if (row.tags === undefined) missingIndices.push(idx);
        }
        type DetailOutcome = { ok: true; skipped: boolean; tags?: unknown } | { ok: false; error: unknown };
        const detailOutcomes = new Map<number, DetailOutcome>();
        if (missingIndices.length > 0) {
          let cursor = 0;
          let failed = false;
          const workerCount = Math.min(KERNEL_DETAIL_CONCURRENCY, missingIndices.length);
          await Promise.all(
            Array.from({ length: workerCount }, async () => {
              while (!failed && cursor < missingIndices.length) {
                const entryIdx = missingIndices[cursor++]!;
                const id = entries[entryIdx]!.id;
                try {
                  const detail = await call(`${base}/browsers/${encodeURIComponent(id)}?include_deleted=true`, { headers });
                  if (detail.status === 404) {
                    detailOutcomes.set(entryIdx, { ok: true, skipped: true });
                    continue;
                  }
                  const rowTags = (await json(detail)).tags;
                  if (rowTags === undefined || rowTags === null) {
                    failed = true;
                    detailOutcomes.set(entryIdx, {
                      ok: false,
                      error: new Error("Kernel browser record lacks tags for reservation verification."),
                    });
                    continue;
                  }
                  detailOutcomes.set(entryIdx, { ok: true, skipped: false, tags: rowTags });
                } catch (error) {
                  failed = true;
                  detailOutcomes.set(entryIdx, { ok: false, error });
                }
              }
            }),
          );
        }
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i]!;
          let rowTags = entry.tags;
          if (rowTags === undefined) {
            const outcome = detailOutcomes.get(i);
            if (!outcome) continue;
            if (!outcome.ok) throw outcome.error;
            if (outcome.skipped) continue;
            rowTags = outcome.tags;
          }
          if (rowTags === undefined || rowTags === null) {
            throw new Error("Kernel browser record lacks tags for reservation verification.");
          }
          if (matches(rowTags)) ids.push(entry.id);
        }
        if (rows.length < 100) return ids;
      }
      throw new Error("Kernel browser list exceeded the page limit.");
    },
  };
}

/** Browserbase sessions API. https://docs.browserbase.com/introduction/getting-started */
export function browserbaseCloud(
  apiKey: string,
  opts: { projectId?: string; fetch?: Fetch; baseUrl?: string } = {},
): BrowserCloud {
  const call = opts.fetch ?? fetch;
  const base = opts.baseUrl ?? "https://api.browserbase.com";
  const headers = { "x-bb-api-key": apiKey, "content-type": "application/json" };
  const metadata = (input: { tenant: string; runId: string; reservation: string }) => ({
    odr_tenant: input.tenant,
    odr_run: input.runId,
    odr_reservation: input.reservation,
  });
  return {
    provider: "browserbase",
    async create(input, signal) {
      const body = await json(
        await call(`${base}/v1/sessions`, {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({
            ...(opts.projectId ? { projectId: opts.projectId } : {}),
            timeout: input.timeoutMinutes * 60,
            keepAlive: false,
            userMetadata: metadata(input),
          }),
        }),
      );
      const id = String(body.id);
      let liveViewUrl: string | undefined;
      try {
        const debugRes = await call(`${base}/v1/sessions/${encodeURIComponent(id)}/debug`, { headers, signal });
        if (debugRes.ok) {
          const debugBody = (await debugRes.json()) as Record<string, unknown>;
          if (typeof debugBody.debuggerFullscreenUrl === "string") {
            liveViewUrl = debugBody.debuggerFullscreenUrl;
          }
        }
      } catch {
        // Live debug URL is optional; never fail session creation if debug endpoint is momentarily unavailable.
      }
      return {
        id,
        cdpEndpoint: String(body.connectUrl),
        ...(liveViewUrl ? { liveViewUrl } : {}),
      };
    },
    async state(id) {
      const response = await call(`${base}/v1/sessions/${encodeURIComponent(id)}`, { headers });
      if (response.status === 404) return "unknown";
      const body = await json(response);
      if (body.id !== id) return "unknown";
      if (body.status === "RUNNING" || body.status === "PENDING") return "active";
      if (body.status === "COMPLETED" || body.status === "TIMED_OUT" || body.status === "ERROR") return "closed";
      return "unknown";
    },
    async stop(id) {
      const response = await call(`${base}/v1/sessions/${encodeURIComponent(id)}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          status: "REQUEST_RELEASE",
          ...(opts.projectId ? { projectId: opts.projectId } : {}),
        }),
      });
      if (response.status !== 404) await json(response);
    },
    async openFor(input) {
      const want = metadata(input);
      const ids = new Set<string>();
      for (const status of ["RUNNING", "PENDING"] as const) {
        const response = await call(`${base}/v1/sessions?status=${status}`, { headers });
        const rows = (await json(response)) as unknown;
        if (!Array.isArray(rows)) throw new Error("Browserbase list response is not an array.");
        for (const entry of rows) {
          const row = entry as { id?: unknown; userMetadata?: unknown };
          const id = typeof row?.id === "string" ? row.id : "";
          if (!id) continue;
          const meta = row.userMetadata;
          if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
            throw new Error("Browserbase session record lacks userMetadata for reservation verification.");
          }
          const record = meta as Record<string, unknown>;
          if (
            record.odr_tenant === want.odr_tenant &&
            record.odr_run === want.odr_run &&
            record.odr_reservation === want.odr_reservation
          ) {
            ids.add(id);
          }
        }
      }
      return [...ids];
    },
  };
}

/** Steel sessions API. https://docs.steel.dev/overview/sessions-api/overview */
export function steelCloud(apiKey: string, opts: { fetch?: Fetch; baseUrl?: string } = {}): BrowserCloud {
  const call = opts.fetch ?? fetch;
  const base = opts.baseUrl ?? "https://api.steel.dev";
  const headers = { "steel-api-key": apiKey, "content-type": "application/json" };
  return {
    provider: "steel",
    async create({ timeoutMinutes }, signal) {
      const body = await json(
        await call(`${base}/v1/sessions`, {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({ timeout: timeoutMinutes * 60_000 }),
        }),
      );
      return {
        id: String(body.id),
        cdpEndpoint: String(body.websocketUrl),
        ...(typeof body.sessionViewerUrl === "string" ? { liveViewUrl: body.sessionViewerUrl } : {}),
      };
    },
    async state(id) {
      const response = await call(`${base}/v1/sessions/${encodeURIComponent(id)}`, { headers });
      if (response.status === 404) return "unknown";
      const body = await json(response);
      if (body.id !== id) return "unknown";
      if (body.status === "live") return "active";
      if (body.status === "released" || body.status === "failed") return "closed";
      return "unknown";
    },
    async stop(id) {
      const response = await call(`${base}/v1/sessions/${encodeURIComponent(id)}/release`, {
        method: "POST",
        headers,
      });
      if (response.status !== 404) await json(response);
    },
  };
}
