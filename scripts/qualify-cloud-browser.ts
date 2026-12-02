// Live qualification: one real lease per cloud whose key is set, through the
// same e2e BrowserProvider a runner uses. Real create, real CDP screenshot,
// live-view reachability, vendor-verified closure. Prints only non-secret facts.
//   KERNEL_API_KEY=… HYPERBROWSER_API_KEY=… npm run qualify:cloud-browser
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cdpScreenshot, hyperbrowserCloud, kernelCloud, odrBrowserProvider, type BrowserCloud } from "../src/sdk/index.js";
import { emptyState, saveState } from "../src/core/ledger.js";
import { pngSize } from "../src/session/png.js";

// A secret store may hold the key as a single-member JSON object ({"<name>": "<key>"}).
const keyFrom = (value: string) => {
  if (!value.trim().startsWith("{")) return value;
  const members = Object.values(JSON.parse(value) as Record<string, unknown>);
  if (members.length !== 1 || typeof members[0] !== "string") throw new Error("Key secret must have exactly one string member.");
  return members[0];
};
const clouds: BrowserCloud[] = [];
if (process.env.KERNEL_API_KEY) clouds.push(kernelCloud(keyFrom(process.env.KERNEL_API_KEY)));
if (process.env.HYPERBROWSER_API_KEY) clouds.push(hyperbrowserCloud(keyFrom(process.env.HYPERBROWSER_API_KEY)));
if (!clouds.length) { console.error("Set KERNEL_API_KEY and/or HYPERBROWSER_API_KEY."); process.exit(2); }

let failed = false;
for (const cloud of clouds) {
  const home = mkdtempSync(join(tmpdir(), `odr-qualify-${cloud.provider}-`));
  const state = emptyState();
  state.connections[cloud.provider] = { connected_at: new Date().toISOString(), max_usd_month: 1,
    ...(cloud.provider === "hyperbrowser" ? { plan: "startup" } : {}) };
  saveState(state, home);
  let live: string | undefined;
  const provider = odrBrowserProvider({ cloud, home, tenant: "odr-qualification", minutes: 2, spend: { mode: "budget", max_usd: 0.1 },
    onLiveView: ({ url }) => { live = url; } });
  const request = { runId: `qualify-${Date.now()}`, targetName: "web", signal: AbortSignal.timeout(120_000), log: () => {} };
  const t0 = Date.now();
  let lease: Awaited<ReturnType<typeof provider.acquire>> | undefined;
  let released = false;
  try {
    lease = await provider.acquire(request);
    const frame = pngSize(await cdpScreenshot(lease.cdpEndpoint));
    const liveStatus = live ? (await fetch(live, { redirect: "manual" })).status : null;
    released = true;
    await provider.release(lease, request);
    console.log(JSON.stringify({ provider: cloud.provider, lease_ms: Date.now() - t0, frame, live_view: live ? { status: liveStatus } : null, closure: "verified" }));
  } catch (error) {
    failed = true;
    console.log(JSON.stringify({ provider: cloud.provider, error: (error as Error).message }));
  } finally {
    if (lease && !released) await provider.release(lease, request).catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
}
process.exit(failed ? 1 : 0);
