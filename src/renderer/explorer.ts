import type {
  FsEntry,
  FsListing,
  KnowledgeFolder,
  KnowledgeRemoteKind,
  WalletEntryView,
} from '../shared/protocol';
import { clear, h } from './dom';

/**
 * The workspace explorer: a read-only view of the folders under the workspace root.
 *
 * The service returns one directory at a time (and one file preview at a time), so a huge
 * repository never lands in the UI in one go. Nothing here resolves or joins paths — the
 * service hands back absolute paths and the renderer only echoes them back.
 */

/**
 * The "add a remote source" form: what the user has typed so far.
 *
 * The password lives here only until the service has it; it is never read back from the
 * workspace state.
 */
export interface KnowledgeSourceForm {
  kind: KnowledgeRemoteKind;
  url: string;
  label: string;
  ref: string;
  username: string;
  password: string;
  /**
   * Safe Wallet entry id used as the credential. When set, the two fields above are ignored and
   * the entry's own secrets are resolved by the service on every sync.
   */
  auth?: string;
  /**
   * App registration id the Microsoft sign-in runs as — the Application (client) ID of the Entra
   * app the user's administrator registered. Empty means "use the id remembered from an earlier
   * sign-in", and if there is none the service falls back to its built-in client, which Microsoft
   * will not issue Graph tokens to.
   */
  clientId?: string;
  /** Set while the first mirror runs, so the form cannot be submitted twice. */
  busy?: boolean;
  /** Why the last attempt failed. */
  error?: string;
  /**
   * A Microsoft 365 sign-in in progress: the short code to type on Microsoft's page. Set while
   * the sign-in runs and dropped once the wallet entry it produces is selected.
   */
  signIn?: { userCode: string; verificationUri: string; error?: string; adminConsentUrl?: string };
}

export interface ExplorerState {
  /** Directory currently listed; undefined until the first listing arrives. */
  path?: string;
  listing?: FsListing;
  /** Last failure, shown in place of the listing. */
  error?: string;
  /** Read-only knowledge folders the workspace can consult (shared with other workspaces). */
  knowledge?: KnowledgeFolder[];
  /** Safe Wallet entries offered as the credential of an authenticated remote. */
  wallet?: WalletEntryView[];
  /**
   * Workspace-relative paths that landed here from the last drop. Rows matching one of them play
   * the landing animation once; the renderer clears the list so a later repaint stays still.
   */
  fresh?: string[];
  /** Knowledge folder that a copy from the workspace lands in. */
  copyTarget?: string;
  /** Open "add a URL / WebDAV / git source" form; undefined while collapsed. */
  sourceForm?: KnowledgeSourceForm;
  /** Text typed into the "new subfolder" field, kept across re-renders. */
  newFolder?: string;
}

export interface ExplorerCallbacks {
  /** List a directory; without a path the service lists the workspace root. */
  open: (path?: string) => void;
  /** Open a file as a tab in the main area — the only place a file is shown. */
  openDoc: (path: string) => void;
  /**
   * Sign in to Microsoft 365 for a SharePoint library. The service runs the OAuth flow and the
   * form shows the code it hands back — no wallet entry, tenant or client id to type.
   */
  signInMicrosoft: () => void;
  /** Open Microsoft's sign-in page in the user's browser, where that code is typed. */
  openSignInPage: (url: string) => void;
  /**
   * Show a path in the OS file manager: the folder currently listed, or the workspace root.
   * The renderer cannot do this itself — the shell lives in the main process.
   */
  reveal: (path?: string) => void;
  /**
   * Right-click on a row, or — with no entry — on the folder the panel is listing. What the
   * menu offers is the app's business, so a right-click reaches the same actions as the
   * buttons do instead of a second, narrower set of them.
   */
  contextMenu: (entry: FsEntry | undefined, at: { x: number; y: number }) => void;
  /** Attach a folder as shared read-only knowledge. */
  addKnowledge: () => void;
  /** Detach a knowledge folder; nothing on disk is deleted. */
  removeKnowledge: (path: string) => void;
  /** Pick which knowledge folder copies land in. */
  selectKnowledge: (path: string) => void;
  /** Remember what was typed into the new-subfolder field. */
  editKnowledgeName: (name: string) => void;
  /** Create a subfolder inside a knowledge folder. */
  createKnowledgeFolder: (path: string) => void;
  /** Copy a workspace file into the selected knowledge folder. */
  copyToKnowledge: (path: string) => void;
  /** Open or close the form for adding a URL, WebDAV or git knowledge source. */
  toggleKnowledgeSource: () => void;
  /** Patch one field of that form. */
  editKnowledgeSource: (patch: Partial<KnowledgeSourceForm>) => void;
  /** Mirror the source described by the form and attach it. */
  addKnowledgeSource: () => void;
  /** Re-mirror one remote source, or every one when no path is given. */
  syncKnowledge: (path?: string) => void;
}

