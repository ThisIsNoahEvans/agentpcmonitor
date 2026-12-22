---
name: Agent PC Monitor
description: See what needs you, then act on it, from a phone or a desk.
colors:
  bg: '#111213'
  rail: '#161719'
  surface: '#1a1b1d'
  surface-2: '#242629'
  hover: '#2c2f33'
  line: '#2a2c30'
  line-strong: '#3f4348'
  text: '#ececec'
  text-2: '#c6c8cb'
  muted: '#a0a4a9'
  faint: '#8d9197'
  accent: '#8bb8ff'
  on-accent: '#0e1a2e'
  ok: '#4cc38a'
  warn: '#f0b440'
  bad: '#ff8078'
  meter: '#7f9cc9'
  track: '#33363b'
  cpu: '#338ced'
  mem: '#e76624'
  gpu: '#00a888'
  disk: '#9887ef'
typography:
  title:
    fontFamily: '"Mona Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 1.4rem
    fontWeight: 620
    lineHeight: 1.2
    letterSpacing: -.015em
  heading:
    fontFamily: '"Mona Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 1.07rem
    fontWeight: 620
    lineHeight: 1.3
  body:
    fontFamily: '"Mona Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 1rem
    fontWeight: 400
    lineHeight: 1.45
  small:
    fontFamily: '"Mona Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: .84rem
    fontWeight: 400
  code:
    fontFamily: '"Geist Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace'
    fontSize: .92em
    fontWeight: 400
rounded:
  radius: 12px
  radius-sm: 8px
  segment: 6px
  pill: 99px
spacing:
  gap: 16px
  pad: 18px
  gutter: 28px
components:
  button:
    rounded: '{rounded.radius-sm}'
    textColor: '{colors.text}'
    backgroundColor: '{colors.surface-2}'
    height: 32px
  primary:
    rounded: '{rounded.radius-sm}'
    textColor: '{colors.on-accent}'
    backgroundColor: '{colors.accent}'
    height: 32px
  tab:
    rounded: '{rounded.radius-sm}'
    textColor: '{colors.text}'
    height: 36px
  scope-switch:
    rounded: '{rounded.pill}'
    backgroundColor: '{colors.surface-2}'
  card:
    rounded: '{rounded.radius}'
    padding: '{spacing.pad}'
    backgroundColor: '{colors.surface}'
---
# Design System: Agent PC Monitor

The values above are Obsidian. `src/public/style.css` is the source for all three themes (Obsidian, Slate, Light).

## Overview

People open this on a phone to ask "does anything need me?" and on a desktop to work out why. Every screen answers the first question before the second. Problems come first, then current state, then detail behind a tap.

**One page, one scroll.** Each view scrolls as a page. Panels take their natural height. Never squeeze panels into the viewport or give them their own vertical scroll: that is what made cards draw over each other (#79).

**Sections instead of stacks.** A view with several jobs is split into named sections, and one shows at a time. The section is in the URL.

## Colors

Surfaces are neutral greys. Colour carries meaning, so most of the screen has none.

- **Accent blue** marks focus, links and where you are.
- **Meters** use a quiet blue (`meter`). They turn amber and red only at the limits (fleet: 85% and 95% after rounding). A healthy page shows no amber or red.
- **Green, amber and red** mean online or running, waiting or high, and failed, offline or critical. A word always goes with the colour.
- **CPU, RAM, GPU and disk** each have one series colour, used in charts only. The set was checked for colour-blind separation and contrast on every theme.

## Typography

Mona Sans throughout. Geist Mono is for code, paths, devices and keys. Use tabular digits only in columns that must line up, because they also bring slashed zeros. Sentence case everywhere, with no all-caps labels. Body text is 15px, and phone inputs are 16px so iOS does not zoom.

## Layout

| Width | Navigation | Content |
|---|---|---|
| 1100px and up | 236px rail with view and PC lists | Surface panels, two columns where useful |
| 760 to 1099px | Icon rail, PC menu in the header | Surface panels, mostly one column |
| Below 760px | Bottom bar, PC menu in the header | No boxes: sections separated by space and hairlines |

The header holds the view name, the PC in scope, the issue bell and a menu. Sections sit below it and scroll sideways when they do not fit. The page itself never scrolls sideways, down to 320px.

On phones, `table.data` rows become a title with labelled values. Set `data-label` on each cell.

## Elevation & Depth

Flat. Panels differ from the page by tone, and by a hairline in Light. Only sheets, drawers and tooltips cast a shadow. Do not nest cards.

## Shapes

Panels 12px, controls 8px, segments 6px, pills for the PC menu and filters. Meters have square ends, so their length reads exactly.

## Components

- **Rows** are the main unit: a name, one quiet line of context, a value or state on the right. A row that opens something is a real button or has `role="button"` and answers Enter and Space.
- **Inspector** opens from the right on a desktop and from the bottom on a phone. It holds the detail that does not fit a row.
- **Segments** switch between a few views of the same data. Use a select above four options.
- **Issue bell** counts current problems and lists them, each linked to the place that explains it.
- **Timeline** shows one lane per thread, newest first. Tap a lane for its runs.
- **Touch targets** are 44px on phones.
- **Motion** is short and only confirms a change. It is off under reduced motion.

## Do's and Don'ts

### Do

- Show a dash for a missing measurement and 0% for a measured zero.
- Say why something is missing: "Not reported by Windows", "Last known", "The first check is still running".
- Keep focus and scroll position when live data re-renders.

### Don't

- Don't show hub panels or actions outside the hub's scope. They are hidden and `inert`.
- Don't rely on colour alone.
- Don't add a coloured stripe, glow or gradient to draw attention. Move the item up instead.
