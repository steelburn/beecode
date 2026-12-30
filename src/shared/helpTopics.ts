/**
 * The beeCode help, written once.
 *
 * Two surfaces read this catalogue: the in-app **Help** tab (a main-area tab beside the
 * chat) and the **Help MCP server** (`dist/help-mcp.js`), which hands the same topics to
 * any MCP client. A topic added here appears in both, so help prose must not be duplicated
 * anywhere else in the app.
 *
 * Bodies are Markdown, rendered by `renderMarkdown` in the renderer and returned verbatim
 * over MCP. Keep to the syntax that renderer understands (headings, lists, tables, fenced
 * code, blockquotes) and keep every claim checkable against the code.
 */

export type HelpCategory =
  | 'Getting started'
  | 'Working with beeCode'
  | 'Extending beeCode'
  | 'Reference';

export interface HelpTopic {
  /** Stable slug: the Help tab's selection, the MCP `help_read` argument, the resource URI. */
  id: string;
  title: string;
  category: HelpCategory;
  /** One sentence, shown in the topic list and returned by search. */
  summary: string;
  /** Extra words a search should match on beyond the title and body. */
  keywords: string[];
  /** Markdown body. */
  body: string;
}

/** Categories in the order the Help tab lists them. */
export const HELP_CATEGORIES: HelpCategory[] = [
  'Getting started',
  'Working with beeCode',
  'Extending beeCode',
  'Reference',
];

