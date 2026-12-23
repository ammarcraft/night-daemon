# NightDaemon

Autonomous overnight tech-debt & code-quality crew built for the **WeMakeDevs × Sonar × Future AGI** hackathon using **Tirion CLI**, **Omega (`@future-agi/omega-core`)**, and **SonarQube Cloud**.

NightDaemon scans a target repository (`ammarcraft/Clinic-Os`), classifies risk, applies minimal fixes on an isolated `night-shift/*` branch using `tirion --prompt`, checkpoints state atomically for crash recovery, and generates an honest morning handover report. It never pushes code or modifies `main`.

## Architecture

- **Orchestrator (`index.js`):** Manages shift duration (`SHIFT_HOURS`), cycle scheduling (`CYCLE_INTERVAL_MINUTES`), heartbeats (`HEARTBEAT_SECONDS`), secret redaction (`***REDACTED***`), atomic JSON state persistence (`runs/state.json`), and Omega orchestration plans/traces (`runs/omega-plan.json`).
- **Scout (`src/agents/scout.js`):** Queries SonarQube Cloud issues and security hotspots APIs for `ammarcraft_Clinic-Os` and classifies items as `SAFE` or `RISKY` (with a local static TypeScript/JS scanner fallback when SonarQube is unavailable).
- **Patch (`src/agents/patch.js`):** Operates strictly on an isolated branch (`night-shift/YYYY-MM-DD`), refuses protected branches (`main`/`master`), runs `tirion --prompt` with `--access auto --prompt-permission-mode allow-and-record`, checks diffs and target verification (`node --check`, `npm test`, `tsc --noEmit`, or `git diff --check`), and commits or reverts with up to 2 attempts per item.
- **Brief (`src/agents/brief.js`):** Generates `runs/morning-report.html` and `runs/morning-report.json` with four honest sections (**Fixed & Passed**, **Tried & Reverted**, **Skipped (Too Risky)**, **Needs Your Approval**) plus crash-recovery timestamps and Omega trace IDs.

## Tech Stack

