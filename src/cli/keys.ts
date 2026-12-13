import type { Allowance, Provider } from "../core/types.js";
import {
  adapterOf,
  approvalModeOf,
  catalogCapacitySummary,
  envNames,
  onboardingCatalog,
  type ApprovalMode,
} from "../onboarding/catalog.js";

// One place an agent or a person reads to get every key odr can use. Generated from the registry.

export { envNames };

function authShort(p: Provider): string {
  const mode: ApprovalMode = approvalModeOf(p);
  const sso = p.signup.sso?.length ? ` (SSO: ${p.signup.sso.join("/")})` : "";
  switch (mode) {
    case "none":
      return "none (0 clicks)";
    case "device_code":
      return p.credentials.login_command ? `\`${p.credentials.login_command}\`${sso}` : `device code${sso}`;
    case "browser_login":
      return p.credentials.login_command ? `\`${p.credentials.login_command}\`${sso}` : `browser login${sso}`;
    case "iam_role":
      return "AWS IAM role / profile";
    case "cloud_account":
      return p.credentials.login_command ? `\`${p.credentials.login_command}\`${sso}` : `cloud account${sso}`;
    case "api_key_copy":
      return p.credentials.login_command ? `\`${p.credentials.login_command}\` / copy key${sso}` : `copy key${sso}`;
    default:
      return "manual";
  }
}

function formatAllowanceShort(a: Allowance): string {
  if (a.unit === "unlimited") {
    if (a.type === "self_hosted") return "unlimited (local)";
    if (a.type === "public_repo") return "unlimited (public repos)";
    if (a.type === "oss_program") return "unlimited (OSS program)";
    return "unlimited";
  }
  const renew = a.type === "monthly" ? "/mo" : a.type === "daily" ? "/day" : a.type === "one_time" ? " 1x" : " (unverified)";
  if (a.unit === "usd") {
    const rates = Object.values(a.per_minute ?? {}).filter((r) => r > 0);
    if (rates.length) {
      const mins = rates.map((r) => Math.floor((a.amount ?? 0) / r));
      const lo = Math.min(...mins);
      const hi = Math.max(...mins);
      const minText = lo === hi ? `~${hi.toLocaleString("en-US")} min` : `~${lo.toLocaleString("en-US")}-${hi.toLocaleString("en-US")} min`;
      return `$${a.amount}${renew} (${minText})`;
    }
    return `$${a.amount}${renew}`;
  }
  if (a.unit === "credit") {
    const rates = Object.values(a.per_minute ?? {}).filter((r) => r > 0);
    if (rates.length) {
      const mins = rates.map((r) => Math.floor((a.amount ?? 0) / r));
      const lo = Math.min(...mins);
      const hi = Math.max(...mins);
      const minText = lo === hi ? `${hi.toLocaleString("en-US")} min` : `${lo.toLocaleString("en-US")}-${hi.toLocaleString("en-US")} min`;
      return `${a.amount?.toLocaleString("en-US")} credits${renew} (${minText})`;
    }
    return `${a.amount?.toLocaleString("en-US")} credits${renew}`;
  }
  const unit = a.unit === "device_minute" ? "device min" : a.unit === "browser_minute" ? "browser min" : "min";
  const manual = a.manual_only ? " manual" : "";
  return `${a.amount?.toLocaleString("en-US")} ${unit}${renew}${manual}`;
}

function summarizeProviderAllowances(p: Provider): string {
  const free = p.allowances.filter((a) => !a.plan);
  if (free.length === 0) {
    const paid = p.allowances.filter((a) => a.plan);
    if (paid.length > 0) return "paid plans only (free coming soon)";
    return "none listed";
  }
  return free.map(formatAllowanceShort).join("; ");
}

function cardShort(p: Provider): string {
  if (!p.signup.required) return "n/a";
  if (p.signup.card_required === true) return "yes";
  if (p.signup.card_required === false) return "no";
  return "unknown";
}

function envCell(p: Provider, compact = false): string {
  const names = envNames(p);
  if (p.credentials.kind === "iam_role") {
    if (compact) {
      const required = p.hands.env?.filter((n) => n === "AWS_DEVICE_FARM_PROJECT_ARN") ?? [];
      return `${required.map((n) => `\`${n}\``).join(", ")} + AWS cred chain`;
    }
    return `${names.map((n) => `\`${n}\``).join(", ")} + AWS cred chain`;
  }
  if (!names.length) return "none";
  return names.map((n) => `\`${n}\``).join(", ");
}

