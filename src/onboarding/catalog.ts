import { remainingFor, type State } from "../core/ledger.js";
import type { Allowance, Provider } from "../core/types.js";
import { awsCredentialGaps } from "../session/drivers/aws-device-farm-api.js";

/** Every env var a provider uses across its control path and credential docs. */
export function envNames(p: Provider): string[] {
  return [...new Set([...(p.hands.env ?? []), ...(p.credentials.env ?? [])])];
}

// Machine-readable onboarding catalog. Facts come from the provider registry.
// A person completes every signup; this module only orders the steps and checks that
// credential env vars are present. It never reads their values.

/** README target order, then everyone else in free-tier status order. */
export const LAUNCH_ORDER = ["local", "github-actions", "appetize", "revyl", "limrun", "aws-device-farm"];

const STATUS_ORDER = ["baseline", "launch", "researched", "candidate"];

export interface ExcludedPlatform {
  id: string;
  name: string;
  reason: string;
  source: string;
  checked_at: string;
}

/** Checked and left out. Not a route and not a signup step. */
export const EXCLUDED: ExcludedPlatform[] = [
  {
    id: "firebase-test-lab",
    name: "Firebase Test Lab",
    reason:
      "Deprecated. Test executions keep working until 2027-09-30, then the console and API shut down. The replacement, Google Cloud Developer Device Platform, requires billing and does not offer the old no-billing allowance.",
    source: "https://firebase.google.com/docs/test-lab/migrate-faq",
    checked_at: "2026-11-26",
  },
];

export type AdapterState = "built" | "stub";

export type ApprovalMode =
  | "none"
  | "device_code"
  | "browser_login"
  | "api_key_copy"
  | "iam_role"
  | "cloud_account"
  | "unknown";

export function adapterOf(p: Provider): AdapterState {
  if (p.control && p.control.driver !== "stub" && p.control.evidence !== "proposed") return "built";
  return "stub";
}

export function approvalModeOf(p: Provider): ApprovalMode {
  if (p.credentials.acquire === "none") return "none";
  if (p.credentials.kind === "iam_role") return "iam_role";
  if (p.credentials.acquire === "device_code") return "device_code";
  if (p.credentials.acquire === "browser_login") return "browser_login";
  if (p.credentials.kind === "cloud_account") return "cloud_account";
  if (p.credentials.acquire === "manual_copy") return "api_key_copy";
  return "unknown";
}

/** Env vars checked for presence by `odr onboard verify` and `odr connect --done`. Values are never read. */
export function requiredEnvNames(p: Provider): string[] {
  if (p.credentials.acquire === "none") return [];
  if (p.hands.env?.length) return [...p.hands.env];
  return [...(p.credentials.env ?? [])];
}

export interface OnboardingAllowance {
  type: string;
  amount?: number;
  unit: string;
  scope?: string;
  overage: string;
  manual_only?: boolean;
  source: string;
}

export interface OnboardingEntry {
  id: string;
  name: string;
  status: string;
  adapter: AdapterState;
  homepage: string;
  signup_url?: string;
  approval_url: string;
  approval_mode: ApprovalMode;
  sso: string[];
  human_steps: string[];
  card_required: boolean | "unknown" | "n/a";
  phone_required: boolean | "unknown" | "n/a";
  credential_kind: string;
  credential_env: string[];
  required_env: string[];
  login_command?: string;
  credential_location?: string;
  one_click_command: string;
  env_template: string[];
  gh_secret_commands: string[];
  allowances: OnboardingAllowance[];
  verify: string;
  stub_reason?: string;
}

