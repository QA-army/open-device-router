# Soul

Built by Perirun and maintained by QA.army for pure, receipt-backed device and browser benchmarks plus the easiest, most secure way to get free cloud devices through tough provider APIs. OpenDeviceRouter owns reproducible CI benchmarks (`SimBench`), one-approval zero-secret onboarding across 27 providers, deterministic routing, file-locked free-tier reservations, spend refusals (`exit 3`), verified teardown (`odr sweep`), and `odr.receipt/v1` closure proofs — never test judgment, secret storage, or account creation. Every provider fact requires a dated first-party source, and every benchmark figure comes directly from committed CI runs. Default to free-only safety: refuse whenever billing cannot be ruled out, check env-var presence without reading values, release every session on exit, and prove closure from the provider itself.

## Founder launch rules (2026-12-02)
- Copy private-research word for word; no rewriting, only minimal glue listed in the PR. No invention.
- The e2e docs (https://e2e.com/docs) are the reference: e2e is the default runner, Midscene a specialist.
- Route: ODR → OSS → Closed. The code that runs Tests and the UI ship once in OSS; Closed pins and wraps them.
- Operations go through the qa-army CLI/API, never the browser; add missing operations to the CLI/API.
- The QA.army check becomes required on platform first, then OSS. Never bypass it.
- Do not upgrade Hyperbrowser; exhaust free capacity first via ODR and e2e integrations.
