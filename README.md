<img src="assets/icon.svg" width="64" height="64" alt="">

# Agent PC Monitor

A zero-dependency, self-hosted dashboard for Linux and Windows PCs that run AI coding agents. One Linux host serves the dashboard. It shows what the machine is doing and how much room is left, and it sends push notifications when an agent needs you or something breaks.

It is built around [T3 Code](https://t3.codes): it reads T3's state to show active agents, threads and worktrees. The system metrics work without it.

![Overview of three PCs on a desktop](assets/screenshot.png)

*Screenshot of a live system with names, paths and addresses replaced.*

## Features

- **System:** CPU (overall and per-thread), RAM and swap, NVIDIA GPU, thermal sensors, disk and network I/O, top processes.
- **Power draw:** GPU watts from `nvidia-smi` and CPU package watts from RAPL, shown on the CPU and GPU cards (no cost estimates). See [Power draw](#power-draw).
- **T3 Code:** active agents, worktrees and their resource use.
- **Usage by project:** per-project tokens across Claude, Codex, Antigravity, OpenCode and Cursor for today and the last 7 days, with a weekly trend (once there is a prior week) and optional budget alerts. T3 itself stores no token or cost totals, so this reads each supported provider's local session logs and maps their working directories to a T3 project, worktrees included. See [Usage sources and limitations](#usage-sources-and-limitations). Cost is shown only if you set `USAGE_COST_PER_MTOK`.
- **AI limits:** usage, reset windows and available banked resets for Claude, Codex, Cursor, Grok and other T3 providers, read from T3's cache.
- **GitHub Actions:** self-hosted runner status, running jobs and `_work` sizes. A runner whose systemd unit is disabled at boot and stopped cleanly is shown as on standby (an autoscaler starts it when needed), not as down.
- **Docker:** container counts, health and `docker system df`.
- **Storage:** directory breakdown and a safe, scheduled cleanup of build caches and stale temp files.
- **History:** CPU, RAM, GPU, disk and I/O trends over 1h to 30d. Click a CPU, Memory, GPU or Disk card for the detail view and range picker.
- **Alerts:** Web Push to your phone or desktop, with per-device categories.
- **Layout & customisation:** five views (Overview, AI, Agents, Machine, Storage) split into named sections, with a sidebar on desktop and a bottom bar on phones. A bell lists current problems and links to each one. Rows open an inspector with the detail. Also: command palette (`⌘K` / `/`), pause/resume live stream (`P`), themes (Obsidian, Slate, Light, System), density toggle, and Overview widgets you can hide or reorder.
- Live updates over Server-Sent Events, installable as a PWA with mobile bottom navigation.

## Requirements

- Linux with Node.js 22.5 or newer (the server uses the built-in `node:sqlite`). There are no npm dependencies.
- Optional: `nvidia-smi` (GPU), Docker, GitHub Actions runners, T3 Code, and Python 3 (storage hygiene). Cards for missing parts have nothing to show.

## Quick start

```bash
git clone https://github.com/ThisIsNoahEvans/agentpcmonitor.git
cd agentpcmonitor
cp .env.example .env   # optional: HOST, PORT, paths
npm start
# http://127.0.0.1:3780
```

Every setting is documented in [`.env.example`](.env.example).

> **Security:** create a dashboard key (`node src/transport/cli.js keys add --role admin`) and sign-in is required from then on, with admin and viewer roles. Sign-in is always required when `HOST` is not loopback, and credentials are only accepted over HTTPS or from this machine. With no keys on a loopback `HOST`, the dashboard stays open as before, so protect any tunnel with something like Cloudflare Access. Behind Cloudflare Access, `APM_AUTH=access` skips the dashboard's own sign-in. The API exposes process names, paths and hardware details. Keys, roles, pairing companion PCs, TLS and recovery are covered in [docs/transport.md](docs/transport.md).

### Connect Grok or another MCP client

[Set up MCP access](docs/mcp.md) with a viewer key for read-only access or a reset key to spend banked AI resets. Query machines, GitHub runners, AI account limits, usage, history and alerts over Streamable HTTP at `/mcp` or through the bundled stdio bridge.

### Compare agent PCs

Set `APM_SSH_PCS=windows-laptop,user@linux-builder` in the Linux monitor’s `.env` and restart the service. Use comma-separated SSH host aliases or destinations. Leave it empty for the original single-machine workflow.

Each remote needs Node 22.13+ on its SSH PATH and a trusted, key-based SSH login from the monitor’s service account. Verify the host key first, then test with `ssh -o BatchMode=yes windows-laptop node -v`. Use an SSH config alias for custom ports or identity files. The monitor sends a small Node probe over standard input. No resident service or dashboard port is needed on peers. Use the account that runs T3 so it can read the local T3 database.

**All PCs** opens first. Select a row to inspect CPU, RAM, system drive, uptime and T3 threads. Running and waiting count distinct threads, with pending input taking precedence. Up to 100 active threads per PC are shown. Unavailable readings show a dash or an unavailable message. If a PC stops responding, its last known system details stay dated and its activity drops out of the totals.

Peers refresh about every 15 seconds while the dashboard is active. The host samples CPU over a different interval from the remote 750 ms sample. The five detailed views, history, alerts and actions apply only to the Linux host. Access to this dashboard also exposes peer hostnames, project names and active thread titles.

### Optional actions (off by default)

Set `APM_ENABLE_ACTIONS=1` to add an Actions card and per-process **Stop** buttons: stop a process (SIGTERM, then SIGKILL), restart a discovered GitHub runner, run storage cleanup (needs a dry-run preview within 10 minutes) and prune the Docker builder cache. **This is a destructive surface on an unauthenticated server.** Safeguards: loopback bind only (a non-loopback `HOST` also needs `APM_ACTIONS_ALLOW_REMOTE=1`), same-origin requests with a per-start token, a loopback `Host` header, a confirm dialog, and a server-side allowlist (only processes in the dashboard list, owned by your user; never PID 1, the monitor or the T3 service; only discovered runner units). Every attempt, including refusals, is appended to `actions-audit.log` in `APM_DATA_DIR` (time, action, PID/process name or unit, result; no command lines or tokens). Thread-level actions stay in T3 Code.

## Run as a service

Copy the units from `systemd/` into `~/.config/systemd/user/`, edit the paths if you cloned elsewhere (they assume `~/.t3/projects/agentpcmonitor`), then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now agentpcmonitor.service
```

## iPhone app and notifications

iOS only delivers web push to a site served over HTTPS and added to the Home Screen (iOS 16.4+). Here that is the Cloudflare Tunnel hostname, protected by Cloudflare Access.

1. Open the HTTPS address in Safari and sign in.
2. Share → **Add to Home Screen**.
3. Open the new app, tap **Alerts** → **Turn on notifications**, then **Send test**.

Each device picks its own categories:

| Category | Notifies when |
| --- | --- |
| Agent needs you | A T3 Code thread is waiting for an approval or an answer |
| Agent health | A running thread has no activity for 15 min, or an agent's process tree sustains 400% CPU (5 min) or 8 GB (1 min), or has 200+ processes or 100+ new ones in a minute |
| Agent finished or failed | A run of 2+ minutes completes, any run fails, or a scheduled task fails (subagents excluded) |
| AI limits | An account passes 90%, hits its limit, becomes available again, needs signing in, or is on pace to hit a limit before it resets |

| AI limits | An account passes 90%, hits its limit, becomes available again, or needs signing in; a token budget is passed (see below) |
| GitHub runners | A job fails, or a runner is down, offline on GitHub, or restarts |
| System | Memory ≥92%, swap ≥80%, CPU ≥95% for 15 min, hot CPU/GPU/NVMe, T3 Code down, PC restarted |
| Storage | A disk passes 90%, then 96%, or is projected to fill within 7 days (`APM_FORECAST_DISK_DAYS`) |
| Docker | A container is unhealthy or crash-looping, or the daemon stops responding |
| Daily digest (off by default) | Once a day: runs finished/failed, agent questions, limit, runner and other alerts from the last 24h, and root disk change. Skipped when nothing happened; a missed run is sent once on next start |

Most readings must persist before they fire, and each fires once until it recovers. More than four at once arrive as one summary. Default thresholds are in `src/notify/rules.js`; the numeric ones (memory, swap, CPU, temperatures, disks) can be edited under **Alerts → Alert thresholds**, take effect immediately, and are stored in `thresholds.json` in the data directory (with a reset to defaults). `APM_MIN_RUN_SEC` changes the 2-minute run threshold; the agent health thresholds are the `APM_STUCK_MIN` and `APM_RUNAWAY_*` variables in `.env.example`. Devices subscribed before this category existed must tick it in their settings.

The digest time is `APM_DIGEST_TIME` (`HH:MM`, default `08:00`, `off` disables) in `APM_DIGEST_TZ` (default: this PC's zone). **Send test digest** in the Alerts sheet previews it.

Per device, the Alerts sheet also offers **Snooze** (1 hour, 4 hours or until 08:00 tomorrow, per category or for everything) and **Quiet hours** (start, end, and your time zone; critical alerts can still come through). Held-back alerts are not lost: they stay in the **History** list, marked "Not sent", which can be searched and filtered by category and time (the last 100 are kept).


Notifications are sent from this PC, so none can arrive while it is off or has no internet. Keys, subscriptions and alert history are in `~/.local/share/agentpcmonitor/` (`APM_DATA_DIR`).

## Metrics history

History is stored in `$APM_DATA_DIR/history/` as three small NDJSON files: 5-second points for the last hour, 1-minute points for 24 hours and 15-minute points for 30 days. Retention is set with `APM_HISTORY_FINE_HOURS`, `APM_HISTORY_MEDIUM_HOURS` and `APM_HISTORY_COARSE_DAYS`, and `APM_HISTORY=off` disables it. Each file is rewritten once it reaches 1.5x its capacity, so the defaults never exceed about 1.5 MB in total. Corrupt lines are skipped and the file is repaired on start. Up to 5 seconds of data can be lost on a crash.

## Forecasts

Every 5 minutes the monitor samples each disk's usage and each AI limit window's usage (kept in `forecast-series.json` in `APM_DATA_DIR`, 14 days for disks and 8 days for limits). A robust Theil-Sen trend gives an ETA, shown on the Storage and AI limits cards. Nothing is shown when there is too little data (disks need 3 hours, session limits 20 minutes), when the trend is flat or falling, or just after a cleanup or limit reset, since only data after the last drop counts. Limit ETAs appear only when the limit would be hit before it resets.

## Usage budgets

Optional, set in `.env`. Values are tokens (input + output + cache writes; cache reads excluded) and accept `k`/`m`/`b` suffixes. A budget alert fires once when passed, and again only after usage drops back under 90% of it. It uses the "AI limits" notification category and counts all supported providers below.

```
USAGE_BUDGET_DAILY=20m            # all projects, today
USAGE_BUDGET_WEEKLY=100m          # all projects, last 7 days
USAGE_BUDGET_PROJECTS=Vellum=5m   # per project, daily; comma separated; matches the T3 project title
USAGE_COST_PER_MTOK=3,15,0.3,3.75 # optional $/Mtok: input,output,cache read,cache write
```

### Usage sources and limitations

T3 Code's own `statev2.sqlite` only keeps a context-window snapshot per thread rather than cumulative token totals, so the usage collector reads each enabled provider's local session logs directly and deduplicates records across scans and resumed sessions:

| Provider | Local source | Deduplication / accounting | Limitations |
| --- | --- | --- | --- |
| **Claude** (`claudeAgent`) | `<claude home>/projects/**/*.jsonl` | Per-message records keyed by message ID (last streamed entry wins); `input_tokens` excludes cache reads. | None beyond missing/deleted JSONL logs. |
| **Codex** (`codex`) | `<codex home>/sessions/**/*.jsonl` | Cumulative `token_count` events converted to per-event deltas (`cached_input_tokens` subtracted from `input_tokens`); resets handled cleanly. | Only sessions writing rollout JSONL files under `$CODEX_HOME/sessions` are counted. |
| **Antigravity** (`antigravity`) | `<T3 home>/userdata/providers/antigravity/<sha256(id)>/antigravity-acp/brain/<id>/.system_generated/logs/transcript.jsonl` (plus `~/.gemini/antigravity-cli` for standalone CLI) and `conversation_summaries.db` | Per-step model calls (`PLANNER_RESPONSE` and `CHECKPOINT` compactions) keyed by `<conversation_id>:<step_index>`; `input_tokens` excludes `cache_read_tokens`. Workspace path comes from `conversation_summaries.db` (`workspace_uris`, with parent-conversation fallback for subagents). | Conversations missing a `workspace_uris` entry fall under "Outside T3 projects"; cache writes are not recorded in local transcripts. |
| **OpenCode** (`opencode`) | `<OPENCODE_DATA_DIR or XDG_DATA_HOME/opencode>/opencode.db` (`message` + `session` tables) | Per-assistant-message totals keyed by message ID; `reasoning` tokens are added to `output` (separate from `output` in OpenCode's schema). Child subagent sessions store their own messages without rolling into parent messages. | Local models (e.g. Ollama) run through OpenCode are also counted in token totals, and `USAGE_COST_PER_MTOK` applies uniformly if set. |
| **Cursor** (`cursor`) | `<CURSOR_HOME or ~/.cursor>/projects/*/sdk-agent-store/*/index.db` (`runs` + `agents` tables) | Per-run `usage_json` keyed by `run_id`; `cacheReadTokens` is subtracted from `inputTokens` and `reasoningTokens` is already inside `outputTokens`. Attributed via `agents.workspace_ref`. | Only completed Cursor Agent SDK runs with `usage_json` are counted; in-flight or errored runs without `usage_json` and plain Cursor IDE chats are not counted. |
| **Other T3 drivers** (`fx`, `kiro`, `muse`, `pi`, etc.) | Not counted | — | Not verified or no reliable local per-session token log format is available. |

## Storage hygiene service

Also in `systemd/`:

- `agentpcmonitor.service` — keeps the dashboard running on port `3780`
- `t3-storage-hygiene.timer` / `.service` — runs `scripts/storage-hygiene.py` every 6 hours to clean orphaned `/var/tmp/t3-tmp/claude-1000/*` worktree temp directories, stale `node-compile-cache` files, inactive build/package caches, idle GitHub Actions runner `_work/<repo>/` checkouts, `_work/_temp`, old `_diag/` logs (>14d), superseded `_dl/*.tar.gz` archives, and (only when no runner is busy) `docker builder prune -f --filter until=72h` + `docker image prune -f`. Never touches busy runners, runner config/credentials, Docker volumes, `~/Android/Sdk`, or `~/.local/share/jdk`.

## Drive health (optional)

The Storage card shows NVMe/SATA wear, spare capacity, errors and write rate when [`smartctl`](https://www.smartmontools.org/) can read the drives. It is polled hourly (`APM_SMART_INTERVAL_MIN`). Without it the card shows a setup hint; nothing breaks.

1. Install `smartmontools` (`sudo apt install smartmontools`).
2. smartctl needs root for raw device access. Pick one:
   - A sudoers rule such as `youruser ALL=(root) NOPASSWD: /usr/sbin/smartctl`, then set `APM_SMARTCTL_SUDO=1` (the monitor runs `sudo -n smartctl`).
   - Or `sudo setcap cap_sys_rawio,cap_sys_admin+ep /usr/sbin/smartctl` (weigh the security trade-off first).
3. Set `APM_SMARTCTL` if the binary is not on `PATH`.

Alerts (Storage category): critical-warning flag, spare below threshold, SMART failure, wear above 80% and 90%, and new media or sector errors within a week. Each fires once and clears when the condition ends.

## Manual Storage Hygiene

```bash
npm run hygiene:dry   # preview reclaimable space
npm run hygiene       # run safe cleanup
```

## Power draw

CPU watts come from the RAPL counters in `/sys/class/powercap/intel-rapl:*/energy_uj` (Intel, and AMD Zen via the same interface). The first reading after start shows nothing, because watts need two samples. Most kernels make `energy_uj` readable by root only. When it can't be read, the CPU watts are hidden and `hardware.power.hint` in `/api/stats` says why. To enable it, grant read access yourself, for example a udev rule or a `systemd-tmpfiles` entry that chmods the files for your user. The monitor never uses sudo or changes permissions. GPU watts need no setup. `cpuW` and `gpuW` also appear in the metrics history.

## Tests

```bash
npm test
```

## API Endpoints

- `GET /api/health` — service health & uptime
- `GET /api/stats` — full JSON telemetry snapshot + 3-minute history
- `GET /api/runners` — GitHub Actions self-hosted runner status (org & repo level), jobs, `_work` sizes, and alerts
- `GET /api/docker` — Docker container counts and `docker system df` summary
- `GET /api/history?metric=cpu&range=24h` — downsampled history (metrics: `cpu mem swap gpu gpuMem gpuTemp cpuTemp disk rx tx diskRead diskWrite agents`; ranges: `1h 24h 7d 30d`)
- `GET /api/forecasts` — disk-full and limit-burn ETAs


- `GET /api/usage` — per-project token usage (refreshed about once a minute)
- `GET /api/limits` — AI provider usage limits (cached 5m)
- `POST /api/limits/redeem` — spend one banked reset on the host (signed-in admin)
- `POST /api/limits/refresh` — force refresh provider limits (15s cooldown)
- `GET /api/stream` — Server-Sent Events stream (2s interval)
- `GET /api/alerts` — recent alerts and notification categories
- `GET /api/push/key`, `POST /api/push/{subscribe,unsubscribe,test}` — Web Push for this device
- `POST /api/storage/refresh` — rescan directory breakdown
- `POST /api/storage/cleanup` — run safe storage hygiene (`?dry=1` for dry run)

## Project layout

- `src/server.js`: HTTP server, API and SSE stream
- `src/collectors/`: one module per data source
- `src/history/`: tiered NDJSON metrics history
- `src/forecast/`: trend maths and the usage sampler behind ETAs
- `src/notify/`: alert rules, engine, Web Push and storage
- `src/public/`: the dashboard front end and service worker
- `scripts/storage-hygiene.py`: cleanup script
- `test/`: `node --test` suites

## License

[MIT](LICENSE)
