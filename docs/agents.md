# Fleet agents: inbox, timeline and notifications

The Agents view and the Overview card show every machine together by default. The machine selector narrows both to one PC. The monitor's own PC (`local`) is always part of the fleet.

## What you get

- **Inbox.** One list of what needs a person: approvals, questions, stalled runs and failed runs, oldest wait first. Each item links straight to its thread in T3 Code when the machine reports a link. Without one the row says "No T3 link available". Items from a machine that stopped responding stay visible, dimmed and marked as last known, and are not counted as needing you now. A dismissed failed run leaves the inbox for good.
- **Activity timeline.** Waits, answers, starts, finishes, failures, stalls, disconnects, reconnects and resource warnings across the fleet, newest first, with filters and an hourly strip for the last 24 hours. It keeps the last 300 events in `fleet-agents.json` in `APM_DATA_DIR` and survives restarts. Run history from the last 24 hours backfills it on the first sample.
- **Notifications.** Each signal below becomes at most one push per episode. Pushes for one machine and kind that land within about ten seconds are grouped into one notification, and more than four at once become a single summary. A grouped notification opens the dashboard. A single one opens its thread.
- **Quiet hours, snooze and summaries,** described below.

## Signals

| Signal | Raised when | Holds for |
| --- | --- | --- |
| Needs you | A thread waits for an approval or an answer. A reminder follows once after 30 minutes. | none |
| Stalled | A running thread has not updated for `APM_STUCK_MIN` minutes (default 15) | none |
| Finished or failed | A run that lasted `APM_MIN_RUN_SEC` seconds (default 120) or longer finishes, or any run fails | none |
| Disconnected | A paired or SSH machine is offline or stale. A recovery notice follows. | 60 s |
| Memory | Pressure is high. Critical is a separate, later notice that replaces the warning. | 120 s warn, 30 s critical |
| Thermal | The hottest sensor is at least 90 °C (critical 100 °C), or macOS reports a CPU speed limit of 80% or lower (critical 50%) | 300 s warn, 60 s critical |
| Disk | The system volume is at least 90% full (critical 96%) | 60 s warn, 30 s critical |
| Battery | At most 15% left and not charging (critical 5%) | 60 s warn, 30 s critical |

Each condition fires once and clears only well below its trigger (for example, disk clears under 87%), so a reading that hovers does not repeat. A reading that is missing never raises a warning and never counts as fine.

### Which signals each OS can report

The machine table lists every signal per machine as `available`, `partial` or `unavailable`, with the reason in its tooltip.

| Signal | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Needs you, stalled | Needs T3 thread data | same | same |
| Approval or question, run outcome | Exact when a companion runs this module (it reads T3's database). Over plain SSH, completion is inferred from a thread ending and the outcome is shown as unknown. | same | same |
| Disconnect | Paired and SSH machines. Not applicable to the monitor's own PC. | same | same |
| Memory | PSI stall percentages (some 20% or full 5% warns, some 40% or full 15% is critical) | `memory_pressure` free percentage (15% or less warns, 8% or less is critical) | Memory use only: partial |
| Thermal | Thermal zones | CPU speed limit | ACPI zones where exposed |
| Disk | System volume | System volume | System volume |
| Battery | Only where the OS reports a charging state | same | same |

Memory use is the fallback when the OS gives no pressure reading: 92% warns and 97% is critical. A battery whose charging state is unknown is not judged.

## Duplicates with the host's own push

The host already notifies about its own T3 threads, memory, disk and run results, per device, using the categories on the Alerts sheet. For the `local` PC the engine still shows those events in the inbox and timeline, but marks the notification as `covered` and sends nothing. Every other machine is pushed once through the fleet `notify` function. Disconnects, battery and thermal readings are not covered by the host, so they are sent for every machine, the host included.

The host's **Daily digest** and the fleet **morning summary** never both send. When the digest is enabled and at least one device has opted in, other machines' lines are appended to the digest and the fleet sends no morning message of its own. Otherwise the fleet sends its own. The host's own events appear only in the digest.

## Quiet hours, snooze and summaries

These settings are fleet-wide and live in `fleet-agents.json`. They apply to pushes made by the fleet module, not to the host's per-device Alerts sheet.

- **Quiet hours** hold ordinary alerts between a start and end time in a time zone. Critical warnings (disk, memory, thermal or battery at their critical level) pass through unless you turn that off. Approvals and questions pass only if you turn that on. Held alerts stay in the notifications list, marked with the reason.
- **Snooze** for 1 hour, 4 hours or until 08:00 tomorrow, for everything, one category, or one machine. Critical warnings still pass a snooze.
- **Morning summary** at the time you set (default 08:00, or `APM_DIGEST_TIME`; `off` disables it; time zone `APM_DIGEST_TZ` or this PC's). It reports runs, asks, stalls, disconnects and warnings from the last 24 hours, plus what is waiting or unreachable now. A summary with nothing to say is not sent. A monitor that was off sends one catch-up, not one per missed day.
- **Overnight summary** when quiet hours end, listing what was held. If the morning summary falls within two hours after quiet hours end, they are sent as one message.

Snoozing everything or `summary` also pauses summaries. They send once snoozing ends if they are still due.

## Settings access and API

`POST /api/fleet/agents` takes JSON with an `op`. `state` and `summary-preview` are read-only. `snooze`, `quiet`, `bypass`, `summaries` and `ack` change settings, require the `admin` role, and are validated before use. Viewers see the settings read-only. The host server provides authentication, the CSRF check and same-origin enforcement.

The module sends no commands to any machine. It exports no `execute`, so a companion cannot be asked to do anything on its behalf, and it never calls `send`. Links shown to you come from each machine's thread report. Only `http` and `https` links are followed, and remote names and titles are always rendered as text.

## Data and files

- `pc.extensions.agents` (written by `collect()` on every machine): `{ v: 1, at, platform, t3: { available, reason }, runs, requests }` with up to 60 run outcomes from the last 24 hours and up to 60 pending requests. It opens T3's database read-only, caches for 15 seconds and reads `T3_STATE_DB` or `T3CODE_HOME`. Run records get a link from `APM_T3_WEB_URL` on that machine plus its T3 environment id, the same link the SSH probe builds. Active threads use the link from the machine's own thread report.
- `snapshot.fleet.agents` (written by `sample()` on the host): inbox, machine signals, timeline, notification log and settings. It contains no timestamps that change every tick, so it adds nothing to the live stream when nothing happened.
- `fleet-agents.json` in `APM_DATA_DIR`: settings, timeline, notification log, outbox and de-duplication state, written atomically with owner-only permissions. A corrupt file is ignored and replaced.

## Limits

- Stalled detection needs an update time on each running thread and cannot tell a slow tool call from a hung one.
- Over plain SSH there is no run outcome and no approval/question distinction. Those need a companion.
- Notification delivery depends on the `notify` function the host provides. A failed push is logged once and not retried.
- The inbox shows up to 80 items and the timeline the latest 150 events.
