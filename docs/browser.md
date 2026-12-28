# The internal browser

The agent can drive a real web page inside beeCode: click, type, scroll, read the DOM and take
screenshots. That is a capability with sharp edges, so this page states what the sandbox
guarantees, what the user can override, and what is deliberately not implemented.

What the agent *asks* for is governed like every other desktop capability — see
[desktop-permissions.md](desktop-permissions.md). This page is about the browser itself.

## The sandbox

The page is a `WebContentsView` in a partition of its own. What it can reach is the network and
nothing else:

- **Partition per workspace.** The partition name is derived from the workspace root
  (`browserPartition`), so a run in one folder never sees the logins of another. It is
  in-memory unless `browser.persistSession` is on — the agent's browsing is forgotten with the
  app.
- **Scheme allowlist.** Only `http`, `https`, `ws`, `wss`, `data`, `blob` and `about` requests
  survive `onBeforeRequest`, and top-level navigation is narrower still (`http`, `https`,
  `about:blank`). `file:`, `chrome:` and app schemes never reach the network.
- **No renderer capabilities.** `sandbox: true`, `contextIsolation: true`, `devTools: false`,
  `webviewTag: false`.
- **New windows are never windows.** `setWindowOpenHandler` answers three callers differently
  (`popups.ts`): a click the *agent* injected keeps a hidden carrier window, because job boards
  hand documents out through `window.open` and the download needs it; a click by the *person*
  opens the url as a tab in the dock's strip; a page's own `window.open` from a timer is
  refused. Both "somebody meant this" signals are deadlines the host arms from input it saw —
  `gestureUntil` from an injected action, `userGestureUntil` from `before-mouse-event` /
  `before-input-event` — never something the page can claim. Chromium consumes transient
  activation when a page opens a window, so `navigator.userActivation` already reads false by
  the time the handler runs.
- **Input comes from the debugger, not the page.** Synthetic events are indistinguishable from
  script, so clicks and key presses go through the debugger protocol (`input.ts`). The page
  script in `agentScript.ts` reads and scrolls; it does not press keys.
- **Downloads land in one place.** `<workspace>/Downloads`, with the filename sanitised. The
  ceiling is `browser.maxDownloadMb`: a download that crosses it is cancelled, the partial file
  is deleted, and the refusal is reported with the reason.

## Tools

| Tool | What it does |
| --- | --- |
| `browser_open` | Open a url in a new tab (or focus the existing one) |
| `browser_snapshot` | Accessible text + interactive elements, with refs the other tools address |
| `browser_click` / `browser_type` / `browser_key` / `browser_scroll` | Drive the page |
| `browser_wait` | Wait for a selector or some text, not for a fixed delay |
| `browser_tabs` | List, activate or close tabs |
| `browser_screenshot` | PNG of the visible page |
| `browser_user_agent` | Switch the UA preset (`chrome`, `chrome-mobile`, `native`) |
| `browser_close` | Close a tab |
| `browser_clear` | Clear cookies, cache and open connections for the workspace partition |

Each result carries a fresh state: the tabs, the active one, `driver`, `zoom`, and — when
something went wrong — `error`.

## Policy

`~/.beecode/policy.json` → `browser`:

```jsonc
{
  "browser": {
    "allowAnyHost": true,        // false ⇒ only allowedHosts is reachable
    "allowedHosts": ["example.com"],
    "deniedHosts": ["internal.example.com"],  // deny always beats allow
    "allowInput": true,          // clicks, keys, typing
    "allowScripts": true,        // page script (snapshot, scroll, refs)
    "allowDownloads": true
  }
}
```

A refusal is decided in the service, so it is auditable and shows up in the approval card: the
main process is only ever asked to carry out an action that was already allowed.

## Configuration

`~/.beecode/config.json` → `browser` (defaults in `src/shared/defaults.ts`, all clamped on
load):

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | `browser_*` reports the browser disabled when off |
| `maxTabs` | `4` | Opening one more closes the least recently used tab — the evicted ids come back in the `browser_open` result |
| `homeUrl` | `https://example.com` | Where `browser_open` goes without a url |
| `persistSession` | `false` | Keep cookies/storage between runs (per workspace) |
| `showCursor` | `true` | Draw the AI cursor overlay while driving |
| `maxDownloadMb` | `50` | Download ceiling; `0` turns the cap off |
| `hibernateInactiveWorkspaces` | `true` | Flush a workspace's tabs to disk when the app switches away (below) |

## Who is driving

The agent normally owns the page. The dock's **Take over** button flips that: the address bar
becomes editable, the AI cursor is hidden, and mutating agent actions are refused until the user
hands the page back. The state says who holds it (`driver: 'agent' | 'user'`) so the model can
see why its click was refused.

While the user holds the page, hibernation is deferred — a flush would reload the page under
them.

