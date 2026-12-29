import { spawn } from "node:child_process";
import { loadState, odrHome, withLock } from "../core/ledger.js";
import type { Provider } from "../core/types.js";
import {
  catalogCapacitySummary,
  credentialStatus,
  freeMinuteSummary,
  nextUnconnected,
  onboardingCatalog,
  type OnboardingEntry,
} from "../onboarding/catalog.js";

// Agent-facing and human-facing onboarding. Every connection reduces to one human approval
// (or zero clicks for local/public-CI providers). Never submits a form, never accepts terms,
// and never reads, logs, or stores a credential value.

function openBrowser(url: string): void {
  const bin = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(bin, [url], { detached: true, stdio: "ignore" });
  child.on("error", () => console.error(`odr: could not launch ${bin}. Open the URL above yourself.`));
  child.unref();
}

function approvalLabel(mode: OnboardingEntry["approval_mode"]): string {
  switch (mode) {
    case "none":
      return "none (0 clicks)";
    case "device_code":
      return "one-click terminal device code";
    case "browser_login":
      return "one-click browser login (CLI) or copy API key";
    case "api_key_copy":
      return "sign in once and copy API key";
    case "iam_role":
      return "AWS IAM role / profile + project ARN";
    case "cloud_account":
      return "cloud account login + endpoint env var";
    default:
      return "manual signup";
  }
}

function entryText(e: OnboardingEntry, index: number, total: number): string {
  const lines = [
    `${index} of ${total}: ${e.name} (${e.id})`,
    `Adapter: ${e.adapter}${e.stub_reason ? ` — ${e.stub_reason}` : ""}`,
    `Auth flow: ${approvalLabel(e.approval_mode)}${e.sso.length ? ` (SSO: ${e.sso.join(", ")})` : ""}`,
    e.signup_url ? `Approve / sign up yourself (do not automate this): ${e.signup_url}` : `Homepage: ${e.homepage}`,
  ];
  if (e.human_steps.length) lines.push(`Human steps: ${e.human_steps.join(", ")}`);
  lines.push(`Card: ${e.card_required}. Phone: ${e.phone_required}.`);
  if (e.login_command) lines.push(`One-click terminal login (you run it): ${e.login_command}`);
  if (e.credential_location) lines.push(`Where the key is shown: ${e.credential_location}`);
  if (e.credential_env.length) lines.push(`Env vars asked for (presence-only check; never read): ${e.credential_env.join(", ")}`);
  const allowance = e.allowances.map((a) => `${a.amount ?? "unlimited"} ${a.unit} (${a.type}, overage ${a.overage})`).join("; ");
  if (allowance) lines.push(`Free allowance, vendor-documented: ${allowance}`);
  lines.push(`One-command connect: ${e.one_click_command}`);
  return lines.join("\n");
}

function recordConnection(id: string): ReturnType<typeof loadState> {
  return withLock(odrHome(), (state) => {
    const previous = state.connections[id];
    state.connections[id] = previous ? { ...previous } : { connected_at: new Date().toISOString() };
    return structuredClone(state);
  });
}

