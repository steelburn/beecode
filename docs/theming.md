# Theming

beeCode paints itself from CSS custom properties ("tokens") declared once in
`src/renderer/styles/01-tokens.css`. No component names a colour: the rail, the transcript,
the doc panels and the modals all read `--bg`, `--text`, `--accent` and friends. That is what
makes theming a data problem instead of a stylesheet problem.

## The two layers

**The base scheme** is what `:root` gives (dark) and what `[data-theme='light']` re-points to
(light). It is chosen by the mode the user picked — `system`, `light` or `dark` — with
`system` following `prefers-color-scheme`. `data-theme` carries the *resolved* kind, so one
attribute write switches the whole app and `color-scheme` keeps native widgets, scrollbars
and focus rings in step.

**A palette** is a named set of *overrides* on top of one of those bases. It never restates a
scheme: it says which kind it paints over and the handful of tokens it changes, and inherits
everything else from that kind. Palettes are applied as inline custom properties on `<html>`,
which outrank the `[data-theme='light']` block underneath — so `midnight` can shift every
surface to navy by naming fourteen tokens, and a theme that only wants a different `--accent`
is one line long.

Three attributes describe the state of the document:

| Attribute | Meaning |
| --- | --- |
| `data-theme` | the resolved base kind, `light` or `dark` — what the stylesheet keys on |
| `data-palette` | the palette id in force, or `base` when a bare mode is selected |
| `data-theme-mode` | the *choice* as stored: a mode, or a palette id |
| `data-fonts` | the font slots the palette set — `display sans` — absent when it set none |

## Choosing a scheme

Three surfaces offer the same choice, and none of them owns it:

| Surface | What it is |
| --- | --- |
| The setup wizard | its **Appearance** page, "Pick a colour scheme" — the last decision before the summary, so a fresh profile is not left on whatever its desktop prefers |
| Settings → Appearance | the same grid, with the palette labels, reachable at any time |
| The ◐ button | the top bar, opening a panel of sample cards — one per scheme, painted in that scheme |

All three paint `src/renderer/themeChoice.ts` and write through the single `themeControl` in
`main.ts`, which calls the same `writeThemeChoice` / `paintTheme` pair, so a scheme chosen in
the wizard, in Settings or from a card is indistinguishable afterwards. The list is the three
modes plus the fifteen palettes; the wizard's summary page repeats the scheme it was given
rather than asking again.

The ◐ panel is `src/renderer/themePicker.ts`. It used to cycle, which meant pressing through
the schemes you did not want and never seeing the one you did; it now shows a card per scheme
and applies one on press, leaving the panel open so the next card is one click away. A card is
a miniature of the app — `data-theme` for the base kind, the palette's own tokens inline — so
it resolves through the same stylesheet as the app and a user theme gets the same card as a
built-in. Nothing about a card restates a colour.

The panel also carries the **text size** slider (`src/renderer/fontScale.ts`), the one display
preference that resizes the app rather than its colours. It writes a single multiplier,
`--font-scale`, onto `<html>`: every rung of the type scale (`--font-size-11` … `--font-size-19`
in `styles/01-tokens.css`) is `calc(<its own px> * var(--font-scale))`, so one property moves
the rail, the transcript, the panels and the dialogs together. That is why no rule in
`styles/` may spell out a `font-size` in px — a literal there is a hole in the setting that
nothing would report. The scale runs 85%–160% in 5% steps, defaults to 100%, and is remembered
in `beecode.fontScale`; the same slider is in the setup wizard and in Settings → Appearance.

