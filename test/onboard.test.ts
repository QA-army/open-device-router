import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyState } from "../src/core/ledger.js";
import { loadRegistry, REPO_ROOT } from "../src/registry/load.js";
import {
  EXCLUDED,
  adapterOf,
  approvalModeOf,
  catalogCapacitySummary,
  credentialStatus,
  freeMinuteSummary,
  nextUnconnected,
  onboardingCatalog,
  requiredEnvNames,
} from "../src/onboarding/catalog.js";

const { providers } = loadRegistry();

test("onboarding lists every registry provider, launch targets first, and marks stubs", () => {
  const catalog = onboardingCatalog(providers);
  assert.equal(catalog.length, providers.length);
  assert.deepEqual(catalog.slice(0, 6).map((e) => e.id), ["local", "github-actions", "appetize", "revyl", "limrun", "aws-device-farm"]);
  assert.equal(catalog.find((e) => e.id === "aws-device-farm")?.adapter, "built");
  assert.equal(catalog.find((e) => e.id === "browserstack")?.adapter, "built");
  assert.equal(catalog.find((e) => e.id === "kobiton")?.adapter, "stub");
  assert.equal(catalog.find((e) => e.id === "mobilerun")?.adapter, "stub");
  assert.equal(catalog.find((e) => e.id === "run-cloud")?.adapter, "stub");
  assert.equal(adapterOf(providers.find((p) => p.id === "local")!), "built");
  const kobiton = catalog.find((e) => e.id === "kobiton")!;
  assert.equal(kobiton.signup_url, "https://portal.kobiton.com/register");
  assert.ok(kobiton.allowances.some((a) => a.amount === 300));
  assert.equal(EXCLUDED[0]?.id, "firebase-test-lab");
  assert.equal(catalog.some((e) => e.id === "firebase-test-lab"), false);
});

test("next skips providers that are already connected", () => {
  const state = emptyState();
  state.connections.local = { connected_at: "2026-11-01T00:00:00.000Z" };
  state.connections["github-actions"] = { connected_at: "2026-11-01T00:00:00.000Z" };
  assert.equal(nextUnconnected(providers, state)?.id, "appetize");
});

test("credential check reports names only", () => {
  const aws = providers.find((p) => p.id === "aws-device-farm")!;
  const missing = credentialStatus(aws, {});
  assert.equal(missing.ready, false);
  assert.ok(missing.missing.includes("AWS_DEVICE_FARM_PROJECT_ARN"));
  const ready = credentialStatus(aws, {
    AWS_PROFILE: "dev",
    AWS_DEVICE_FARM_PROJECT_ARN: "arn:aws:devicefarm:us-west-2:000000000000:project:abc",
    AWS_SECRET_ACCESS_KEY: "do-not-print",
  });
  assert.equal(ready.ready, true);
  assert.equal(JSON.stringify(ready).includes("do-not-print"), false);
  const half = credentialStatus(aws, { AWS_ACCESS_KEY_ID: "AKIA_TEST", AWS_DEVICE_FARM_PROJECT_ARN: "arn" });
  assert.ok(half.missing.includes("AWS_SECRET_ACCESS_KEY"));
  assert.equal(JSON.stringify(half).includes("AKIA_TEST"), false);
});

test("free minute summary adds minute units and leaves credits out of the total", () => {
  const state = emptyState();
  const at = "2026-11-01T00:00:00.000Z";
  state.connections["aws-device-farm"] = { connected_at: at };
  state.connections.revyl = { connected_at: at };
  state.connections.limrun = { connected_at: at };
  state.connections.local = { connected_at: at };
  state.reconciliations.push({ provider: "aws-device-farm", at: "2026-11-26T00:00:00.000Z", period: "one_time", provider_minutes: 100, local_minutes: 0 });
  state.usage.push({ provider: "aws-device-farm", allowance: 0, amount: 100, minutes: 100, surface: "android-real", at: "2026-11-26T00:00:00.000Z", source: "provider" });
  const summary = freeMinuteSummary(providers, state, new Date("2026-11-26T12:00:00.000Z"));
  const aws = summary.rows.find((r) => r.provider === "aws-device-farm");
  assert.equal(aws?.remaining, 900);
  assert.equal(aws?.counted, true);
  assert.ok(summary.unlimited.includes("local"));
  assert.ok(summary.other.some((o) => o.provider === "limrun" && o.unit === "credit"));
  assert.equal(summary.total_metered_minutes, 900 + 1200);
  assert.equal(JSON.stringify(summary).includes("SECRET"), false);
});

test("every provider is scaffolded for one human approval (or 0 clicks)", () => {
  const catalog = onboardingCatalog(providers);
  for (const e of catalog) {
    assert.ok(e.approval_url.startsWith("https://"), `${e.id} must have an https approval_url`);
    assert.equal(e.one_click_command, `odr onboard connect ${e.id}`);
    if (e.approval_mode === "none") {
      assert.deepEqual(e.required_env, [], `${e.id} with approval_mode=none should require no env vars`);
    } else {
      assert.ok(e.signup_url, `${e.id} must have a signup_url`);
      assert.ok(e.required_env.length > 0, `${e.id} must declare at least one required env var`);
      assert.ok(e.env_template.length > 0, `${e.id} must expose env_template lines`);
      assert.ok(e.gh_secret_commands.length > 0, `${e.id} must expose gh_secret_commands`);
    }
  }
  assert.equal(approvalModeOf(providers.find((p) => p.id === "local")!), "none");
  assert.equal(approvalModeOf(providers.find((p) => p.id === "github-actions")!), "none");
  assert.equal(approvalModeOf(providers.find((p) => p.id === "smol-machines")!), "none");
  assert.equal(approvalModeOf(providers.find((p) => p.id === "cloudflare-browser-rendering")!), "device_code");
  assert.equal(approvalModeOf(providers.find((p) => p.id === "revyl")!), "device_code");
  assert.equal(approvalModeOf(providers.find((p) => p.id === "kernel")!), "browser_login");
  assert.equal(approvalModeOf(providers.find((p) => p.id === "aws-device-farm")!), "iam_role");
});