export function onboardingCatalog(providers: Provider[]): OnboardingEntry[] {
  const ranked = [...providers].sort((a, b) => {
    const ai = LAUNCH_ORDER.indexOf(a.id);
    const bi = LAUNCH_ORDER.indexOf(b.id);
    if (ai >= 0 || bi >= 0) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    const as = STATUS_ORDER.indexOf(a.status);
    const bs = STATUS_ORDER.indexOf(b.status);
    return (as === -1 ? 99 : as) - (bs === -1 ? 99 : bs) || a.id.localeCompare(b.id);
  });
  return ranked.map((p) => {
    const adapter = adapterOf(p);
    const env = envNames(p);
    const required = requiredEnvNames(p);
    return {
      id: p.id,
      name: p.name,
      status: p.status,
      adapter,
      homepage: p.homepage,
      ...(p.signup.url ? { signup_url: p.signup.url } : {}),
      approval_url: p.signup.url ?? p.homepage,
      approval_mode: approvalModeOf(p),
      sso: p.signup.sso ?? [],
      human_steps: p.signup.human_steps ?? [],
      card_required: p.signup.required ? (p.signup.card_required ?? "unknown") : "n/a",
      phone_required: p.signup.required ? (p.signup.phone_required ?? "unknown") : "n/a",
      credential_kind: p.credentials.kind,
      credential_env: env,
      required_env: required,
      ...(p.credentials.login_command ? { login_command: p.credentials.login_command } : {}),
      ...(p.credentials.location ? { credential_location: p.credentials.location } : {}),
      one_click_command: `odr onboard connect ${p.id}`,
      env_template: env.map((name) => `${name}=`),
      gh_secret_commands: env.map((name) => `gh secret set ${name}`),
      allowances: p.allowances.map((a) => ({
        type: a.type,
        ...(a.amount !== undefined ? { amount: a.amount } : {}),
        unit: a.unit,
        ...(a.scope ? { scope: a.scope } : {}),
        overage: a.overage,
        ...(a.manual_only ? { manual_only: true } : {}),
        source: a.source,
      })),
      verify: verifyHint(p),
      ...(adapter === "stub" ? { stub_reason: "Registry and onboarding only. odr run will not start a session on this provider." } : {}),
    };
  });
}

function verifyHint(p: Provider): string {
  if (p.credentials.kind === "iam_role") {
    return "odr onboard verify aws-device-farm checks that a credential source and AWS_DEVICE_FARM_PROJECT_ARN are set, without reading them. odr reconcile aws-device-farm is the live check that remaining free minutes can be confirmed.";
  }
  if (p.credentials.acquire === "none") return "No credential. odr onboard connect " + p.id + " records the machine.";
  const env = requiredEnvNames(p);
  if (!env.length) return `No env var is listed. After you finish signup yourself, run odr connect ${p.id} --done.`;
  return `odr onboard verify ${p.id} checks that ${env.join(", ")} ${env.length === 1 ? "is" : "are"} set. The value is not read.`;
}

export interface CredentialCheck {
  ready: boolean;
  missing: string[];
  detail: string;
}

/** Presence only. Never returns a credential value. */
export function credentialStatus(p: Provider, env: NodeJS.ProcessEnv = process.env): CredentialCheck {
  if (p.credentials.acquire === "none") return { ready: true, missing: [], detail: "no credential" };
  if (p.credentials.kind === "iam_role") {
    const missing = awsCredentialGaps(env);
    return {
      ready: missing.length === 0,
      missing,
      detail: "standard AWS credential chain plus AWS_DEVICE_FARM_PROJECT_ARN. Values are not read.",
    };
  }
  const names = requiredEnvNames(p);
  if (!names.length) {
    return { ready: true, missing: [], detail: `no env var is listed for ${p.id}. After signup, run odr connect ${p.id} --done.` };
  }
  const missing = names.filter((name) => !env[name]);
  return {
    ready: missing.length === 0,
    missing,
    detail: missing.length ? "one or more env vars are unset. Values are not read." : "env vars are set. Values are not read.",
  };
}

export function nextUnconnected(providers: Provider[], state: State): OnboardingEntry | undefined {
  const connected = new Set(Object.keys(state.connections));
  return onboardingCatalog(providers).find((e) => !connected.has(e.id));
}

const MINUTE_UNITS = new Set(["device_minute", "browser_minute", "minute"]);

