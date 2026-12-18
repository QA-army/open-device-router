#!/usr/bin/env node
// Cold launch to first usable frame for local Chromium through ODR's local-chromium driver.
// Usage: node bench/runners/chromium-first-frame.mjs [--samples 3] [--out-dir bench/tmp/out]
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cdpScreenshot, isUsableFrame, openLocalChromium, recoverLocalChromium } from "../../dist/sdk/index.js";
import { environment, errorText, finish, harness, parseArgs, run, sleep, timed, tryRun } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2));
const provider = process.env.ODR_BENCH_PROVIDER ?? "local";

function findChromium() {
  const candidates = [
    process.env.ODR_CHROMIUM_PATH,
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return undefined;
}

async function resolveBinary() {
  const direct = findChromium();
  if (direct) return direct;
  for (const name of ["google-chrome", "chromium", "chromium-browser"]) {
    const found = await tryRun("which", [name]);
    if (found) return found.split("\n")[0];
  }
  throw new Error("no Chrome/Chromium binary found (set ODR_CHROMIUM_PATH)");
}

function startFixtureServer() {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>ODR Fixture</title></head>
<body style="margin:0;background:#c62828;color:#ffffff;display:flex;align-items:center;justify-content:center;height:100vh;font:700 48px sans-serif;">
  <div id="badge">ODR</div>
</body>
</html>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runSample(index, binary, fixtureUrl) {
  const out = { index, ok: false };
  const workDir = mkdtempSync(join(tmpdir(), `odr-chromium-${index}-`));
  const home = join(workDir, "odr-home");
  const profileDir = join(workDir, "profile");
  const procs = new Map();
  const endpoints = new Map();
  let session;
  let bootStart = 0;

  const attempt = {
    home,
    runId: `bench-chromium-${process.env.GITHUB_RUN_ID ?? "local"}-${index}`,
    attemptId: `attempt-${index}`,
    async start(reservation) {
      bootStart = performance.now();
      const proc = spawn(
        binary,
        [
          "--headless=new",
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--no-first-run",
          "--no-default-browser-check",
          "--remote-debugging-port=0",
          `--user-data-dir=${profileDir}`,
          "--window-size=1280,720",
          fixtureUrl,
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      procs.set(reservation, proc);
      const wsUrl = await new Promise((resolve, reject) => {
        let stderr = "";
        const timer = setTimeout(() => {
          reject(new Error(`Chromium DevTools timeout (${stderr.slice(-200)})`));
        }, 30_000);
        proc.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Chromium exited early (${code}): ${stderr.slice(-200)}`));
        });
        proc.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
          const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (match) {
            clearTimeout(timer);
            resolve(match[1]);
          }
        });
      });
      endpoints.set(reservation, wsUrl);
      out.boot_ms = Math.round(performance.now() - bootStart);
    },
    async alive(reservation) {
      const proc = procs.get(reservation);
      return Boolean(proc && proc.exitCode === null && isPidAlive(proc.pid));
    },
    async stop(reservation) {
      const proc = procs.get(reservation);
      if (!proc) return true;
      if (proc.exitCode === null && isPidAlive(proc.pid)) {
        proc.kill("SIGTERM");
        for (let i = 0; i < 20; i += 1) {
          if (proc.exitCode !== null || !isPidAlive(proc.pid)) break;
          await sleep(50);
        }
        if (proc.exitCode === null && isPidAlive(proc.pid)) {
          proc.kill("SIGKILL");
          await sleep(50);
        }
      }
      return proc.exitCode !== null || !isPidAlive(proc.pid);
    },
    async absent(reservation) {
      const proc = procs.get(reservation);
      return !proc || proc.exitCode !== null || !isPidAlive(proc.pid);
    },
    endpoint(reservation) {
      const ws = endpoints.get(reservation);
      if (!ws) throw new Error("no CDP endpoint");
      return ws;
    },
  };

  try {
    session = await openLocalChromium(attempt);
    const handle = session.handle();
    if (!handle.cdpEndpoint) throw new Error("missing CDP endpoint");
    const deadline = performance.now() + 20_000;
    let usable = false;
    while (performance.now() < deadline) {
      try {
        const png = await cdpScreenshot(handle.cdpEndpoint, 5_000);
        if (isUsableFrame(png)) {
          out.first_frame_ms = Math.round(performance.now() - bootStart);
          usable = true;
          break;
        }
      } catch {
        // Page target may still be navigating to the local fixture.
      }
      await sleep(100);
    }
    if (!usable) throw new Error("no usable Chromium frame before deadline");
    out.ok = true;
  } catch (e) {
    out.error = errorText(e);
  } finally {
    const down = await timed(async () => {
      if (session) await session.release().catch(() => {});
      await recoverLocalChromium(attempt).catch(() => {});
    });
    out.teardown_ms = down.ms;
    rmSync(workDir, { recursive: true, force: true });
  }
  return out;
}

const started = new Date();
const setup = await timed(async () => {
  const binary = await resolveBinary();
  const versionRaw = await tryRun(binary, ["--version"]);
  const fixture = await startFixtureServer();
  return { binary, version: versionRaw ?? "unknown", fixture };
});
const { binary, version, fixture } = setup.value;
const samples = [];
try {
  for (let i = 0; i < args.samples; i += 1) {
    const s = await runSample(i, binary, fixture.url);
    console.log(JSON.stringify(s));
    samples.push(s);
  }
} finally {
  fixture.server.close();
}

finish(args.outDir, {
  schema: "odr.bench.result/v1",
  provider,
  target: "desktop-browser",
  measurement: "cold-boot",
  started_at: started.toISOString(),
  finished_at: new Date().toISOString(),
  harness: harness("bench/runners/chromium-first-frame.mjs"),
  environment: environment({ chromium: version, node: process.version }),
  device: {
    name: "chromium",
    os_version: version,
    details: { driver: "local-chromium", headless: "new" },
  },
  setup_ms: setup.ms,
  samples,
});