test("credentialStatus checks requiredEnvNames across built and stub providers without leaking values", () => {
  const browserbase = providers.find((p) => p.id === "browserbase")!;
  assert.deepEqual(requiredEnvNames(browserbase), ["BROWSERBASE_API_KEY"]);
  assert.equal(credentialStatus(browserbase, { BROWSERBASE_API_KEY: "bb-secret-123" }).ready, true);
  assert.equal(JSON.stringify(credentialStatus(browserbase, { BROWSERBASE_API_KEY: "bb-secret-123" })).includes("bb-secret-123"), false);

  const hyperbrowser = providers.find((p) => p.id === "hyperbrowser")!;
  assert.deepEqual(requiredEnvNames(hyperbrowser), ["HYPERBROWSER_API_KEY"]);
  assert.equal(credentialStatus(hyperbrowser, {}).ready, false);
  assert.equal(credentialStatus(hyperbrowser, { HYPERBROWSER_API_KEY: "hb-secret" }).ready, true);

  const sauce = providers.find((p) => p.id === "sauce-labs")!;
  assert.deepEqual(requiredEnvNames(sauce), ["SAUCE_USERNAME", "SAUCE_ACCESS_KEY"]);
  assert.deepEqual(credentialStatus(sauce, { SAUCE_USERNAME: "me" }).missing, ["SAUCE_ACCESS_KEY"]);
  assert.equal(credentialStatus(sauce, { SAUCE_USERNAME: "me", SAUCE_ACCESS_KEY: "top-secret" }).ready, true);

  const smol = providers.find((p) => p.id === "smol-machines")!;
  assert.equal(credentialStatus(smol, {}).ready, true);
});

test("catalogCapacitySummary deterministically tallies free capacity across the registry", () => {
  const cap = catalogCapacitySummary(providers);
  assert.equal(cap.total_providers, providers.length);
  assert.equal(cap.built_drivers + cap.stub_providers, cap.total_providers);
  assert.ok(cap.unlimited_providers.includes("local"));
  assert.ok(cap.unlimited_providers.includes("github-actions"));
  assert.ok(cap.recurring_monthly_minutes >= 1200);
  assert.equal(cap.recurring_daily_minutes, 10);
  assert.ok(cap.one_time_minutes_min >= 1000);
  assert.ok(cap.one_time_minutes_max >= cap.one_time_minutes_min);
  assert.ok(cap.rated_allowances.some((r) => r.provider === "kernel"));
  assert.ok(cap.rated_allowances.some((r) => r.provider === "steel"));
});

test("CLI odr onboard connect handles 0-click, awaiting approval, and ready flows without leaking values", () => {
  const home = mkdtempSync(join(tmpdir(), "odr-onboard-cli-"));
  const cli = join(REPO_ROOT, "dist", "cli", "index.js");
  try {
    const localRes = spawnSync(process.execPath, [cli, "onboard", "connect", "local", "--json"], {
      env: { ...process.env, ODR_HOME: home },
      encoding: "utf8",
    });
    assert.equal(localRes.status, 0, localRes.stderr);
    const localJson = JSON.parse(localRes.stdout);
    assert.equal(localJson.status, "connected");
    assert.equal(localJson.approval_mode, "none");

    const envNoRevyl: NodeJS.ProcessEnv = { ...process.env, ODR_HOME: home };
    delete envNoRevyl.REVYL_API_KEY;
    const waitRes = spawnSync(process.execPath, [cli, "onboard", "connect", "revyl", "--no-open", "--json"], {
      env: envNoRevyl,
      encoding: "utf8",
    });
    assert.equal(waitRes.status, 2);
    const waitJson = JSON.parse(waitRes.stdout);
    assert.equal(waitJson.status, "awaiting_human_approval");
    assert.equal(waitJson.approval_url, "https://app.revyl.ai/");
    assert.deepEqual(waitJson.missing_env, ["REVYL_API_KEY"]);
    assert.deepEqual(waitJson.gh_secret_commands, ["gh secret set REVYL_API_KEY"]);

    const readyRes = spawnSync(process.execPath, [cli, "onboard", "connect", "revyl", "--no-open", "--json"], {
      env: { ...envNoRevyl, REVYL_API_KEY: "super-secret-value-never-echo" },
      encoding: "utf8",
    });
    assert.equal(readyRes.status, 0, readyRes.stderr);
    assert.equal(readyRes.stdout.includes("super-secret-value-never-echo"), false);
    const readyJson = JSON.parse(readyRes.stdout);
    assert.equal(readyJson.status, "connected");
    assert.equal(readyJson.total_metered_minutes, 1200);

    const tplRes = spawnSync(process.execPath, [cli, "onboard", "env-template", "--github"], {
      env: envNoRevyl,
      encoding: "utf8",
    });
    assert.equal(tplRes.status, 0, tplRes.stderr);
    assert.ok(tplRes.stdout.includes("gh secret set APPETIZE_API_TOKEN"));
    assert.equal(tplRes.stdout.includes("gh secret set REVYL_API_KEY"), false, "already-connected revyl is omitted by default");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
