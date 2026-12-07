<img src="assets/icon.svg" width="64" height="64" alt="">

# Agent PC Monitor

Zero-dependency local web dashboard for monitoring this T3 Code server (CPU, per-thread load, RAM/Swap, NVIDIA GPU, thermal sensors, disk/network I/O, GitHub Actions self-hosted runners, active T3 Code agents & worktrees, top processes, and storage hygiene).

## Running Locally

```bash
cp .env.example .env   # optional: customize HOST, PORT, paths, etc.
npm start
# listens on http://127.0.0.1:3780 by default (override with HOST / PORT in .env)
```

The server has no authentication of its own. Use it on a trusted LAN, or behind something that does (such as Cloudflare Access) when it is exposed.

## iPhone app and notifications

iOS only delivers web push to a site served over HTTPS and added to the Home Screen (iOS 16.4+). Here that is the Cloudflare Tunnel hostname, protected by Cloudflare Access.

1. Open the HTTPS address in Safari and sign in.
2. Share → **Add to Home Screen**.
3. Open the new app, tap **Alerts** → **Turn on notifications**, then **Send test**.

Each device picks its own categories:

| Category | Notifies when |
| --- | --- |
| Agent needs you | A T3 Code thread is waiting for an approval or an answer |
| Agent finished or failed | A run of 2+ minutes completes, any run fails, or a scheduled task fails (subagents excluded) |
| AI limits | An account passes 90%, hits its limit, becomes available again, or needs signing in |
| GitHub runners | A job fails, or a runner is down, offline on GitHub, or restarts |
| System | Memory ≥92%, swap ≥80%, CPU ≥95% for 15 min, hot CPU/GPU/NVMe, T3 Code down, PC restarted |
| Storage | A disk passes 90%, then 96% |
| Docker | A container is unhealthy or crash-looping, or the daemon stops responding |

Most readings must persist before they fire, and each fires once until it recovers. More than four at once arrive as one summary. Thresholds are in `src/notify/rules.js`. `APM_MIN_RUN_SEC` changes the 2-minute run threshold.

Notifications are sent from this PC, so none can arrive while it is off or has no internet. Keys, subscriptions and alert history are in `~/.local/share/agentpcmonitor/` (`APM_DATA_DIR`).

## Systemd User Services

Unit files live in `systemd/` and can be installed into `~/.config/systemd/user/`:

- `agentpcmonitor.service` — keeps the dashboard running on port `3780`
- `t3-storage-hygiene.timer` / `.service` — runs `scripts/storage-hygiene.py` every 6 hours to clean orphaned `/var/tmp/t3-tmp/claude-1000/*` worktree temp directories, stale `node-compile-cache` files, inactive build/package caches, idle GitHub Actions runner `_work/<repo>/` checkouts, `_work/_temp`, old `_diag/` logs (>14d), superseded `_dl/*.tar.gz` archives, and (only when no runner is busy) `docker builder prune -f --filter until=72h` + `docker image prune -f`. Never touches busy runners, runner config/credentials, Docker volumes, `~/Android/Sdk`, or `~/.local/share/jdk`.

## Manual Storage Hygiene

```bash
npm run hygiene:dry   # preview reclaimable space
npm run hygiene       # run safe cleanup
```

## Tests

```bash
npm test
```

## API Endpoints

- `GET /api/health` — service health & uptime
- `GET /api/stats` — full JSON telemetry snapshot + 3-minute history
- `GET /api/runners` — GitHub Actions self-hosted runner status (org & repo level), jobs, `_work` sizes, and alerts
- `GET /api/docker` — Docker container counts and `docker system df` summary
- `GET /api/limits` — AI model provider usage limits (Claude 1/2, Codex, Antigravity 1/2; cached 5m)
- `POST /api/limits/refresh` — force refresh provider limits (15s cooldown)
- `GET /api/stream` — Server-Sent Events stream (2s interval)
- `GET /api/alerts` — recent alerts and notification categories
- `GET /api/push/key`, `POST /api/push/{subscribe,unsubscribe,test}` — Web Push for this device
- `POST /api/storage/refresh` — rescan directory breakdown
- `POST /api/storage/cleanup` — run safe storage hygiene (`?dry=1` for dry run)
