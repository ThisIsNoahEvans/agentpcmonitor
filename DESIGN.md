---
name: Agent PC Monitor
description: Compare computers and inspect the selected PC.
colors:
  accent: '#1a4be0'
  accent-bg: '#eaf0ff'
  surface: '#ffffff'
  surface-2: '#f1f4f9'
  text: '#151921'
  muted: '#596577'
  line: '#dfe3e9'
  ok: '#047454'
  warn: '#a35205'
  bad: '#b51d26'
typography:
  summary:
    fontFamily: '"Mona Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: clamp(2.2rem, 3.4vw, 4rem)
    fontWeight: 500
    lineHeight: 1.15
    letterSpacing: -.04em
  title:
    fontFamily: '"Mona Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 1.65rem
    fontWeight: 550
    letterSpacing: -.035em
  body:
    fontFamily: '"Mona Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 1rem
    fontWeight: 400
    lineHeight: 1.35
  meter:
    fontFamily: '"Geist Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace'
    fontSize: .94rem
    fontWeight: 500
rounded:
  radius: 7px
  radius-sm: 5px
spacing:
  gap: 12px
  pad: 14px
components:
  button:
    rounded: '{rounded.radius-sm}'
    textColor: '{colors.text}'
    padding: 6px 12px
    backgroundColor: '{colors.surface-2}'
  primary:
    rounded: '{rounded.radius-sm}'
    textColor: '{colors.surface}'
    padding: 6px 12px
    backgroundColor: '{colors.accent}'
  ghost:
    rounded: '{rounded.radius-sm}'
    textColor: '{colors.text}'
    padding: 6px 12px
  danger:
    rounded: '{rounded.radius-sm}'
    textColor: '{colors.bad}'
    padding: 6px 12px
  tab:
    backgroundColor: '{colors.accent-bg}'
    textColor: '{colors.accent}'
    padding: 8px 9px
  switch:
    width: 34px
    height: 20px
  card:
    rounded: '{rounded.radius}'
    padding: '{spacing.pad}'
    backgroundColor: '{colors.surface}'
  row:
    backgroundColor: '{colors.accent-bg}'
    padding: 12px 18px
---
# Design System: Agent PC Monitor

## Overview
**Creative North Star: "The status board"**

Choose the scope first, then read totals across the top and scan down each resource column. All PCs is the default board, and selecting a row drills into that PC in the same view.

White space separates the three levels. Fine rules keep neighbouring readings aligned as numbers change.

**Key Characteristics**
- Aligned percentages
- Blue selection stripe
- Text beside status dots

## Colors
### Primary
Signal blue marks focus, active navigation and ordinary resource use. Pale blue connects the selection to the active tab.

### Secondary
Green marks online PCs and running threads. Amber flags waiting threads and high use. Red marks offline PCs and critical use.

**The Pressure Rule.** Fleet meters turn amber at 85% and red at 95% after rounding.

### Neutral
Ink identifies hosts against white. Slate labels units and supporting details. Use theme variables so Slate and Obsidian retain their own contrast.

## Typography
Mona Sans carries tabular totals, hostnames and labels. Geist Mono aligns meter percentages. The selected hostname steps down to 1.35rem on narrow rows.

## Layout
The scope selector sits in the rail above the view tabs: All PCs, then each PC with a status dot and a short status (“2 waiting”, “Offline”). The selected scope carries the blue selection stripe. The topbar title reads “View · Scope”, with an “← All PCs” button whenever a single PC is selected. Below 760px the selector becomes a horizontal chip strip under the title.

Each view stacks the scope content, the hub's detailed panels (only when the hub is in scope) and the feature slots. At desktop widths the 204px rail sits beside six comparison columns. Gaps narrow at 1050px. At 850px each PC gets three labelled meters across one line and threads above system details in the inspector. At 760px navigation moves to the bottom.

## Elevation & Depth
Rows sit flat. A 3px inset stripe marks selection. Reserve the theme shadow for overlays.

## Shapes
Square meter ends and straight dividers aid comparison. Controls and local panels use small rounded corners.

## Components
- **PC rows** use the whole width as a button. Hover shades the row grey. Selection persists in blue. Pair each 4px meter with a percentage.
- **Navigation and actions** share a 2px blue focus outline with a 2px offset. Use grey for routine actions, blue for primary actions and red for destructive actions. Disabled buttons retain 45% opacity.
- **Preferences** use a sliding white thumb on a grey or blue track.
- **Scope options** are radio buttons with roving focus: arrow keys, Home and End. Status uses a coloured dot beside text.
- **Attention rows** start with a severity dot and name the PC (“macbook: disk 88%”). Each row opens that PC in the view it concerns.
- **Thread states:** Failed in red, Waiting in amber, Running in green, always spelled out.

## Do's and Don'ts
### Do:
- **Do** show an em dash for missing measurements and 0% for measured zero.
- **Do** label stale details “Last known system”.
- **Do** write “Not reported by <platform>” for signals a PC did not send.

### Don't:
- **Don't** expose local actions on remote PCs. Hub panels are hidden and `inert` outside the hub's scope.
- **Don't** show hub-only readings (history, sensors, runners) under All PCs or another PC.
- **Don't** rely on colour alone to convey availability.
