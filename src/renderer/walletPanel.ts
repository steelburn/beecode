import type { WalletEntryInput, WalletEntryKind, WalletEntryView, WalletTestResult } from '../shared/protocol';
import { h } from './dom';

/**
 * The Safe Wallet, as its own Configuration section shows it.
 *
 * Only the shape of an entry is edited here — label, kind and the non-secret settings — plus the
 * secret values when the user types new ones. The service never sends a value back, so an empty
 * secret field means "keep what is stored": reusing a credential never means re-typing it.
 */

interface FieldSpec {
  key: string;
  label: string;
  placeholder?: string;
  /** A pasted multi-line value (an ssh private key) needs a textarea, not a one-line input. */
  multiline?: boolean;
}

export interface WalletKindSpec {
  label: string;
  hint: string;
  settings: FieldSpec[];
  secrets: FieldSpec[];
}

/** What each kind asks for. The service reads the same keys (src/service/remoteAuth.ts). */
export const WALLET_KINDS: Record<WalletEntryKind, WalletKindSpec> = {
  basic: {
    label: 'Basic auth',
    hint: 'User name and password, sent as an Authorization header.',
    settings: [],
    secrets: [
      { key: 'username', label: 'user name' },
      { key: 'password', label: 'password' },
    ],
  },
  ssh: {
    label: 'SSH key',
    hint:
      'A private key for an ssh:// or git@host: git remote. The key stays sealed in the wallet and ' +
      'is written to a private temp file only for the clone.',
    settings: [],
    secrets: [
      { key: 'privateKey', label: 'private key (PEM / OpenSSH)', multiline: true },
      { key: 'passphrase', label: 'key passphrase' },
    ],
  },
  apikey: {
    label: 'API key',
    hint: 'A key in a header, or in the query string when the header starts with query:.',
    settings: [{ key: 'header', label: 'header (or query:name)', placeholder: 'x-api-key' }],
    secrets: [{ key: 'key', label: 'API key' }],
  },
  jwt: {
    label: 'Bearer token (JWT)',
    hint: 'A token, renewed against the token URL when one and a refresh token are set.',
    settings: [
      { key: 'tokenUrl', label: 'token URL', placeholder: 'https://api.example.com/oauth/token' },
      { key: 'clientId', label: 'client id' },
      { key: 'scope', label: 'scope' },
    ],
    secrets: [
      { key: 'token', label: 'token' },
      { key: 'refreshToken', label: 'refresh token' },
      { key: 'clientSecret', label: 'client secret' },
    ],
  },
  twoStep: {
    label: 'Two-step sign-in',
    hint: 'Signs in with user name and password first, then reuses the token or cookie it returns.',
    settings: [
      { key: 'loginUrl', label: 'sign-in URL', placeholder: 'https://app.example.com/api/login' },
      { key: 'tokenField', label: 'token field', placeholder: 'token' },
      { key: 'usernameField', label: 'user field', placeholder: 'username' },
      { key: 'passwordField', label: 'password field', placeholder: 'password' },
      { key: 'ttlSeconds', label: 'reuse for (seconds)' },
    ],
    secrets: [
      { key: 'username', label: 'user name' },
      { key: 'password', label: 'password' },
    ],
  },
  sharepoint: {
    label: 'SharePoint / Microsoft 365',
    hint: 'Graph token (app or delegated), SharePoint session cookies, or a sharing link.',
    settings: [
      { key: 'mode', label: 'mode (graph, cookie, shareLink)', placeholder: 'graph' },
      { key: 'tenantId', label: 'tenant id', placeholder: 'contoso.onmicrosoft.com' },
      { key: 'clientId', label: 'client id' },
      { key: 'scope', label: 'scope' },
    ],
    secrets: [
      { key: 'clientSecret', label: 'client secret' },
      { key: 'refreshToken', label: 'refresh token' },
      { key: 'token', label: 'access token' },
      { key: 'fedauth', label: 'FedAuth cookie' },
      { key: 'rtfa', label: 'rtFa cookie' },
    ],
  },
};

export interface WalletPanelCallbacks {
  saveWallet?(input: WalletEntryInput): Promise<void>;
  removeWallet?(id: string): Promise<void>;
  testWallet?(id: string): Promise<WalletTestResult>;
}

/** The Safe Wallet card: what is stored, a Test per entry, and the form that adds another. */
export function renderWalletCard(entries: WalletEntryView[] | undefined, cb: WalletPanelCallbacks): HTMLElement {
  const card = h('div', { class: 'card' });
  card.append(
    h('div', {
      class: 'head',
      text: 'Safe Wallet',
    }),
    h('div', {
      class: 'hint',
      text:
        'Credentials for remote folders. Values are sealed with the OS keychain and never leave the ' +
        'service; a saved entry can be reused by any number of remote sources.',
    }),
  );

  if (!entries) {
    card.append(h('div', { class: 'empty', text: 'Loading the Safe Wallet…' }));
    return card;
  }

  for (const entry of entries) card.append(renderWalletRow(entry, cb));
  if (!entries.length && cb.saveWallet) {
    card.append(h('div', { class: 'empty', text: 'Nothing stored yet — save one below.' }));
  }
  if (cb.saveWallet) card.append(renderWalletForm(cb));
  return card;
}

