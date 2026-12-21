# Fleet AI analytics

The AI view defaults to the fleet. Selecting a machine shows its collected records and allowances. A peer needs the analytics collector running under the account that owns the provider data. SSH-only probes, inaccessible logs and unsupported providers can leave gaps. Offline peers contribute last-known records while those records remain in the fleet snapshot. Their allowance readings are marked stale.

## Sources and attribution

- Detailed token usage reads local Claude Code and Codex JSONL logs for enabled T3 provider instances on macOS, Linux and Windows where the configured paths are readable. Claude uses assistant message IDs. Codex uses deltas of cumulative counters and the model reported by turn context. Overlapping copies of the same provider events count once. Allowances reuse the existing provider limits collector, so allowance coverage can differ from token coverage.
- Project attribution uses T3 project roots and worktree paths when the local projection database is readable. Equal project titles are grouped. Provider names identify the emitting driver. Model labels and session IDs come from the logs.
- Set `ANALYTICS_ATTRIBUTION` on the hub to map provider sessions to T3 thread IDs or titles, tasks and confirmed merged PRs. Use the key shown under **Provider sessions**. The optional `project` field overrides local project attribution. Unmapped dimensions remain Unknown. The monitor has no source for automatically confirming PR merge state or inferring how to divide a session among several tasks.

```sh
ANALYTICS_ATTRIBUTION='{"Codex/session-id":{"thread":"thread-id","task":"Issue #57","mergedPR":"owner/repo#99","project":"agentpcmonitor"}}'
```

## Shared allowances and cost

Set `ANALYTICS_ACCOUNT_GROUPS` on each participating machine to map its local T3 provider instance ID to a common operator-chosen alias. Use different aliases for distinct accounts of the same provider. Explicit aliases prevent reusing a provider instance ID across machines from accidentally merging different subscriptions. The fleet picks the freshest usable reading per provider, alias and window. Groups affect allowances only. Use labels that contain no email addresses or credentials.

```sh
ANALYTICS_ACCOUNT_GROUPS='{"codex":"work-subscription"}'
ANALYTICS_RATES='{"Codex/example-model":[2,8,0.2,0],"Claude":[3,15,0.3,3.75]}'
```

Set `ANALYTICS_RATES` on the hub. Each array contains USD per million input, output, cache-read and cache-write tokens. The values above are illustrative. A provider/model rate takes precedence over a provider rate. Estimates exclude unpriced events and report their count. Subscription fees, actual invoices and provider-side credits are outside the estimate. Totals use rolling 24-hour, 7-day and 30-day periods. Model history groups events by UTC date.

## Forecasts and signals

Forecasts extrapolate from two fresh samples at least five minutes apart within the same reset window. The estimate is shown when the measured rate reaches the allowance before the known reset. A restart clears the baseline. Disconnected, stale or expired readings do not generate forecasts.

The spend signal compares the last 24 hours with the previous seven 24-hour periods. It requires an estimated cost of at least USD 1 and three times the previous daily average, with fresh readable sources and priced events. A session with at least 20 recorded usage events or an attributed task with at least three sessions in 24 hours is highlighted for inspection. Either can reflect ordinary work.

The collector retains up to 4,000 recent events per machine in the snapshot. A cap indicator marks partial coverage. Raw log content, working directories and credentials are excluded from analytics payloads. The feature exposes telemetry through the existing authenticated snapshot and has no action endpoint.
