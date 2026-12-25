# Mobile device layers for AI coding agents

Read on 2026-12-25. External project descriptions reflect each repository's first-party GitHub metadata and documentation.

OpenDeviceRouter (`odr`) handles session routing, free-tier spend locks (`exit 3`), public CI benchmarks, and closure verification (`odr.receipt/v1`). It does not reimplement low-level device input, host physical phone racks, or judge test outcomes. This page maps how four open-source layers fit together.

## Layer comparison

| Project | License | Layer | Target devices | Relationship to `odr` |
| --- | --- | --- | --- | --- |
| [callstack/agent-device](https://github.com/callstack/agent-device) | MIT | CLI, typed Node.js API, and MCP server with accessibility-tree `@ref` snapshots | Mobile (iOS, Android), web, TV, wearables, and desktop on local devices, simulators, or clouds | Used directly by `odr` as its control driver for local, GitHub runners, Limrun, and Revyl |
| [microsoft/mobile-use](https://github.com/microsoft/mobile-use) | MIT | GitHub Copilot plugin for interactive mobile debugging | Physical Android 11+ devices over USB and paired Wireless Debugging (`adb`), plus experimental iOS 17+ preview via `WebDriverAgent` | Complementary local desk tool when a developer is paired directly to a handset in VS Code |
| [VKCOM/devicehub](https://github.com/VKCOM/devicehub) | Apache-2.0 | Self-hosted browser device farm forked from OpenSTF, backed by MongoDB | Team-owned physical Android and iOS device pools managed from a browser | Complementary self-hosted lab layer for teams operating physical phone racks |
| [QA-army/open-device-router](https://github.com/QA-army/open-device-router) (`odr`) | MIT | Session router, `SimBench` public CI benchmarks, zero-secret onboarding, quota locks, and closure receipts | Routes local hardware, GitHub-hosted runners, and 27 mapped providers (11 built drivers) | Sits above control drivers to choose where sessions run, prevent paid overage, and verify closure |

## How to compose them

- **Local and CI semantic control (`odr` + `agent-device`):**
  ```sh
  npm install -g @qa-army/opendevicerouter@0.1.2 agent-device
  odr doctor
  odr onboard
  odr run --platform android --build app.apk --minutes 10 -- npx my-agent
  ```
  Measured public CI readiness results live in [bench/RESULTS.md](../bench/RESULTS.md) (generated from committed JSON receipts). Do not quote numbers outside that file.
- **Interactive desk debugging (`microsoft/mobile-use`):** Use when working in VS Code with GitHub Copilot and a physical Android 11+ device attached via USB or Wireless Debugging (or experimental iOS 17+ via `WebDriverAgent`). For headless CI jobs or Linux containers without an attached phone, use `odr` to route to GitHub-hosted runners or free cloud tiers.
- **Self-hosted device farm (`VKCOM/devicehub`):** Use when your team maintains physical Android and iOS racks and wants real-time browser control, app installation, and device pooling backed by MongoDB instead of legacy OpenSTF and RethinkDB.

## Companion write-ups

- [OpenDeviceRouter ecosystem blog post](https://opendevicerouter.com/blog/agent-device-mobile-use-devicehub-and-odr/)
- [Mobile device layers for AI coding agents, compared (QA.army)](https://www.qa.army/blog/mobile-device-layers-for-coding-agents)
- [Agents without a Mac](agents-without-a-mac.md)
- [Prior art](prior-art.md)