function renderWalletRow(entry: WalletEntryView, cb: WalletPanelCallbacks): HTMLElement {
  const row = h('div', { class: 'row' });
  const spec = WALLET_KINDS[entry.kind];
  const body = h('div', { class: 'grow' });
  body.append(
    h('div', { class: 'name', text: `${entry.label} · ${spec?.label ?? entry.kind}` }),
    h('div', {
      class: 'hint',
      text: `${entry.secretNames.length ? entry.secretNames.join(', ') : 'no secret stored'}${
        entry.session ? ' · session cached' : ''
      }`,
    }),
  );
  const note = h('div', { class: 'hint' });
  row.append(body, note);

  if (cb.testWallet) {
    const test = h('button', { class: 'btn small', text: 'Test', type: 'button' });
    test.addEventListener('click', () => {
      note.textContent = 'Resolving…';
      void cb.testWallet?.(entry.id).then((result) => {
        if (!result) return;
        note.textContent = `${result.ok ? '✓' : '✗'} ${result.detail}`;
        note.classList.toggle('error', !result.ok);
      });
    });
    row.append(test);
  }
  if (cb.removeWallet) {
    const remove = h('button', { class: 'btn small danger', text: 'Remove', type: 'button' });
    // A stored secret cannot be brought back, so the first press only arms the button.
    remove.addEventListener('click', () => {
      if (remove.textContent === 'Remove') {
        remove.textContent = 'Confirm remove';
        note.textContent = 'This deletes the stored secret and cannot be undone.';
        return;
      }
      void cb.removeWallet?.(entry.id).catch((error: unknown) => {
        note.textContent = error instanceof Error ? error.message : String(error);
      });
    });
    remove.addEventListener('blur', () => {
      remove.textContent = 'Remove';
    });
    row.append(remove);
  }
  return row;
}

/** Add/edit form. Kind-specific fields are rebuilt when the kind changes. */
function renderWalletForm(cb: WalletPanelCallbacks): HTMLElement {
  const wrap = h('div', { class: 'panel-section' });
  const label = input('label', 'the name a remote picks from');
  const kind = h('select', { class: 'settings-input' }) as HTMLSelectElement;
  for (const [id, spec] of Object.entries(WALLET_KINDS)) {
    kind.append(h('option', { value: id, text: spec.label }));
  }
  const fields = h('div', { class: 'settings-grid' });
  const note = h('div', { class: 'hint' });
  const save = h('button', { class: 'btn small primary', text: 'Save to the Safe Wallet', type: 'button' });

  const paintFields = (): void => {
    fields.replaceChildren();
    const spec = WALLET_KINDS[kind.value as WalletEntryKind];
    note.textContent = spec.hint;
    for (const field of spec.settings) fields.append(fieldRow(input(field.key, field.placeholder ?? ''), field.label));
    for (const field of spec.secrets) {
      const placeholder = field.placeholder ?? 'stored value is kept when left empty';
      const box = field.multiline ? textarea(field.key, placeholder) : input(field.key, placeholder, 'password');
      fields.append(fieldRow(box, field.label));
    }
  };
  kind.addEventListener('change', () => paintFields());

  save.addEventListener('click', () => {
    if (!label.value.trim()) {
      note.textContent = 'A wallet entry needs a label.';
      return;
    }
    const settings: Record<string, string> = {};
    const secrets: Record<string, string | undefined> = {};
    for (const [key, value] of collect(kind.value as WalletEntryKind, fields)) {
      if (key.startsWith('secret:')) secrets[key.slice(7)] = value;
      else if (value.trim()) settings[key] = value;
    }
    note.textContent = 'Saving…';
    void cb
      .saveWallet?.({ label: label.value.trim(), kind: kind.value as WalletEntryKind, settings, secrets })
      .catch((error: unknown) => {
        note.textContent = error instanceof Error ? error.message : String(error);
      });
  });

  paintFields();
  wrap.append(fieldRow(label, 'label'), fieldRow(kind, 'kind'), fields, note, save);
  return wrap;
}

function fieldRow(control: HTMLElement, text: string): HTMLElement {
  const row = h('label', { class: 'settings-field' });
  row.append(h('span', { class: 'settings-path', text }), control);
  return row;
}

function input(name: string, placeholder: string, type: string = 'text'): HTMLInputElement {
  const box = h('input', { class: 'settings-input', type, placeholder, autocomplete: 'off' }) as HTMLInputElement;
  box.dataset.walletField = name;
  return box;
}

/** A multi-line secret (an ssh private key): a textarea, since an input would drop the newlines. */
function textarea(name: string, placeholder: string): HTMLTextAreaElement {
  const box = h('textarea', { class: 'settings-input', placeholder, rows: 6 }) as HTMLTextAreaElement;
  box.dataset.walletField = name;
  return box;
}

/** Every field of the form, tagged so settings and secrets end up in the right bucket. */
function collect(kind: WalletEntryKind, fields: HTMLElement): [string, string][] {
  const spec = WALLET_KINDS[kind];
  const out: [string, string][] = [];
  const boxes = Array.from(
    fields.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-wallet-field]'),
  );
  for (const box of boxes) {
    const name = box.dataset.walletField ?? '';
    const isSecret = spec.secrets.some((field) => field.key === name);
    out.push([isSecret ? `secret:${name}` : name, box.value]);
  }
  return out;
}