- **Runtime:** Node.js (ESM) in GitHub Codespaces (Ubuntu)
- **Agent Orchestration:** `@future-agi/omega-core/agent-orchestration` (`v1.9.0`)
- **Coding Agent CLI:** Tirion (`v0.6.0`, model: `Gemini 3.1 Flash Lite`)
- **Code Analysis:** SonarQube Cloud (`ammarcraft/Clinic-Os` target, `ammarcraft/night-daemon` Quality Gate)
- **Target Repository:** [ammarcraft/Clinic-Os](https://github.com/ammarcraft/Clinic-Os) (Next.js 15 + TypeScript)

## Overnight Run Results (Dec 22–23, 2026)

| Metric | Recorded Value |
| :--- | :--- |
| Shift Window (UTC) | `2026-12-22T17:01:33Z` → `2026-12-23T00:18:09Z` (~7h 16m wall time) |
| Shift Window (IST) | Dec 22, 10:31 PM → Dec 23, 5:48 AM IST |
| Cycle 8 Report Duration | `6h 34m 54s` |
| Exit Status | `NightDaemon shift duration completed cleanly.` |
| Cycles Completed | `8` (Cycle 1 started via `--once`; Cycles 2–8 ran continuously with heartbeats) |
| SonarQube Issues Fetched | `6` (`6 SAFE`, `0 RISKY`) from `ammarcraft_Clinic-Os` |
| Morning Report Summary | `3 fixed`, `3 reverted`, `0 skipped`, `0 pending` |
| Crash Recoveries Recorded | `1` (resumed `AaKeqWh2dff_oJVnu4GW` from `PATCHING`) |
| Isolated Target Branch | `night-shift/2026-12-22` (local in `/workspaces/target-repo`; `main` untouched) |
| Latest Omega Plan / Trace | `night-daemon-cycle-8-1797982586992` / `trace_night-daemon-cycle-8-1797982586992` |
| `night-daemon` Quality Gate | **Passed** (SonarQube Cloud initial `main` analysis: Dec 22, 2026, 10:42 PM — 886 LOC, Security A / Reliability A (1) / Maintainability A / Hotspots 100%) |

### Verified Examples from Logs
- **Dry Run Commit (`Cycle 1`):** `components/sections/Footer.tsx:32` (`AaKeqWmgdff_oJVnu4GU`, `typescript:S8786`) patched and committed locally as `c7eb35d` via `git diff --check`.
- **Pull-the-Plug Crash Recovery (`Cycle 2`):** Process was killed mid-`PATCHING` (`Ctrl + C`) on `app/admin/appointments/page.tsx:69` (`AaKeqWh2dff_oJVnu4GW`). Restarting `npm start` resumed directly from `PATCHING` (attempt `2/2`) without repeating `c7eb35d`, encountered a transient Tirion provider server error retry, and safely marked the item `REVERTED` after 2 attempts.

## Known Limitations & Honest Engineering Findings

1. **Tirion ran `git commit` directly during `--access auto`:** Although the patch prompt instructed Tirion not to run `git commit`, `--access auto` with `--prompt-permission-mode allow-and-record` allowed Tirion's shell tool to run `git add` and `git commit` directly on the local `night-shift/2026-12-22` branch (`BeforeAfterSlider.tsx` commits `9c003a3`–`6f0d6bc`, including revert `ecc1e5b` and import fixes; `appointments/page.tsx` commits `fa99800`–`6154ed5`). Because `patch.js` checked only uncommitted working-tree changes with `git diff --quiet -- <file>`, it saw no diff, logged `No git diff produced`, and marked `BeforeAfterSlider.tsx` (`AaKeqWnvdff_oJVnu4GV`) as `REVERTED` despite commits existing locally. **v2 fix:** compare `git rev-parse HEAD` before and after Tirion runs, and restrict shell commit commands.
2. **Commits stay local by design (no auto-push / no auto-merge):** `NightDaemon` never runs `git push` against the target repository, so `Clinic-Os` on GitHub does not show overnight commits until a human inspects the local `night-shift/2026-12-22` branch and decides to push or open a PR.
3. **Target verification fallback & lint CLI quirk:** `Clinic-Os` had no `"test"` script or installed `node_modules` inside the Codespace, so verification fell back to `git diff --check`. During `BeforeAfterSlider.tsx`, Tirion invoked `npm run lint components/ui/BeforeAfterSlider.tsx`, which exited with code `1` and ended that session early (`incomplete`). **v2 fix:** run a verified baseline `tsc --noEmit` install when passing, and enforce repo-level lint commands.
4. **Omega persistence scope:** This version uses `@future-agi/omega-core/agent-orchestration` plans and traces (`runs/omega-plan.json`). Cross-shift persistent memory via `FileMemoryStore` is planned for the next iteration.

## How to Run

1. Copy `.env.example` to `.env` and fill in `SONAR_TOKEN`, `SONAR_ORG`, `SONAR_PROJECT_KEY`, and `TARGET_REPO_PATH`. (Never commit `.env`.)
2. Run a single safe cycle:
~~~bash
MAX_ITEMS_PER_CYCLE=1 npm run test:once
~~~
3. Run the continuous overnight shift:
~~~bash
npm start
~~~
4. Inspect generated artifacts in `runs/` (`morning-report.html`, `morning-report.json`, `night-shift.log`, `omega-plan.json`, `scout-queue.json`, `state.json`).

### Reproducing Pull-the-Plug Recovery
1. Run `npm start` and wait until a `PATCHING` or `VERIFYING` log line appears.
2. Press `Ctrl + C` to interrupt mid-task (`runs/state.json` keeps the in-flight status).
3. Run `npm start` again — NightDaemon resumes the interrupted item and appends the event under **Crash-Recovery Timestamps** in `runs/morning-report.html`.

## License

MIT — see `LICENSE`.