export function renderExplorer(host: HTMLElement, state: ExplorerState, cb: ExplorerCallbacks): void {
  clear(host);
  const card = h('div', { class: 'card explorer' });
  // Right-click anywhere that is not a row is a right-click on the folder itself: the rows
  // stop the event, so only the space between them reaches this.
  card.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    cb.contextMenu(undefined, { x: event.clientX, y: event.clientY });
  });
  card.append(
    h(
      'div',
      { class: 'explorer-head' },
      h('div', { class: 'card-title', text: 'Workspace files' }),
      h(
        'div',
        { class: 'explorer-head-actions' },
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: 'Open',
          title: 'Open this folder in Explorer',
          on: { click: () => cb.reveal(state.path) },
        }),
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: '⟳',
          title: 'Reload this folder',
          on: { click: () => cb.open(state.path) },
        }),
      ),
    ),
  );

  if (state.error) {
    card.append(h('div', { class: 'explorer-empty', text: state.error }));
    host.append(card);
    return;
  }

  const listing = state.listing;
  if (!listing) {
    card.append(h('div', { class: 'explorer-empty', text: 'Reading the workspace…' }));
    host.append(card);
    return;
  }

  const crumbs = h('div', { class: 'explorer-crumbs' });
  if (listing.parent) {
    crumbs.append(
      h('button', {
        class: 'btn ghost small',
        type: 'button',
        text: '↑ up',
        title: listing.parent,
        on: { click: () => cb.open(listing.parent) },
      }),
    );
  }
  crumbs.append(h('span', { class: 'explorer-path', text: listing.path, title: listing.path }));
  card.append(crumbs);

  if (!listing.entries.length) {
    card.append(h('div', { class: 'explorer-empty', text: 'This folder is empty.' }));
  } else {
    const list = h('div', { class: 'explorer-list' });
    // A dropped path is workspace-relative and the row holds an absolute one, so the match is on
    // the tail: the drop landed in this very folder, which is why the suffix is enough.
    const landed = (state.fresh ?? []).map((path) => path.replace(/\\/g, '/').toLowerCase());
    const isFresh = (path: string) => {
      const normalized = path.replace(/\\/g, '/').toLowerCase();
      return landed.some((suffix) => normalized === suffix || normalized.endsWith(`/${suffix}`));
    };
    for (const entry of listing.entries) {
      list.append(
        h(
          'div',
          { class: 'explorer-item' },
          h(
            'button',
            {
              class: `explorer-row${entry.dir ? ' dir' : ''}${isFresh(entry.path) ? ' fresh' : ''}`,
              type: 'button',
              title: entry.path,
              // A file is read in the main area, never in a pane this narrow: the tab there
              // has the room a table, a log or a picture needs.
              on: {
                click: () => (entry.dir ? cb.open(entry.path) : cb.openDoc(entry.path)),
                contextmenu: (event) => {
                  const at = event as MouseEvent;
                  event.preventDefault();
                  // The list behind the row must not answer with its own folder menu as well.
                  event.stopPropagation();
                  cb.contextMenu(entry, { x: at.clientX, y: at.clientY });
                },
              },
            },
            h('span', { class: 'explorer-icon', text: entry.dir ? '▸' : '·' }),
            h('span', { class: 'explorer-name', text: entry.name }),
            entry.link ? h('span', { class: 'explorer-tag', text: 'link' }) : null,
            entry.size === undefined
              ? null
              : h('span', { class: 'explorer-size', text: formatBytes(entry.size) }),
          ),
          // Copying a workspace file into a knowledge folder used to sit on the in-tab
          // preview header; the file is right here, so the button is too.
          entry.dir
            ? null
            : h('button', {
                class: 'btn ghost small explorer-know',
                type: 'button',
                text: 'K+',
                title: 'Copy into a knowledge folder',
                on: { click: () => cb.copyToKnowledge(entry.path) },
              }),
        ),
      );
    }
    if (listing.truncated) {
      list.append(h('div', { class: 'explorer-empty', text: 'This folder holds more entries than are shown.' }));
    }
    card.append(list);
  }

  // The panel is a drop target (the renderer hands the paths to the main process, which
  // copies them here), so it says so rather than relying on the user guessing.
  // The panel is a drop target — the renderer hands the paths to the main process, which
  // copies them in. The line stays as the standing hint; while a file drag is over the
  // window the same box turns into the drop zone (see `body.drag-files` in 18-explorer.css).
  card.append(
    h(
      'div',
      { class: 'explorer-note' },
      h('span', { class: 'explorer-note-hint', text: 'Drop files here to copy them into this folder.' }),
      h('span', { class: 'explorer-note-drop', text: 'Release to copy them here' }),
    ),
  );
  card.append(renderKnowledge(state, cb));
  host.append(card);
}

