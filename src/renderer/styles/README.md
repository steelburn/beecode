# renderer styles

`src/renderer/styles.css` is the entry. It contains no rules — only the layer order and one
`@import` per module, so the cascade is readable at a glance and nothing else has to be.

```css
@layer reset, tokens, base, components, utilities;
@import url("./styles/01-tokens.css") layer(tokens);
…
```

`index.html` still links `./styles.css`, and `scripts/build.mjs` copies `src/renderer/**` to
`dist/renderer/`, so `styles/` ships with no build change. `npm run styles` (also part of
`npm run check`) asserts that every import resolves and that the layer rules below hold.

## The two rules for editing this tree

**1. A layer outranks specificity.** Any declaration in `reset` beats any declaration in
`components`, no matter how specific the components selector is. So `reset` and `base` may
carry *element-level rules only*. `body.drag-files-over-composer .composer`, for instance,
looks like a base rule but it overrides a component; in the `base` layer it would lose
outright and the drag highlight would silently disappear. It lives in `04-shell.css` with the
composer state rules.

**2. The file number is the cascade order.** Inside `components` the imports run in numeric
order, and a rule that comes later wins a tie on specificity. That is why the numbers are
zero-padded and why two files are pinned:

- `32-motion.css` must stay last, or reduced-motion stops beating the animations above it.
- `33-forms.css` sits above the components it detunes.

## Files

| File | Layer | Units | Owns |
| --- | --- | --- | --- |
| `01-tokens.css` | tokens | 3 | both colour schemes, the scales, the z rungs |
| `02-reset.css` | reset | 1 | `* { box-sizing }` — the only reset this project has |
| `03-base.css` | base | 2 | `:focus-visible`, `html, body` |
| `04-shell.css` | components | 33 | `.app` grid, column/float variants, grips, reveal, drag states |
| `05-rail.css` | components | 44 | left rail, brand, session groups |
| `06-workspace.css` | components | 36 | split, stage, container/media variants |
| `07-plan.css` | components | 34 | goal banner, to-do plan |
| `08-transcript.css` | components | 28 | transcript, message bubbles |
| `09-approval.css` | components | 20 | approval cards, inline questions |
| `10-buttons.css` | components | 17 | `.btn` family, icon-only tool buttons, theme toggle |
| `11-composer.css` | components | 18 | composer box, floating tool strip, hint |
| `12-attachments.css` | components | 10 | attachment chips, drop targets |
| `13-panel.css` | components | 53 | right panel, cards, chips |
| `14-settings.css` | components | 23 | settings rows, CLI agent list |
| `15-markdown.css` | components | 23 | rendered markdown |
| `16-charts.css` | components | 36 | chart, diagram and inline-media primitives |
| `17-browser.css` | components | 29 | internal browser dock |
| `18-explorer.css` | components | 57 | file tree, diff, file rows |
| `19-session-state.css` | components | 8 | running / unread / plan-collapse states |
| `20-workspace-menu.css` | components | 9 | workspace popup |
| `21-skills.css` | components | 33 | skills drop, rows, workspace terminal |
| `22-tabs.css` | components | 10 | main-area tabs |
| `23-gallery.css` | components | 23 | slate gallery |
| `24-doc-pane.css` | components | 36 | document pane + its private `--doc-*` palette |
| `25-terminal.css` | components | 4 | terminal drawer |
| `26-modals.css` | components | 32 | modal shell, What's new, settings sheet |
| `27-file-views.css` | components | 41 | documents, tables, pictures, PDF |
| `28-log.css` | components | 61 | log view |
| `29-wizard.css` | components | 19 | setup / MCP wizard |
| `30-gallery-card.css` | components | 45 | skill and MCP cards |
| `31-notices.css` | components | 12 | toasts, notices |
| `32-motion.css` | components | 1 | reduced-motion overrides |
| `33-forms.css` | components | 7 | form controls gathered from four sections |
| `34-utilities.css` | utilities | 1 | `.hidden` |
| `35-help.css` | components | 1 | the Help tab: topic list, article |
| `38-media.css` | components | 20 | media players in messages and the document pane, the Media tab |
| `39-housekeeping.css` | components | 22 | the Housekeeping panel: recommendation rows, evidence, archive list |
| `40-search-select.css` | components | 20 | the searchable select: trigger box, filter panel, option rows |

