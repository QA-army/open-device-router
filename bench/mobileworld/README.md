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
| `summarize_run.py` | Prints steps, score and token usage per task from a MobileWorld `traj_logs` directory. |
| `../../.github/workflows/bench-mobileworld.yml` | `smoke` job: no secrets, no spend. `sample` job: manual dispatch only, 10 GUI-only tasks on Gemini, reads the `GEMINI_API_KEY` secret and spends model tokens. |

The `sample` job uses MobileWorld's own `general_e2e` agent. It calibrates time and token cost on this
runner; it is not yet QA.army's agent through ODR.

## What the smoke runs showed (Dec 25, 2026)

- Image `ghcr.io/tongyi-mai/mobile_world` (digest `sha256:b680380e...`) is 20.9 GB on disk and fits once
  Docker storage moves to `/mnt`. Pull took 2.5 to 4.3 minutes.
- The container was ready 2.3 to 3.2 minutes after launch.
- One task went through setup, scoring and teardown in about 25 seconds with no agent steps.
- MobileWorld's image has no `socat`, so its ADB relay on port 5556 never listens. A host `adb` wrapper that
  runs the container's own adb through `docker exec`, with `ANDROID_HOME` pointed at it, lets agent-device
  list the emulator, open Settings, take a screenshot (2.2 s) and tap (1.7 s).
- In 2 of the first 3 probes, a "Pixel Launcher isn't responding" dialog left by the slow first boot made
  agent-device refuse the tap. That refusal is correct: it will not tap through a system dialog.

## Popup fix (Dec 28, 2026)

The probe now reads the platform alert before each tap and dismisses it, and retries a tap that a system
dialog blocked (Back as a last resort). The `adb` wrapper copies host files into the container for
install and push, so agent-device's helper APK installs too. Two free runs of 20 rounds each:

| Run | Rounds fully OK | Taps OK on first try | Rounds that needed a dialog dismissed | Screenshot median | Tap median |
| --- | --- | --- | --- | --- | --- |
| 52289117648 | 20 of 20 | 20 of 20 | 0 | 1.9 s | 2.1 s |
| 52325239734 | 20 of 20 | 20 of 20 | 1 (round 1, "Pixel Launcher isn't responding", closed with "Close app") | 0.9 s | 1.2 s |

Two runs are a small sample. These numbers are not published results.

## Known gap

ODR's local driver boots a powered-off emulator and shuts it down on release. MobileWorld boots its own
emulator inside its container from a snapshot. An honest "ODR drives the device" run needs an attach mode
in ODR for a device it did not boot (no boot, no shutdown, closure checked on the session only).
That is a router and receipt change, so it waits for a maintainer decision.

## Reproduce

Run the `bench-mobileworld` workflow from the Actions tab, or push to the `bench/mobileworld` branch.
The MobileWorld commit is pinned in the workflow (`MW_REF`) and the image digest is written to the artifact.
