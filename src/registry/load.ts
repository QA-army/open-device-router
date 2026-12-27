import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv, type ValidateFunction } from "ajv";
import { parse } from "yaml";
import type { Provider } from "../core/types.js";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "..", "..");
export const DEFAULT_REGISTRY_DIR = join(REPO_ROOT, "registry", "providers");
export const SCHEMA_PATH = join(REPO_ROOT, "schema", "provider.schema.json");

export interface Issue {
  file: string;
  level: "error" | "warning";
  message: string;
}

export interface Registry {
  providers: Provider[];
  issues: Issue[];
}

const DAY_MS = 86_400_000;

/** Whole days between the entry's checked_at date and `now`. */
export function ageInDays(checkedAt: string, now: Date): number {
  return Math.floor((now.getTime() - Date.parse(`${checkedAt}T00:00:00Z`)) / DAY_MS);
}

/** Rules the JSON schema cannot express. Returns issues for one already schema-valid entry. */
export function checkPolicy(p: Provider, file: string, now: Date): Issue[] {
  const issues: Issue[] = [];
  const err = (message: string) => issues.push({ file, level: "error", message });
  const warn = (message: string) => issues.push({ file, level: "warning", message });

  if (file !== `${p.id}.yaml`) err(`file name must be ${p.id}.yaml to match id`);

  const checked = Date.parse(`${p.checked_at}T00:00:00Z`);
  if (Number.isNaN(checked)) err(`checked_at is not a real date: ${p.checked_at}`);
  else if (checked > now.getTime() + DAY_MS) err(`checked_at is in the future: ${p.checked_at}`);

  const provided = new Set(p.surfaces);
  for (const s of p.hands.surfaces ?? []) {
    if (!provided.has(s)) err(`hands.surfaces lists ${s}, which is not in surfaces`);
  }
  if (p.hands.kind === "agent-device" && p.hands.plugin && !p.hands.provider_id) {
    err("hands.plugin needs hands.provider_id");
  }
  if (p.hands.kind !== "unknown" && p.id !== "local" && !p.hands.source && !p.hands.notes) {
    err("hands needs a source or a note explaining the control path");
  }

  if (p.signup.required && !p.signup.evidence.includes("not_researched") && !p.signup.url) {
    err("signup.url is required once signup has been researched");
  }
  if (p.signup.card_required === true && !p.signup.human_steps?.includes("payment_card")) {
    err("card_required is true, so human_steps must include payment_card");
  }
  if (p.signup.phone_required === true && !p.signup.human_steps?.includes("phone_code")) {
    err("phone_required is true, so human_steps must include phone_code");
  }
  if (p.signup.required && !p.signup.evidence.includes("not_researched") && !p.signup.human_steps?.includes("accept_terms")) {
    err("a researched signup must list accept_terms as a human step");
  }

  if ((p.status === "launch" || p.status === "researched") && p.signup.evidence.includes("not_researched")) {
    err(`status ${p.status} requires researched signup evidence`);
  }
  if (p.status === "launch") {
    if (p.hands.kind === "unknown") err("a launch provider needs a verified control path (hands.kind)");
    if (p.policy.benchmark_publication === "restricted") {
      err("a launch provider cannot have benchmark_publication: restricted");
    }
    if (!p.policy.terms_url) err("a launch provider needs policy.terms_url");
    if (p.allowances.length === 0) err("a launch provider needs at least one allowance");
  }
  if (p.policy.benchmark_publication === "restricted" && !p.policy.terms_url) {
    err("benchmark_publication: restricted needs policy.terms_url");
  }

  p.allowances.forEach((a, i) => {
    const at = `allowances[${i}]`;
    if (a.unit === "unlimited" && a.amount !== undefined) err(`${at}: unlimited must not set amount`);
    if (a.unit !== "unlimited" && a.amount === undefined) err(`${at}: amount is required for unit ${a.unit}`);
    for (const s of a.surfaces ?? []) {
      if (!provided.has(s)) err(`${at}: surfaces lists ${s}, which is not in surfaces`);
    }
    for (const s of Object.keys(a.per_minute ?? {})) {
      if (!provided.has(s as never)) err(`${at}: per_minute lists ${s}, which is not in surfaces`);
    }
    if (!p.sources.includes(a.source)) err(`${at}: source must also appear in sources`);
    if ((a.unit === "credit" || a.unit === "usd" || a.unit === "test_run") && !a.per_minute) {
      warn(`${at}: unit ${a.unit} has no per_minute rate, so the router will not use it`);
    }
    if (a.type === "unverified") warn(`${at}: renewal is unverified, so the router will not use it`);
  });
  if (p.paid && !p.sources.includes(p.paid.source)) err("paid.source must also appear in sources");

  const c = p.control;
  if (c) {
    const inputs = new Set(c.inputs);
    if (inputs.has("key") !== Boolean(c.keys?.length)) err("control: inputs includes key exactly when keys is non-empty");
    if ((c.install === "none") !== (c.build_formats.length === 0)) err("control: install none exactly when build_formats is empty");
    if (c.install !== "none" && !inputs.has("install")) err("control: install path set, so inputs must include install");
    if (!inputs.has("screenshot")) err("control: inputs must include screenshot (the session guarantee)");
    if (!p.profiles?.length) err("control needs at least one device profile");
    if (c.lease_backend && c.driver !== "agent-device") err("control.lease_backend is only for the agent-device driver");
    if (p.status === "launch" && c.screenshot !== "whole_session" && p.id !== "local") warn("control.screenshot is not whole_session");
  } else if (p.status === "launch") {
    warn("launch provider has no control block, so odr run cannot allocate it");
  }
  const ids = new Set<string>();
  for (const prof of p.profiles ?? []) {
    if (ids.has(prof.id)) err(`profiles: duplicate id ${prof.id}`);
    ids.add(prof.id);
    if (prof.evidence === "observed" && !prof.observed_at) err(`profiles.${prof.id}: observed needs observed_at`);
    if (prof.evidence === "vendor-documented" && !prof.source) err(`profiles.${prof.id}: vendor-documented needs source`);
  }

  return issues;
}