/** What each remote kind is called in the add form, and what it expects as a location. */
const SOURCE_KINDS: { kind: KnowledgeRemoteKind; label: string; hint: string }[] = [
  { kind: 'url', label: 'URL (page or file)', hint: 'https://example.com/docs/page.html' },
  { kind: 'webdav', label: 'WebDAV folder', hint: 'https://dav.example.com/knowledge/' },
  { kind: 'git', label: 'git repository', hint: 'https://github.com/org/repo.git' },
  {
    kind: 'sharepoint',
    label: 'SharePoint library (Graph)',
    hint: 'https://contoso.sharepoint.com/sites/team/Shared Documents',
  },
];

/** One line that says how fresh a mirror is, or why it is not. */
function syncLabel(folder: KnowledgeFolder): string {
  const kind = folder.source?.kind ?? 'folder';
  if (folder.syncError) return `${kind} · sync failed`;
  const files = folder.fileCount === undefined ? '' : ` · ${folder.fileCount}f`;
  return `${kind}${files}`;
}

/**
 * The assisted Microsoft 365 sign-in, as the SharePoint form shows it.
 *
 * Nobody outside IT can supply a tenant id and a scope, so the form asks for the one value IT can
 * hand over — the app registration id — and runs the OAuth flow behind a button: the service hands
 * back a short code to type on Microsoft's own page. The Safe Wallet entry appears by itself, and
 * gets selected here, when the sign-in lands.
 */
function microsoftSignInRow(
  form: KnowledgeSourceForm,
  cb: ExplorerCallbacks,
  rememberedClientId = '',
): HTMLElement {
  const prompt = form.signIn;
  const clientId = form.clientId ?? rememberedClientId;
  return h(
    'div',
    { class: 'explorer-source-signin' },
    h(
      'div',
      { class: 'explorer-source-row' },
      h('button', {
        class: 'btn small',
        type: 'button',
        text: prompt ? 'sign in again' : 'sign in with Microsoft',
        title: 'Sign in with your own Microsoft 365 account — beeCode never sees the password',
        on: { click: () => cb.signInMicrosoft() },
      }),
      prompt
        ? h('span', {
            class: 'explorer-source-hint',
            text: 'code ' + prompt.userCode + ' — enter it on the Microsoft page',
          })
        : h('span', { class: 'explorer-source-hint', text: 'one sign-in, no keys to copy' }),
      prompt
        ? h('button', {
            class: 'btn ghost small',
            type: 'button',
            text: 'open the page',
            on: { click: () => cb.openSignInPage(prompt.verificationUri) },
          })
        : null,
      prompt?.error ? h('span', { class: 'explorer-source-error', text: prompt.error }) : null,
      prompt?.adminConsentUrl
        ? h('button', {
            class: 'btn ghost small',
            type: 'button',
            text: 'approve for my organisation',
            title:
              'Opens the Microsoft approval page — a Microsoft 365 administrator signs in once and ' +
              'beeCode can then read SharePoint for everyone',
            on: { click: () => cb.openSignInPage(prompt.adminConsentUrl as string) },
          })
        : null,
    ),
    h(
      'div',
      { class: 'explorer-source-row' },
      h('input', {
        class: 'explorer-source-field',
        type: 'text',
        placeholder: 'app registration id',
        value: clientId,
        title:
          'The Application (client) ID your Microsoft 365 administrator registered for beeCode — ' +
          'it is what lets Microsoft hand out a SharePoint token',
        on: {
          input: (event) =>
            cb.editKnowledgeSource({ clientId: (event.target as HTMLInputElement).value }),
        },
      }),
      clientId.trim() === ''
        ? h('span', { class: 'explorer-source-hint', text: 'this id comes from your IT admin' })
        : null,
    ),
  );
}