export interface MinuteRow {
  provider: string;
  allowance: number;
  unit: string;
  remaining: number | "unlimited";
  expired: boolean;
  manual_only: boolean;
  /** Included in total_metered_minutes. Credits and dollars are listed separately. */
  counted: boolean;
}

export interface FreeMinuteSummary {
  connected: string[];
  not_connected: string[];
  rows: MinuteRow[];
  total_metered_minutes: number;
  by_unit: Record<string, number>;
  unlimited: string[];
  other: { provider: string; unit: string; remaining: number }[];
  excluded: ExcludedPlatform[];
  note: string;
}

export interface RatedAllowanceSummary {
  provider: string;
  type: Allowance["type"];
  amount: number;
  unit: string;
  min_minutes: number;
  max_minutes: number;
}

export interface UnratedAllowanceSummary {
  provider: string;
  type: Allowance["type"];
  amount: number;
  unit: string;
}

export interface CatalogCapacitySummary {
  total_providers: number;
  built_drivers: number;
  stub_providers: number;
  unlimited_providers: string[];
  oss_program_providers: string[];
  recurring_daily_minutes: number;
  recurring_monthly_minutes: number;
  one_time_minutes_min: number;
  one_time_minutes_max: number;
  manual_only_minutes: number;
  unverified_renewal_minutes: number;
  rated_allowances: RatedAllowanceSummary[];
  unrated_allowances: UnratedAllowanceSummary[];
  by_approval_mode: Record<ApprovalMode, string[]>;
}

/** Deterministic summary of vendor-documented free capacity across the entire registry (excludes paid plans). */
export function catalogCapacitySummary(providers: Provider[]): CatalogCapacitySummary {
  const catalog = onboardingCatalog(providers);
  const unlimited_providers: string[] = [];
  const oss_program_providers: string[] = [];
  let recurring_daily_minutes = 0;
  let recurring_monthly_minutes = 0;
  let one_time_minutes_min = 0;
  let one_time_minutes_max = 0;
  let manual_only_minutes = 0;
  let unverified_renewal_minutes = 0;
  const rated_allowances: RatedAllowanceSummary[] = [];
  const unrated_allowances: UnratedAllowanceSummary[] = [];
  const by_approval_mode: Record<ApprovalMode, string[]> = {
    none: [],
    device_code: [],
    browser_login: [],
    api_key_copy: [],
    iam_role: [],
    cloud_account: [],
    unknown: [],
  };

  for (const e of catalog) {
    by_approval_mode[e.approval_mode].push(e.id);
    const p = providers.find((x) => x.id === e.id)!;
    const freeAllowances = p.allowances.filter((a) => !a.plan);

    const oneTimeMinuteAmounts: number[] = [];
    let hasSharedOneTimeTiers = false;

    for (const a of freeAllowances) {
      if (a.unit === "unlimited") {
        if (a.type === "oss_program") {
          if (!oss_program_providers.includes(p.id)) oss_program_providers.push(p.id);
        } else if (!unlimited_providers.includes(p.id)) {
          unlimited_providers.push(p.id);
        }
        continue;
      }
      const amt = a.amount ?? 0;
      if (MINUTE_UNITS.has(a.unit)) {
        if (a.manual_only) {
          manual_only_minutes += amt;
        } else if (a.type === "unverified") {
          unverified_renewal_minutes += amt;
        } else if (a.type === "daily") {
          recurring_daily_minutes += amt;
        } else if (a.type === "monthly") {
          recurring_monthly_minutes += amt;
        } else if (a.type === "one_time") {
          oneTimeMinuteAmounts.push(amt);
          // Separate-surface allowances on the same provider (e.g. BrowserStack browser + device) add;
          // overlapping-surface one-time tiers (e.g. Genymotion individual vs company) are mutually exclusive.
          if (oneTimeMinuteAmounts.length > 1) {
            const prev = freeAllowances.filter((x) => x.type === "one_time" && !x.manual_only && MINUTE_UNITS.has(x.unit));
            const surfaces = prev.map((x) => (x.surfaces ?? p.surfaces).join(","));
            if (new Set(surfaces).size < surfaces.length) hasSharedOneTimeTiers = true;
          }
        }
        continue;
      }
      const rates = Object.values(a.per_minute ?? {}).filter((r) => r > 0);
      if (rates.length > 0 && a.type !== "unverified") {
        const mins = rates.map((r) => Math.floor(amt / r));
        rated_allowances.push({
          provider: p.id,
          type: a.type,
          amount: amt,
          unit: a.unit,
          min_minutes: Math.min(...mins),
          max_minutes: Math.max(...mins),
        });
      } else {
        unrated_allowances.push({ provider: p.id, type: a.type, amount: amt, unit: a.unit });
      }
    }

    if (oneTimeMinuteAmounts.length > 0) {
      if (hasSharedOneTimeTiers) {
        one_time_minutes_min += Math.min(...oneTimeMinuteAmounts);
        one_time_minutes_max += Math.max(...oneTimeMinuteAmounts);
      } else {
        const sum = oneTimeMinuteAmounts.reduce((acc, n) => acc + n, 0);
        one_time_minutes_min += sum;
        one_time_minutes_max += sum;
      }
    }
  }

  return {
    total_providers: catalog.length,
    built_drivers: catalog.filter((e) => e.adapter === "built").length,
    stub_providers: catalog.filter((e) => e.adapter === "stub").length,
    unlimited_providers,
    oss_program_providers,
    recurring_daily_minutes,
    recurring_monthly_minutes,
    one_time_minutes_min,
    one_time_minutes_max,
    manual_only_minutes,
    unverified_renewal_minutes,
    rated_allowances,
    unrated_allowances,
    by_approval_mode,
  };
}

