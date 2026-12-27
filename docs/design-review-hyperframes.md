# Design review — Hyperframes vs beeCode

A side-by-side look at [Hyperframes](https://hyperframes.app) (a browser-based video editor)
and beeCode, and the prototype that came out of it. The interesting finding is that
Hyperframes does not look rounder because its corners are larger — it looks rounder because
its regions are **objects on a canvas** instead of **cells in a bordered grid**.

## The diagnosis

| | Hyperframes | beeCode (before) |
| --- | --- | --- |
| Layout | islands — every region is a card on a tinted canvas, ~10px apart, **no dividers** | flush grid, columns split by `border-right` / `border-left: 1px solid var(--line)` |
| Where roundness lives | the containers (~16–20px) | the controls (buttons, inputs, chips) |
| Separation | shadow + a visible canvas step | a 1px hairline |
| Elevation tokens | several steps | one (`--shadow-menu`, menus only) |
| Largest radius in the scale | a region | `--radius-13` — nothing in the app was bigger than a button |

That last row is the whole story. The `--curve` multiplier scales the radius rungs, but no
rung was large enough to round a *region*, and the 1px dividers kept the eye reading "grid of
panes". Roundness is a function of **silhouette + separation**; the radius scale alone cannot
buy it.

Hyperframes does the opposite of what beeCode did: it spends its roundness on the big
silhouettes and keeps the controls nearly square.

## What this prototype changes

### 1. Island shell

`.app` becomes a recessed canvas and the three regions become cards on it
(`src/renderer/styles/04-shell.css`):

```css
.app {
  padding: var(--space-10);
  gap: var(--space-10);
  background: var(--bg-inset);   /* the canvas is now the recessed surface */
}
```

Each region takes a corner and the card elevation, and its divider goes away:

| Region | Surface | File |
| --- | --- | --- |
| `.rail` | `--bg-raised` + `--radius-16` + `--elev-card` | `05-rail.css` |
| `.workspace` | `--bg` + `--radius-16` + `--elev-card` | `06-workspace.css` |
| `.panel` | `--bg-raised` + `--radius-16` + `--elev-card` | `13-panel.css` |

Three tiers, one per token's original meaning: `--bg-inset` = recessed canvas, `--bg-raised` =
chrome, `--bg` = content. Because the surface of each region is unchanged, nothing inside the
transcript or the panel had to be re-tinted.

`--radius-16` is a **new rung** in `01-tokens.css` — the first one that stands for a region
rather than a control. It reads `--curve` like the rest, so the island corner is 16px at
`--curve: 1` and 28px at the current `1.75`.

The shell's absolutely-positioned furniture had to move with the padding, because padding does
not offset an `absolute` child (its containing block is the padding *box*):

- `.col-resizer` is inset `var(--space-10)` top and bottom and sits **in the gap**
  (`left: calc(var(--rail-w) + var(--space-10))`, `right: calc(var(--panel-w) + var(--space-10))`).
- The unpinned panel sheet (`.app.panel-float .panel`) is `fixed`, so it is inset by the same
  10px — it floats as a card now instead of touching three window edges.
- `.col-reveal` (the way back from a collapsed column) becomes a rounded tab on the window
  edge with `--elev-card`; its surface moved from `--bg-inset` to `--bg-raised` because the
  canvas it sits on *is* `--bg-inset` now.

Two things fell out of running the smoke gate against it, both now fixed:

- **A collapsed column still leaves its gap.** `.app.rail-hidden` sets the track to `0`, but a
  grid gap is not conditional on the column being drawn, so the workspace started 20px in
  instead of 10 and sat off-centre. `.app.rail-hidden > .workspace { margin-left: calc(-1 *
  var(--space-10)) }` (and the panel twin) reclaims it.
- **The tucked sheet had to slide 10px further.** `translateX(102%)` was exactly enough while
  the sheet was flush with the window edge; inset by the canvas it stopped a sliver short,
  which `nativeStage.ts` correctly read as "still covering the page" and kept the page's
  reserved strip alive. It is `translateX(calc(102% + var(--space-10)))` now.

**Nested corners: the panel header reads the radius.** The first seam the `--curve` knob showed
was at the top of the side panel, where the corner and the content actually meet. The tab strip's
top inset was the tab's own fixed 11px while the corner above it is `--radius-16`, so at `1.75`
(28px) the first row of labels sat *inside* the arc. The strip's padding now reads the radius
rung — `max(0px, calc(var(--radius-16) - var(--space-11))) var(--space-8) 0` — which is the
nested-radii rule of the review in one declaration: inner inset ≥ outer radius. Measured with
`.local/geom/tabs.cjs`
at `--curve: 1.75` (radius 28): the first label's top moves 11px → 28px from the card edge (it was
16px at `--curve: 1`), and the strip
81px → 98px where it wraps (two rows, the default 360px panel), 41px → 58px where it does not
(620px) — the difference is the 17px top inset, exactly. Stacking the labels *under* the icons was considered and rejected: it narrows a tab by
~20px but leaves the top inset untouched, and at the default 360px panel the strip still wraps to
two rows — it treats the symptom by buying width instead.

