<img src="assets/icon.svg" width="64" height="64" alt="">

# Agent PC Monitor

Zero-dependency local web dashboard for monitoring this T3 Code server (CPU, per-thread load, RAM/Swap, NVIDIA GPU, thermal sensors, disk/network I/O, GitHub Actions self-hosted runners, active T3 Code agents & worktrees, top processes, and storage hygiene).

## Running Locally

```bash
npm start
# listens on http://0.0.0.0:3780 (override with PORT / HOST)
```

No authentication is required — intended for local / LAN use.

## Systemd User Services

Unit files live in `systemd/` and can be installed into `~/.config/systemd/user/`:

- `agentpcmonitor.service` — keeps the dashboard running on port `3780`
- `t3-storage-hygiene.timer` / `.service` — runs `scripts/storage-hygiene.py` every 6 hours to clean orphaned `/var/tmp/t3-tmp/claude-1000/*` worktree temp directories, stale `node-compile-cache` files, inactive build/package caches, and idle GitHub Actions runner `_work/<repo>/` checkouts, `_work/_temp`, old `_diag/` logs (>14d), and superseded `_dl/*.tar.gz` archives (never touching busy runners or runner config/credentials).

## Manual Storage Hygiene

```bash
npm run hygiene:dry   # preview reclaimable space
npm run hygiene       # run safe cleanup
```

## API Endpoints

- `GET /api/health` — service health & uptime
- `GET /api/stats` — full JSON telemetry snapshot + 3-minute history
- `GET /api/runners` — GitHub Actions self-hosted runner status, jobs, `_work` sizes, and alerts
- `GET /api/stream` — Server-Sent Events stream (2s interval)
- `POST /api/storage/refresh` — rescan directory breakdown
- `POST /api/storage/cleanup` — run safe storage hygiene (`?dry=1` for dry run)
