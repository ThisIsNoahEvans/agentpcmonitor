# Access, pairing and companion PCs

This covers who can open the dashboard, how other PCs join the fleet, and how fleet modules plug into the server. The code is in `src/transport/` and the hooks are in `src/server.js`.

## When sign-in is required

| `HOST` | Dashboard keys exist? | `APM_AUTH` | Result |
| --- | --- | --- | --- |
| loopback (`127.0.0.1`, `::1`, `localhost`) | no | `auto` (default) | Open, as before. Use it only on this PC or behind something that authenticates, such as Cloudflare Access |
| loopback | yes | `auto` | Sign-in required |
| anything else (`0.0.0.0`, a LAN address) | either | `auto` | Sign-in required. With no keys yet, nobody can get in until you create one |
| any | any | `required` | Sign-in required |
| any | any | `access` | No sign-in for visitors that Cloudflare Access let through (see below). Everyone else needs a key |
| loopback | any | `off` | Open. The server refuses to start with `off` on a non-loopback `HOST` |

With `APM_AUTH=access`, set `APM_TRUST_PROXY` to the address `cloudflared` connects from (`127.0.0.1` if it runs here). A request is treated as an admin when it comes from that address, was HTTPS, and carries the `Cf-Access-Jwt-Assertion` header Access adds. The header's signature is not checked, so the proxy machine is trusted: every person your Access policy admits is an admin. Direct requests, for example from the LAN, still need a key.