const MAX_REGISTRY_CACHE_ENTRIES = 16;

type CachedItem =
  | { kind: "issue"; issue: Issue }
  | { kind: "provider"; file: string; provider: Provider; duplicate: boolean };

interface CachedRegistry {
  signature: string;
  providers: readonly Provider[];
  baseIssues: readonly Issue[];
  maxCheckedMs: number;
  items: readonly CachedItem[];
}

let cachedValidator: { key: string; validate: ValidateFunction } | undefined;
const registryCache = new Map<string, CachedRegistry>();

function statStamp(path: string): string {
  const st = statSync(path, { bigint: true });
  return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function getValidator(): { key: string; validate: ValidateFunction } {
  const key = statStamp(SCHEMA_PATH);
  if (cachedValidator && cachedValidator.key === key) return cachedValidator;
  const ajv = new Ajv({ allErrors: true, strict: true });
  const validate = ajv.compile(JSON.parse(readFileSync(SCHEMA_PATH, "utf8")));
  cachedValidator = { key, validate };
  return cachedValidator;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

function directorySignature(dir: string, files: string[], schemaKey: string): string | undefined {
  let sig = schemaKey;
  for (const file of files) {
    if (!file.endsWith(".yaml")) {
      sig += `|${file}`;
      continue;
    }
    try {
      sig += `|${file}:${statStamp(join(dir, file))}`;
    } catch {
      return undefined;
    }
  }
  return sig;
}

function resolveIssues(entry: CachedRegistry, now: Date): readonly Issue[] {
  if (entry.maxCheckedMs <= now.getTime() + DAY_MS) return entry.baseIssues;
  const issues: Issue[] = [];
  for (const item of entry.items) {
    if (item.kind === "issue") {
      issues.push(item.issue);
    } else {
      if (item.duplicate) issues.push({ file: item.file, level: "error", message: `duplicate id ${item.provider.id}` });
      issues.push(...checkPolicy(item.provider, item.file, now));
    }
  }
  return issues;
}

function loadRegistryEntry(dir: string = DEFAULT_REGISTRY_DIR): CachedRegistry {
  const resolvedDir = resolve(dir);
  const { key: schemaKey, validate } = getValidator();
  const files = readdirSync(resolvedDir).sort();
  const signature = directorySignature(resolvedDir, files, schemaKey);
  if (signature !== undefined) {
    const hit = registryCache.get(resolvedDir);
    if (hit && hit.signature === signature) return hit;
  }

  const providers: Provider[] = [];
  const items: CachedItem[] = [];
  const seen = new Set<string>();
  let maxCheckedMs = -Infinity;

  for (const file of files) {
    if (!file.endsWith(".yaml")) {
      if (!file.startsWith(".")) {
        items.push({ kind: "issue", issue: { file, level: "error", message: "provider files must end in .yaml" } });
      }
      continue;
    }
    let data: unknown;
    try {
      data = parse(readFileSync(join(resolvedDir, file), "utf8"));
    } catch (e) {
      items.push({ kind: "issue", issue: { file, level: "error", message: `YAML parse error: ${(e as Error).message}` } });
      continue;
    }
    if (!validate(data)) {
      for (const e of validate.errors ?? []) {
        items.push({ kind: "issue", issue: { file, level: "error", message: `${e.instancePath || "/"} ${e.message ?? "is invalid"}` } });
      }
      continue;
    }
    const p = data as unknown as Provider;
    const duplicate = seen.has(p.id);
    seen.add(p.id);
    const checked = Date.parse(`${p.checked_at}T00:00:00Z`);
    if (!Number.isNaN(checked) && checked > maxCheckedMs) maxCheckedMs = checked;
    items.push({ kind: "provider", file, provider: p, duplicate });
    providers.push(p);
  }

  const baseNow = new Date(Number.isFinite(maxCheckedMs) ? maxCheckedMs : 0);
  const baseIssues: Issue[] = [];
  for (const item of items) {
    if (item.kind === "issue") {
      baseIssues.push(item.issue);
    } else {
      if (item.duplicate) baseIssues.push({ file: item.file, level: "error", message: `duplicate id ${item.provider.id}` });
      baseIssues.push(...checkPolicy(item.provider, item.file, baseNow));
    }
  }

  const entry: CachedRegistry = {
    signature: signature ?? "",
    providers: deepFreeze(providers),
    baseIssues: deepFreeze(baseIssues),
    maxCheckedMs,
    items: deepFreeze(items),
  };

  if (signature !== undefined) {
    if (registryCache.size >= MAX_REGISTRY_CACHE_ENTRIES && !registryCache.has(resolvedDir)) {
      const oldest = registryCache.keys().next().value;
      if (oldest !== undefined) registryCache.delete(oldest);
    }
    registryCache.set(resolvedDir, entry);
  }
  return entry;
}

export function loadRegistry(dir: string = DEFAULT_REGISTRY_DIR, now: Date = new Date()): Registry {
  const entry = loadRegistryEntry(dir);
  const issues = resolveIssues(entry, now);
  return {
    providers: structuredClone(entry.providers) as Provider[],
    issues: structuredClone(issues) as Issue[],
  };
}

/** @internal Read-only frozen view of the cached registry for callers that never mutate providers. */
export function loadRegistryReadonly(
  dir: string = DEFAULT_REGISTRY_DIR,
  now: Date = new Date(),
): { providers: readonly Provider[]; issues: readonly Issue[] } {
  const entry = loadRegistryEntry(dir);
  return { providers: entry.providers, issues: resolveIssues(entry, now) };
}

export function findProvider(providers: Provider[], id: string): Provider | undefined {
  return providers.find((p) => p.id === id);
}
