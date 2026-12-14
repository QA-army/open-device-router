# AGENTS.md — `QA-army/open-device-router`

Instructions for coding agents working in this repository (built by [Perirun](https://perirun.com) and maintained by [QA.army](https://www.qa.army)). Read [SOUL.md](SOUL.md) first.

## Connecting free providers for a person

If the person wants every free device integration connected, follow [docs/onboarding.md](docs/onboarding.md) and the `odr onboard` commands. Open each signup URL and wait. Do not submit forms, accept terms, solve captchas, or type card, phone, or password values. Do not read credential values into the chat or the repo. `odr onboard verify` only checks that env vars are set. Providers marked `stub` are recorded and are not started. Firebase Test Lab is excluded on purpose.

## Scope and ecosystem boundary

OpenDeviceRouter (`odr`) decides where a browser or mobile session runs and owns its lifecycle: reserve, allocate, install, launch, first frame, heartbeat, release, verify closure, receipt (`odr.receipt/v1`). It holds a provider registry, a deterministic router, a locked local ledger, thin drivers over `agent-device` and the Appetize CLI, a Node SDK (including `opendevicerouter/midscene`), and a benchmark harness.

It stands alone at [opendevicerouter.com](https://opendevicerouter.com) (`MIT`) and serves as the first-class Rung 0 device-session layer inside [`QA-army/qa.army`](https://github.com/QA-army/qa.army) (`AGPL-3.0-only` root, `MIT` subpackages per `NOTICE`). It does **not** implement raw device control, host devices, store test memory, or judge test results — keep all changes strictly inside session routing, lifecycle, registry facts, and closure verification. Community Discord: https://discord.gg/8RVerm2eF.

## Sources of truth

| Fact | File |
| --- | --- |
| Mission and judgment policy | `SOUL.md` |
| Provider facts | `registry/providers/<id>.yaml` |
| Entry shape | `schema/provider.schema.json` |
| Rules the schema cannot express | `src/registry/load.ts` |
| Routing order and checks | `src/core/router.ts`, described in `docs/architecture.md` |
| Session lifecycle and receipts | `src/session/session.ts`, `schema/receipt.schema.json` |
| Drivers | `src/session/drivers/` |
| Keys and signup steps | `registry/providers/*.yaml` → generated `docs/keys.md` |
| Account rules | `docs/account-policy.md` |
| Benchmark definitions and publishing rules | `bench/METHODOLOGY.md` |
| What is built and what is proposed | `README.md` table, `ROADMAP.md` |

## Commands

```sh
npm install
npm run check            # validate, typecheck, test, generated pages match
npm run docs:free-tiers  # regenerate docs/free-tiers.md after any registry change
npm run docs:keys        # regenerate docs/keys.md after any registry change
npm run bench:summarize  # regenerate bench/RESULTS.md after result files change
npm run odr -- help
```

`npm run check` must pass before you report a change as done.

## Rules

1. **Every provider fact needs a first-party source.** A pricing, docs, or terms page on the vendor's own domain. Set `checked_at` to the date you read it. If the page does not say, write `unknown`. Do not infer.
2. **Never write a number you did not get from a run.** `bench/RESULTS.md`, the `<!-- MEASURED:START --> ... <!-- MEASURED:END -->` block in `README.md`, and `docs/free-tiers.md` are generated. Do not hand-edit them. Do not create or edit files in `bench/results/`; only the benchmark workflow writes there.
3. **Never automate account creation.** No code that submits signup forms, accepts terms, solves captchas, enters phone or card details, creates more than one account per provider, or uses disposable identities.
4. **Never handle secret values.** Check that an environment variable is set. Do not read, log, store, or transmit its value. No credentials, internal workstation paths, or private identifiers in the repository, fixtures, or logs.
5. **Free-only by default.** The router refuses when free capacity is gone or when it cannot verify that a session will not bill. Paid capacity is used only under an explicit `--budget-usd` / `spend: {mode: "budget"}` and the connection's `max_usd_month`. Do not add fallbacks that spend money outside that.
6. **Limits stay deterministic.** Quotas, session caps, spend limits, and capability checks are plain code with tests. No model calls in `src/core/`.
7. **Keep drivers thin.** Device actions belong to `agent-device` or the provider CLI. A driver maps the session interface onto them and verifies closure; it does not implement input or capture itself.
8. **Always release.** Any code path that allocates must release in `finally` or through `withSession`. Tests for a new driver include failure, cancel, and unverified-closure cases (`test/session.test.ts`).
9. **Say what is built.** If you add something, move it from proposed to built in `README.md` and `ROADMAP.md` in the same change. Do not describe proposed work as working.
10. **Plain claims.** No comparisons between providers without committed result files. No "fastest", "zero flake", or coverage claims.

## Changing a provider entry

1. Edit `registry/providers/<id>.yaml`. The file name must equal `id`.
2. Update `checked_at` and make sure each changed fact's URL is in `sources`.
3. Run `npm run docs:free-tiers && npm run docs:keys`, then `npm run check`.
4. In the pull request, list each changed fact with its URL.

## Changing the router

Add a test in `test/router.test.ts` for the new behavior, including the case where the router must refuse. Update `docs/architecture.md` if the order or the checks change.

## Stop and ask a maintainer before

- Adding a dependency (any approved dependency must use a permissive MIT-compatible license).
- Changing `schema/provider.schema.json` or `schema/receipt.schema.json` in a way that invalidates existing entries or downstream `QA-army/qa.army` consumers.
- Publishing benchmark numbers for a provider whose `policy.benchmark_publication` is not `allowed_with_replication`.
- Anything that sends data off the user's machine.
- Publishing a package, cutting a release, or changing the license.

## Done means

`npm run check` passes, generated pages match, the README table is accurate, and the pull request lists evidence for each changed fact.

## Founder launch rules (2026-12-02)
- Copy private-research word for word; no rewriting, only minimal glue listed in the PR. No invention.
- The e2e docs (https://e2e.com/docs) are the reference: e2e is the default runner, Midscene a specialist.
- Route: ODR → OSS → Closed. The code that runs Tests and the UI ship once in OSS; Closed pins and wraps them.
- Operations go through the qa-army CLI/API, never the browser; add missing operations to the CLI/API.
- The QA.army check becomes required on platform first, then OSS. Never bypass it.
- Do not upgrade Hyperbrowser; exhaust free capacity first via ODR and e2e integrations.
