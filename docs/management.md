# Remote maintenance

The management fleet module lets an admin run a short list of maintenance operations on one
named machine from the Machine view. It is off everywhere until you turn it on, and each
operation must also be allowlisted on the machine that will do the work.

Files:

- `src/fleet/management.js`: the fleet module (`collect`, `sample`, `action`, `execute`).
- `src/fleet/management-system.js`: the real OS calls (`ps`, signals, `systemctl`/`launchctl`, `git`, fixed task commands, UDP magic packet).
- `src/public/fleet-management.js`: the Machine-view panel (`render`).
- `test/fleet-management.test.js`, `test/fleet-management-ui.test.js`: tests with fakes.

## Operations

| Operation | What it does | Linux | macOS | Windows |
| --- | --- | --- | --- | --- |
| `service-restart` | Restarts one allowlisted service | `systemctl --user restart` | `launchctl kickstart -k gui/<uid>/<label>` | Unavailable |
| `process-stop` | SIGTERM, then SIGKILL after 5 s, for one runaway process the monitor user owns | `ps` + signals | `ps` + signals | Unavailable |
| `storage-cleanup` | Deletes files older than N days under an allowlisted root | Yes | Yes | Yes |
| `monitor-update` | Fast-forwards the monitor's git checkout to a signed commit | Yes | Yes | Yes |
| `maintenance` | Runs a predefined task (table below) | All tasks | Docker, npm | Docker, npm |
| `wake` | Sends a Wake-on-LAN packet from the host to an offline machine | Host side | Host side | Host side |

Each machine reports what it supports. Operations it cannot do are listed in the panel as
unavailable, with the reason (`Not supported on win32`, `No services allowlisted`, and so on).
Nothing here accepts a command string. The only things that run are the operations above,
called with fixed argv through `execFile`.

Predefined maintenance tasks:

| Id | Command |
| --- | --- |
| `docker-builder-prune` | `docker builder prune --force` |
| `npm-cache-verify` | `npm cache verify` |
| `journal-vacuum` | `journalctl --user --vacuum-time=14d` (Linux only) |

## Configuration

Set these on the machine that does the work: the host for itself, or each paired companion.

| Variable | Meaning |
| --- | --- |
| `APM_MANAGEMENT=1` | Turns management on for this machine. Anything else leaves it off. |
| `APM_MANAGEMENT_SERVICES` | Comma list of service names (systemd user units or launchd labels) that may be restarted. |
| `APM_MANAGEMENT_CLEANUP` | Comma list of `name=path[:days]` cleanup roots, for example `npm=~/.npm/_cacache:14`. The default age is 7 days. `/`, your home directory and anything above it are rejected. |
| `APM_MANAGEMENT_TASKS` | Comma list of predefined task ids. |
| `APM_MANAGEMENT_UPDATE=1` | Allows `monitor-update`. `APM_MANAGEMENT_UPDATE_REF` picks the ref (default `origin/main`). `git verify-commit` must pass, so set up `gpg.ssh.allowedSignersFile` (or GPG trust) for the signing keys you accept. |
| `APM_MANAGEMENT_RUNAWAY_CPU` | CPU percent at which a process counts as runaway (default 80). |
| `APM_MANAGEMENT_RUNAWAY_MEM_MB` | Resident memory at which a process counts as runaway (default 4096). |
| `APM_MANAGEMENT_WOL_MAC` | This machine's MAC address. It is advertised to the host so the host can wake it later. `APM_MANAGEMENT_WOL_BROADCAST` sets the broadcast address (default `255.255.255.255`). |

Host only:

| Variable | Meaning |
| --- | --- |
| `APM_MANAGEMENT_WOL=1` | Lets the host send Wake-on-LAN packets to machines whose MAC it learned while they were online. The learned addresses are kept in `<data dir>/management-wake.json`. |

## Who can do what

- Only requests with the `admin` role can preview, confirm, cancel or read the audit log.
  Viewers are refused, and the refusal is audited. The server enforces authentication and
  CSRF before it calls `action`.
- A request names exactly one machine by `pc.id`. `all`, empty or unknown ids are refused.
- Remote machines must be paired companions that report `extensions.management`. SSH-only
  peers never get commands. The host manages itself in process, and only when it has
  `APM_MANAGEMENT=1` too.
- Machines that are offline, stale or connecting are refused, except for `wake`, which needs
  the machine to be offline.

## Flow and replay protection

1. **Preview.** `POST /api/fleet/management` with `{op:"preview", pcId, kind, target}`. The host
   checks role, machine and advertised support, then sends `{phase:"preview"}` with a fresh
   nonce and expiry to the target. The target checks its own allowlist, builds the exact plan
   (for example the file list and sizes for a cleanup, or the PID, command and start time for a
   process), keeps it under a single-use token for 2 minutes, and returns a summary. The host
   stores a single-use preview id for 2 minutes and returns the summary with the machine's
   hostname as the confirmation phrase.
2. **Confirm.** `{op:"confirm", previewId, pcId, confirmText}`. The preview id is removed on
   first use, so a second confirm fails even when the first was refused. `pcId` must match and
   `confirmText` must equal the hostname. The host sends `{phase:"run", token, digest}`. The
   target consumes the token, checks that the kind, target and plan digest match, and runs only
   the plan it previewed:
   - cleanup deletes only previewed files whose size and modification time are unchanged and
     whose real parent directory is still inside the root (symlinks are never followed);
   - process stop refuses if the PID now has a different start time, name or owner;
   - update refuses if `HEAD` moved, verifies the signature again, merges with `--ff-only` to
     the previewed SHA, and checks that `HEAD` landed there. Restart the monitor afterwards
     (allowlist its service to do that from the panel).
3. **Cancel.** `{op:"cancel", previewId}` drops a pending preview.
4. **Audit.** `{op:"audit", limit}` returns the latest host entries (admin only).

The target also refuses reused nonces, expired requests and requests that expire too far in
the future.

## Audit log

Each attempt is appended as JSON lines to `<data dir>/management-audit.log` (mode 0600) on the
host (`side:"host"`) and on the target (`side:"target"`). Entries record the time, role,
machine, operation, a short target summary (service name, cleanup root, task id or PID) and
the result: `previewed`, `ok`, `refused`, `failed` or `error`, with a reason. File lists, command
output and plan contents are not logged.

## Snapshot data

- `pc.extensions.management` (from `collect`, cached for 30 s): `{version, enabled, platform,
  ops: {<kind>: {supported, reason?, targets?}}, wake}`. Runaway process candidates are listed
  as targets of `process-stop`. Cleanup targets show names and ages, never paths.
- `snapshot.fleet.management` (from `sample`): `{version, hostWake, machines: {<pc.id>:
  {available, reason?, wake, platform?}}, pending}`.

## UI

The panel renders only in the Machine view. With All PCs selected it shows a machine picker
and the availability of each machine, with no action buttons. With one machine selected it
lists every operation, as buttons where allowed and with the reason where not. A preview opens
a confirmation box. Its Run button stays disabled until you type the hostname. Repaints from
live updates are skipped while nothing relevant changed, so they do not wipe a half-typed
confirmation. Switching machines drops any pending preview.

## Integration notes

- The panel sends `X-APM-CSRF` from `<meta name="apm-csrf">` when the shell provides it. If the
  server uses a different CSRF mechanism, change `csrfHeaders()` in `src/public/fleet-management.js`.
- `action` returns `{ok:false, status, error}` on refusal. The server may use `status` as the
  HTTP status.
- `send(pcId, payload)` must deliver only to the paired companion with that id and resolve to
  the companion's `execute` result.