## Seeing what the agent does

The agent's pointer is drawn into the page as a real DOM node in the isolated world, so the
page's own scripts cannot move or hide it, and it **leads** the action instead of trailing it.
`click`, `type`, `key`, `hover` and `scroll` each park it on their target first, wait
`CURSOR_LEAD_MS` (260 ms) so the travel can be followed, and only then dispatch the input. A
keystroke parks it on the focused element (`B.focusTarget()`); a scroll parks it in the middle
of the viewport, which is where the wheel event lands. The travel is a CSS transition on the
pointer's transform, and `click`/`type` add a pulse so the gesture is legible.

The overlay then takes itself down: `CURSOR_LINGER_MS` (2400 ms) after the last paint the
page-side cursor removes its whole host — pointer, label and the ring around the element —
and every new paint pushes that deadline out. Without it the last action of a turn left the
pointer, its label and the ring sitting on the page until the tab was closed. The host's own
`hide()` (take over, cursor switched off) runs the same exit, so it also drops the timer.

Each action has its own glyph and accent, so the shape says what is about to happen before it
does: the default arrow to travel (`#4c8dff`), the same arrow in another colour to click
(`#ff4d6d`), that arrow again with a dotted trail behind it to drag (`#a3e635`), an I-beam to
type (`#22d3a6`), a mouse to scroll (`#ffb020`) and a keycap to press a key (`#a78bfa`) — every
glyph a cursor you already recognise, drawn in the accent of the action it announces. Every kind
sits inside the same halo ring, every kind but `move` fires the pulse, the label carries the
accent as a left bar, and each glyph is anchored on the pixel the action will hit. The colours
and geometry are pinned by `scripts/probes/probe-ai-cursor.mjs`, which drives each of the five
actions and reads back — over CDP, through the closed shadow root — which glyph is displayed,
what colour it paints in and where it landed. It also shows the sixth (`drag`) directly, the way
the page itself does, since no browser action raises it yet. And it waits for the pointer to come
to rest before reading it: a window that is never shown has the 240 ms cursor transition
throttled, so a single fixed sleep caught the pointer halfway there now and then.

The desktop AI marker (`src/main/desktopMarkerPage.ts`) draws the same six glyphs inside its
ring, so one shape means one action on both sides of the browser dock; a test compares the two
sets and fails if they drift apart. The `drag` glyph is the one the browser has no action for
yet — a drag is a desktop gesture today (`desktop_drag`) — but the vocabulary is shared, so the
shape is drawn and proven on both sides.

That closed root is a trap worth naming: `element.shadowRoot` is `null` for it, even for the
script that attached it. Reading the root back off the host element found nothing, every
`move()` returned early, and the cursor never drew at all until the root was kept in the
script's own scope instead.

The overlay can be switched off: `browser.showCursor: false` (Settings → Browser) removes the overlay entirely; the actions then
fire with no lead at all.

## Hibernation

A tab costs a renderer process, and idle workspaces would otherwise keep theirs for the whole
run. So when the app switches workspace, that workspace's tab set is written to disk and its
tabs are dropped; the strip for that workspace shows them as parked, and the first call that
needs one rebuilds it from the record (url, title, scroll position).

- Stored one JSON file per tab under `<userData>/browser-tabs/<workspace-digest>/`; anything read
  back is validated before it is trusted.
- A set is **not** flushed while anything is using it: an agent action in flight, a page still
  loading, a session still working (`sessionBusy`), the user holding the page, or a page touched
  in the last 20 s. A deferred flush retries every 5 s instead of forcing the issue.
- Closing a tab deletes its record. The dock's clear-data control (and the agent's
  `browser_clear`) clears the partition's storage, cache and connections.
- **A restart restores the set.** Quitting parks every tab (`dispose` → `parkAll`) instead of
  closing it, and the first read of a workspace adopts its records — so the dock opens with the
  tabs the last run left, without a workspace switch. Adoption fills only the room `maxTabs`
  leaves, so a set flushed under a bigger cap comes back trimmed, and the newest restored tab
  is put in front.
- Turn it off with `browser.hibernateInactiveWorkspaces: false` — every tab then stays live for
  the whole run (and a quit closes rather than parks).
- Sleeping tabs count towards `maxTabs` like any other: the cap is a cap on the strip, not on
  memory. Evicting a sleeper drops its record with it, and the evicted ids come back in the
  `browser_open` result either way.

### Closing the browser

The top strip's Browser tab carries a `✕`, like the other tabs. It closes the dock, and when
pages are still in memory it asks first — **Hibernate pages** (default), **Close browser**, or
**Cancel**:

- **Hibernate pages** writes each tab's record and closes its view; the tabs stay in the set,
  asleep, and come back when the dock is opened again. Reopening shows that same set — no home
  tab piled on top — and wakes the tab the user was on, whose record disappears as its page comes
  back. A sleeping tab wears `☽` in the strip until it is selected.