With `auto`, creating the first key turns sign-in on within a second. You do not need to restart. If `auth.json` is damaged, sign-in stays on and no key works until you fix the file (see [Recovery](#recovery)).

Credentials are only accepted over a private connection:

- native TLS (`APM_TLS_CERT` + `APM_TLS_KEY`), or
- a connection from this machine, for example a browser on localhost or `cloudflared` relaying an HTTPS visitor (refused if the proxy reports `X-Forwarded-Proto: http`), or
- a reverse proxy listed in `APM_TRUST_PROXY` that reports `https`.

Plain `http://` from another machine gets `403 HTTPS required`. The session cookie is `HttpOnly` and `SameSite=Strict`. It also gets `Secure` when the visitor used HTTPS.

## Roles and what each route needs

| | Not signed in | viewer | admin |
| --- | --- | --- | --- |
| `/login`, `/api/auth/login`, `/api/auth/session`, `/api/health` (`{ok}` only), icons, manifest, `sw.js` | yes | yes | yes |
| Dashboard page and assets, `/api/stats`, `/api/stream`, every other GET | no (401, or a redirect to `/login`) | yes | yes |
| Your own push device: `/api/push/subscribe`, `unsubscribe`, `prefs`, `snooze`, `test`, `test-digest` | no | yes | yes |
| `POST /api/fleet/NAME` (except `management`) | no | yes; the module gets `role: 'viewer'` | yes; `role: 'admin'` |
| `POST /api/fleet/management` | no | no | yes. The server checks this before the module runs |
| Every other POST: actions, storage refresh and cleanup, limits refresh, `/api/push/thresholds`, key and companion management | no | no | yes |
| `send(pcId, payload)` from a fleet action (remote command) | no | no | yes, and only with `APM_REMOTE_COMMANDS=1` on the host and the module enabled on that companion |

With sign-in **off**, every request is treated as a local admin for the existing routes, as before. Fleet modules still get at most `viewer`. `management`, remote commands and key management through the browser are refused. Use the CLI instead.

Every POST from a browser session must be same-origin: `Origin` must match `Host`, or `Sec-Fetch-Site` must be `same-origin`. A cookie POST with neither header is refused. `/api/fleet/*` and `/api/auth/*` bodies must be `application/json`, so a cross-site form cannot trigger a preflight-free request. Scripts may send `Authorization: Bearer apm_…` instead of a cookie. CSRF checks do not apply to bearer requests, because browsers never attach that header on their own.

The machine actions keep their own gates on top of these (`APM_ENABLE_ACTIONS`, a loopback `Host`, a per-start token). See the README.

## Managing keys

On the host, as the account that runs the service (it uses the same `APM_DATA_DIR`):

```bash
node src/transport/cli.js keys add --role admin --label "Laptop"   # prints apm_… once
node src/transport/cli.js keys add --role viewer --label "Office TV"
node src/transport/cli.js keys list
node src/transport/cli.js keys revoke <id>        # signs out every browser that used it
node src/transport/cli.js sessions rotate         # signs out every browser; keys keep working
node src/transport/cli.js status
```

Sign in at `/login` with the key. Admins can also open **`/access`** to create and revoke keys, create pairing codes, see each companion's status and sign everyone out. The browser cannot remove the last admin key; use the CLI for that.

Keys are 256-bit random secrets. Only their SHA-256 hash is stored, in `auth.json` (mode 600) in `APM_DATA_DIR`. Browser sessions are HMAC-signed cookies that last 30 days. A session stops working when its key is revoked, when sessions are rotated, or when it expires, and an open live stream for it closes on the next tick. Failed sign-ins are limited to 10 per client and 100 in total per 15 minutes. Sign-ins, key and pairing changes, companion revocations and remote commands are appended to `access-audit.log`. The log records ids and outcomes but no secrets or command payloads.

## Companion PCs

A companion is an optional small Node process on another PC. It connects out to the host over HTTPS every 10 seconds, so the other PC needs no open port and no SSH server. It keeps reporting across sleep, Wi-Fi changes and new IP addresses, because the host identifies it by its paired id, not its address. SSH peers (`APM_SSH_PCS`) still work as before, and you can use both. See [SSH fallback](#ssh-fallback).

### Install

On the companion PC (Windows, macOS or Linux, Node 22.13 or newer):

```bash
git clone https://github.com/ThisIsNoahEvans/agentpcmonitor.git
cd agentpcmonitor
```

On the host, create a single-use pairing code. It expires after 10 minutes (`--minutes` accepts up to 60):

```bash
node src/transport/cli.js pair --label "Windows laptop"
```

Or use **Create pairing code** on `/access`. Then pair on the companion:

```bash
node src/transport/companion.js pair --host https://monitor.example.com --code ABCD-EFGH-JKLM-NPQR
node src/transport/companion.js run
```

The host URL must be `https://`. Plain `http://` is only accepted for `localhost`. For a self-signed certificate, set `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` and do not turn off verification. The config file holds the host, a stable id and the secret token. It is `companion.json` (mode 600) in:

- Linux: `~/.config/agentpcmonitor-companion/`
- macOS: `~/Library/Application Support/agentpcmonitor-companion/`
- Windows: `%APPDATA%\agentpcmonitor-companion\`

Set `APM_COMPANION_DIR` or pass `--dir` to use another folder. Run the companion as the user who runs T3, so it can read that user's T3 database.

Keep it running:

- **Linux:** copy `systemd/agentpcmonitor-companion.service` to `~/.config/systemd/user/`, then run `systemctl --user enable --now agentpcmonitor-companion`. Also run `loginctl enable-linger $USER` so it keeps running when you are logged out.
- **macOS:** create a LaunchAgent in `~/Library/LaunchAgents/` that runs `node /path/to/agentpcmonitor/src/transport/companion.js run` with `KeepAlive` and `RunAtLoad` set to true, then `launchctl load` it.
- **Windows:** create a Task Scheduler task that runs at log on: `node.exe C:\path\to\agentpcmonitor\src\transport\companion.js run`. Set it to restart on failure.

### Status on the dashboard

Each companion appears in `snapshot.pcs` with the stable id `c-<uuid>`. The id survives re-pairing and companion restarts. The entry also has:

| Field | Meaning |
| --- | --- |
| `status` | `connecting` (paired, never reported), `online` (reported within 30 s), `stale` (within 2 min), `offline` (older; the last report stays, dated by `seen`) |
| `seen` | epoch ms of the last report (absent until the first one) |
| `transport` | `companion`, or `ssh` while the [SSH fallback](#ssh-fallback) is supplying the data |
| `label` | the name given at pairing |
| `commands` | module names this companion accepts commands for (absent when none) |
| `extensions` | `{ NAME: … }` from its fleet modules' `collect()` (absent when none) |

The report fields themselves come from `probe()` in `src/collectors/pcProbe.js`. Which signals each OS provides is decided there (#55). Anything a PC does not report is left out rather than set to zero, and `null` means the PC reported that the value is unavailable.

The `transport` field marks how the data arrived. On every platform the companion reports `status`, `seen` and the `probe()` fields. Extensions appear only for modules that exist on that PC.

### SSH fallback

If a PC is both an SSH peer and a companion, with the same hostname (compared without the domain), it appears once, under its companion id. While the companion is online, its report is used. When the companion is not online and the SSH peer is, the SSH data is shown under the companion's id with `transport: 'ssh'` and `companion: { status, seen }`. This helps, for example, when a laptop's companion is blocked by a captive portal but SSH over a VPN still works.

### Update

On each companion: `git pull`, then restart the service. Pairing is kept. On the host: `git pull` and restart. Companions reconnect on their own within about a minute (the backoff tops out at 60 s). After a host restart, a companion resends its extensions on its next report.

### Remote commands (off by default)

A fleet action can call `send(pcId, payload)` to run the same module's `execute({ payload, now })` on a companion. A command runs only if all of these hold:

1. The host has `APM_REMOTE_COMMANDS=1`.
2. The request comes from a signed-in **admin**. Sign-in being off never counts.
3. The companion was started with `--allow-commands NAME[,NAME]` (or `APM_COMPANION_COMMANDS`), the module is present on that PC and it exports `execute`.
4. The companion is online, the payload is under 64 KiB, and fewer than 20 commands are waiting.

Commands time out after 30 s. A companion with no allowed commands never polls for them. Every attempt is written to `access-audit.log` with its outcome, but not its payload.

## Fleet module hooks (for feature owners)

The server loads `src/fleet/NAME.js` for each NAME in `history`, `agents`, `analytics`, `health` and `management`. It skips a missing file silently. A file that fails to import is logged and shown as `snapshot.fleet[NAME] = { error }`. All exports are optional:

| Export | Runs on | Called | Result |
| --- | --- | --- | --- |
| `collect({ pc, now })` | host and companions | in the background every 30 s (10 s timeout), never in the poll | `pc.extensions[NAME]`; the last good value is kept on failure |
| `sample({ snapshot, now, dataDir, notify })` | host | each poll, after `snapshot.pcs` is complete (waits at most 1.5 s, never overlaps) | `snapshot.fleet[NAME]` |
| `action({ body, role, send, now, snapshot })` | host | `POST /api/fleet/NAME` with a JSON body | the JSON response. Throw an error with `status` 4xx to return that status |
| `execute({ payload, now })` | companion | for `send()` | the command result (25 s timeout) |

`dataDir` is `APM_DATA_DIR/fleet/NAME/` (mode 700). `notify({ title, body, tag, url, category, urgent })` sends Web Push to subscribed devices that have `category` turned on (`system` by default; must be an existing Alerts category). It respects snoozes and quiet hours and is limited to 30 per module per hour. `url` must be a same-origin path. `role` is `'admin'` or `'viewer'`. Check it before changing anything.

### Size budgets

| What | Limit | Notes |
| --- | --- | --- |
| `collect()` output per module per PC | 512 KiB JSON | Larger results are rejected and the last good value is kept. Keep summaries here and serve detail through `action()` |
| `sample()` output per module | 512 KiB JSON | |
| Companion report | 4 MiB | pc plus every module's extensions. Extensions are uploaded only when they change |
| `action()` request / response | 256 KiB / 2 MiB | |
| Command payload / result | 64 KiB / 1 MiB | |

### What clients receive

`/api/stats` and the SSE `init` event carry the whole snapshot, including `pcs[].extensions` and `fleet`. SSE `tick` events keep bounded payloads:

- `tick.pcs`, when present, lists every PC **without** `extensions`. `pc.seen` changes on every report, so extensions are not resent with it.
- `tick.pcExtensions = { pcId: extensions | null }` lists only the PCs whose extensions changed. `null` means they were removed. Keep each PC's previous `extensions` otherwise.
- `tick.fleet = { NAME: value | null }` lists only the modules whose `sample()` output changed. Merge it into `snapshot.fleet`.

## Recovery

| Problem | Fix |
| --- | --- |
| Lost every admin key | On the host: `node src/transport/cli.js keys add --role admin` |
| A key or a laptop with a session leaked | `keys revoke <id>`. To be sure, also run `sessions rotate` |
| A companion was lost or stolen | `/access` → Revoke, or `cli.js companions revoke c-<id>`. Its token stops working at once |
| Companion logs "host refused this companion" | It was revoked, or the host's `auth.json` was replaced. Create a new code and run `companion.js pair` again. It keeps its id, so its history stays in one row |
| `auth.json` is damaged (status shows DAMAGED; nobody can sign in) | Stop the service, move the file aside, start again, then create new keys and re-pair companions. Do **not** set `APM_AUTH=off` on a non-loopback host. The server refuses to start that way |
| Locked out by the sign-in rate limit | Wait 15 minutes, or restart the service |
| Need the old open dashboard back | Revoke every key with `keys list` and `keys revoke`, keep `HOST` loopback, and protect the URL another way (Cloudflare Access) |

### Remote Linux runners

For detailed GitHub runner status, install the runner reporter on the Linux machine under the account that owns the runner services. Use Node 22.13 or newer. Place the release in `~/.local/share/agentpcmonitor`, copy `systemd/agentpcmonitor-runners.service` to `~/.config/systemd/user/`, then run `systemctl --user daemon-reload` and `systemctl --user enable --now agentpcmonitor-runners.service`. The reporter needs no dashboard credentials or listening port. Use a dedicated installation without the dashboard’s .env.

On the dashboard host, verify key-based SSH and the host key, add the SSH destination to `APM_RUNNER_PEERS` in .env (comma-separated), and restart the dashboard. Add the same destination to `APM_SSH_PCS` for machine metrics. Use unique registered runner names across hosts. Reports refresh every ten seconds. Keep clocks synchronized, since samples older than 35 seconds are excluded with a warning. Remote runners have no restart controls.
