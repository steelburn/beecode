# Fonts

The faces the shipped palettes recommend, redistributed with the app so the renderer paints
the right type offline. Declared in `../styles/00-fonts.css`; each file is the **latin subset**
of its family, and a variable face (`400 700`) where the family has one.

| File | Family | Licence |
| --- | --- | --- |
| `archivo-black-400-latin.woff2` | Archivo Black | OFL 1.1 |
| `dm-sans-400-700-latin.woff2` | DM Sans | OFL 1.1 |
| `exo-2-400-700-latin.woff2` | Exo 2 | OFL 1.1 |
| `ibm-plex-mono-{400,500,600,700}-latin.woff2` | IBM Plex Mono | OFL 1.1 |
| `ibm-plex-sans-400-700-latin.woff2` | IBM Plex Sans | OFL 1.1 |
| `inter-400-700-latin.woff2` | Inter | OFL 1.1 |
| `jetbrains-mono-400-700-latin.woff2` | JetBrains Mono | OFL 1.1 |
| `newsreader-400-700-latin.woff2` | Newsreader | OFL 1.1 |
| `nunito-sans-400-700-latin.woff2` | Nunito Sans | OFL 1.1 |
| `outfit-400-700-latin.woff2` | Outfit | OFL 1.1 |
| `plus-jakarta-sans-400-700-latin.woff2` | Plus Jakarta Sans | OFL 1.1 |
| `roboto-mono-400-700-latin.woff2` | Roboto Mono | Apache 2.0 |
| `space-grotesk-400-700-latin.woff2` | Space Grotesk | OFL 1.1 |
| `space-mono-{400,700}-latin.woff2` | Space Mono | OFL 1.1 |

All fourteen are Google Fonts. OFL 1.1 permits redistribution provided the licence text travels
with the font; Roboto Mono is Apache 2.0, which asks the same and adds a NOTICE. Fetch the
licence from the upstream repository of each family when a release needs it.

To re-fetch (or add a family for a new palette): request
`https://fonts.googleapis.com/css2?family=<Family>:wght@400..700&display=swap` with a browser
`User-Agent`, keep the block whose comment is `/* latin */`, download its `src` URL, and copy
the `@font-face` rule into `../styles/00-fonts.css` with the URL rewritten to `../fonts/…`.
A family the app does not ship still works if it is installed on the machine — the stack simply
falls through to the next name.