Settings → Appearance hosts one more display preference that is not a colour: the **chat
verbosity** picker (`src/renderer/chatVerbosity.ts`), which decides whether the Chat tab hides
its tool cards, collapses them or opens them (quiet still keeps a card that failed and one
that carries a media preview — the preview is the answer, not detail). A running turn also
paints one live line above the composer, at every verbosity, naming the tool in flight and
counting the seconds (`src/renderer/turnActivity.ts`): a tool card reports a call that already
happened, so a long tool call or a long think between two of them still needs something that
says the turn is moving. It follows the scheme's pattern exactly — press a level, the
transcript repaints, the choice is remembered in localStorage — and stays out of the service
config, since nothing about it is the agent's business. Configuration → Agents paints the same
row, from the same `ChatVerbosityControl`, directly under Reply verbosity — one setting with
two doors rather than a second copy.

Appearance never gates setup: `blockingReason()` in `src/shared/onboarding.ts` returns nothing
for that step, so no paint choice can hold a profile back from finishing.

## The token contract

A palette may override these 43 colour tokens and nothing else:

`--bg` `--bg-raised` `--bg-inset` `--bg-sunken` `--bg-hover` `--bg-active` `--bg-stripe`
`--bg-code` `--bg-code-deep` `--code-head` `--panel` `--bg-menu` `--border` `--text`
`--text-dim` `--text-faint` `--text-code` `--accent` `--amber` `--amber-dim` `--focus-ring`
`--on-amber` `--blue` `--green` `--red` `--danger` `--danger-text` `--bg-danger-soft`
`--ok-text` `--link` `--bg-warn-soft` `--bg-approval` `--bg-approval-deep` `--bg-user`
`--bg-system` `--text-system` `--scroll-thumb` `--scroll-thumb-hover` `--sheen`
`--sheen-strong` `--sheen-soft` `--sheen-faint` `--sheen-ghost`

The scales that are *not* colour are deliberately out of reach: a theme that could move
`--z-modal` or `--radius` could break layout, not just repaint it. Every name above is
defined for both base schemes, which is what lets a palette promise that the tokens it
leaves out still resolve.

## The colours the app ships

Fifteen palettes ship: the four the app grew up with, and eleven whose colour anchors
come from the fifteen-theme AetherOS prototype.

| Id | Label | Paints over |
| --- | --- | --- |
| `midnight` | Midnight | dark — cool navy surfaces, blue accent |
| `ember` | Ember | dark — brown-grey surfaces, orange accent |
| `sepia` | Sepia | light — paper instead of white, ink instead of black |
| `liquid-glass` | Liquid Glass | dark — frosted translucent surfaces over an aurora; declares `effects` |
| `obsidian` | Obsidian Terminal | dark — slate black, sky-blue accent |
| `alabaster` | Alabaster Editorial | light — warm paper, burnt-orange accent, teal secondary |
| `nordic` | Nordic Slate | light — cool grey-blue, crisp blue accent |
| `synthwave` | Synthwave Midnight | dark — indigo black, neon rose and cyan |
| `matcha` | Matcha Botanical | light — soft green paper, moss accent |
| `solarized` | Solarized Amber | dark — low-blue warm dark, amber accent |
| `brutalist` | Neo-Brutalist Pop | light — off-white, ink rules, violet accent |
| `frost` | Frost Glassmorphism | light — translucent white glass over a periwinkle canvas; declares `effects` |
| `swiss` | Monochrome Swiss | light — white, ink black, one crimson accent |
| `oceanic` | Deep Oceanic | dark — deep water blue, bright cyan accent |
| `dawn` | Dawn | light — apricot cream, plum ink, coral accent |

## Adding your own

Drop a JSON file into `<beeCode home>/themes/` — `~/.beecode/themes/` on a default install —
and it appears in the catalogue on the next launch: the ◐ panel gives it a card, beside
`System`, `Light`, `Dark` and the fifteen shipped palettes in the order above.

```json
{
  "id": "nord",
  "label": "Nord",
  "kind": "dark",
  "windowBackground": "#2e3440",
  "tokens": {
    "--bg": "#2e3440",
    "--bg-raised": "#3b4252",
    "--bg-inset": "#272c36",
    "--border": "#4c566a",
    "--text": "#eceff4",
    "--text-dim": "#d8dee9",
    "--accent": "#88c0d0",
    "--amber": "#88c0d0",
    "--on-amber": "#2e3440"
  }
}
```