export function freeMinuteSummary(providers: Provider[], state: State, now: Date = new Date()): FreeMinuteSummary {
  const rows: MinuteRow[] = [];
  const by_unit: Record<string, number> = {};
  const unlimited: string[] = [];
  const other: FreeMinuteSummary["other"] = [];
  let total = 0;
  for (const [id, connection] of Object.entries(state.connections)) {
    const p = providers.find((x) => x.id === id);
    if (!p) continue;
    p.allowances.forEach((a, allowance) => {
      if ((a.plan ?? undefined) !== (connection.plan ?? undefined)) return;
      const left = remainingFor(state, id, allowance, a, connection, now);
      if (a.unit === "unlimited") {
        unlimited.push(id);
        rows.push({ provider: id, allowance, unit: a.unit, remaining: "unlimited", expired: left.expired, manual_only: Boolean(a.manual_only), counted: false });
        return;
      }
      const remaining = left.remaining;
      const minute = MINUTE_UNITS.has(a.unit);
      // Count only what the router would route to: an unverified renewal is never used.
      const counted = minute && !left.expired && !a.manual_only && a.type !== "unverified" && Number.isFinite(remaining);
      if (counted) {
        total += remaining;
        by_unit[a.unit] = (by_unit[a.unit] ?? 0) + remaining;
      } else if (!minute && Number.isFinite(remaining)) {
        other.push({ provider: id, unit: a.unit, remaining });
      }
      rows.push({
        provider: id,
        allowance,
        unit: a.unit,
        remaining,
        expired: left.expired,
        manual_only: Boolean(a.manual_only),
        counted,
      });
    });
  }
  const connected = Object.keys(state.connections).sort();
  const not_connected = onboardingCatalog(providers).map((e) => e.id).filter((id) => !state.connections[id]);
  return {
    connected,
    not_connected,
    rows,
    total_metered_minutes: Math.round(total * 100) / 100,
    by_unit,
    unlimited,
    other,
    excluded: EXCLUDED,
    note: "total_metered_minutes sums device, browser, and plain minutes still on the ledger for the connected plan. Credits and dollar allowances are under other and are not added in. The figure is odr's estimate until a provider reconcile says otherwise. Nothing here was measured by a benchmark run.",
  };
}