### 2. Two-step elevation

`01-tokens.css` gained `--elev-card` and `--elev-float`, per scheme.

The dark scheme cannot lean on shadow: on `#0d1016` a shadow is close to invisible. So each
step is a **hairline of light plus a shadow** — the same trick `--sheen` already uses:

```css
/* dark */
--elev-card:  0 0 0 1px rgba(255, 255, 255, 0.045), 0 8px 24px rgba(0, 0, 0, 0.35);
--elev-float: 0 0 0 1px rgba(255, 255, 255, 0.06),  0 18px 44px rgba(0, 0, 0, 0.55);

/* light */
--elev-card:  0 0 0 1px rgba(15, 23, 42, 0.05), 0 4px 14px rgba(15, 23, 42, 0.06);
--elev-float: 0 0 0 1px rgba(15, 23, 42, 0.06), 0 14px 36px rgba(15, 23, 42, 0.14);
```

`--elev-card` is a region resting on the canvas; `--elev-float` is for something that
genuinely floats over the page (the unpinned panel sheet, which used to carry a literal
`-16px 0 36px rgba(0,0,0,0.38)`). Menus keep `--shadow-menu` above both steps.

The composer's input box also took `--radius-16` + `--elev-card` in place of its `1px` border;
the border is now transparent rather than gone, so the focus rule can still colour it.

### 3. Pill-in-pill tool strip

The composer strip was a row of independent 32px icon buttons floating on the input box. It is
now a **container pill with an inner pill** — the one shape in the Hyperframes toolbar that
made a row of tools read as a single control.

`index.html` wraps the four tools (`#attach`, `#composer-ext`, `#mic`, `#voice-more`) in
`.tool-pill`; the voice popup deliberately stays outside it, because a popup should not inherit
the pill as its positioning context. `11-composer.css`:

- `.tool-pill` — `border-radius: 999px`, `--bg-inset` tray, `1px --sheen-soft` edge.
- inner buttons — `border-radius: 999px`, so the tray's corner is echoed by the control's.
- hover — the **raised** surface, the same step an active tab takes inside its strip.
- `[aria-pressed='true']` / `.is-on` — filled with `--bg-active` and ringed with
  `--sheen-strong`: the "chosen row" tint this app already uses in menus, so the on state is
  legible without a second glyph.
- `#send` and `#stop` became circles, matching the microphone, so no control in the strip is a
  square block any more.

### 4. The collapsed panel is a rail, not a handle

Hyperframes keeps its right rail on screen as a column of icons. beeCode collapsed its panel to
nothing and left an 18px `«` strip pinned to the window edge — and the moment the shell got its
10px canvas, that strip became a band lying across the workspace card's own rounded corner. It was
the last thing in the app still using the old flush-grid geometry.

The strip is gone. A collapsed panel now leaves **a rail of its own tab icons** in the third
column, so it is a card on the canvas like everything else and it cannot land on the workspace:

```css
--panel-rail-w: 50px;                              /* 30px tab + 2 x 10px padding */

.app.panel-hidden                   { grid-template-columns: var(--rail-w) 1fr var(--panel-rail-w); }
.app.panel-float.panel-hidden       { grid-template-columns: var(--rail-w) 1fr var(--panel-rail-w); }
.app.rail-hidden.panel-hidden       { grid-template-columns: 0 1fr var(--panel-rail-w); }
.app.panel-float.rail-hidden.panel-hidden { grid-template-columns: 0 1fr var(--panel-rail-w); }
```

Four explicit templates instead of the old two: a *collapsed* panel is now a different track from
a *floating* one, and the old cascade could not say that. Collapsed, the column keeps a width, so
the workspace no longer takes a gap back with a negative margin for it — it still does for the
floating sheet, which really does take no track.

The rail carries one icon per panel tab, both drawn from the same source:

- **The tabs got icons** (`index.html`): 14px, `stroke-width="1.7"`, the app's existing inline-SVG
  convention. `.tab` became `inline-flex` with a 6px gap.
- **The rail clones them** at boot (`renderer/panelRail.ts`, called from `renderer/main.ts`), so a seventh tab appears in both places
  without anyone remembering to update the rail.
- **One function opens a tab** — `selectPanelTab(name)` — for the tab strip and the rail alike,
  and both strips mark the active tab by `data-panel`, never by element identity, so they cannot
  disagree about which page is on.

The old `#reveal-panel` id and `.reveal-panel` class survive on the rail, because twelve probe and
capture call sites click it or read `hidden` on it; `.click()` on the rail still brings the panel
out (the `<nav>` owns that handler in `columns.ts`), so none of them had to change.

One module had to learn the rail is chrome: `chromeStrips()` in `renderer/nativeStage.ts` — the
list of renderer strips a native page must stop in front of — now matches `.panel-rail` as well as
`.col-reveal`. The 50px rail is wider than the 24px the tucked-sheet check expected, but the check
measures what the page actually gives up (now 0, because the rail is outside the workspace rather
than over it), so its bound still holds.

## What it measures

Read back from the running app (DevTools protocol, 1264×803 window, the paper palette):

| Element | Result |
| --- | --- |
| `.app` | `padding: 10px`, `gap: 10px`, background `rgb(242, 242, 242)` |
| `.rail` | x 10 · 286×783 · radius 28px · `--elev-card` |
| `.workspace` | x 306 (10 + 286 + 10 gap), radius 28px, background `#fff` |
| `.panel` | 620 wide, right edge 1256 = the content edge, radius 28px |
| `.col-resizer` | x 296 — exactly the 10px gap between rail and workspace |
| `.composer-box` | radius 28px, `--elev-card`, textarea border transparent |
| `.tool-pill` | 139×37, radius 999px, tray `rgb(242,242,242)` on a `247` card |
| `#send` | radius 50% |

Column arithmetic, from the smoke probe: rail 240 + centre 624 + panel 360 + frame 20 + two
gaps 20 = 1264 (the window). With both columns away the workspace is 1244 = 1264 − the 20px
frame, which is the invariant the smoke gate asserts.

`npm run styles` (110 tokens, up from 107), `npm run typecheck`, `npm run build` and
`npm test` (1843 passing) all pass; `npm run smoke` reports the same two pre-existing failures
as before the change (gallery fill, settings switch) and nothing new.

The smoke checks themselves had to be translated: they assert "the workspace owns the whole
window", which is no longer literally true. The probe (`src/main/main.ts`) now reports
`frame`, `gap` and `pad` next to the column widths, and `scripts/smoke.mjs` subtracts them
instead of hard-coding a padding value.

The rail is measured rather than assumed: with the panel collapsed and the navigation away the
probe reports `bothRailWidth: 50`, `bothRailTabs: 6`, and `bothCentreWidth: 1184` — the workspace
ends 10px before the rail, and the rail ends 10px before the window edge.

## Known rough edges

- **`--curve: 1.75` is not what the islands were drawn for.** They were sized at
  `--curve: 1`, where the corner is 16px. At 1.75 they measure 28px, which is a lot for a
  360px-wide column. Drop `--curve` back toward 1 to see the intended proportion.
- **`overflow: hidden` on `.rail` and `.panel`** is what keeps their own contents off the new
  corner; anything that wanted to bleed past a column edge will be clipped.
- **The grid gap is not conditional.** A column collapsed to a zero-width track still leaves its
  10px gap behind and the workspace takes it back with a negative margin. Only the navigation and
  the floating sheet now do that — the panel is gone the other way, its track is 50px wide. A
  cleaner answer is margins on the islands instead of `gap`, but a margin inside a fixed-width
  track shrinks the column itself, which the column-width contract forbids.
- **The rail is not a scroll strip.** Six tabs fit in 768px; a panel with twelve tabs would need
  the rail to scroll, and nothing implements that yet.
- **The navigation column's own 18px reservation is still there.** `--reveal-w` keeps a dead strip
  on the workspace's left edge for a handle that no longer exists — the rail's way back is the
  topbar hamburger. Removing it also means re-deriving the toggle offset in `07-plan.css`, so it
  was left for its own change.

## What was deliberately not copied

- **The light-UI contrast discipline.** Thin grey on warm white is fine for a ten-minute
  editing session and poor for reading a long agent transcript. beeCode stays dark-first.
- **The two-step rail disclosure** (icon strip → flyout): an extra click for every panel open.
  A pinned 360px panel scans better.