export function cmdOnboard(argv: string[], providers: Provider[]): void {
  const [sub, ...rest] = argv;
  const json = argv.includes("--json");
  const args = argv.filter((a) => a !== "--json");

  if (!sub || sub === "status" || (sub === "--json" && args.length === 0)) {
    const catalog = onboardingCatalog(providers);
    const state = loadState();
    const summary = freeMinuteSummary(providers, state);
    const capacity = catalogCapacitySummary(providers);
    const body = { catalog, ...summary, capacity, next: nextUnconnected(providers, state) ?? null };
    if (json || sub === "--json") return void console.log(JSON.stringify(body, null, 2));
    console.log(`${summary.connected.length} of ${capacity.total_providers} connected (${capacity.built_drivers} built drivers, ${capacity.stub_providers} onboarding stubs).`);
    console.log(`Acquired metered minutes on your ledger: ${summary.total_metered_minutes}.`);
    console.log(
      `Registry free pool (vendor-documented): ${capacity.recurring_monthly_minutes.toLocaleString("en-US")} min/mo + ${capacity.recurring_daily_minutes} min/day + ${capacity.one_time_minutes_min.toLocaleString("en-US")}–${capacity.one_time_minutes_max.toLocaleString("en-US")} one-time min + ${capacity.unlimited_providers.length} unlimited + ${capacity.rated_allowances.length} rated credit/USD pools.`,
    );
    console.log(summary.note);
    console.log("");
    const next = nextUnconnected(providers, state);
    if (!next) return void console.log("Every provider in the registry is connected. `odr onboard summary` lists free minutes.");
    const index = catalog.findIndex((e) => e.id === next.id) + 1;
    console.log(entryText(next, index, catalog.length));
    console.log(`\nNext: run \`${next.one_click_command}\` to open the approval URL and record the connection.`);
    return;
  }

  if (sub === "next") {
    const catalog = onboardingCatalog(providers);
    const next = nextUnconnected(providers, loadState());
    if (json) return void console.log(JSON.stringify(next ?? null, null, 2));
    if (!next) return void console.log("Every provider in the registry is connected.");
    console.log(entryText(next, catalog.findIndex((e) => e.id === next.id) + 1, catalog.length));
    return;
  }

  if (sub === "summary") {
    const state = loadState();
    const summary = freeMinuteSummary(providers, state);
    const capacity = catalogCapacitySummary(providers);
    if (json) return void console.log(JSON.stringify({ ...summary, capacity }, null, 2));
    console.log(`Connected (${summary.connected.length}/${capacity.total_providers}): ${summary.connected.join(", ") || "none"}`);
    console.log(`Acquired metered minutes on your ledger: ${summary.total_metered_minutes}`);
    for (const [unit, n] of Object.entries(summary.by_unit)) console.log(`  ${unit}: ${n}`);
    if (summary.unlimited.length) console.log(`Unlimited connected: ${summary.unlimited.join(", ")}`);
    for (const o of summary.other) console.log(`  ${o.provider}: ${o.remaining} ${o.unit} (not added to the minute total)`);
    console.log("");
    console.log("Available in registry (vendor-documented, free tiers only):");
    console.log(`  Unlimited: ${capacity.unlimited_providers.join(", ")} (plus OSS programs: ${capacity.oss_program_providers.join(", ")})`);
    console.log(`  Recurring metered: ${capacity.recurring_monthly_minutes.toLocaleString("en-US")} min/mo, ${capacity.recurring_daily_minutes} min/day`);
    console.log(`  One-time trial metered: ${capacity.one_time_minutes_min.toLocaleString("en-US")}–${capacity.one_time_minutes_max.toLocaleString("en-US")} min (${capacity.manual_only_minutes} manual-only excluded)`);
    for (const r of capacity.rated_allowances) {
      const range = r.min_minutes === r.max_minutes ? `${r.max_minutes.toLocaleString("en-US")} min` : `${r.min_minutes.toLocaleString("en-US")}–${r.max_minutes.toLocaleString("en-US")} min`;
      console.log(`  Rated credit/USD: ${r.provider} (${r.amount} ${r.unit} ${r.type} ≈ ${range})`);
    }
    if (summary.not_connected.length) {
      console.log(`Unconnected (${summary.not_connected.length}): run \`odr onboard next\` or \`odr onboard connect <id>\`.`);
    }
    if (summary.excluded.length) {
      console.log("Left out:");
      for (const e of summary.excluded) console.log(`  ${e.name}: ${e.reason} (${e.source})`);
    }
    return;
  }

  if (sub === "verify") {
    const id = rest.find((a) => !a.startsWith("--"));
    const p = providers.find((x) => x.id === id);
    if (!p) {
      console.error("odr: usage: odr onboard verify <provider>");
      process.exit(1);
    }
    const check = credentialStatus(p, process.env);
    const entry = onboardingCatalog([p])[0];
    const body = { id: p.id, adapter: entry?.adapter, approval_mode: entry?.approval_mode, ...check };
    if (json) console.log(JSON.stringify(body, null, 2));
    else console.log(`${p.id}: ${check.ready ? "ready to record" : "not ready"}. ${check.detail}${check.missing.length ? ` Missing: ${check.missing.join(", ")}` : ""}`);
    if (!check.ready) process.exit(1);
    return;
  }

  if (sub === "open") {
    const id = rest.find((a) => !a.startsWith("--"));
    const entry = onboardingCatalog(providers).find((e) => e.id === id);
    if (!entry) {
      console.error("odr: usage: odr onboard open <provider>");
      process.exit(1);
    }
    console.log(entry.approval_url);
    console.log("A person has to finish this page. odr does not type into it or accept terms.");
    openBrowser(entry.approval_url);
    return;
  }

  if (sub === "connect" || sub === "approve") {
    const id = rest.find((a) => !a.startsWith("--"));
    const noOpen = rest.includes("--no-open");
    const skipEnvCheck = rest.includes("--skip-env-check");
    const p = providers.find((x) => x.id === id);
    const entry = onboardingCatalog(providers).find((e) => e.id === id);
    if (!p || !entry) {
      console.error("odr: usage: odr onboard connect <provider> [--no-open] [--skip-env-check] [--json]");
      process.exit(1);
    }
    const check = credentialStatus(p, process.env);
    if (entry.approval_mode === "none" || check.ready || skipEnvCheck) {
      const state = recordConnection(p.id);
      const summary = freeMinuteSummary(providers, state);
      const body = {
        status: "connected",
        id: p.id,
        name: p.name,
        adapter: entry.adapter,
        approval_mode: entry.approval_mode,
        connected_count: summary.connected.length,
        total_metered_minutes: summary.total_metered_minutes,
        next: nextUnconnected(providers, state)?.id ?? null,
      };
      if (json) return void console.log(JSON.stringify(body, null, 2));
      console.log(`${p.name} (${p.id}) connected. No credential was read or stored.`);
      console.log(`Acquired metered minutes on your ledger: ${summary.total_metered_minutes} (${summary.connected.length}/${providers.length} connected).`);
      if (body.next) console.log(`Next provider: odr onboard connect ${body.next}`);
      return;
    }

    const handoff = {
      status: "awaiting_human_approval",
      id: p.id,
      name: p.name,
      adapter: entry.adapter,
      approval_mode: entry.approval_mode,
      approval_url: entry.approval_url,
      sso: entry.sso,
      ...(entry.login_command ? { login_command: entry.login_command } : {}),
      ...(entry.credential_location ? { credential_location: entry.credential_location } : {}),
      required_env: entry.required_env,
      missing_env: check.missing,
      env_template: entry.env_template,
      gh_secret_commands: entry.gh_secret_commands,
      resume_command: `odr onboard connect ${p.id}`,
      note: "A person must complete the sign-in or terms step. odr never fills forms, accepts terms, or reads secret values.",
    };
    if (json) {
      console.log(JSON.stringify(handoff, null, 2));
      process.exit(2);
    }
    console.log(`${p.name} (${p.id}) needs one human approval (${approvalLabel(entry.approval_mode)}):`);
    if (entry.sso.length) console.log(`  SSO options: ${entry.sso.join(", ")}`);
    console.log(`  Approve URL: ${entry.approval_url}`);
    if (entry.login_command) console.log(`  Terminal login: ${entry.login_command}`);
    if (entry.credential_location) console.log(`  Copy key from: ${entry.credential_location}`);
    console.log(`  Export locally: ${check.missing.map((n) => `export ${n}=...`).join(" && ")}`);
    console.log(`  Or CI secret:   ${check.missing.map((n) => `gh secret set ${n}`).join(" && ")}`);
    if (!noOpen) {
      console.log(`\nOpening ${entry.approval_url} for your approval...`);
      openBrowser(entry.approval_url);
    }
    console.log(`\nOnce exported, run \`odr onboard connect ${p.id}\` to verify presence and record the connection.`);
    process.exit(2);
  }

  if (sub === "env-template") {
    const all = rest.includes("--all");
    const github = rest.includes("--github");
    const state = loadState();
    const entries = onboardingCatalog(providers).filter(
      (e) => (all || !state.connections[e.id]) && e.credential_env.length > 0,
    );
    if (json) {
      return void console.log(
        JSON.stringify(
          entries.map((e) => ({
            id: e.id,
            name: e.name,
            adapter: e.adapter,
            approval_mode: e.approval_mode,
            approval_url: e.approval_url,
            ...(e.login_command ? { login_command: e.login_command } : {}),
            env: e.credential_env,
            gh_secret_commands: e.gh_secret_commands,
          })),
          null,
          2,
        ),
      );
    }
    const header = github
      ? "# GitHub Actions secrets checklist — one human approval per provider (values are never read by odr)"
      : "# OpenDeviceRouter env var template — fill values locally, never commit secrets";
    console.log(header);
    for (const e of entries) {
      console.log(`\n# ${e.name} (${e.id}, ${e.adapter}) — ${e.approval_url}${e.login_command ? ` | CLI: ${e.login_command}` : ""}`);
      if (github) {
        for (const cmd of e.gh_secret_commands) console.log(cmd);
      } else {
        for (const line of e.env_template) console.log(line);
      }
    }
    return;
  }

  console.error("odr: usage: odr onboard [status|next|connect <id>|verify <id>|summary|open <id>|env-template] [--json]");
  process.exit(1);
}
