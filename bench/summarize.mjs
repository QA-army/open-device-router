#!/usr/bin/env node
// Builds bench/RESULTS.md from bench/results/**.json. `--check` fails if the page does not match the data,
// so numbers in RESULTS.md can only come from result files.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import { parse as parseYaml } from "yaml";

const here = dirname(fileURLToPath(import.meta.url));
const resultsDir = join(here, "results");
const badgesDir = join(here, "badges");
const outFile = join(here, "RESULTS.md");
const leaderboardFile = join(here, "leaderboard.json");
const badgesIndexFile = join(badgesDir, "badges.json");
const MIN_FOR_P95 = 20;

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return walk(full);
      return name.endsWith(".json") ? [full] : [];
    });
}

/** Nearest-rank percentile of an ascending list. */
function percentile(sorted, p) {
  if (sorted.length === 0) return undefined;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}
function median(values) {
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 0) return undefined;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}
const secs = (ms) => (ms === undefined ? "n/a" : `${(ms / 1000).toFixed(1)} s`);
const pct = (n, d) => (d === 0 ? "n/a" : `${((n / d) * 100).toFixed(1)}%`);

const ajv = new Ajv({ allErrors: true, strict: true });
const validate = ajv.compile(JSON.parse(readFileSync(join(here, "schema", "result.schema.json"), "utf8")));
const validateSession = new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(readFileSync(join(here, "schema", "session.schema.json"), "utf8")));
const validateSimbench = new Ajv({ allErrors: true, strict: true }).compile(JSON.parse(readFileSync(join(here, "schema", "simbench.schema.json"), "utf8")));
const sessions = [];
const simbench = [];

/** Same summary as src/bench/simbench.ts summarise(); a file whose summary differs was edited by hand. */
function simbenchSummary(samples) {
  const cold = samples.filter((x) => x.kind === "cold"), warm = samples.filter((x) => x.kind === "warm");
  const okC = cold.filter((x) => x.ok), okW = warm.filter((x) => x.ok);
  const taps = samples.map((x) => x.tap_to_change_ms).filter((v) => typeof v === "number");
  const m = (v) => median(v) ?? null;
  return {
    cold: { n: cold.length, ok: okC.length, median_run_to_first_frame_ms: m(okC.map((x) => x.run_to_first_frame_ms)), median_boot_ms: m(okC.map((x) => x.boot_ms)) },
    warm: { n: warm.length, ok: okW.length, median_run_to_first_frame_ms: m(okW.map((x) => x.run_to_first_frame_ms)) },
    tap: { n: taps.length, median_ms: m(taps) },
  };
}

const results = [];
const problems = [];
for (const file of walk(resultsDir)) {
  const rel = relative(here, file);
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    problems.push(`${rel}: not valid JSON (${e.message})`);
    continue;
  }
  if (data.schema === "simbench/v1") {
    if (!validateSimbench(data)) {
      for (const e of validateSimbench.errors) problems.push(`${rel}: ${e.instancePath || "/"} ${e.message}`);
      continue;
    }
    if (JSON.stringify(simbenchSummary(data.samples)) !== JSON.stringify(data.summary)) problems.push(`${rel}: summary does not match the samples`);
    if (data.tier === "ci-verified") {
      if (!rel.startsWith(join("results", "simbench", "ci"))) problems.push(`${rel}: ci-verified SimBench results live under results/simbench/ci/`);
      if (!/^https:\/\/github\.com\/QA-army\/open-device-router\/actions\/runs\/\d+$/.test(data.harness.run_url ?? "")) problems.push(`${rel}: ci-verified needs a run URL in QA-army/open-device-router`);
    } else if (data.tier === "self-reported") {
      if (!rel.startsWith(join("results", "simbench", "self-reported"))) problems.push(`${rel}: self-reported SimBench results live under results/simbench/self-reported/`);
      if (!data.submission?.issue) problems.push(`${rel}: self-reported results are added from a GitHub issue (submission.issue)`);
    } else problems.push(`${rel}: tier ${data.tier} is not published yet`);
    if (!data.samples.some((x) => x.ok)) problems.push(`${rel}: no sample reached the fixture's first frame`);
    simbench.push({ rel, ...data });
    continue;
  }
  if (data.schema === "odr.bench.session/v1") {
    if (!validateSession(data)) {
      for (const e of validateSession.errors) problems.push(`${rel}: ${e.instancePath || "/"} ${e.message}`);
      continue;
    }
    if (!rel.startsWith(join("results", data.provider, "session", data.platform))) problems.push(`${rel}: must live under results/${data.provider}/session/${data.platform}/`);
    if (data.harness.commit === "uncommitted" || !data.harness.run_url) problems.push(`${rel}: only results from a public CI run with a commit and run URL are published`);
    if (!data.samples.some((x) => x.device)) {
      problems.push(`${rel}: no sample reached a device. Treated as a harness or environment fault; investigate before publishing`);
    }
    sessions.push({ rel, ...data });
    continue;
  }
  if (!validate(data)) {
    for (const e of validate.errors) problems.push(`${rel}: ${e.instancePath || "/"} ${e.message}`);
    continue;
  }
  if (!rel.startsWith(join("results", data.provider, data.target))) {
    problems.push(`${rel}: must live under results/${data.provider}/${data.target}/`);
  }
  if (data.harness.commit === "uncommitted" || !data.harness.run_url) {
    problems.push(`${rel}: only results from a public CI run with a commit and run URL are published`);
  }
  if (!data.samples.some((x) => x.ok)) {
    // A run where nothing started cannot be told apart from a broken harness, so it is never published automatically.
    problems.push(`${rel}: no sample started. Treated as a harness or environment fault; investigate before publishing`);
  }
  results.push({ rel, ...data });
}
if (problems.length > 0) {
  for (const p of problems) console.error(p);
  if (!process.argv.includes("--drop-rejected")) process.exit(1);
  // CI publish only: remove rejected files so one broken target does not block the others.
  const bad = new Set(problems.map((p) => p.split(":")[0]));
  for (const rel of bad) {
    rmSync(join(here, rel), { force: true });
    console.error(`dropped ${rel}; it stays in the workflow artifacts`);
  }
  for (const list of [results, sessions, simbench]) {
    for (let i = list.length - 1; i >= 0; i -= 1) if (bad.has(list[i].rel)) list.splice(i, 1);
  }
}