/**
 * The "add a remote source" form.
 *
 * Fields appear per kind: a ref only means something to git, credentials only to WebDAV. The
 * password is typed here and travels straight to the service, which keeps it in the secrets
 * file — it never reaches config.json and is never echoed back in a workspace state.
 */
function renderSourceForm(
  form: KnowledgeSourceForm,
  cb: ExplorerCallbacks,
  wallet?: WalletEntryView[],
): HTMLElement {
  const spec = SOURCE_KINDS.find((entry) => entry.kind === form.kind) ?? SOURCE_KINDS[0];
  const entries = wallet ?? [];
  const chosen = form.auth ?? '';
  /** Every SharePoint entry remembers the app it signed in with — reuse it so nobody retypes it. */
  const rememberedClientId =
    entries.find((entry) => entry.kind === 'sharepoint' && (entry.settings.clientId ?? '') !== '')
      ?.settings.clientId ?? '';
  const kindField = h('select', {
    class: 'explorer-source-field kind',
    title: 'Where the knowledge comes from',
    on: {
      change: (event) =>
        cb.editKnowledgeSource({ kind: (event.target as HTMLSelectElement).value as KnowledgeRemoteKind }),
    },
  });
  for (const option of SOURCE_KINDS) {
    kindField.append(h('option', { value: option.kind, text: option.label, selected: form.kind === option.kind }));
  }

  const field = (key: 'url' | 'label' | 'ref' | 'username' | 'password', placeholder: string, type = 'text') =>
    h('input', {
      class: 'explorer-source-field',
      type,
      placeholder,
      value: form[key],
      on: {
        input: (event) => cb.editKnowledgeSource({ [key]: (event.target as HTMLInputElement).value }),
      },
    });

  return h(
    'div',
    { class: 'explorer-source-form' },
    h('div', { class: 'explorer-source-row' }, kindField, field('url', spec.hint)),
    h(
      'div',
      { class: 'explorer-source-row' },
      field('label', 'label (optional)'),
      form.kind === 'git' ? field('ref', 'branch or tag (optional)') : null,
    ),
    // Credentials: a Safe Wallet entry when one is picked, typed fields otherwise. A
    // SharePoint library needs an entry — the Graph token is not something to retype per sync.
    h(
      'div',
      { class: 'explorer-source-row' },
      entries.length > 0
        ? h(
            'select',
            {
              class: 'explorer-source-field auth',
              title: 'Safe Wallet entry used as the credential (Settings → MCP & skills)',
              on: {
                change: (event) =>
                  cb.editKnowledgeSource({ auth: (event.target as HTMLSelectElement).value }),
              },
            },
            h('option', {
              value: '',
              text: form.kind === 'sharepoint' ? 'choose a wallet entry…' : 'no wallet entry',
              selected: chosen === '',
            }),
            ...entries.map((entry) =>
              h('option', {
                value: entry.id,
                text: `${entry.label} — ${entry.kind}`,
                selected: chosen === entry.id,
              }),
            ),
          )
        : null,
      ...(chosen === '' && form.kind !== 'sharepoint' && form.kind !== 'git'
        ? [
            field('username', 'user (optional)'),
            field('password', 'password', 'password'),
          ]
        : []),
    ),
    form.kind === 'sharepoint' ? microsoftSignInRow(form, cb, rememberedClientId) : null,
    h(
      'div',
      { class: 'explorer-source-row' },
      h('button', {
        class: 'btn small',
        type: 'button',
        text: form.busy ? 'mirroring…' : 'attach',
        disabled: form.busy === true,
        title: 'Download the source into the knowledge cache',
        on: { click: () => cb.addKnowledgeSource() },
      }),
      form.error
        ? h('span', { class: 'explorer-source-error', text: form.error })
        : h('span', {
              class: 'explorer-source-hint',
              text:
                form.kind === 'git'
                  ? 'Mirrored once, then refreshed on demand. A wallet entry signs in over https, or with an SSH key over ssh.'
                  : 'Mirrored once, then refreshed on demand.',
            }),
    ),
  );
}