const CATALOGUE: HelpTopic[] = [
  /* ------------------------------------------------------------ getting started */
  {
    id: 'welcome',
    title: 'What beeCode is',
    category: 'Getting started',
    summary: 'A desktop agent that works on your machine, inside rules you set.',
    keywords: ['overview', 'introduction', 'about', 'architecture', 'service'],
    body: `
beeCode is an agentic desktop application. One window sits on your screen; behind it a
background **agent service** does the work: reading and writing files, running commands,
driving the built-in browser, and reaching out to applications on your desktop.

## The two things on screen

- **The chat column** is where you ask. The agent replies, calls tools, and stops to ask
  when a permission rule says it must.
- **The main area** holds tabs beside the chat: documents it produced, the embedded
  browser, slates, the Skills & MCP gallery, and this help.

## What it may touch

Nothing on your desktop happens unless the policy allows it. **Deny by default** is the
only mode: the policy lives in \`~/.beecode/policy.json\` and is edited in
**Settings → Permissions**. Every gated action arrives as an approval card in the chat,
and every decision is recorded in the Activity panel.

## How it grows

- **MCP servers** add third-party tools (browser, database, issue trackers…).
- **Skills** are instruction playbooks the model loads when a task needs them.
- **Plugins** add document handling the app ships with: PDF, OCR, table export.
- **Subagents** hand a self-contained piece of work to another agent CLI.

## Getting help

This tab is the whole manual. The same topics are served to other agents over MCP — see
*Help as an MCP server* in the Reference group.
`,
  },
  {
    id: 'workspace',
    title: 'Choosing a workspace folder',
    category: 'Getting started',
    summary: 'beeCode works in a folder you pick, never in the one it was installed into.',
    keywords: ['folder', 'gate', 'setup', 'first run', 'root', 'cwd'],
    body: `
The agent never roots itself in the directory the application was installed in. Until a
folder is chosen, a setup surface covers the column and nothing else can be started.

## Why it asks

A workspace folder is the answer to "where does this run?". File tools resolve their paths
against it, the terminal panel opens in it, and project skills and slates are looked up
inside it.

## What happens next

Once a folder is configured the gate gives way to the chat, and the session title in the
topbar shows the folder you are working in. Without a folder the gate is the only action
on screen — that is deliberate, not a bug.

## Managing workspaces

- **One folder at a time.** The workspace is the only place beeCode reads, writes and runs
  commands in; with no folder chosen the file, search and shell tools are refused rather
  than pointed at a guess.
- **Switch from the folder under the session title.** It opens a menu: *Other workspaces*
  lists the folders you worked in before, one click each, and *Open another folder as
  workspace…* picks a new one.
- **Start a session somewhere else.** Hold the \`＋\` at the head of the rail (or right-click
  it) and the same menu opens: the workspace you pick becomes the active one and the new
  session starts in it.
- **Switch in Settings.** *Settings → Workspace* shows the folder in force with **Change…**
  and **Forget**, then the recent folders; any of them can be chosen there.
- **Sessions keep their folder.** An older session remembers the workspace it ran in, so
  returning to it does not move it to the newest one.
- **Forget is not delete.** Forgetting a folder only drops it from the list of recent
  folders. Nothing on disk is removed, and the folder can be chosen again at any time.

## Related

- *Your first task* walks through the first request.
- *Skills* and *Slates* both look inside the workspace before anywhere else.
`,
  },
  {
    id: 'first-task',
    title: 'Your first task',
    category: 'Getting started',
    summary: 'From an empty window to a finished change in six steps.',
    keywords: ['start', 'tutorial', 'quickstart', 'example', 'walkthrough'],
    body: `
1. **Pick a workspace folder** — the setup surface asks for one on first run.
2. **Decide how much beeCode decides** — the selector in the topbar sets the mode:
   *Ask first*, *Plan only*, *Work on it* or *Hands off*.
3. **Say what you want** — a sentence in the composer. Attach a file with the paperclip when
   the request needs one.
4. **Watch the tool calls** — the agent reads before it writes, and each step is listed as
   it happens.
5. **Answer the approval cards** — anything the policy gates arrives in the chat with the
   tool name and its exact arguments.
6. **Look at the result** — documents, diffs and pages open as tabs beside the chat; the
   summary lists what changed.

## If you would rather see a plan first

Switch to *Plan only*. The agent then writes the steps and changes nothing at all. When
the plan reads right, switch mode and say "go".
`,
  },

  /* ------------------------------------------------------- working with beeCode */
  {
    id: 'modes',
    title: 'How much beeCode decides',
    category: 'Working with beeCode',
    summary: 'The four modes, in plain words: what each one may do without asking.',
    keywords: ['mode', 'ask', 'plan', 'act', 'autonomous', 'permission', 'selector'],
    body: `
The selector in the topbar sets the mode for the session. The names are deliberately not
"ask / plan / act / autonomous" — what you read is what it means.

| Mode | What it means for you |
| --- | --- |
| **Ask first** | beeCode reads and explains, and stops to ask before it changes anything. |
| **Plan only** | beeCode writes a step-by-step plan and changes nothing at all. |
| **Work on it** | beeCode does the work and asks whenever the permission rules say it must. |
| **Hands off** | beeCode finishes the task without stopping to ask. Only for work you trust. |

## The mode is not the last word

Even in *Hands off*, an action the policy denies stays denied: the mode relaxes the
"should I ask?" question, never the policy itself. Desktop control, shell commands and
paths outside the workspace are still governed by \`~/.beecode/policy.json\`.
`,
  },
  {
    id: 'approvals',
    title: 'Approvals and permissions',
    category: 'Working with beeCode',
    summary: 'Every gated action asks; the answers you give can become standing rules.',
    keywords: ['approve', 'allow', 'deny', 'policy', 'policy.json', 'consent', 'audit'],
    body: `
When a rule says an action needs consent, the agent stops and the chat column shows an
approval card.

## What the card tells you

- **which tool** is asking and **why**,
- the **exact arguments** it will be called with,
- and, behind *Why is it asking, and what exactly will it do?*, the rule that matched.

## The three answers

- **Yes, just this once** — allow this call, nothing more.
- **Yes, and do not ask again this session** — allow it for the rest of the session.
- **No, do not do this** — refuse; the agent is told and works around it.

## Standing rules

Permanent rules live in **Settings → Permissions** and are written to
\`~/.beecode/policy.json\`. That file is the product feature, not a hidden setting: it
decides which desktop actions (launch, focus, read, invoke, type, hotkey, screenshot,
close), which shell commands and which paths outside the workspace are allowed at all.

## Afterwards

The **Activity** panel lists what was allowed or refused, so "what did it do to my
machine?" has an answer you can read.

## Handing out the blanket grants

Two switches in **Settings → Permissions** drop the approval card for a whole class of
action at once, and the permissions page of first-run setup offers both of them too:
*Write anywhere in the workspace without asking* (\`filesystem.autoRunWorkspace\`) and *Run
interpreter commands without asking* (\`shell.autoRunInterpreter\`). Both start off. The folder
rule, the blocked words and the audit trail still apply while they are on.
`,
  },
  {
    id: 'tools',
    title: 'The built-in tools',
    category: 'Working with beeCode',
    summary: 'What the agent can do without any extension installed.',
    keywords: ['tool', 'catalogue', 'fs_read', 'shell_run', 'desktop', 'list', 'function'],
    body: `
Tools are how the agent acts. These ship with the app; MCP servers add more.

| Group | Tools | What they do |
| --- | --- | --- |
| Files | \`fs_list\`, \`fs_read\`, \`fs_write\`, \`fs_edit\`, \`fs_search\`, \`fs_mkdir\`, \`fs_move\`, \`fs_delete\`, \`fs_redact_image\` | Read and change files under the workspace |
| Shell | \`shell_run\` | Run an allowed command in the workspace |
| Desktop | \`desktop_list_apps\`, \`desktop_list_windows\`, \`desktop_launch\`, \`desktop_focus\`, \`desktop_close\`, \`desktop_ui_tree\`, \`desktop_invoke\`, \`desktop_click\`, \`desktop_drag\`, \`desktop_type\`, \`desktop_hotkey\`, \`desktop_resize\`, \`desktop_set_value\`, \`desktop_screenshot\` | See and drive permitted applications |
| Browser | \`browser_open\`, \`browser_snapshot\`, \`browser_click\`, \`browser_type\`, \`browser_key\`, \`browser_scroll\`, \`browser_wait\`, \`browser_tabs\`, \`browser_screenshot\`, \`browser_user_agent\`, \`browser_close\` | Drive the embedded browser page |
| Slates | \`create_slate\`, \`update_slate\`, \`promote_slate\`, \`package_slate\`, \`refresh_slate\`, \`slate_submissions\` | Build and publish the documents beeCode writes |
| Knowledge | \`memory_read\`, \`memory_write\`, \`memory_search\`, \`memory_list\`, \`memory_delete\`, \`memory_link\` | Keep and find what is worth remembering |
| Progress | \`todo_read\`, \`todo_write\`, \`goal_read\`, \`goal_write\`, \`ask_user\` | Track the plan and ask you a direct question |
| Skills | \`skill\`, \`skill_review\`, \`skill_install\`, \`skill_create\`, \`skill_promote\` | Load, review, install, write and promote a playbook |
| Subagents | \`subagent_delegate\`, \`subagent_list\`, \`subagent_cancel\`, \`agents_list\` | Hand work to another agent CLI or to an internal subagent |
| Scheduling | \`schedule\` | Plan work to run later |
| MCP | \`mcp_add\` | Add an MCP server from a snippet |

## A tool result that failed

A failed tool answers with \`{ "error": ... }\` rather than throwing: the agent reads the
error, adapts, and you keep seeing the whole run in the transcript.
`,
  },
  {
    id: 'browser',
    title: 'The embedded browser',
    category: 'Working with beeCode',
    summary: 'A real browser page the agent can drive — but only on sites you allow.',
    keywords: ['browser', 'dock', 'url', 'allowlist', 'web', 'page', 'view'],
    body: `
The internal browser is a real page view owned by the main process, docked beside the
chat. The agent drives it with the \`browser_*\` tools: open a URL, read the page snapshot,
click, type, scroll, wait, take a screenshot.

## It is allow-listed

Only the sites the browser allowlist permits may be opened. That list is the boundary: a
page the agent was not allowed to reach cannot be reached by asking nicely.

## What you see

While the agent works in the page, an AI cursor travels to the element it is about to act on
— or to the focused field for a keystroke, or the middle of the page for a scroll — and
rests there for a moment before anything is dispatched, so an action is never invisible.
Opening the dock yourself and typing a URL is always allowed.

## Tabs, sleep and the download cap

The dock keeps each workspace's pages as tabs and writes them to disk, so they come back
after a restart. Switching to another workspace lets beeCode hibernate the tabs it left
behind — the page view is dropped and rebuilt when the tab is shown again, which is what
gives the memory back — and closing the browser while pages are still in memory asks
first: **Hibernate pages**, **Close browser** or **Cancel**. A download that crosses
\`browser.maxDownloadMb\` (50 MB by default; 0 turns the cap off) is cancelled and the
part file removed.

## Related

- *Approvals and permissions* — the rules that gate the allowlist.
- *The built-in tools* — the \`browser_*\` group.
`,
  },
  {
    id: 'computer-use',
    title: 'Driving the desktop',
    category: 'Working with beeCode',
    summary: 'The desktop tools, the cua-driver option, and why a desktop MCP server is not trusted about itself.',
    keywords: ['desktop', 'computer use', 'cua', 'cua-driver', 'deskdive', 'mcp', 'mouse', 'keyboard', 'screenshot', 'automation', 'driver'],
    body: `
beeCode can watch and drive real applications, not only the embedded browser. The
\`desktop_*\` tools list windows, read a UI tree or a screenshot, click and type — each
call gated by your policy and an approval.

## You see where it acts

A click does not teleport the pointer: it travels to the target, settles there, and only then
clicks, so you can follow the mouse to the button before anything happens. **Settings →
Desktop control** has the switch (\`desktop.pointerGlide\`) if you would rather it jumped.

## Two ways to reach the machine

- **beeCode's own driver.** On Windows it drives UI Automation. It cannot run anywhere
  else, so on macOS and Linux that tool family could only pretend.
- **An external cua-driver.** [trycua/cua](https://github.com/trycua/cua) ships a
  driver for all three platforms that speaks MCP over stdio. One click gets you there:
  **Settings → Desktop → Cua driver → Use the CUA driver** runs the official installer if
  the binary is missing, sets the driver to \`cua\` and takes effect at once — no restart,
  and the \`desktop_*\` tools already in the list follow the switch without being rebuilt.
  A \`desktop\` block edited straight into \`config.json\` is adopted the same way.
  The same card updates, reinstalls or removes it and prints what the installer says; the
  \`desktop_*\` tools are then handed to it under the same policy and approvals. Expect a
  narrower surface than the Windows driver: it cannot raise, resize or launch a program with
  arguments, function keys and most chords are refused, and those calls answer with what the
  driver does offer. Reading and typing work, and a Store app is still attributed to the app
  itself — a Calculator window belongs to \`CalculatorApp.exe\`, not to the frame host that
  draws it, so its rule applies. Or add
  \`cua-driver mcp\` as an MCP
  server — the gallery has an entry for it — and the agent gets that server's own
  tools instead.

[lymvista/DeskDive](https://github.com/lymvista/DeskDive) is the other desktop MCP
server worth a look: \`deskdive mcp\` exposes \`desktop_observe\`, \`desktop_act\` and an
overlay, with a pause when you touch the keyboard and a double-Esc kill switch.

## Why beeCode does not take a desktop server at its word

An MCP server grades its own homework: beeCode skips the approval prompt when a
server marks a tool \`readOnlyHint\`. That is a fair trade for a server that reads
tickets, and the wrong trade for one that moves the mouse. So a server that drives
the desktop — judged by its tool names, not by its claims — is treated differently:

- its \`readOnlyHint\` is ignored. Set \`trustReadOnlyHint: true\` on that server under
  \`mcpServers\` to opt back in.
- its tools are never auto-approved. \`agent.autoApproveTools\` does not reach them and
  the approval prompt does not offer "always allow" for them, so every click is a
  decision.
- the server card on the MCP & skills panel says so in a line of its own.

The same rule covers a driver installed from the gallery, a server you added to
\`config.json\` by hand, and one the agent installed from chat.
`,
  },
  {
    id: 'slates',
    title: 'Slates',
    category: 'Working with beeCode',
    summary: 'Documents beeCode builds, versions and can publish as a self-contained page.',
    keywords: ['slate', 'document', 'html', 'publish', 'version', 'report'],
    body: `
A **slate** is a document the agent writes and keeps, rather than a file it happened to
create. Slates have versions, can be edited after the fact, and can be packaged into a
deployable archive.

## The tools

- \`create_slate\` — write the first version.
- \`update_slate\` — add a version to a slate that exists.
- \`promote_slate\` — make a version the current one.
- \`refresh_slate\` — re-render from its sources.
- \`package_slate\` — write one version into a deployable archive.
- \`slate_submissions\` — list what has been submitted.

## The Slates tab

The main area keeps a **Slates** tab listing what this session produced, with a preview of
each version. A slate can also run live in a sandboxed view; that is opt-in, and the
sandbox never gets access to the folder the document came from.

## Where the output lands

Slates open as tabs beside the chat, exactly like a document the agent edited.
`,
  },
  {
    id: 'scheduler',
    title: 'Scheduled work',
    category: 'Working with beeCode',
    summary: 'Ask for something to happen later, and see the queue of what is planned.',
    keywords: ['schedule', 'cron', 'later', 'recurring', 'timer'],
    body: `
The \`schedule\` tool lets the agent plan work for later instead of doing it now. Planned
work is listed under **Settings → Scheduled runs**, where each entry shows when it is
due, can be fired by hand and can be removed again — the same list the chat tool edits.

A schedule only fires while beeCode is running: a slot missed while it was closed is skipped,
not replayed as a backlog at the next start.

## Why schedule instead of asking twice

A recurring request — "every morning, check the open issues and summarise" — is a schedule,
not a task. Writing it down makes it visible and cancellable, which a promise in the chat
is not.

## It still obeys the rules

Scheduled work runs under the same policy and the same mode as anything else: a scheduled
command the policy denies is denied when its time comes, too.
`,
  },
  {
    id: 'housekeeping',
    title: 'The background review pass',
    category: 'Working with beeCode',
    summary: 'The one session nobody starts: it reads what the app recorded and proposes what to fix.',
    keywords: ['housekeeping', 'review', 'archive', 'policy', 'cleanup', 'old sessions'],
    body: `
It is the one session nobody starts. On its own timer it reads what the app already
recorded — the audit log, the transcripts, the policy and the service log — and looks for
the shapes that say something is in the wrong place: a target that keeps being denied and
worked around with a slower tool, an allow-list entry that asks you every single time, one
nothing has used in weeks.

**Nothing changes by itself.** Every finding is a card in the **Housekeeping** panel (the
rail, under **Background**): apply it and the policy entry is written, dismiss it and the
decision is remembered so the same card does not come back.

It also offers to archive sessions nobody has opened in a while — opened, not merely
listed. An archived session is zipped into its month under ~/.beecode/sessions/archive and
can be restored from the same panel: nothing is deleted, it is only moved, and pinned
sessions and a schedule's target are never offered.

The timer lives in ~/.beecode/config.json under **housekeeping**: **intervalHours** (24),
**archiveAfterDays** (30) and **autoArchive** (off — propose only). A pass runs only while
the app is idle, so it never competes with your turn.

## Related

- *Approvals and permissions* — what a finding would change.
- *Scheduled work* — the other thing that runs without you.
`,
  },
  {
    id: 'memory',
    title: 'Memory, goals and to-dos',
    category: 'Working with beeCode',
    summary: 'What beeCode remembers between sessions, and what it only remembers today.',
    keywords: ['memory', 'knowledge', 'goal', 'todo', 'remember', 'notes', 'context'],
    body: `
Three different things, kept in three different places:

- **The goal** — the one line that says what this session is for. It stays fixed while
  the to-do list tracks progress.
- **To-dos** — the steps of the current plan. They are session scoped: when the objective
  changes, the old steps are archived with it.
- **Memory** — durable notes that outlive the session, read and written with
  \`memory_read\`, \`memory_write\`, \`memory_search\`, \`memory_list\`, \`memory_delete\` and
  \`memory_link\`.

## Nothing is remembered behind your back

A proposed memory arrives as a proposal you can accept or discard in the **Memory** panel;
accepted entries can be revealed on disk from there too.

## Knowledge sources

The **Knowledge** panel lists the files and folders the agent may consult for this
workspace. Adding a source is an explicit step, not a side effect of reading a file.
`,
  },

  {
    id: 'voice',
    title: 'Talking instead of typing',
    category: 'Working with beeCode',
    summary: 'The microphone, spoken replies and conversation mode.',
    keywords: ['voice', 'microphone', 'speak', 'speech', 'talk', 'audio', 'listen', 'conversation', 'noise', 'sensitivity'],
    body: `
Three round buttons sit at the right end of the composer. They stay hidden until both
halves are configured — **Settings → Media**: switch on **Speech to text** and **Text to
speech**, each with
either a preset that names a model or *Local (this machine)* — and until Windows lets desktop
apps use the microphone.

| Button | What it does |
| --- | --- |
| the microphone | One click records, the next sends. The transcript joins whatever is already typed and leaves as an ordinary prompt, so every guard a typed prompt meets applies. It stops itself after 90 seconds. |
| the speaker | Whether replies are read out loud. Off by default, even with text to speech configured. |
| the speech bubble | Conversation mode: the microphone stays open, a pause of about a second sends what you said, and the answer is read back short. |

**Settings → Voice** holds the two microphone preferences, both read when a recording starts:
*Noise cancellation* lets the app filter steady background noise, cancel the reply it is
playing and lift a quiet microphone — switch it off for a headset that filters on its own —
and *Sensitivity* says how loud a voice has to be before conversation mode starts listening to
it (low in a noisy room, high when you speak softly).

The voice select beside the speaker picks the voice replies are spoken in — the provider
default, whatever \`media.tts.voice\` configures, or a common name. It applies from the
next sentence on and is remembered per window; the media tools keep speaking in the
configured voice.

Only the assistant's words are spoken: code blocks, links, tables and emphasis are
stripped, and a long answer is cut at a sentence. While an answer is still being written,
each finished sentence is spoken as it arrives, queued behind the one playing.

In conversation mode the microphone is closed while a turn runs and while a reply is
being spoken, so it never hears its own answer: talking over a reply does not interrupt it,
and those words are not heard at all. Nothing is streamed — the clip is uploaded when you
stop, and every spoken sentence is its own provider call, which is what makes both halves
billable — unless the capability is set to *Local (this machine)*, which spends nothing but
time.

**Test microphone** in that card records four seconds with the settings shown and plays them
straight back, which is how you hear what a recording would send before you rely on it. The same
button ends the recording early or stops the playback, and leaving **Settings → Voice** stops the
clip too.

*Related: Settings, models and endpoints · The built-in tools.*
`,
  },

  {
    id: 'media-playback',
    title: 'Playing, listening to and keeping media',
    category: 'Working with beeCode',
    summary: 'Where generated audio, video and images show up, the Media tab, and the local toolchain.',
    keywords: ['media', 'play', 'playback', 'listen', 'audio', 'video', 'image', 'library', 'whisper', 'piper', 'ffmpeg', 'toolchain'],
    body: `
Media beeCode produces or collects is meant to be usable without leaving the app.

| Where | What you get |
| --- | --- |
| a message | a fenced block named \`audio\`, \`mp3\`, \`video\`, \`mp4\` or \`webm\` becomes a player. The block holds either a file path or a base64 payload. |
| the Files tab | opening a media file shows the same player, with duration and size, inside the document pane. |
| the **Media** tab | one list of everything: the app's media folder, the configured \`media.outputDir\` and any media the open workspace carries. Each row plays in place, with **Reveal** and **Remove**. |

Nothing plays on its own — every player waits for a click — and a player seeks, because the
app answers byte-range requests for its own files.

**The local toolchain.** whisper.cpp hears and piper or Kokoro speaks using nothing but files on
this machine — no endpoint, no API key, no bill. **Settings → Media → Media toolchain**
shows each executable, its licence, whether it is installed and how many of its model weights
are on disk:

| Component | For | How it arrives |
| --- | --- | --- |
| whisper.cpp | speech to text | in the installer — MIT |
| piper | text to speech | downloaded on first use — it links espeak-ng, which is GPL-3.0 |
| kokoro | text to speech, the alternative to piper | pip-installed on first use — it phonemises through the same GPL-3.0 espeak-ng |
| ffmpeg | format conversion | downloaded on first use — H.264/AAC sit under the MPEG-LA patent pools |

Piper's Install brings three starter voices (en_US-lessac-medium, en_US-kristin-medium,
en_US-john-medium) at about 63 MB each, and the **Voices** button in the top bar opens the
**Voice Gallery** page: it lists all 77 voices the pinned piper build can load across 30
languages, plays piper's own sample for each one before anything is downloaded, and adds
one voice at a time. Kokoro brings all
54 of its voices in a single pack. None of this is shipped inside the installer on
purpose: the licences do not allow redistributing it with the app. **Install** fetches an executable into your own user folder
(\`~/.beecode/toolchain\`) — only when you ask — and with it the model weights it runs
on: whisper's \`ggml-base.en.bin\` (about 148 MB) and piper's \`en_US-lessac-medium.onnx\`
plus its \`.onnx.json\`. A weight must match a pinned SHA-256 before it is kept; **Remove**
deletes the weights with the executable. Playback needs none of them.

Install lands the executable at \`~/.beecode/toolchain/<component>/<binary>\` — piper at
\`…/piper/piper.exe\` — and unwraps an archive that wraps its files in a folder of its own, so
the binary never sits a level below the path beeCode looks at.

To use it, open **Settings → Media** and choose *Local (this machine —
no endpoint, no key)* for speech to text and/or text to speech. Nothing is uploaded in that
mode — the clip goes to whisper.cpp and every spoken sentence to piper or Kokoro as a local
process — and the capability is only switched on once its engine and its weights are both on
disk; a call that arrives earlier names what to install. Text to speech has a **Local
engine** dropdown beside the Voice field: piper (the default) or Kokoro (54 voices, speaking
with \`af_heart\` unless you name another), stored as \`media.tts.localEngine\` so the preset stays
*Local (this machine)* either way. Kokoro is a pinned Python package installed on the
interpreter the app already ships rather than a downloaded executable. Image and video
generation still need a preset from **Models**.

*Related: Talking instead of typing · Media: speech, images and video.*
`,
  },

  /* ---------------------------------------------------------- extending beeCode */
  {
    id: 'mcp',
    title: 'MCP servers',
    category: 'Extending beeCode',
    summary: 'Third-party tools, spoken over the Model Context Protocol.',
    keywords: ['mcp', 'server', 'stdio', 'http', 'tools', 'config.json', 'integration'],
    body: `
An MCP server adds tools beeCode does not ship with. They are configured under
\`mcpServers\` in \`~/.beecode/config.json\`, and each entry can be a **stdio** server
(beeCode spawns a command) or an **http** server (beeCode talks to a URL).

\`\`\`json
{
  "mcpServers": {
    "filesystem": {
      "enabled": true,
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/work"]
    }
  }
}
\`\`\`

## What they contribute

Each server reports its tools at connect time; they appear in the agent's tool list as
\`mcp__<server>__<tool>\`. A server that is listed but disabled is never started, and a
server that fails to start reports the reason instead of failing silently.

## Three ways in

- **Settings → MCP & skills** lists what is configured and what each server contributed.
- **The Skills & MCP gallery** (topbar icon or \`Ctrl+Shift+G\`) browses a catalogue and
  fills in the form for you.
- **The \`mcp_add\` tool** takes a pasted \`{"mcpServers": {…}}\` snippet, saves it and
  reports whether it connected.

## Related

- *Help as an MCP server* — beeCode's own help, served over MCP.
- *Skills* — instruction playbooks rather than tools.
`,
  },
  {
    id: 'skills',
    title: 'Skills',
    category: 'Extending beeCode',
    summary: 'Instruction playbooks the model loads when a task calls for one.',
    keywords: ['skill', 'SKILL.md', 'playbook', 'instructions', 'prompt'],
    body: `
A skill is a \`SKILL.md\` file: a named playbook the agent loads on demand instead of
carrying it in every prompt. Skills come from \`~/.beecode/skills\` (yours) or from a
directory in the workspace (the project's).

## Working with them

- \`skill\` — load a skill by name and follow it.
- \`skill_review\` — check a skill or a draft, and get the playbook text back.
- \`skill_install\` — install one from a URL (a raw SKILL.md or a .zip) or an
  \`npx skills add owner/repo --skill slug\` line.
- \`skill_create\` — write a new one.
- \`skill_promote\` — move a project skill into your own collection.

The **Skills & MCP gallery** installs one from the catalogue, and **Settings → MCP &
skills** lists what is installed with its source.

## Skill or tool?

A tool **does** something; a skill **tells the agent how** to do something with the tools
it already has. If you find yourself repeating the same instructions in the chat, that is
a skill.

## Turning a flow into a skill

When the same sequence of steps comes up a second time, the agent will offer to write it
down: draft the playbook, run \`skill_review\` on the draft, show you the result, and only
then call \`skill_create\`. \`skill_review\` is the deterministic half — a description that
says nothing, a body with no ordered steps, a package file the skill promises but does not
ship, a backticked tool name that is not in the live catalogue — and it hands the playbook
text back, so the judgement stays with the model and with you. Nothing is written until
you agree.
`,
  },
  {
    id: 'subagents',
    title: 'Subagents',
    category: 'Extending beeCode',
    summary: 'Hand a self-contained piece of work to another agent CLI.',
    keywords: ['subagent', 'delegate', 'agent', 'claude', 'codex', 'delegation'],
    body: `
When a task is better split up — a large self-contained implementation, a long refactor —
beeCode can delegate it to an installed external agent CLI instead of doing it inline.

## The tools

- \`subagent_delegate\` — hand over a task with full instructions.
- \`subagent_list\` — what is running and what it produced.
- \`subagent_cancel\` — stop one.
- \`agents_list\` — which agent CLIs are installed and usable.

## Internal subagents

Beside the external agent CLIs there is an **internal** subagent: a second beeCode session
on the same service, under the same policy. It starts read-only — it can read files, search
and load skills, and nothing more.

The parent decides what else it may have, per run, through the \`capabilities\` argument:

| Capability | What it adds |
| --- | --- |
| \`browser\` | The internal browser: open a page, read it, click, type |

A grant is scoped to that one run and recorded on it, so \`subagent_list\` shows what a child
was allowed to do. Anything not granted stays out of its catalogue: the desktop, shell,
write, MCP and delegating groups are unreachable unless the capability carrying them is
requested. Ask for a name that cannot be granted and the call is refused with the list of
grantable names, instead of quietly handing over nothing.

## How a run comes back

A delegated run works in its own worktree, so the branch you are on is never touched. When
it finishes you get the result, and the run can be committed, pushed and opened as a pull
request from there.

## Watching it

A delegated run continues in the background: its progress streams in the agent panel and
the run card in this chat updates as it goes.
`,
  },
  {
    id: 'plugins',
    title: 'Plugins',
    category: 'Extending beeCode',
    summary: 'Document handling the app ships with: PDF, OCR, table export.',
    keywords: ['plugin', 'pdf', 'ocr', 'xlsx', 'excel', 'table', 'export', 'screenshot'],
    body: `
Plugins are the inward-facing counterpart to MCP servers: they decide how beeCode handles
a document it is shown, rather than adding new outward actions.

| Built-in plugin | What it handles |
| --- | --- |
| PDF viewer | Show a PDF page as a document tab |
| PDF generator | Write a document out as a PDF |
| OCR | Read text out of a picture or a scan |
| Table export | Turn a table into a spreadsheet |

Plugins are listed — and can be reloaded — from **Settings → MCP & skills**. They run in
the app's own process; nothing is fetched from the network to open a document.
`,
  },

  /* ------------------------------------------------------------------ reference */
  {
    id: 'shortcuts',
    title: 'Keyboard shortcuts',
    category: 'Reference',
    summary: 'The handful of keys worth knowing.',
    keywords: ['keyboard', 'hotkey', 'shortcut', 'ctrl', 'escape'],
    body: `
| Keys | What it does |
| --- | --- |
| \`Ctrl+,\` | Open or close Settings |
| \`Ctrl+Backtick\` | Open or close the terminal panel |
| \`Ctrl+Shift+G\` | Open or close the Skills & MCP gallery |
| \`Ctrl+Shift+B\` | Open or close the embedded browser |
| \`Ctrl+Shift+S\` | Toggle the editor split |
| \`Ctrl+Shift+H\` | Open this Help tab |
| \`Esc\` | Close the top layer: a dialog first, then the terminal panel |

## Notes

- On macOS \`Cmd\` takes the place of \`Ctrl\`.
- \`Ctrl+Shift+I\` opens the developer tools, and only when developer mode is on in the
  configuration.
- The gallery, browser and Help tabs are toggles: the shortcut opens them, the same
  shortcut (or the tab's own close button) takes them away again.
`,
  },
  {
    id: 'icons',
    title: 'What the icons do',
    category: 'Reference',
    summary: 'The glyph-only buttons in the window chrome and inside the panels, one by one.',
    keywords: ['icons', 'icon', 'glyph', 'button', 'toolbar', 'topbar', 'rail', 'chrome', 'panel', 'explorer', 'gallery', 'memory', 'document', 'legend', 'hamburger', 'column', 'hold', 'long press'],
    body: `
Most of beeCode is buttons with words on them. The glyph-only ones are the chrome around the
window — present in every session, and each naming itself when you hover it — plus a handful
that sit inside the panels. Here they are in the order you meet them.

## The left rail

| Glyph | What it does |
| --- | --- |
| \`✕\` at the left of the name | Fold the navigation column away — with the column
  gone the same button sits at the topbar's left edge as \`☰\` and brings it back |
| \`＋\` beside the name | Start a new session in this workspace (\`Ctrl+N\`). Hold it, or
  right-click it, to pick a different workspace: beeCode switches to it and starts the
  session there |
| \`▸\` / \`▾\` on a group header | Collapse or expand that workspace's sessions; the chips beside it count what is in there (\`open\`, \`2 busy\`, \`●\` unread, the session count) |
| the dot at the foot | The agent service's state — a status, not a button |
| \`⟳\` beside the dot | Restart the agent service; the session, its transcript and its files stay |
| the badge at the foot | There only when a newer installer has been published — it opens the release notes |

## The topbar

| Glyph | What it does |
| --- | --- |
| folder + path | This session's workspace folder — click to change it |
| \`◐\` | The colour scheme: click to cycle the list Appearance shows |
| the *how much it decides* select | see *How much beeCode decides* |
| the model select | the model that answers this session |
| the terminal prompt \`>_\` | The workspace terminal panel (\`Ctrl+Backtick\`) |
| the globe | The embedded browser tab (\`Ctrl+Shift+B\`) |
| the two columns | Split the main area: chat beside the document or browser (\`Ctrl+Shift+S\`) |
| the four squares | The Skills & MCP gallery (\`Ctrl+Shift+G\`) |
| \`?\` | This manual, as a tab beside the chat (\`Ctrl+Shift+H\`) |
| the gear | Settings (\`Ctrl+,\`) |

The column switch never leaves the window's left edge: it is the \`✕\` at the head of the
rail while the column is up, and \`☰\` in the topbar's left slot while the column is
collapsed. The side panel folds away from its own pin — unpin it and click outside it — and
returns from the slim handle on the right window edge. The **Jump to the latest message**
pill with a chevron appears over the bottom of the transcript as soon as you scroll up — it
reads **New messages** once a later message has arrived — and clicking it locks the column
back to the newest entry.

## The composer

| Glyph | What it does |
| --- | --- |
| the paperclip | Attach files to the prompt |
| the plug | Add an MCP server or create a skill — the dialog behind Settings → MCP & skills |
| the up arrow | Send the prompt (\`Enter\`; \`Shift+Enter\` for a new line) |
| the square | Stop the running turn — it replaces the arrow while one runs |
| the microphone | Talk to the agent: click to record, click again to send what you said |
| the speaker | Whether replies are read out loud |
| the voice select | The voice replies are spoken in — the dropdown beside the speaker |
| the speech bubble | Conversation mode: speak, pause, hear a short answer |

## Anywhere

| Glyph | What it does |
| --- | --- |
| \`✕\` | Close whatever it sits in — a main-area tab, the settings dialog (\`Esc\`), a notice, the What's new card. The tooltip names the thing. The one \`✕\` that closes nothing is the one at the head of the rail: it folds the navigation column |
| the pin | The side panel: pinned it is a column, unpinned it floats over the chat — clicked away while unpinned it hides, leaving the handle on the right edge |

## Inside a panel

Panels mostly name their buttons in words — **Refresh**, **Open folder**, **Keep** and
**Discard** in the Memory card; **Copy**, **Download…** and **Package .zip** in a document's
toolbar; **Details**, **Install**, **Reload** and **Load more** in the gallery; **Run**,
**Stop** and **Clear** in the terminal panel. The glyph-only ones inside a panel are these:

| Glyph | Where | What it does |
| --- | --- | --- |
| \`⟳\` | Workspace files card | Reload the folder you are looking at; on a mirrored folder row it re-mirrors that source now |
| \`↑ up\` | The file breadcrumb | Go up to the parent folder |
| \`▶\` / \`■\` / \`↻\` *Live* | A slate document's toolbar | Run, stop or retry the live page |
| \`✎\` | Plan card, GOAL row | Edit the goal |
| \`✕\` | Plan card, GOAL row | Clear the goal |
| \`✕\` | A document tab | Close that tab — the tooltip names the file |
| \`✕\` | An attachment chip under the composer | Remove that attachment |
| \`✕\` | The terminal panel's header | Close the terminal panel |
| \`✕\` | A session row in the rail | Delete the session |

- Hold means press and keep holding for about half a second. One button uses it: the \`＋\`
  at the head of the rail, where a hold (or a right-click) picks the workspace for the new
  session instead of starting one here.
- Not buttons: \`▸\` for a folder and \`·\` for a file in the file list.
- Two of the buttons above still say something, so they read fine on their own: the
  breadcrumb \`↑ up\`, and the live switch, whose word follows the state.

Every other button inside a panel carries a tooltip of its own, so hovering is always the
short way to an answer.

*Related: Keyboard shortcuts · How much beeCode decides · Settings, models and endpoints.*
`,
  },
  {
    id: 'settings',
    title: 'Settings, models and endpoints',
    category: 'Reference',
    summary: 'Where the model, the endpoint and the app preferences are set.',
    keywords: ['settings', 'model', 'endpoint', 'llm', 'api key', 'config', 'theme', 'palette', 'search'],
    body: `
**Settings** — the gear in the topbar, or \`Ctrl+,\` — is where the endpoint, the model and
the app preferences live. It opens as a dialog over the workspace and closes with \`Esc\`.

## Finding a setting

The box at the top of the list searches every section at once: type what the setting is for
— \`theme\`, \`api key\`, \`cron\`, \`subagent\` — and the sections step aside for the cards that
match, each under the name of the section it lives in. Picking one (or pressing \`Enter\` on
the first) opens that section, scrolls the card into view and lights it for a moment; the
box clears itself, so the list of sections is back with the one you landed on selected. The
arrows move through the hits, and \`Esc\` in the box clears the search rather than closing the
dialog. The Safe Wallet is not offered unless developer mode is on.

## What is in there

The sections are a list down the left side of the dialog, and each one is a page of its own:

- **General** — the setup and service cards, the goal & to-do switch, slates and live
  pages, and developer mode.
- **Appearance** — every colour scheme as a card you press, the type a palette recommends,
  and the chat verbosity picker (see below).
- **Models** — the provider, the endpoint, the model id and the saved presets.
- **Workspace** — the folder in force with **Change…** and **Forget**, the recent folders,
  and how workspaces are managed.
- **Desktop** — what the agent may see and drive on this machine, and the internal browser.
- **Agents** — the agent card (default mode, max steps, reply verbosity and the chat
  verbosity picker), subagents, and the external CLI agents beeCode can delegate to.
- **Tools** — the whole catalogue, one switch per tool.
- **Permissions** — the policy edited in place: desktop actions, shell commands, paths.
- **MCP & skills** — every configured server, skill and plugin with what it contributed.
- **Scheduled runs** — the prompts that run on a timer, with the folder each one works in.
- **Safe Wallet** (only while developer mode is on) — the app's named credentials: an HTTP
  login, an API key, an SSH key or a SharePoint token, which an authenticated knowledge
  source names instead of carrying its own secret.

## Colour schemes

**Appearance** shows the schemes as cards. The ◐ button in the topbar opens a panel of
sample cards instead — one per scheme, painted in that scheme, so a scheme is seen before
it is chosen; pressing one applies it and leaves the panel open. The list is
System, Light and Dark, then every palette in the catalogue: the
fifteen shipped ones (Midnight, Ember, Sepia, Liquid Glass, Obsidian Terminal, Alabaster
Editorial, Nordic Slate, Synthwave Midnight, Matcha Botanical, Solarized Amber,
Neo-Brutalist Pop, Frost Glassmorphism, Monochrome Swiss, Deep Oceanic and Dawn), of
which Liquid Glass and Frost Glassmorphism also blur their surfaces, plus whatever sits
in \`~/.beecode/themes/\` — one JSON file per theme, described in docs/theming.md. Either
surface applies a scheme the moment it is pressed, and the window behind the dialog is the
preview; the same picker is the last step of first-run setup, before the summary page.

## Typography

A palette also names the faces it recommends (a \`fonts\` block writing \`--display\`,
\`--sans\` and \`--mono\`), so Synthwave sets its headings in
Space Grotesk and its body in DM Sans while Sepia reads as Newsreader with IBM Plex Mono.
The fourteen families come with the app, so the type is right offline too.

**Text size** is a slider rather than a constant: 85% to 160% in 5% steps, 100% being the
size the design is drawn at. **Appearance**, the ◐ panel and the appearance step of
first-run setup each carry the same row, and it writes one custom property on the root
element — so every rung of the type scale, from the transcript to the rail, the panels and
the dialogs, grows together as the thumb moves. The choice is kept as
\`beecode.fontScale\` beside the colour scheme, not in the config file, and the **Reset**
button beside the readout appears whenever the size is not 100% and puts it back there.

## Chat verbosity

The **Chat verbosity** picker sits under the colour schemes in **Appearance**, and a second
copy sits in **Configuration → Agents**, right below Reply verbosity: one setting, two doors.
It decides what the Chat tab paints, not how the assistant writes — how much detail the
replies carry is the reply verbosity (1 terse … 5 verbose), and the two are separate settings
on purpose.

First-run setup asks for both in one slider. Dragging it sets the reply verbosity and names
the chat level it lands on: 1 or 2 **Quiet**, 3 **Normal**, 4 or 5 **Detailed**. The level is
shown under the slider as it moves and repeated on the last page of the wizard, so the
transcript from then on shows what setup promised.

| Level | What the transcript shows |
| --- | --- |
| **Quiet** | the answers, the slates, the cards that failed and the ones that carry a media preview |
| **Normal** | every tool card, collapsed to its one-line head (the default) |
| **Detailed** | every tool card already open, with its arguments and result |

A press applies at once: the transcript behind the dialog repaints, the way a colour scheme
does. Quiet still keeps a card whose call failed, because the answer alone would not say
that something broke — and one that carries a media preview, since the picture, clip or
recording it wrote is the answer itself, shown open and without the JSON receipt it
replaces. The choice is remembered per window beside the colour scheme, so it
is not part of the config file in **~/.beecode**.

## Where the files are

| File | What it holds |
| --- | --- |
| \`~/.beecode/config.json\` | settings, \`mcpServers\`, feature flags |
| \`~/.beecode/policy.json\` | the permission policy |
| \`~/.beecode/skills/\` | your skills |
| \`~/.beecode/themes/\` | your colour palettes, one JSON file per theme |

A model key can also come from the environment, which keeps it out of the config file.
`,
  },
  {
    id: 'troubleshooting',
    title: 'When something goes wrong',
    category: 'Reference',
    summary: 'What the status dot means, and where to look next.',
    keywords: ['error', 'problem', 'debug', 'logs', 'service', 'stuck', 'status'],
    body: `
## Start with the status dot

The dot in the topbar reports the agent service. Grey means the service is not answering —
no request will complete until it does. Everything else on screen depends on it.

## Common causes

- **No workspace folder.** The setup gate covers the column and nothing else can start
  until a folder is chosen. That is the gate, not a failure.
- **A refused action.** The Activity panel shows what was denied and by which rule; the
  policy in **Settings → Permissions** is where the rule changes.
- **An MCP server that will not start.** Settings → MCP & skills shows the start failure
  with the reason instead of hiding the server.
- **A stale page or a blank tab.** Close the tab and reopen it; the tabs are a view onto
  the service, not the state itself.

## Developer mode

With developer mode on, \`Ctrl+Shift+I\` opens the developer tools — the quickest way to
read a renderer error. Service errors land in the log next to the bundles.
`,
  },
  {
    id: 'help-mcp',
    title: 'Help as an MCP server',
    category: 'Reference',
    summary: 'The same topics this tab shows, served to any MCP client over stdio.',
    keywords: ['help', 'mcp', 'server', 'stdio', 'tool', 'help_search', 'help_read', 'resource'],
    body: `
This manual has a second face. \`dist/help-mcp.js\` is a small MCP server that serves the
very same catalogue over stdio, so an agent — beeCode itself, or any other MCP client —
can ask instead of guessing.

## The tools it offers

| Tool | Arguments | Result |
| --- | --- | --- |
| \`help_topics\` | \`category\` (optional) | Every topic as id, title, category and summary |
| \`help_search\` | \`query\`, \`limit\` (optional) | Ranked matches with the line that matched |
| \`help_read\` | \`id\` | The full Markdown body of one topic |

Each topic is also published as an MCP resource at \`beecode-help://<id>\`, readable with
\`resources/read\`.

## Register it in beeCode

Add it to \`mcpServers\` in \`~/.beecode/config.json\`:

\`\`\`json
{
  "mcpServers": {
    "help": {
      "enabled": true,
      "transport": "stdio",
      "command": "node",
      "args": ["D:/path/to/beecode/dist/help-mcp.js"]
    }
  }
}
\`\`\`

The agent then sees \`mcp__help__help_search\`, \`mcp__help__help_read\` and
\`mcp__help__help_topics\` beside its built-in tools.

## Register it anywhere else

Any MCP client takes the same command. Because the server is one bundled file with Node
builtins only, it starts without installing anything:

\`\`\`
node dist/help-mcp.js
\`\`\`

## Related

- *MCP servers* — how beeCode treats every MCP server.
- *The built-in tools* — what the agent can do without any of this.
`,
  },
];

/**
 * The catalogue with each body trimmed: the template literals above open and close on a
 * newline so the source stays readable, and neither surface wants that blank line.
 */
export const HELP_TOPICS: HelpTopic[] = CATALOGUE.map((topic) => ({
  ...topic,
  body: topic.body.replace(/^\n+/, '').trimEnd(),
}));

/** The topic with this id, or undefined. */
export function findHelpTopic(id: string): HelpTopic | undefined {
  return HELP_TOPICS.find((topic) => topic.id === id);
}