- **Close browser** drops the tabs and their records; there is nothing left to rehydrate.
- A set that is already asleep has nothing to decide, so no question is asked.
- The question is asked only while a page still holds a renderer. A tab a session is still
  working in (or one mid-load) is **not** flushed: the dock hides, the page stays in memory, and
  the retry finishes the flush once the run lets go — 5 s at a time.
- Unlike the background flush, the ✕ is explicit: it does not wait out the 20 s quiet window, and
  the take-over guard does not hold it back.

The wording and the button-index to decision mapping live in `closePrompt.ts` so they can be
tested without a window (`closePrompt.test.ts`).

## Dock chrome

The strip, the address bar and the buttons are painted by the renderer; the page itself is a
native view placed in the reserved rectangle.

- `Ctrl+Shift+B` opens or focuses the dock; the Browser tab in the top strip has its own `✕`
  (see *Closing the browser*).
- Tab strip: `button` per tab with `aria-selected`, roving tabindex and `ArrowLeft` /
  `ArrowRight` / `Home` / `End`; `Delete` closes the focused tab. The close button is a sibling
  of the tab, not inside its ARIA subtree.
- Right-click: both menus are native and both come from data (`tabMenuItems`,
  `pageMenuItems`) that the host maps onto a `Menu`. The strip's menu closes tabs; the page's
  menu carries what the click is about - Cut/Copy/Paste/Select all in a field, "Open link in new
  tab" and "Copy link address" on a link, "Copy image" on an image - over Back / Forward /
  Reload. A menu is built only for the view that is on screen and only inside the user-gesture
  window, and a page's own menu wins where it has one (`probe-context-menu.*`).
- Reload/stop (one slot, swapped on `loading`), zoom −/100%/+ (`setZoomFactor`, restored per
  tab), take-over, and clear-data.
- Failed navigations surface as an error with the Chromium description rather than a screenshot
  of the error page.

## Non-goals

No popups as windows, no devtools, no permission grants (geolocation, camera, notifications are
denied), no downloads outside `<workspace>/Downloads`, and no sharing of the user's own browser
profile. A link that asks for a new window (`target="_blank"`) opens as a tab in the strip when
a person clicked it; a page cannot open windows on its own.

## Code map

| File | Role |
| --- | --- |
| `src/main/browser/host.ts` | Coordination: tab lifecycle, bounds, action dispatch, hibernation |
| `src/main/browser/tabs.ts` | Tab record, LRU eviction (`evictionVictims`) |
| `src/main/browser/tabMenu.ts` | The strip's right-click rows as data (`tabMenuItems`, Electron-free) |
| `src/main/browser/pageMenu.ts` | The page's right-click rows as data (`pageMenuItems`, Electron-free) |
| `src/main/browser/closePrompt.ts` | The ✕'s question: wording and button → decision (Electron-free) |
| `src/main/browser/loading.ts` | `LoadWatch` — event-driven settle, `did-fail-load` text |
| `src/main/browser/hibernate.ts` | `HibernateStore` — the on-disk tab records |
| `src/main/browser/sessionPolicy.ts` | Scheme allowlists, partition naming, sink table (Electron-free) |
| `src/main/browser/session.ts` | Electron half: hardening, `will-download`, clear-data |
| `src/main/browser/downloads.ts` | Filename sanitising, path confinement, size ceiling |
| `src/main/browser/popups.ts` | New-window decision: courier / new tab / blocked (Electron-free) |
| `src/main/browser/input.ts` | CDP key/mouse dispatch and the key table |
| `src/main/browser/surface.ts` | Offscreen surface a silent drive parks on |
| `src/main/browser/agentScript.ts` | The injected page script (snapshot, refs, scroll, cursor) |
| `src/service/browser/` | Policy, audit, tool definitions, state projection |
| `src/renderer/browserDock.ts` | The strip, address bar, buttons |

Tests sit next to their module (`*.test.ts`, plain `node:test`); the live proofs are
`scripts/probes/probe-popup.*`, `probe-download.*`, `probe-hibernate.*`, `probe-restore.*`
(two hosts over one scratch store: six tabs, a quit, then a restart that must show four) and
`probe-close-browser.*` (the ✕: three records after hibernate, one tab woken on reopen, nothing
left after close, and a busy session holding the flush until it lets go) and
`probe-context-menu.*` (a right click in a page: `context-menu` fires for a page that left the
default alone and stays silent for the one that called `preventDefault`, so a native menu cannot
double up with a page's own; the probe's CDP right click reaches the same path and arms the
gesture window a menu row would gate on), and `probe-page-menu.*` (a right click inside the page
builds exactly the edit, link and navigation rows `pageMenuItems` describes, and a parked tab
builds none even though the page still sees the click).
