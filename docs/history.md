# Fleet history and workload placement

Machine and Overview show the last 24 hours for the PCs in the current fleet selection. **All PCs** compares machines over the same time window and percentage scale. Selecting a machine filters the history and workload candidates. The CPU, memory and disk ranges summarize the observed values for each chart. Expand availability events to see when the hub recorded a status change, a gap or suspend evidence.

## Availability and retention

The hub records CPU, RAM and monitored-volume disk usage once every 15 minutes. It also records availability transitions and breaks in observation. Values are absent when a PC is offline, stale or connecting. A poll gap over two minutes or a hub restart breaks the history so the charts avoid joining samples across an unobserved span.

**Unreachable** means the fleet transport reported the PC offline. A Linux host or companion that runs the history collector can detect suspend after waking by comparing the change in Linux boot uptime with the change in Node's monotonic clock. A difference of at least five seconds within the same collector process is recorded as sleep evidence. It gives an approximate total duration and may overlap a longer communication outage. A restart, SSH-only peer, non-Linux platform or unreadable uptime leaves the cause of missed observations unknown.

The hub writes `fleet-history-v1.json` under its existing data directory via atomic replacement. Retention is seven days, with at most 1,024 records per PC and 64 PC histories. Current machines take priority when capacity is exceeded. Removed machines age out and reappearing stable IDs recover retained history. Records contain resource readings, timestamps, availability and monitored volume information. Thread details, provider accounts and tool inventories are excluded from the file.

## Disk forecast

The forecast uses the robust median slope of recent readings for the monitored volume. It needs six readings spanning at least two hours. An outage, observation gap, volume or capacity change, or drop of at least 2% of capacity starts a new trend. Growth below 0.01% of capacity per hour is labelled as no sustained growth. The estimate assumes the observed growth rate continues and uses the capacity reported by the PC. Actual writable space can differ due to filesystem reservations or quotas.

## Workload recommendations

Enter an OS, tool name and minimum free disk to compare candidates. The initial disk requirement is 10 GiB. A known mismatch, insufficient disk, unavailable machine or known exhausted allowance for the requested provider excludes the PC. A missing required capability or disk reading places a PC under **Requirements need verification**. Provider names and tool names match case-insensitively. The provider comparison uses current account telemetry and the tighter of the reported usage windows per account, then the best available account. A provider headroom reading alone does not establish tool availability.

The ranking weighs available disk, CPU load, memory and thermal pressure, active agent threads, provider allowance and battery state. RAM utilization is a fallback when pressure is unavailable. Tool inventories, provider limits, pressure and battery depend on the collector and machine; absent readings are labelled unknown. The current hub's provider limits can be used for its local PC only. No work is scheduled or sent to machines by this panel.

## Integration

The host calls `src/fleet/history.js` through the optional fleet hooks and publishes summaries as `snapshot.fleet.history`. Linux suspend detection uses only the local read-only `/proc/uptime` signal in `collect()`. The file store stays on the hub and has no feature-specific API or mutation handler. The shell imports `src/public/fleet-history.js` and passes the selected PC scope. The history fixtures can run without a hub, SSH peer or companion.
