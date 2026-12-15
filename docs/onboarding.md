# Onboarding

A coding agent uses this page to connect every provider in the registry with **one human approval** per provider (or 0 clicks for `local`, `github-actions`, and `smol-machines`). The person signs up. odr never submits a form, never accepts terms, and never reads a credential value.

Machine-readable catalog: `odr onboard --json`, or `import { onboardingCatalog, freeMinuteSummary, catalogCapacitySummary } from "@qa-army/opendevicerouter/onboard"`.

## One-approval loop

1. `odr onboard next --json`
2. If the result is `null`, stop. Run `odr onboard summary --json` and report connected providers, stubs, acquired `total_metered_minutes`, and remaining `capacity`.
3. If `approval_mode === "none"` (`local`, `github-actions`, `smol-machines`), run `odr onboard connect <id> --json` directly (0 clicks).
4. Otherwise, run `odr onboard connect <id> --json` (or `odr onboard connect <id>` to launch `approval_url` in the browser). It prints `approval_url`, `sso`, `login_command`, `credential_location`, `missing_env`, `env_template`, and `gh_secret_commands`, then exits `2` (`status: "awaiting_human_approval"`). Stop and wait for the person.
5. The person signs in, accepts terms, and exports the env var in their own shell or CI secret store (tip: `odr onboard env-template` or `odr onboard env-template --github` generates the full blank checklist).
6. Re-run `odr onboard connect <id>` (which verifies env-var presence without reading values and records the connection in one step).
7. Go back to step 1.

`adapter: "stub"` means the registry entry and this walk exist, and `odr run` will not start a session there. `adapter: "built"` means the SDK has a driver. Provider-specific admission applies. BrowserStack and Hyperbrowser require host-bound SDK attempts with an explicit budget.

## AWS Device Farm

Built path, against the Device Farm API:

- Set `AWS_DEVICE_FARM_PROJECT_ARN` and a normal AWS credential (profile, access key pair, or web identity). odr checks that one of those is present and does not read it.
- `odr reconcile aws-device-farm` checks the account’s actual trial minutes and metered usage on its projects. Missing trial data, an open session, or a missing meter prevents a free-only reservation. [AWS account trial minutes](https://docs.aws.amazon.com/devicefarm/latest/APIReference/API_TrialMinutes.html)
- Free-only routing uses that figure for 24 hours. It refuses when the remainder cannot cover the session, rounded up to a whole minute, or when the figure is missing or stale.
- A session uploads an apk or ipa, creates a metered remote-access session, and on every exit stops the session and deletes the upload. Closure is `GetRemoteAccessSession` status `COMPLETED`.
- Pixel control is not attached yet. The driver refuses before `CreateRemoteAccessSession` unless a test (or a future agent-device attach) supplies an interactor, so a metered session is not opened and then abandoned. Live AWS was not called from CI.

`odr run --platform android --kind real` is the real-device surface. `--platform android` alone asks for an emulator.

## Left out

Firebase Test Lab is deprecated and shuts down on 2027-09-30. The replacement requires billing. It is not a signup step. Source: https://firebase.google.com/docs/test-lab/migrate-faq (read 2026-11-26).