`--doc-*` stays in `24-doc-pane.css` rather than `01-tokens.css` on purpose: `.doc-body` sets
the dark values and `[data-theme='light'] .doc-body` re-points them, so hoisting either half
into an earlier layer would freeze the dark palette in place under the light theme.

## Tokens

The palette block keeps its original names (`--bg`, `--text`, `--line`, …). They are not
aliased onto `--color-*`: `.app`'s `--rail-w`/`--panel-w` are written from TypeScript, and no
colour has the same value in both schemes, so a rename would be a visible change for a
zero-visual-payoff diff.

The scales added underneath are scheme-invariant, and each rung is the px value it stands for:

```css
--space-1 … --space-40    /* padding, margin, gap, inset */
--radius-2 … --radius-12  /* radii; --radius stays the 10px default */
--font-size-12 … -17      /* type sizes */
--z-grip: 5; --z-hover-strip: 6; --z-sheet: 12;   /* plus --z-modal/--z-popup above */
```

728 literals were rewritten onto these rungs. Because a rung is literally its own value, every
substitution is verifiable by reading the token back — which is how the refactor was checked.

## How the split was verified

The files were generated from the monolith, not retyped, and then checked three ways:

1. **Rule inventory.** Every top-level unit of the old sheet (781) had to appear exactly once
   across the new files, with identical text. A unit lost or duplicated by the split fails here;
   the only accepted addition is the new token block in `01-tokens.css`.
2. **Token read-back.** Each of the 728 literal-to-`var()` rewrites was expanded back to its
   literal through the token block actually written to disk, and the file had to come out
   byte-identical. That makes "the token is the value" a checked fact, not a promise.
3. **Cascade model.** For every `(property, subject)` pair the winning declaration was computed
   twice — once over the old sheet as a single order, once over the new sheet with
   (layer, specificity, order) — and the two winners compared. 2,931 pairs, 0 differing values.
   This is the check that found the two rules documented below; both were left in place rather
   than accepted as "probably fine".

Runtime: `npm run typecheck`, `npm run build` and `npm run smoke` all pass on the layered sheet;
the smoke run exercises the grid, the reveal handles (`var(--reveal-w, 18px)`), the dock
geometry and `--z-popup`/`--z-modal`, so a broken `@import` would fail it rather than ship.
`npm run styles` re-checks the wiring and the layer rules on every `npm run check`.

## What was deliberately not done

- **No renames and no flattening.** Flattening a descendant selector changes its specificity,
  which is exactly the kind of change a "no visual change" refactor must not make. Deep
  selectors (`.app.panel-float.rail-hidden .workspace`) are left as they are.
- **No duplicate merging.** The monolith contained zero byte-identical rule bodies, so there
  was nothing to merge safely. Identical *values* under different selectors were left alone.
- **Two rules stayed in their own section on purpose.** Relocating them past a rule with equal
  specificity on the same subject flips which one wins:
  - `.field select` stays in `07-plan.css` — moving it to `33-forms.css` would take the `flex`
    tie from `.slate-tile-actions select`.
  - `.slate-tile-actions .btn, .slate-tile-actions select` stays in `23-gallery.css` — it is a
    gallery rule that happens to name a button, not a button rule.
- **The workspace-terminal block (`.term-*`) sits in `21-skills.css`.** Its natural home is
  `25-terminal.css`, but the file order would then put `.term-head h4` after
  `.slate-tile-head h4` and flip a `flex` tie. Move it only together with a decision about
  that tie.

## Suspected unused selectors

Not deleted — a class can be applied from a template literal or by an external agent. These
four have no reference in `src/renderer/**/*.ts` or `index.html`, and no obvious
`"stem-"` string that could build them:

| Selector | File |
| --- | --- |
| `.denied-by-user` | `13-panel.css` |
| `.succeeded` | `13-panel.css` |
| `.doc-slide-no` | `27-file-views.css` |
| `.explorer-preview-body` | `18-explorer.css` |

Kept because they are built dynamically (`term-${stream}`, `fork-${depth}`, `log-${level}`,
`doc-${kind}`, …) and must not be pruned: `doc-item`, `doc-sheet`, `doc-slide`, `doc-source`,
`doc-subtitle`, `explorer-preview`, `explorer-viewtoggle`, `fork-2`, `fork-3`, `log-debug`,
`log-error`, `log-info`, `log-other`, `log-trace`, `log-warn`, `term-command`, `term-stderr`,
`term-system`.