export function keySteps(p: Provider): string[] {
  const out: string[] = [];
  const names = envNames(p);
  if (!p.signup.required && p.credentials.acquire === "none") {
    out.push(`No account or key needed. Connect in 0 clicks: \`odr onboard connect ${p.id}\``);
    return out;
  }
  if (p.signup.url) out.push(`Sign up / approve once yourself (a person must accept the terms): ${p.signup.url}`);
  if (p.signup.sso?.length) out.push(`One-click SSO options: ${p.signup.sso.join(", ")}`);
  if (p.signup.human_steps?.length) out.push(`Steps only a person can do: ${p.signup.human_steps.join(", ")}`);
  if (p.credentials.login_command) out.push(`One-click terminal login (you run it): \`${p.credentials.login_command}\``);
  if (p.credentials.location) out.push(`Copy the key from: ${p.credentials.location}`);
  if (names.length) {
    out.push(`Set it locally: ${names.map((n) => `\`export ${n}=...\``).join(" ")}`);
    out.push(`Set it for GitHub Actions: ${names.map((n) => `\`gh secret set ${n}\``).join(" ")}`);
  }
  out.push(`Verify presence and record in one command: \`odr onboard connect ${p.id}\``);
  return out;
}

export function keysMarkdown(providers: Provider[]): string {
  const launch = providers.filter((p) => p.status === "launch" || p.id === "local");
  const lines = [
    "# Keys",
    "",
    "Generated from `registry/providers/*.yaml` by `npm run docs:keys`. Do not edit by hand.",
    "",
    "odr never creates accounts and never stores keys. Each key lives in your shell or your CI secret store.",
    "Every connection is scaffolded around one human approval (or 0 clicks for local/public-CI targets): a person signs in and accepts the provider's terms; odr verifies env-var presence without reading values and records the connection.",
    "",
    "Fastest path: run `odr onboard connect <id>` to open the approval page and record the connection, `odr onboard env-template` for a blank `.env` / `gh secret set` checklist, `odr keys` for unconnected targets, and `odr doctor` to see what is missing.",
    "",
    "| Provider | Auth flow | Env vars | Free allowance (vendor-documented) | Card | Approve / get key |",
    "|---|---|---|---|---|---|",
  ];
  for (const p of launch) {
    lines.push(
      `| ${p.name} | ${authShort(p)} | ${envCell(p)} | ${summarizeProviderAllowances(p)} | ${cardShort(p)} | ${p.signup.url ? `[sign up](${p.signup.url})` : "-"} |`,
    );
  }
  for (const p of launch) {
    lines.push("", `## ${p.name}`, "");
    for (const s of keySteps(p)) lines.push(`- ${s}`);
    if (p.credentials.notes) lines.push(`- Note: ${p.credentials.notes}`);
    if (p.credentials.source) lines.push(`- Source: ${p.credentials.source}`);
  }
  const rest = providers.filter((p) => p.status !== "launch" && p.id !== "local");
  lines.push("", "## Other providers", "");
  lines.push(
    "These are in the onboarding walk (`odr onboard`). A session driver is built only where the table says so. The others are stubs: odr records the account and tracks free capacity, and will not start a session until a driver is built.",
    "",
  );
  lines.push("| Provider | Adapter | Auth flow | Env vars | Free allowance (vendor-documented) | Approve / get key |");
  lines.push("|---|---|---|---|---|---|");
  for (const p of rest) {
    lines.push(
      `| ${p.name} | ${adapterOf(p)} | ${authShort(p)} | ${envCell(p)} | ${summarizeProviderAllowances(p)} | ${p.signup.url ? `[sign up](${p.signup.url})` : p.homepage} |`,
    );
  }
  lines.push(
    "",
    "Walk them in order with `odr onboard` or connect any provider directly with `odr onboard connect <id>`. A person finishes each signup. odr never submits the form or reads secret values.",
    "",
  );
  return lines.join("\n");
}