| Key | Required | Notes |
| --- | --- | --- |
| `id` | no | kebab-case, unique; defaults to the file name (`nord.json` → `nord`) |
| `label` | yes | shown in the toggle's tooltip; 60 characters at most |
| `kind` | yes | `light` or `dark` — the base scheme the palette paints over |
| `tokens` | yes | one or more `"--token": "value"` pairs from the contract above |
| `windowBackground` | no | the colour behind the first frame; defaults to the palette's `--bg` |
| `effects` | no | `{ "blur": 0–40, "saturate": 100–300 }` — frosted glass, see below |
| `fonts` | no | `{ "display": …, "sans": …, "mono": … }` — font stacks, see below |

`id` may not be `system`, `light` or `dark`, because those words already name a choice. A file
may not reuse a shipped palette's id either: silently replacing `midnight` is much harder to
explain than the error it prints instead.

### Paint effects

Colour alone cannot frost anything, so a palette may also switch on one *effect*: a blur of
the rail, the side panel, the composer and the modals, plus the backdrop saturate that
keeps the tint alive
through it.

```json
{
  "label": "Liquid Glass",
  "kind": "dark",
  "effects": { "blur": 22, "saturate": 180 },
  "tokens": { "--bg": "#0b1220" }
}
```

| Effect key | Range | Units | Notes |
| --- | --- | --- | --- |
| `blur` | 0–40 | px | radius of the frost; 0 keeps the tint and drops the blur |
| `saturate` | 100–300 | percent | backdrop saturation under the frost |

Both are numbers, and only numbers. A theme file still contributes no CSS text: the renderer
writes `--glass-blur` / `--glass-saturate` from these and sets `data-effects="glass"` on the
document element, and `src/renderer/styles/36-glass.css` — the only file that knows what a
frost is — keys off that flag. The colour it blurs is the aurora that same file paints onto
the page background, so `--bg` stays a flat colour and the window background, the scrollbar
gutters and every `color-mix` that needs a colour keep working. A palette that omits
`effects` is a plain flat scheme, exactly as before.

An unknown key under `effects` is an error, not a shrug — `"blurr"` would otherwise mean
"no effects", and its author would be left staring at a theme that silently did nothing.

### Typography

A palette may also name the faces it recommends. `fonts` takes three stacks — `display` for
`h1`–`h4`, `sans` for body and interface text, `mono` for code, ids and the rail's counters —
and each one is written to the custom property the stylesheet already reads: `--display`,
`--sans`, `--mono`. A palette that leaves the block out keeps the base scheme's type, and
`--display` is `var(--sans)` until something says otherwise, so one stack often covers both.

```json
{
  "id": "synthwave",
  "label": "Synthwave",
  "kind": "dark",
  "tokens": { "--bg": "#0d0221", "--accent": "#ff2a6d" },
  "fonts": {
    "display": "\"Space Grotesk\", -apple-system, \"Segoe UI\", sans-serif",
    "sans": "\"DM Sans\", -apple-system, \"Segoe UI\", sans-serif",
    "mono": "\"Space Mono\", ui-monospace, Consolas, monospace"
  }
}
```

The fifteen shipped palettes take their typography from the same AetherOS prototype as their
colours. `—` means the palette recommends its body face for headings too:

| Palette | display | sans | mono |
| --- | --- | --- | --- |
| Midnight | — | "Plus Jakarta Sans" | "JetBrains Mono" |
| Ember | "Space Grotesk" | "Inter" | "JetBrains Mono" |
| Sepia | "Newsreader" | "IBM Plex Sans" | "IBM Plex Mono" |
| Liquid Glass | — | "Plus Jakarta Sans" | "JetBrains Mono" |
| Obsidian Terminal | — | "Inter" | "JetBrains Mono" |
| Alabaster Editorial | "Newsreader" | "Plus Jakarta Sans" | "JetBrains Mono" |
| Nordic Slate | — | "IBM Plex Sans" | "JetBrains Mono" |
| Synthwave Midnight | "Space Grotesk" | "DM Sans" | "Space Mono" |
| Matcha Botanical | "Outfit" | "Nunito Sans" | "JetBrains Mono" |
| Solarized Amber | — | "Plus Jakarta Sans" | "JetBrains Mono" |
| Neo-Brutalist Pop | "Archivo Black" | "Space Mono" | "Space Mono" |
| Frost Glassmorphism | — | "Inter" | "JetBrains Mono" |
| Monochrome Swiss | — | "Inter" | "JetBrains Mono" |
| Deep Oceanic | "Exo 2" | "Inter" | "Roboto Mono" |
| Dawn | "Outfit" | "Plus Jakarta Sans" | "JetBrains Mono" |

**The faces ship with the app.** `src/renderer/styles/00-fonts.css` declares the
`@font-face` rules and `src/renderer/fonts/` holds the woff2 files — latin subset only, a
variable face where the family has one, 519 KB in total. Nothing is fetched over the network:
the renderer has to paint correctly offline, and a remote stylesheet has no place in a desktop
app's first frame. A stack may still name a family that is merely installed on the machine; the
rule is that the *first* family of every shipped stack is one that ships, which a test asserts
by reading `00-fonts.css`. Text outside the latin range falls through to the next family, so
every stack ends in a generic.

### What is refused, and why

A theme file is data from outside the app, so it is checked before a single byte of it reaches
the document. Every problem is collected and reported — one malformed file costs its own theme
and nothing else:

- an unknown token name (anything outside the contract above)
- a value that could end the declaration or reach out of the stylesheet: `;`, `{`, `}`, `<`,
  `>`, a backslash, a newline, a comment, `url(...)`, `expression(...)`, `javascript:` or
  `!important`
- a missing or blank `label`, a `kind` that is not `light` or `dark`, a `tokens` object with
  nothing in it, or invalid JSON
- a `fonts` slot that is not `display`, `sans` or `mono`, or a stack that is not a non-empty
  string of family names — anything with a paren, a semicolon or a backslash, or a stack longer
  than 160 characters

Values are otherwise left alone, so `#2e3440`, `rgb(46 52 64)`, `var(--amber)` and
`color-mix(in srgb, var(--accent) 20%, transparent)` all work.

## A deleted theme is not a stuck app

The choice is stored as a mode or a palette id, in `localStorage` for the page and in
`<beeCode home>/window-theme.json` for the window painted before the page exists. An id the
catalogue no longer holds resolves to `system` — so removing your `nord.json` while the palette
was selected returns the app to the desktop's scheme instead of to a wrong-coloured window.
The host refuses an id it cannot resolve and the renderer rewrites its store to what actually
took effect, so the stale id does not linger.

## Building on this

The app is not only a container for JSON themes: a theme file and a built-in entry in
`src/shared/themes.ts` are the same `ThemePalette` shape, validated by the same code. What a
built-in can do, a user theme can do, and the reverse.

| File | What it owns |
| --- | --- |
| `src/shared/themePalette.ts` | the token contract, `ThemePalette`, validation, choice resolution |
| `src/shared/themes.ts` | the shipped palettes and the user theme folder name |
| `src/main/themeRegistry.ts` | the catalogue: shipped palettes plus `themes/*.json`, cached |
| `src/main/windowTheme.ts` | the host's copy of the choice; the window background per choice |
| `src/renderer/theme.ts` | applying a choice to the document, and the toggle's labels |
| `src/renderer/styles/00-fonts.css` | the `@font-face` rules for the faces the palettes recommend |
| `src/renderer/fonts/` | those faces as woff2 — latin subset, shipped with the app |
| `src/renderer/styles/01-tokens.css` | the base schemes and the tokens a palette overrides |
