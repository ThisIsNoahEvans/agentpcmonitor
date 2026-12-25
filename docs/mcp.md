# Connect Grok to Agent PC Monitor

Use the monitor's existing port. The read-only MCP endpoint is available after starting or restarting the updated server. No extra packages are required.

## Give the bot a viewer key

Run this in the monitor checkout as the service user, with the same `APM_DATA_DIR` as the running service.

```sh
node src/transport/cli.js keys add --role viewer --label grok
```

Save the key in the bot's secret manager. Creating the first dashboard key enables sign-in on a previously open loopback dashboard. See [access and recovery](transport.md) if you also need an admin login. This is a dashboard viewer credential, so anyone holding it can also use the dashboard's viewer APIs. Revoke it with `node src/transport/cli.js keys revoke ID`.

## Choose one connection

**Streamable HTTP** works for clients that can set custom headers. Set the server URL to `http://127.0.0.1:3780/mcp` for a bot on the monitor host. For a remote bot use the monitor's HTTPS origin followed by `/mcp`. Send `Authorization: Bearer <viewer key>` on every request. A reverse proxy such as Cloudflare Access may also require its own service credentials. Browser cookies alone cannot authenticate to MCP. The endpoint uses stateless JSON responses to POST requests and does not open a GET event stream.

**Stdio** works for a client that launches a local subprocess. Set `APM_MCP_KEY` in the subprocess environment and optionally `APM_MCP_HOST` to the monitor origin without `/mcp` (default `http://127.0.0.1:3780`). Adapt the absolute path in this example to the checkout on the bot machine.

```json
{
  "mcpServers": {
    "agentpcmonitor": {
      "command": "node",
      "args": ["/absolute/path/to/agentpcmonitor/src/mcp/stdio.js"]
    }
  }
}
```

## Verify the connection

Ask Grok to call `list_machines`, then ask which GitHub runners are busy and which AI accounts reset next. Check the reported sample times. Offline PCs can retain old readings.

| Tool | What to ask for |
| --- | --- |
| `list_machines` | IDs, status, last seen, CPU, RAM, disk and available extensions |
| `machine_details` | A PC probe, or a host section such as hardware, processes, storage, Docker, T3 or forecasts |
| `github_runners` | Runner services, jobs, failures, GitHub status and workspace sizes |
| `ai_accounts` | Account limits, usage windows, reset times and stale flags |
| `ai_usage` | Token usage, projects and configured cost estimates |
| `fleet_report` | Fleet history, agents, analytics or management status, plus per-PC extensions such as health |
| `metric_history` | Host metric such as cpu for 1h, 24h, 7d or 30d |
| `run_timeline` | Host T3 runs over 24h or 7d |
| `worktrees` | Host worktree inventory |
| `alerts` | Recent alerts and thresholds |

Use `pcId` from `list_machines` where supported. The default is the host, except that `fleet_report` defaults to fleet aggregates. SSH probes have fewer readings. Runner detail normally comes from the host. Companion analytics can supply account summaries and usage. Missing data is reported as unavailable. The bot cannot force provider refreshes or run management commands.

Large results return `selectPaths` or `selectPath`. Repeat the call with one of those JSON Pointers as `path`. For arrays, pass `nextOffset` as `offset` until it is null. Each call reads the latest snapshot, so entries can move between pages.

Only connect a bot you trust with operational data. The endpoint filters common credential fields, process command lines and raw runner journal errors. Paths, account labels, project names, job names and thread titles may still contain sensitive or untrusted text.