/** Generated README block: vendor-documented free minutes pool + complete auth & API keys inventory. */
export function readmeAuthAndMinutesMarkdown(providers: Provider[]): string {
  const cap = catalogCapacitySummary(providers);
  const ordered = onboardingCatalog(providers).map((e) => providers.find((p) => p.id === e.id)!);
  const built = ordered.filter((p) => adapterOf(p) === "built");
  const stubs = ordered.filter((p) => adapterOf(p) === "stub");

  const ratedMonthly = cap.rated_allowances.filter((r) => r.type === "monthly");
  const ratedOneTime = cap.rated_allowances.filter((r) => r.type === "one_time");
  const ratedMonthlySummary = ratedMonthly
    .map((r) => `${r.provider} (${r.min_minutes === r.max_minutes ? `~${r.max_minutes.toLocaleString("en-US")}` : `${r.min_minutes}-${r.max_minutes}`} min/mo)`)
    .join(", ");
  const ratedOneTimeSummary = ratedOneTime
    .map((r) => `${r.provider} (${r.min_minutes === r.max_minutes ? `${r.max_minutes.toLocaleString("en-US")}` : `${r.min_minutes}-${r.max_minutes}`} min)`)
    .join(", ");
  const unratedSummary = cap.unrated_allowances
    .map((r) => `${r.provider} (${r.unit === "usd" ? `$${r.amount}` : `${r.amount.toLocaleString("en-US")} ${r.unit}s`}${r.type === "unverified" ? ", unverified renewal" : ""})`)
    .join(", ");

  const lines: string[] = [
    "<!-- AUTH_AND_MINUTES:START -->",
    "<!-- Generated by `npm run docs:keys` from registry/providers/*.yaml. Do not edit by hand. -->",
    "",
    `Across **${cap.total_providers} providers** (**${cap.built_drivers} built drivers**, **${cap.stub_providers} onboarding stubs**), these are the vendor-documented free minutes and credits you acquire as you connect accounts, plus the exact auth method and API key env vars ODR asks for. Run \`odr onboard summary\` to see **your own acquired minutes** on your local ledger at any time.`,
    "",
    "| Pool (vendor-documented, free tiers only) | Capacity available across registry | Included providers |",
    "| --- | --- | --- |",
    `| Unlimited ($0 ongoing) | Unlimited | ${cap.unlimited_providers.map((id) => `\`${id}\``).join(", ")} (+ OSS programs: ${cap.oss_program_providers.map((id) => `\`${id}\``).join(", ")}) |`,
    `| Recurring metered free minutes | **${cap.recurring_monthly_minutes.toLocaleString("en-US")} min/mo** + **${cap.recurring_daily_minutes} min/day** | \`revyl\`, \`lightpanda\`, \`browserbase\`, \`appetize\`, \`cloudflare-browser-rendering\` |`,
    `| One-time trial metered minutes | **${cap.one_time_minutes_min.toLocaleString("en-US")}–${cap.one_time_minutes_max.toLocaleString("en-US")} min** (excludes ${cap.manual_only_minutes} manual-only min) | \`aws-device-farm\`, \`browserstack\`, \`azure-playwright-workspaces\`, \`testingbot\`, \`testmu-ai\`, \`sauce-labs\`, \`genymotion-saas\` |`,
    `| Rated credit / USD pools (published per-minute rate) | **Recurring:** ${ratedMonthlySummary}<br>**One-time:** ${ratedOneTimeSummary} | Metered by router using vendor per-minute rates |`,
    `| Unrated credits & unverified renewals (not routed) | **${cap.unverified_renewal_minutes} min** (\`kobiton\`) + ${unratedSummary} | Tracked in registry; router never spends unverified renewals |`,
    "",
    "### Ready to route (built drivers — 11 providers)",
    "",
    "| Provider | Surfaces | Free allowance (vendor-documented) | One-approval auth | Env vars / API keys | Card | Approve |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const p of built) {
    lines.push(
      `| [${p.name}](${p.homepage}) (\`${p.id}\`) | ${p.surfaces.join(", ")} | ${summarizeProviderAllowances(p)} | ${authShort(p)} | ${envCell(p, true)} | ${cardShort(p)} | ${p.signup.url ? `[sign up](${p.signup.url})` : "0 clicks"} |`,
    );
  }

  lines.push(
    "",
    `### Onboarding stubs (${stubs.length} providers — registry & auth scaffolded, driver pending)`,
    "",
    "| Provider | Surfaces | Free allowance (vendor-documented) | One-approval auth | Env vars / API keys | Card | Approve |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );

  for (const p of stubs) {
    lines.push(
      `| [${p.name}](${p.homepage}) (\`${p.id}\`) | ${p.surfaces.join(", ")} | ${summarizeProviderAllowances(p)} | ${authShort(p)} | ${envCell(p)} | ${cardShort(p)} | ${p.signup.url ? `[sign up](${p.signup.url})` : "0 clicks"} |`,
    );
  }

  lines.push(
    "",
    "Every number above is vendor-documented from the linked first-party sources in `registry/providers/*.yaml` (see [docs/free-tiers.md](docs/free-tiers.md) and [docs/keys.md](docs/keys.md)). Nothing in these tables is a benchmark claim. ODR checks env-var presence only and never reads, logs, or stores credential values.",
    "<!-- AUTH_AND_MINUTES:END -->",
  );

  return lines.join("\n");
}
