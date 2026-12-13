---
name: odr-onboard
description: Walk a person through connecting every free device and QA provider in OpenDeviceRouter. Use when they want free device minutes, odr onboard, or every integration connected.
---

# Connect OpenDeviceRouter providers

The person signs up. You do not. Every provider reduces to one human approval (or 0 clicks for `local`, `github-actions`, and `smol-machines`).

1. Run `odr onboard next --json`.
2. When it is null, run `odr onboard summary --json` and report connected providers, stubs, acquired `total_metered_minutes`, and remaining `capacity`. Stop.
3. If `approval_mode === "none"`, run `odr onboard connect <id> --json` directly (0 clicks) and repeat from step 1.
4. Otherwise, run `odr onboard connect <id>` (or `--json` / `--no-open`). It opens `approval_url` (unless `--no-open`), shows `sso`, `login_command`, `missing_env`, and `gh_secret_commands`, and exits `2` (`status: "awaiting_human_approval"`). Wait for the person.
5. Do not fill the form, accept terms, solve a captcha, or type a password, card, or phone number. Do not read a key into the chat or the repo.
6. When they say they exported the env var (or used `odr onboard env-template`), re-run `odr onboard connect <id>`. It checks env-var presence (never prints values) and records the connection in one step. If it exits `2`, show the missing env names and wait.
7. Repeat from step 1.

`adapter: "stub"` is recorded and is not started by `odr run`. `adapter: "built"` can run when free-only checks pass.

Do not connect Firebase Test Lab. `odr onboard summary` explains why.

AWS Device Farm is built for session create, stop, upload delete, closure, and free-minute reconcile. It will not open a metered session until pixel control is attached. Free-only routing needs a fresh `odr reconcile aws-device-farm`.
