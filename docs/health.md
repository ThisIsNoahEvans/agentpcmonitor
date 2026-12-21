# Fleet health

The Machine and Storage panels use the dashboard’s shared machine selector. The combined scope displays a section for every machine, including machines without health data. A retained sample shows its collection time. Development links are disabled whenever the machine is offline, stale, or connecting.

Each host or companion runs the same collector and attaches its latest result under `pc.extensions.health`. The first read can return unavailable while the scan starts. Collection runs in the background at most once every two minutes. The extension has no action or remote execution endpoint.

## Configuration

Set environment variables on the machine doing the collecting.

| Variable | Behaviour |
| --- | --- |
| `APM_HEALTH_REPOS` | Platform path-delimited list of additional absolute directories in local Git repositories. The collector also checks its working directory and samples one checkout from up to four T3 projects under `T3CODE_HOME/worktrees`. |
| `APM_HEALTH_LINK_IP` | Optional literal IP assigned to a local network interface. A link is shown only for a matching or compatible wildcard listener that responds to an HTTP HEAD request on that IP. Omit this setting to show ports without links. The browser must be able to route to the address. |
| `APM_HEALTH_GITHUB=1` | Enables PR reads through an authenticated `gh` CLI, for canonical GitHub.com origins only. The most recently updated matching PR is reported. Cross-repository matches are marked ambiguous. The read sends repository and branch names to GitHub. |
| `T3_SERVICE_NAME` | Linux user service to query, defaulting to `t3code.service`. |

## Platform support and limits

| Signal | macOS | Linux | Windows |
| --- | --- | --- | --- |
| Development listeners | `lsof` | `ss` | `netstat` and `tasklist` |
| T3 and Actions runners | Process-name matches | Process-name matches and systemd user status for T3 | Process-name matches |
| Docker | Docker Desktop user socket | Default local daemon socket | Default local engine pipe |
| Git, npm and pip cache sizes | Local Git and filesystem | Local Git and filesystem | Local Git and filesystem |
| Xcode and simulators | DerivedData, Archives and CoreSimulator | — | — |

Development server discovery looks for recognizable runtime names. A missing tool, restricted process visibility, HTTPS-only endpoint, or unrecognized runtime can leave a server unreported or unverified. Probes only reach enumerated local TCP listeners, send a fixed header without credentials, and do not follow redirects. The collector does not open listening sockets or expose local paths as links. HTTP verification measures access from the collector, while browser access depends on routing and firewall configuration.

The Git scan reads at most eight roots and twelve checkouts. Status counts porcelain entries, including untracked paths. Ahead counts and merge checks use existing tracking refs without fetching. Merge status uses commit ancestry against the locally recorded origin default branch. Squash merges may require manual confirmation. Stale means the HEAD commit is at least 14 days old. Checkouts with no upstream, unavailable refs, or unavailable GitHub data show unknown values.

Checkout sizes indicate the apparent bytes in the scanned tree. They are rough reclaim estimates and can differ from physically freed space because of hard links and filesystem sharing. Symlinks are skipped. A duplicated dependency install means a linked worktree and its main checkout both contain a measured `node_modules` directory. It does not establish that package contents match. Checkout totals already include dependencies. Partial scans show lower bounds. Missing or unmeasured paths show unavailable.

Command timeouts are 1.5 seconds with a 256 KiB output cap. At most 24 listener candidates are probed. Repository and filesystem scans share a nine-second work budget checked between operations, and filesystem measurements cap entries and depth. Collection reads local state without changing repositories, stopping services, or deleting files.