const lines = [];
lines.push("# Benchmark results");
lines.push("");
lines.push("<!-- Generated by `npm run bench:summarize` from bench/results/. Do not edit by hand. -->");
lines.push("");
lines.push("Method, definitions and limits: [METHODOLOGY.md](METHODOLOGY.md). Raw data: [results/](results/).");
lines.push("");

if (sessions.length > 0) {
  lines.push("## Sessions: Run to first frame");
  lines.push("");
  lines.push(
    "Full lifecycle through the SDK: reserve, allocate, install the fixture build, launch, first usable screenshot, hold with a screenshot every 5 s, one tap, release, verify closure. \"Run to first frame\" starts when `allocate()` is called. All runs pooled; medians only.",
  );
  lines.push("");
  lines.push("| Provider | Platform | Device | Runs | Samples | OK + closed | Run to first frame | Allocate | Install | Launch | First frame | Teardown | Dropped | Screenshot misses | Tap changed frame | Last run |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const groups = new Map();
  for (const r of sessions) {
    const dev = r.samples.find((s) => s.device?.os_version)?.device ?? r.samples.find((s) => s.device)?.device;
    const key = [r.provider, r.platform, dev ? `${dev.model ?? "?"}, ${dev.os_version ?? "?"}` : "n/a", r.environment.runner_label].join("|");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const zeroRowNotes = [];
  for (const key of [...groups.keys()].sort()) {
    const runs = groups.get(key);
    const [provider, platform, device] = key.split("|");
    const all = runs.flatMap((r) => r.samples);
    const good = all.filter((s) => s.outcome === "ok" && s.closure === "verified");
    const med = (k) => secs(median(good.map((s) => s.timings_ms[k]).filter((v) => v !== undefined)));
    const dropped = all.filter((s) => s.health?.dropped).length;
    const misses = all.reduce((n, s) => n + s.hold.screenshots_failed, 0);
    const shots = all.reduce((n, s) => n + s.hold.screenshots_ok + s.hold.screenshots_failed, 0);
    const tapped = good.filter((s) => (s.tap_frame_change ?? 0) > 0.01).length;
    const last = runs.map((r) => r.started_at).sort().at(-1).slice(0, 10);
    lines.push(
      `| ${provider} | ${platform} | ${device} | ${runs.length} | ${all.length} | ${good.length} (${pct(good.length, all.length)}) | ${med("run_to_first_frame")} | ${med("allocate")} | ${med("install")} | ${med("launch")} | ${med("first_frame")} | ${med("teardown")} | ${dropped} | ${misses} of ${shots} | ${tapped} of ${good.length} | ${last} |`,
    );
    if (good.length === 0 && all.length > 0) {
      const counts = new Map();
      for (const s of all) {
        const label = s.error?.code ? `\`${s.error.code}\`${s.error.message ? `: ${s.error.message.replace(/\|/g, "/")}` : ""}` : `outcome \`${s.outcome}\`, closure \`${s.closure}\``;
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
      const summary = [...counts.entries()].map(([msg, n]) => `${n}/${all.length} ${msg}`).join("; ");
      const refs = runs.map((r) => `[run](${r.harness.run_url})`).join(", ");
      zeroRowNotes.push(`- Note (${provider} / ${platform} / ${device}): ${summary} (${refs}).`);
    }
  }
  lines.push("");
  if (zeroRowNotes.length > 0) {
    lines.push(...zeroRowNotes);
    lines.push("");
  }
  lines.push("| Started (UTC) | Provider | Platform | Samples | OK + closed | Run to first frame (min / median / max) | Commit | Run | Raw |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of [...sessions].sort((a, b) => b.started_at.localeCompare(a.started_at))) {
    const good = r.samples.filter((s) => s.outcome === "ok" && s.closure === "verified");
    const t = good.map((s) => s.timings_ms.run_to_first_frame).filter((v) => v !== undefined).sort((a, b) => a - b);
    lines.push(
      `| ${r.started_at.slice(0, 16).replace("T", " ")} | ${r.provider} | ${r.platform} | ${r.samples.length} | ${good.length} | ${secs(t[0])} / ${secs(median(t))} / ${secs(t.at(-1))} | \`${r.harness.commit.slice(0, 7)}\` | [run](${r.harness.run_url}) | [json](${r.rel.split("\\").join("/")}) |`,
    );
  }
  lines.push("");
}

const ci = simbench.filter((r) => r.tier === "ci-verified");
const self = simbench.filter((r) => r.tier === "self-reported");
const raw = (r) => `[json](${r.rel.split("\\").join("/")})`;
const targetOf = (r) => (r.platform === "ios" ? `${r.target.device_type}, iOS ${r.target.runtime_version}` : `${r.target.system_image ?? r.target.avd}`);
if (ci.length > 0) {
  lines.push("## SimBench: GitHub-hosted runners (CI-verified)");
  lines.push("");
  lines.push(
    "`odr bench` on GitHub-hosted runners, one fresh device per cold sample. Run to first frame starts before the simulator is created (iOS) or the emulator process is started (Android) and ends at the first screenshot showing the fixture app. Warm = install and launch on an already booted device. Cost is an estimate from the published per-minute rate; public repositories run standard runners at no charge.",
  );
  lines.push("");
  lines.push("| Runner | Platform | Target | Runs | Cold OK | Cold run to first frame | Boot | Warm run to first frame | Tap to change | Parallel (max N) | Est. cost per cold session | Last run |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const groups = new Map();
  for (const r of ci) {
    const key = [r.environment.runner_label, r.platform, targetOf(r)].join("|");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  for (const key of [...groups.keys()].sort()) {
    const runs = groups.get(key);
    const [runner, platform, target] = key.split("|");
    const all = runs.flatMap((r) => r.samples);
    const pooled = simbenchSummary(all);
    const par = runs.map((r) => r.parallel?.max_ok_n).filter((v) => typeof v === "number");
    const cost = runs.map((r) => r.cost?.estimated_usd_per_cold_session).filter((v) => typeof v === "number");
    lines.push(
      `| ${runner} | ${platform} | ${target} | ${runs.length} | ${pooled.cold.ok} of ${pooled.cold.n} | ${secs(pooled.cold.median_run_to_first_frame_ms ?? undefined)} | ${secs(pooled.cold.median_boot_ms ?? undefined)} | ${secs(pooled.warm.median_run_to_first_frame_ms ?? undefined)} | ${pooled.tap.n ? secs(pooled.tap.median_ms) : "not measured"} | ${par.length ? `N=${Math.min(...par)}` : "-"} | ${cost.length ? `$${median(cost.map((c) => Math.round(c * 10000))) / 10000}` : "-"} | ${runs.map((r) => r.started_at).sort().at(-1).slice(0, 10)} |`,
    );
  }
  lines.push("");
  lines.push("Parallel shows the lowest max N across runs. Rule: " + (ci.find((r) => r.parallel)?.parallel.rule ?? "see METHODOLOGY.md") );
  lines.push("");
}
if (self.length > 0) {
  lines.push("## SimBench: self-reported");
  lines.push("");
  lines.push(
    "Submitted by people running `npx @qa-army/opendevicerouter bench` on their own machines. Each file passed the schema and a consistency check (the summary is recomputed from the raw samples). Nobody reproduced them, so they are not compared with the CI-verified table.",
  );
  lines.push("");
  lines.push("| Submitted | Platform | Target | Chip | RAM | Xcode | Power | Cold OK | Cold run to first frame | Warm | Parallel (max N) | Issue | Raw |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of [...self].sort((a, b) => b.started_at.localeCompare(a.started_at))) {
    const e = r.environment;
    lines.push(
      `| ${r.started_at.slice(0, 10)} | ${r.platform} | ${targetOf(r)} | ${e.chip} | ${Math.round(e.memory_gb)} GB | ${e.xcode ? e.xcode.replace(/ Build version.*/, "") : "-"} | ${e.power} | ${r.summary.cold.ok} of ${r.summary.cold.n} | ${secs(r.summary.cold.median_run_to_first_frame_ms ?? undefined)} | ${secs(r.summary.warm.median_run_to_first_frame_ms ?? undefined)} | ${r.parallel?.max_ok_n ? `N=${r.parallel.max_ok_n}` : "-"} | [issue](${r.submission.issue}) | ${raw(r)} |`,
    );
  }
  lines.push("");
}

if (results.length === 0) {
  lines.push("No results yet. Nothing has been measured, so there are no numbers to show.");
  lines.push("");
} else {
  const groups = new Map();
  for (const r of results) {
    const key = [r.provider, r.target, r.environment.runner_label, r.device.name, r.device.os_version].join("|");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  lines.push("## Cold boot (device only)");
  lines.push("");
  lines.push(
    `All runs to date, pooled. p95 is shown only from ${MIN_FOR_P95} successful samples up. "Failed boots" counts samples where the device did not finish booting or could not return a screenshot.`,
  );
  lines.push("");
  lines.push("| Provider | Target | Runner | Device | Runs | Samples | Failed boots | Boot median | Boot p95 | First frame median | Teardown median | Last run |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const key of [...groups.keys()].sort()) {
    const runs = groups.get(key);
    const first = runs[0];
    const all = runs.flatMap((r) => r.samples);
    const ok = all.filter((s) => s.ok);
    const boots = ok.map((s) => s.boot_ms).sort((a, b) => a - b);
    const last = runs.map((r) => r.started_at).sort().at(-1).slice(0, 10);
    lines.push(
      `| ${first.provider} | ${first.target} | ${first.environment.runner_label} | ${first.device.name}, ${first.device.os_version} | ${runs.length} | ${all.length} | ${all.length - ok.length} (${pct(all.length - ok.length, all.length)}) | ${secs(median(boots))} | ${boots.length >= MIN_FOR_P95 ? secs(percentile(boots, 95)) : `n < ${MIN_FOR_P95}`} | ${secs(median(ok.map((s) => s.first_frame_ms)))} | ${secs(median(all.filter((s) => s.teardown_ms !== undefined).map((s) => s.teardown_ms)))} | ${last} |`,
    );
  }
  lines.push("");
  lines.push("## Runs");
  lines.push("");
  lines.push("| Started (UTC) | Provider | Target | Image | Samples | Failed | Boot min | Boot median | Boot max | Setup | Commit | Run | Raw |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const byTime = [...results].sort((a, b) => b.started_at.localeCompare(a.started_at) || a.rel.localeCompare(b.rel));
  for (const r of byTime) {
    const ok = r.samples.filter((s) => s.ok);
    const boots = ok.map((s) => s.boot_ms).sort((a, b) => a - b);
    const image = [r.environment.image_os, r.environment.image_version].filter(Boolean).join(" ") || "n/a";
    lines.push(
      `| ${r.started_at.slice(0, 16).replace("T", " ")} | ${r.provider} | ${r.target} | ${image} | ${r.samples.length} | ${r.samples.length - ok.length} | ${secs(boots[0])} | ${secs(median(boots))} | ${secs(boots.at(-1))} | ${secs(r.setup_ms)} | \`${r.harness.commit.slice(0, 7)}\` | [run](${r.harness.run_url}) | [json](${r.rel.split("\\").join("/")}) |`,
    );
  }
  lines.push("");
}

const md = lines.join("\n");

// bench/leaderboard.json: the same results as RESULTS.md, as data for opendevicerouter.com/bench.
// Rows are gated by each provider's registry policy. A provider's rows are listed only when its terms
// allow publication (allowed_with_replication) or no third party is involved (not_applicable).
// no_clause_found means we notify the vendor before listing; restricted means never listed;
// unknown means the terms have not been read for this, so nothing is listed.
// Exception: github-actions rows were already published in RESULTS.md before this gate existed; they
// stay listed and are marked terms_checked: false until GitHub's terms are read for a benchmark clause.
const PUBLISHED_BEFORE_GATE = new Set(["github-actions"]);
const GATE = {
  allowed_with_replication: "listed",
  not_applicable: "listed",
  no_clause_found: "notify_vendor_first",
  restricted: "excluded",
  unknown: "terms_unchecked",
};
const providers = readdirSync(join(here, "..", "registry", "providers"))
  .filter((f) => f.endsWith(".yaml"))
  .sort()
  .map((f) => parseYaml(readFileSync(join(here, "..", "registry", "providers", f), "utf8")))
  .map((p) => {
    const terms = p.policy?.benchmark_publication ?? "unknown";
    let status = GATE[terms] ?? "terms_unchecked";
    if (status === "terms_unchecked" && PUBLISHED_BEFORE_GATE.has(p.id)) status = "listed";
    return { id: p.id, name: p.name, benchmark_publication: terms, status, terms_checked: terms !== "unknown", terms_url: p.policy?.terms_url ?? null };
  });
const providerById = new Map(providers.map((p) => [p.id, p]));
const rows = [];
const withheld = new Map();
const nn = (v) => (v === undefined ? null : v);
function addRow(provider, row) {
  const p = providerById.get(provider);
  if (!p || p.status !== "listed") {
    withheld.set(provider, (withheld.get(provider) ?? 0) + 1);
    return;
  }
  rows.push({ provider, provider_name: p.name, terms_checked: p.terms_checked, ...row });
}
{
  // SimBench, CI-verified: pooled per runner + target.
  const g = new Map();
  for (const r of ci) {
    const k = [r.environment.runner_label, r.platform, targetOf(r)].join("|");
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(r);
  }
  for (const k of [...g.keys()].sort()) {
    const runs = g.get(k);
    const [runner, platform, target] = k.split("|");
    const s = simbenchSummary(runs.flatMap((r) => r.samples));
    addRow("github-actions", {
      benchmark: "simbench",
      tier: "ci-verified",
      platform,
      where: runner,
      target,
      runs: runs.length,
      cold: { n: s.cold.n, ok: s.cold.ok, median_run_to_first_frame_ms: s.cold.median_run_to_first_frame_ms, median_boot_ms: s.cold.median_boot_ms },
      warm: { n: s.warm.n, ok: s.warm.ok, median_run_to_first_frame_ms: s.warm.median_run_to_first_frame_ms },
      tap: { n: s.tap.n, median_ms: s.tap.median_ms },
      parallel_max_n: (() => { const v = runs.map((r) => r.parallel?.max_ok_n).filter((x) => typeof x === "number"); return v.length ? Math.min(...v) : null; })(),
      last_run: runs.map((r) => r.started_at).sort().at(-1),
      run_urls: [...new Set(runs.map((r) => r.harness.run_url))].sort(),
      raw: runs.map((r) => `bench/${r.rel.split("\\").join("/")}`),
    });
  }
  // SimBench, self-reported: one row per file, never pooled or ranked against CI.
  for (const r of [...self].sort((a, b) => a.started_at.localeCompare(b.started_at))) {
    const e = r.environment;
    addRow("local", {
      benchmark: "simbench",
      tier: "self-reported",
      platform: r.platform,
      where: `${e.chip}, ${Math.round(e.memory_gb)} GB${e.xcode ? `, ${e.xcode.replace(/ Build version.*/, "")}` : ""}`,
      target: targetOf(r),
      runs: 1,
      cold: { n: r.summary.cold.n, ok: r.summary.cold.ok, median_run_to_first_frame_ms: r.summary.cold.median_run_to_first_frame_ms, median_boot_ms: r.summary.cold.median_boot_ms },
      warm: { n: r.summary.warm.n, ok: r.summary.warm.ok, median_run_to_first_frame_ms: r.summary.warm.median_run_to_first_frame_ms },
      tap: { n: r.summary.tap.n, median_ms: r.summary.tap.median_ms },
      parallel_max_n: r.parallel?.max_ok_n ?? null,
      last_run: r.started_at,
      run_urls: [],
      issue: r.submission.issue,
      raw: [`bench/${r.rel.split("\\").join("/")}`],
    });
  }
  // Sessions through the SDK (allocate to first frame, verified closure), pooled per provider + platform.
  // Same device key as the RESULTS.md sessions table, so each row describes one device.
  const gs = new Map();
  for (const r of sessions) {
    const d = r.samples.find((s) => s.device?.os_version)?.device ?? r.samples.find((s) => s.device)?.device;
    const k = [r.provider, r.platform, d ? `${d.model ?? "?"}, ${d.os_version ?? "?"}` : "n/a", r.environment.runner_label].join("|");
    if (!gs.has(k)) gs.set(k, { runs: [], dev: d });
    gs.get(k).runs.push(r);
  }
  for (const k of [...gs.keys()].sort()) {
    const { runs, dev } = gs.get(k);
    const [provider, platform, , runner] = k.split("|");
    const all = runs.flatMap((r) => r.samples);
    const good = all.filter((x) => x.outcome === "ok" && x.closure === "verified");
    addRow(provider, {
      benchmark: "session",
      tier: "ci-verified",
      platform,
      where: runner,
      target: dev ? `${dev.model ?? "?"}, ${platform === "ios" ? "iOS" : "Android"} ${dev.os_version ?? "?"}` : platform,
      runs: runs.length,
      cold: { n: all.length, ok: good.length, median_run_to_first_frame_ms: nn(median(good.map((x) => x.timings_ms.run_to_first_frame).filter((v) => v !== undefined))), median_boot_ms: null },
      warm: null,
      tap: null,
      parallel_max_n: null,
      last_run: runs.map((r) => r.started_at).sort().at(-1),
      run_urls: [...new Set(runs.map((r) => r.harness.run_url))].sort(),
      raw: runs.map((r) => `bench/${r.rel.split("\\").join("/")}`),
    });
  }
}
{
  // Cold boot only (device, no app), pooled per provider + target + runner + device.
  const gb = new Map();
  for (const r of results) {
    const k = [r.provider, r.target, r.environment.runner_label, `${r.device.name}, ${r.device.os_version}`].join("|");
    if (!gb.has(k)) gb.set(k, []);
    gb.get(k).push(r);
  }
  for (const k of [...gb.keys()].sort()) {
    const runs = gb.get(k);
    const [provider, target, runner, device] = k.split("|");
    const all = runs.flatMap((r) => r.samples);
    const ok = all.filter((x) => x.ok);
    addRow(provider, {
      benchmark: "cold_boot",
      tier: "ci-verified",
      platform: target.startsWith("ios") ? "ios" : target.startsWith("android") ? "android" : "web",
      where: runner,
      target: device,
      runs: runs.length,
      cold: { n: all.length, ok: ok.length, median_run_to_first_frame_ms: null, median_boot_ms: nn(median(ok.map((x) => x.boot_ms))) },
      warm: null,
      tap: null,
      parallel_max_n: null,
      last_run: runs.map((r) => r.started_at).sort().at(-1),
      run_urls: [...new Set(runs.map((r) => r.harness.run_url))].sort(),
      raw: runs.map((r) => `bench/${r.rel.split("\\").join("/")}`),
    });
  }
}
const leaderboard = {
  schema: "odr.leaderboard/v1",
  generated_by: "bench/summarize.mjs from bench/results/",
  method: "https://github.com/QA-army/open-device-router/blob/main/bench/METHODOLOGY.md",
  data_through: [...sessions, ...simbench, ...results].map((r) => r.started_at).sort().at(-1) ?? null,
  notes: [
    "Medians of small samples. Rows are not a ranking of providers; tiers are not compared with each other.",
    "ci-verified rows come from public GitHub Actions runs in QA-army/open-device-router; self-reported rows passed schema and consistency checks but nobody reproduced them.",
  ],
  rows,
  providers: providers.map((p) => ({ ...p, rows_withheld: withheld.get(p.id) ?? 0 })),
};
const leaderboardJson = `${JSON.stringify(leaderboard, null, 2)}\n`;

// README "Measured" block: generated from the same data, so the README never carries a typed number.
const readmeFile = join(here, "..", "README.md");
const block = ["<!-- MEASURED:START -->", "<!-- Generated by `npm run bench:summarize`. Do not edit. -->"];
if (sessions.length > 0) {
  block.push(
    "",
    "### Sessions: Run to first frame (public CI)",
    "",
    "Full lifecycle through the SDK ([results](bench/RESULTS.md), [method](bench/METHODOLOGY.md), [leaderboard JSON](bench/leaderboard.json)): `allocate()`, install fixture build, launch, first usable screenshot, hold with a screenshot every 5 s, one tap, release, and verified closure. Some Android samples so far started from the emulator's quick-boot snapshot; the method page lists them.",
    "",
  );
  block.push("| Where | Device | Sessions (OK + closed) | Run to first frame (median) | Allocate / Install / Launch / First frame | Screenshot misses while held | Tap verified | Last run |");
  block.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  const byTarget = new Map();
  for (const r of sessions) {
    const k = `${r.provider}|${r.platform}`;
    if (!byTarget.has(k)) byTarget.set(k, []);
    byTarget.get(k).push(r);
  }
  for (const k of [...byTarget.keys()].sort()) {
    const runs = byTarget.get(k);
    const all = runs.flatMap((r) => r.samples);
    const good = all.filter((x) => x.outcome === "ok" && x.closure === "verified");
    const med = (field) => secs(median(good.map((x) => x.timings_ms[field]).filter((v) => v !== undefined)));
    const dev = all.find((x) => x.device?.os_version)?.device;
    const misses = all.reduce((n, x) => n + x.hold.screenshots_failed, 0);
    const shots = all.reduce((n, x) => n + x.hold.screenshots_ok + x.hold.screenshots_failed, 0);
    const tapped = good.filter((x) => (x.tap_frame_change ?? 0) > 0.01).length;
    const where = { "github-actions": "GitHub-hosted runner" }[runs[0].provider] ?? runs[0].provider;
    block.push(
      `| ${where} (\`${runs[0].environment.runner_label}\`) | ${dev ? `${dev.model}, ${runs[0].platform === "ios" ? "iOS" : "Android"} ${dev.os_version}` : runs[0].platform} | ${good.length} of ${all.length} across ${runs.length} runs | **${med("run_to_first_frame")}** | ${med("allocate")} / ${med("install")} / ${med("launch")} / ${med("first_frame")} | ${misses} of ${shots} | ${tapped} of ${good.length} | ${runs.map((r) => r.started_at).sort().at(-1).slice(0, 10)} |`,
    );
  }
} else {
  block.push("", "No session results published yet.");
}
if (results.length > 0) {
  const coldGroups = new Map();
  for (const r of results) {
    const k = [r.provider, r.target, r.environment.runner_label, r.device.name, r.device.os_version].join("|");
    if (!coldGroups.has(k)) coldGroups.set(k, []);
    coldGroups.get(k).push(r);
  }
  block.push(
    "",
    "### Cold boot: device only (public CI)",
    "",
    `Fresh device boot without an app install, pooled across all public CI runs to date (p95 reported once n >= ${MIN_FOR_P95}).`,
    "",
    "| Where | Target | Device | Runs | Samples | Failed boots | Boot median | Boot p95 | First frame median | Teardown median | Last run |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const k of [...coldGroups.keys()].sort()) {
    const runs = coldGroups.get(k);
    const first = runs[0];
    const all = runs.flatMap((r) => r.samples);
    const ok = all.filter((s) => s.ok);
    const boots = ok.map((s) => s.boot_ms).sort((a, b) => a - b);
    const where = { "github-actions": "GitHub-hosted runner" }[first.provider] ?? first.provider;
    block.push(
      `| ${where} (\`${first.environment.runner_label}\`) | \`${first.target}\` | ${first.device.name}, ${first.device.os_version} | ${runs.length} | ${all.length} | ${all.length - ok.length} (${pct(all.length - ok.length, all.length)}) | **${secs(median(boots))}** | ${boots.length >= MIN_FOR_P95 ? secs(percentile(boots, 95)) : `n < ${MIN_FOR_P95}`} | ${secs(median(ok.map((s) => s.first_frame_ms)))} | ${secs(median(all.filter((s) => s.teardown_ms !== undefined).map((s) => s.teardown_ms)))} | ${runs.map((r) => r.started_at).sort().at(-1).slice(0, 10)} |`,
    );
  }
}
if (ci.length > 0) {
  const ciGroups = new Map();
  for (const r of ci) {
    const k = [r.environment.runner_label, r.platform, targetOf(r)].join("|");
    if (!ciGroups.has(k)) ciGroups.set(k, []);
    ciGroups.get(k).push(r);
  }
  block.push(
    "",
    "### SimBench: CI-verified",
    "",
    "| Runner | Platform | Target | Runs | Cold OK | Cold run to first frame | Warm run to first frame | Parallel (max N) | Last run |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const k of [...ciGroups.keys()].sort()) {
    const runs = ciGroups.get(k);
    const [runner, platform, target] = k.split("|");
    const pooled = simbenchSummary(runs.flatMap((r) => r.samples));
    const par = runs.map((r) => r.parallel?.max_ok_n).filter((v) => typeof v === "number");
    block.push(
      `| \`${runner}\` | ${platform} | ${target} | ${runs.length} | ${pooled.cold.ok} of ${pooled.cold.n} | **${secs(pooled.cold.median_run_to_first_frame_ms ?? undefined)}** | ${secs(pooled.warm.median_run_to_first_frame_ms ?? undefined)} | ${par.length ? `N=${Math.min(...par)}` : "-"} | ${runs.map((r) => r.started_at).sort().at(-1).slice(0, 10)} |`,
    );
  }
}
block.push(
  "",
  "Small samples; read the limits in [bench/METHODOLOGY.md](bench/METHODOLOGY.md). Cloud providers stay out of published benchmark tables until their terms allow publication (see `bench/leaderboard.json` policy gates). Run `npx @qa-army/opendevicerouter bench` to measure your own Mac or Linux host.",
  "<!-- MEASURED:END -->",
);
// Sharp square-corner (`border-radius: 0`) SVG badges derived directly from committed bench/results/ and leaderboard rows.
function escXml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function textPx(text) {
  let w = 0;
  for (const ch of String(text)) {
    if ("ilI.,:;!| ".includes(ch)) w += 4;
    else if ("fjrt()[]{}/-".includes(ch)) w += 4.8;
    else if ("mwMW@%".includes(ch)) w += 9.2;
    else if (/[A-Z0-9]/.test(ch)) w += 7.2;
    else w += 6.4;
  }
  return Math.ceil(w);
}
function renderBadgeSvg(label, value, color) {
  const lw = textPx(label) + 14;
  const vw = textPx(value) + 14;
  const w = lw + vw;
  const lx = Math.round(lw * 5);
  const vx = Math.round((lw + vw / 2) * 10);
  const aria = escXml(`${label}: ${value}`);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${aria}">`,
    `  <title>${aria}</title>`,
    `  <rect x="0" y="0" width="${lw}" height="20" rx="0" fill="#0c0c0f"/>`,
    `  <rect x="${lw}" y="0" width="${vw}" height="20" rx="0" fill="${color}"/>`,
    `  <rect x="0.5" y="0.5" width="${w - 1}" height="19" rx="0" fill="none" stroke="#25252b"/>`,
    `  <g fill="#f2efe9" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="110">`,
    `    <text x="${lx}" y="140" transform="scale(.1)" fill="#f2efe9">${escXml(label)}</text>`,
    `    <text x="${vx}" y="140" transform="scale(.1)" fill="#ffffff" font-weight="700">${escXml(value)}</text>`,
    `  </g>`,
    `</svg>`,
    "",
  ].join("\n");
}
const fmtDuration = (ms) => (ms === undefined || ms === null ? "n/a" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

const badges = [];
const ciSessions = sessions.filter((r) => r.provider === "github-actions");
const ciSessionSamples = ciSessions.flatMap((r) => r.samples);
const ciGoodSessions = ciSessionSamples.filter((x) => x.outcome === "ok" && x.closure === "verified");
const ciColdResults = results.filter((r) => r.provider === "github-actions");

const addSessionTimingBadge = (id, label, platform) => {
  const platRuns = ciSessions.filter((r) => r.platform === platform);
  const all = platRuns.flatMap((r) => r.samples);
  const good = all.filter((x) => x.outcome === "ok" && x.closure === "verified");
  const med = median(good.map((x) => x.timings_ms.run_to_first_frame).filter((v) => v !== undefined));
  if (med === undefined) return;
  badges.push({
    id,
    label,
    value: fmtDuration(med),
    color: "#1e40af",
    file: `${id}.svg`,
    href: "bench/RESULTS.md#sessions-run-to-first-frame",
    runs: platRuns.length,
    samples: good.length,
    last_run: platRuns.map((r) => r.started_at).sort().at(-1),
  });
};
const addColdBootBadge = (id, label, target, metricField = "boot_ms") => {
  const targetRuns = ciColdResults.filter((r) => r.target === target);
  const all = targetRuns.flatMap((r) => r.samples);
  const ok = all.filter((s) => s.ok && typeof s[metricField] === "number");
  const med = median(ok.map((s) => s[metricField]));
  if (med === undefined) return;
  badges.push({
    id,
    label,
    value: fmtDuration(med),
    color: "#1e40af",
    file: `${id}.svg`,
    href: "bench/RESULTS.md#cold-boot-device-only",
    runs: targetRuns.length,
    samples: ok.length,
    last_run: targetRuns.map((r) => r.started_at).sort().at(-1),
  });
};

addSessionTimingBadge("android-first-frame", "Android First Frame", "android");
addSessionTimingBadge("ios-first-frame", "iOS First Frame", "ios");
addColdBootBadge("android-cold-boot", "Android Cold Boot", "android-emulator", "boot_ms");
addColdBootBadge("ios-cold-boot", "iOS Cold Boot", "ios-simulator", "boot_ms");
addColdBootBadge("chromium-first-frame", "Chromium First Frame", "desktop-browser", "first_frame_ms");

if (ciSessionSamples.length > 0) {
  const misses = ciSessionSamples.reduce((n, x) => n + x.hold.screenshots_failed, 0);
  const shots = ciSessionSamples.reduce((n, x) => n + x.hold.screenshots_ok + x.hold.screenshots_failed, 0);
  const tapped = ciGoodSessions.filter((x) => (x.tap_frame_change ?? 0) > 0.01).length;
  const dropped = ciSessionSamples.filter((x) => x.health?.dropped).length;
  const lastSessionRun = ciSessions.map((r) => r.started_at).sort().at(-1);
  if (shots > 0) {
    badges.push({
      id: "screenshot-misses",
      label: "Screenshot Misses",
      value: `${misses} / ${shots}`,
      color: misses === 0 ? "#15803d" : "#b45309",
      file: "screenshot-misses.svg",
      href: "bench/RESULTS.md#sessions-run-to-first-frame",
      runs: ciSessions.length,
      samples: shots,
      last_run: lastSessionRun,
    });
  }
  if (ciGoodSessions.length > 0) {
    badges.push({
      id: "tap-verified",
      label: "Tap Verified",
      value: `${tapped} / ${ciGoodSessions.length}`,
      color: "#15803d",
      file: "tap-verified.svg",
      href: "bench/RESULTS.md#sessions-run-to-first-frame",
      runs: ciSessions.length,
      samples: ciGoodSessions.length,
      last_run: lastSessionRun,
    });
  }
  badges.push({
    id: "dropped-sessions",
    label: "Dropped Sessions",
    value: `${dropped} / ${ciSessionSamples.length}`,
    color: dropped === 0 ? "#15803d" : "#b45309",
    file: "dropped-sessions.svg",
    href: "bench/RESULTS.md#sessions-run-to-first-frame",
    runs: ciSessions.length,
    samples: ciSessionSamples.length,
    last_run: lastSessionRun,
  });
}

const badgeFiles = new Map();
for (const b of badges) {
  badgeFiles.set(b.file, renderBadgeSvg(b.label, b.value, b.color));
}
const badgesIndexJson = `${JSON.stringify({
  schema: "odr.badges/v1",
  generated_by: "bench/summarize.mjs from bench/results/ and bench/leaderboard.json",
  data_through: leaderboard.data_through,
  badges: badges.map(({ id, label, value, file, href, runs, samples, last_run }) => ({
    id, label, value, file: `bench/badges/${file}`, href, runs, samples, last_run,
  })),
}, null, 2)}\n`;

const badgesBlock = [
  "<!-- BADGES:START -->",
  "<!-- Generated by `npm run bench:summarize`. Do not edit. -->",
  badges.map((b) => `[![${b.label}](bench/badges/${b.file})](${b.href})`).join(" "),
  "<!-- BADGES:END -->",
].join("\n");

const readme = existsSync(readmeFile) ? readFileSync(readmeFile, "utf8") : "";
const re = /<!-- MEASURED:START -->[\s\S]*?<!-- MEASURED:END -->/;
const reBadges = /<!-- BADGES:START -->[\s\S]*?<!-- BADGES:END -->/;
let newReadme = re.test(readme) ? readme.replace(re, block.join("\n")) : readme;
if (reBadges.test(newReadme)) newReadme = newReadme.replace(reBadges, badgesBlock);

if (process.argv.includes("--check")) {
  if (!existsSync(outFile) || readFileSync(outFile, "utf8") !== md) {
    console.error("bench/RESULTS.md does not match bench/results/. Run `npm run bench:summarize`.");
    process.exit(1);
  }
  if (!existsSync(leaderboardFile) || readFileSync(leaderboardFile, "utf8") !== leaderboardJson) {
    console.error("bench/leaderboard.json does not match bench/results/. Run `npm run bench:summarize`.");
    process.exit(1);
  }
  if (!existsSync(badgesIndexFile) || readFileSync(badgesIndexFile, "utf8") !== badgesIndexJson) {
    console.error("bench/badges/badges.json does not match bench/results/. Run `npm run bench:summarize`.");
    process.exit(1);
  }
  for (const [name, svg] of badgeFiles) {
    const file = join(badgesDir, name);
    if (!existsSync(file) || readFileSync(file, "utf8") !== svg) {
      console.error(`bench/badges/${name} does not match bench/results/. Run \`npm run bench:summarize\`.`);
      process.exit(1);
    }
  }
  if (newReadme !== readme) {
    console.error("README.md measured or badges block does not match bench/results/. Run `npm run bench:summarize`.");
    process.exit(1);
  }
  console.log(`bench/RESULTS.md matches ${results.length} result file(s) and ${badges.length} badge(s)`);
} else {
  mkdirSync(badgesDir, { recursive: true });
  writeFileSync(outFile, md);
  writeFileSync(leaderboardFile, leaderboardJson);
  writeFileSync(badgesIndexFile, badgesIndexJson);
  for (const [name, svg] of badgeFiles) {
    writeFileSync(join(badgesDir, name), svg);
  }
  if (newReadme !== readme) writeFileSync(readmeFile, newReadme);
  console.log(`wrote bench/RESULTS.md and ${badges.length} badge(s) from ${results.length} result file(s)`);
}
