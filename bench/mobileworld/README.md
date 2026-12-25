# MobileWorld through OpenDeviceRouter (work in progress)

Status: harness only. No MobileWorld score has been measured yet, and nothing here is a published result.

[MobileWorld](https://github.com/Tongyi-MAI/MobileWorld) (Apache-2.0) is a live mobile-agent benchmark:
201 tasks across 20 apps (117 GUI-only, 44 agent-user interaction, 40 MCP), backend-verified, 50-step cap.
The public leaderboard mostly reports the 117 GUI-only tasks.

This folder runs MobileWorld on a standard GitHub-hosted Linux runner, which has KVM and is free on this
public repository. The goal is a run reported as device-layer reliability under ODR, separate from any
QA result.

## What is here

| File | Purpose |
| --- | --- |
| `smoke_agent.py` | MobileWorld agent that calls no model and finishes at once. Proves boot, task init and scoring. |
| `probe-odr-device.sh` | Checks that agent-device (ODR's local driver) can list, screenshot and tap MobileWorld's emulator over its ADB relay on port 5556. |
| `../../.github/workflows/bench-mobileworld.yml` | The smoke job. No secrets, no spend. |

## Known gap

ODR's local driver boots a powered-off emulator and shuts it down on release. MobileWorld boots its own
emulator inside its container from a snapshot. An honest "ODR drives the device" run needs an attach mode
in ODR for a device it did not boot (no boot, no shutdown, closure checked on the session only).
That is a router and receipt change, so it waits for a maintainer decision.

## Reproduce

Run the `bench-mobileworld` workflow from the Actions tab, or push to the `bench/mobileworld` branch.
The MobileWorld commit is pinned in the workflow (`MW_REF`) and the image digest is written to the artifact.