- **Stacked bottom chrome** — "Show timeline" plus a "Feedback" row. beeCode's single
  composer is tighter.
- **Hyperframes' accent system** (one green accent, primary CTA as an inverted neutral). That
  is a brand decision, not a layout one; the island shell works with beeCode's amber/blue
  split just as well.

## Knobs and how to undo it

Everything here is CSS except the four-tag wrapper in `index.html`:

- **Roundness** — `--curve` in `src/renderer/styles/01-tokens.css`. `1` is the drawn-for
  proportion; the value in the tree is the curvier experiment.
- **Island spacing** — the `padding`/`gap` on `.app` (`04-shell.css`). Setting both to `0`
  returns the flush grid; the divider rules are the ones that were replaced by comments in
  `05-rail.css` and `13-panel.css`.
- **Elevation** — `--elev-card` / `--elev-float` per scheme in `01-tokens.css`.
- **Pill** — `.tool-pill` in `11-composer.css`; removing the wrapper in `index.html` returns
  the loose-icon strip (no script references the parent element).
- **The collapsed rail** — `--panel-rail-w` on `.app` plus the four `grid-template-columns` rules
  in `04-shell.css`. Setting the width back to `0` restores the old collapsed-with-a-strip
  behaviour only if the rail is hidden too; it is an affordance, not a decoration.

## Files touched

Every row below is in the diff: the counts are `git diff --numstat` for the tracked files, and the
three `(new)` rows are files this change adds (marked intent-to-add, so they appear in `git diff` but

| File | Lines | Change |
| --- | --- |
| `src/renderer/styles/01-tokens.css` | +30 / -12 | `--radius-13` and `--radius-16`, `--curve` multiplying the scale, `--elev-card`, `--elev-float` (both schemes) |
| `src/renderer/styles/04-shell.css` | +65 / -23 | `.app` canvas/padding/gap, resizer + float-sheet insets, `--panel-rail-w`, `.panel-rail` card + tabs + the four collapsed templates |
| `src/renderer/styles/05-rail.css` | +9 / -3 | rail as a card, divider removed |
| `src/renderer/styles/06-workspace.css` | +8 / -2 | workspace as a card |
| `src/renderer/styles/07-plan.css` | +1 / -1 | one literal `7px` corner -> `var(--radius-7)` |
| `src/renderer/styles/13-panel.css` | +22 / -6 | panel as a card, divider removed; `.tab` becomes a flex row and `.tab-ico`; `.panel-tabs` inset reads `--radius-16` |
| `src/renderer/styles/11-composer.css` | +32 / -4 | composer card, `.tool-pill`, round send/stop |
| `src/renderer/styles/22-tabs.css` | +2 / -2 | two literal corners -> `--radius-8` / `--radius-4` |
| `src/renderer/styles/24-doc-pane.css` | +3 / -3 | literal corners -> radius rungs |
| `src/renderer/styles/26-modals.css` | +1 / -1 | literal corner -> radius rung |
| `src/renderer/styles/33-forms.css` | +4 / -2 | composer textarea radius + transparent border |
| `src/renderer/styles/40-search-select.css` | +1 / -1 | literal `7px` corner -> `var(--radius-7)` |
| `src/renderer/index.html` | +17 / -11 | `.tool-pill` wrapper around the four tools; tab icons; `#reveal-panel` is the rail |
| `src/main/main.ts` | +14 / -1 | smoke probe reports the canvas `frame`, `gap` and `pad`, plus the rail width and tab count |
| `src/renderer/columns.ts` | +6 / -12 | the reveal strip is hidden/shown as a rail, not a titled button |
| `src/renderer/main.ts` | +46 / -27 | fills the rail from the tab strip, selects a tab, expands the panel |
| `src/renderer/nativeStage.ts` | +1 / -1 | `chromeStrips()` treats `.panel-rail` as renderer chrome |
| `src/renderer/panelRail.ts` | +96 / -0 (new) | `railTabsFrom` / `fillPanelRail`: the rail mirrors the tab strip (extracted out of `main.ts` so the rule is testable) |
| `src/renderer/panelRail.test.ts` | +135 / -0 (new) | four tests over that rule |
| `scripts/smoke.mjs` | +16 / -6 | column arithmetic expressed against that frame, minus the rail the collapsed panel leaves |
| `CHANGELOG.md` | +45 / -0 | the entries under `[Unreleased]` |
| `docs/design-review-hyperframes.md` | +287 / -0 (new) | the review |
