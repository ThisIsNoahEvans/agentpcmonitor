# Machine telemetry

The fleet always includes the hub as `local`. Existing `APM_SSH_PCS` configurations continue to work. SSH IDs now derive from the exact destination or SSH alias, so reordering or inserting entries leaves existing IDs intact. Migrate any saved `peer-N` selection by resolving its old position against the old configuration. Renaming an alias creates a new ID. Paired companions should use their pairing IDs.

The hub uses its receipt time for SSH reports. Each peer starts as `connecting`, changes to `online` after a successful sample and becomes `offline` after a failed attempt. An otherwise online sample over 30 seconds old is `stale`. Failed refreshes retain the last report and its original `seen` timestamp. Use online samples for live totals. The hub starts at most four SSH reads concurrently and retries each target about every 15 seconds on active ticks. Each connection has a nine-second deadline.

## SSH migration

The existing SSH mode sends a self-contained Node program to `node -` and requires an SSH account trusted to run that program. For a dedicated telemetry key, install `src/collectors/pcProbe.js` as `pcProbe.mjs` on the peer in a location protected from modification by the telemetry key. Configure the peer's SSH server to restrict that key to a fixed command such as the following OpenSSH authorized_keys entry, replacing the paths and public key as appropriate.

```text
restrict,command="/usr/bin/node /opt/agentpcmonitor/pcProbe.mjs" ssh-ed25519 PUBLIC_KEY
```

The fixed command ignores the original SSH command and input. Replace the installed file when updating the peer. Use the account with read access to the intended T3 state. The probe opens the database read-only and uses fixed telemetry commands with time and output limits. It reports process basenames and worktree paths. Command-line arguments and environment values are excluded. Installed tools are inferred from executable files on PATH without running those tools.

Set `T3_STATE_DB` or `T3CODE_HOME` on the machine being probed to override the standard `~/.t3/userdata/statev2.sqlite` path. Set `APM_T3_WEB_URL` on that machine to the HTTP(S) origin of its reachable T3 web UI. The probe combines that origin with the local T3 environment ID and thread ID. Links remain null when either input is unavailable.

## Coverage

| Signal | Linux | macOS | Windows |
| --- | --- | --- | --- |
| CPU, RAM, system volume | Node | Node | Node |
| GPU | NVIDIA SMI or sysfs driver telemetry | Apple IOAccelerator utilization where exposed | CIM adapter inventory |
| Memory pressure and compression | PSI and zram device 0 | Memory pressure free percentage and compressor occupancy | Unavailable |
| Thermal | Thermal zones | CPU speed limit where exposed | ACPI zones where exposed |
| Battery | Power supply capacity, charging state, health and cycles where exposed | Power source, battery controller design and nominal capacity, cycles | CIM capacity and charging state, optional WMI design/full capacity |
| Processes | ps CPU and RSS | ps CPU and RSS | CIM formatted processor time and working set |
| Worktree attribution | Process working directories through procfs | Process working directories through lsof | Unavailable |

CPU uses a roughly 750 ms machine sample. Process CPU uses platform-native accounting intervals. RSS sums may include shared pages. A worktree aggregate covers only accessible working directories among the 64 sampled processes. A thread receives the worktree estimate only when it is the sole reported active thread associated with that path. Shared or unobserved attribution remains null. T3 activity reports up to 100 running or waiting threads, with waiting taking precedence.

Null means unavailable. An empty thread array means the database was readable and reported no active threads. SSH limits and usage remain unavailable. The hub carries through those values from its existing collectors.
