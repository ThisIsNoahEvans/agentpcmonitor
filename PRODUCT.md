# Agent PC Monitor

A self-hosted, zero-dependency Node and browser dashboard for people running T3 Code on multiple computers. Operators compare availability, resource pressure and threads needing input, then inspect one PC. The dashboard serves desktops and installed mobile web apps. Keep the comparison readable on a phone and operable by keyboard.

Linux hosts the monitor, history, alerts and optional actions. Remote PCs provide read-only samples over SSH. Always distinguish missing telemetry from zero activity and keep the scope of local controls visible.

## Scope

Every view (Overview, Agents, AI, Machine, Storage) is scoped by one global selector that sits above the views: **All PCs** or a single computer. There is no separate PCs tab.

- **All PCs** is the default when more than one PC is configured. Overview combines active work, attention (failures first, then waiting input, capacity and offline PCs), per-machine capacity and freshness. The other views compare the same signal across PCs. Every row drills into that PC in the current view.
- **The hub** (the machine running the monitor) keeps its detailed panels: hero history, runners, processes, worktrees, SMART, Docker, AI accounts and hygiene. Those panels and their controls appear only while the hub is in scope. Hub actions started elsewhere (the command palette, the `R` shortcut) switch the scope to the hub first.
- **A remote PC** shows only what it reported. Fields it did not send read “Not reported by <platform>” rather than zero. When a PC is offline, values are labelled “Last known”, with the sample time.
- Single-PC installs show the hub directly, with no selector.
- The scope persists in the URL (`#machine/peer-0`) and in local storage. Browser Back returns from a drilldown. `0` jumps to All PCs, and `[` / `]` step through the PCs.

Which signals each OS reports is decided by the collectors (#54/#55). The dashboard never infers a value that was not sent.

## Sections

Agents, AI, Machine and Storage are split into named sections (for example Machine: System, Runners, Worktrees, Services, History). One section shows at a time and is part of the URL (`#machine/local/runners`). Sections that do not apply to the current scope are left out. A dot marks a section that contains a current problem.

The bell in the header lists every current problem in the scope and opens the section that explains it.

## Feature slots

Optional fleet features (`history`, `agents`, `analytics`, `health`, `management`) ship as `src/public/fleet-NAME.js` ES modules that export `render(root, { snapshot, pcs, scope, view, selectPC })`. The shell gives each feature a stable root per view and assigns it to a section. `pcs` is already filtered to the scope, and `scope` is `'all'` or a PC id. A module that is missing or throws affects only its own root.