/**
 * Shared knowledge folders: attached once, consulted from every workspace, read-only for the
 * agent, and either a local directory or the local mirror of a URL, WebDAV folder or git repo.
 * Only the user writes here — attaching a folder or a remote source, creating a subfolder or
 * copying a workspace file in — so those verbs live in this panel and nowhere in the tool
 * catalogue. A mirror takes no writes at all: the next sync replaces its content.
 */
function renderKnowledge(state: ExplorerState, cb: ExplorerCallbacks): HTMLElement {
  const folders = state.knowledge ?? [];
  const target = state.copyTarget ?? folders[0]?.path;
  const form = state.sourceForm;
  const section = h('div', { class: 'explorer-knowledge' });
  section.append(
    h(
      'div',
      { class: 'explorer-crumbs' },
      h('span', { class: 'card-title', text: 'Knowledge (read-only)' }),
      h('button', {
        class: 'btn ghost small',
        type: 'button',
        text: 'add folder',
        title: 'Attach a shared read-only folder',
        on: { click: () => cb.addKnowledge() },
      }),
      h('button', {
        class: `btn ghost small${form ? ' active' : ''}`,
        type: 'button',
        text: 'add remote',
        title: 'Mirror a URL, a WebDAV folder, a git repository or a SharePoint library as knowledge',
        on: { click: () => cb.toggleKnowledgeSource() },
      }),
    ),
  );

  if (form) section.append(renderSourceForm(form, cb, state.wallet));

  if (folders.length === 0) {
    section.append(
      h('div', {
        class: 'explorer-empty',
        text: 'Nothing attached. A knowledge source is read by the agent and never written.',
      }),
    );
    return section;
  }

  for (const folder of folders) {
    const active = folder.path === target;
    const name = h('span', { class: 'explorer-name', text: folder.label });
    if (folder.source) {
      name.append(
        h('span', {
          class: `explorer-source-tag${folder.syncError ? ' error' : ''}`,
          text: syncLabel(folder),
          title: folder.syncError
            ? `Last sync failed: ${folder.syncError}`
            : `Mirror of ${folder.source.kind} ${folder.source.url}${folder.source.auth ? ' (wallet credentials)' : ''}`,
        }),
      );
    }
    section.append(
      h(
        'div',
        { class: `explorer-knowledge-row${active ? ' active' : ''}` },
        folder.source
          ? h('button', {
              class: 'btn ghost small',
              type: 'button',
              text: '·',
              disabled: true,
              title: 'A mirror takes no copies — it is replaced on the next sync',
            })
          : h('button', {
              class: 'btn ghost small',
              type: 'button',
              text: active ? '[*]' : '[ ]',
              title: active ? 'Copies land here' : 'Send copies here',
              on: { click: () => cb.selectKnowledge(folder.path) },
            }),
        h(
          'button',
          {
            class: 'explorer-row',
            type: 'button',
            title: folder.source
      ? `${folder.path}\nmirror of ${folder.source.url}${folder.source.auth ? ' (wallet)' : ''}`
      : folder.path,
            on: { click: () => cb.open(folder.path) },
          },
          name,
        ),
        folder.source
          ? h('button', {
              class: 'btn ghost small',
              type: 'button',
              text: '⟳',
              title: 'Re-mirror this source now',
              on: { click: () => cb.syncKnowledge(folder.path) },
            })
          : null,
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: 'detach',
          title: folder.source
            ? 'Detach and delete the local mirror; the remote stays untouched'
            : 'Stop reading this folder; nothing on disk is deleted',
          on: { click: () => cb.removeKnowledge(folder.path) },
        }),
      ),
    );
  }

  // A mirror is replaced on every sync, so it is never a place to create folders by hand.
  const selected = folders.find((folder) => folder.path === target);
  if (selected && !selected.source) {
    section.append(
      h(
        'div',
        { class: 'explorer-knowledge-row' },
        h('input', {
          class: 'explorer-newfolder',
          type: 'text',
          placeholder: 'new subfolder',
          value: state.newFolder ?? '',
          on: {
            input: (event) => cb.editKnowledgeName((event.target as HTMLInputElement).value),
          },
        }),
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: 'create',
          title: 'Create this subfolder inside the selected knowledge folder',
          on: { click: () => cb.createKnowledgeFolder(selected.path) },
        }),
      ),
    );
  }

  return section;
}

/** Sizes are read at a glance, so a compact power-of-two form beats the exact byte count. */
function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
