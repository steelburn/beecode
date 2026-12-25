/**
 * The provider sign-in control, shared by Settings → Models and the setup wizard's model page.
 *
 * A preset (or the model a setup draft is building) may run on a subscription instead of an API
 * key; both surfaces offer the same choice, start the same OAuth flow and read the same token
 * store, so neither can drift from the other. Only the wrapping, and what "signed in" writes
 * back, differ — and those come in as callbacks.
 */
import type {
  LoginPollResult,
  LoginPrompt,
  LoginProviderId,
  LoginProviderInfo,
  ProviderId,
} from '../shared/protocol';
import { clear, h } from './dom';

/** The config fields a sign-in may touch. A ModelPreset satisfies this. */
export interface SignInDraft {
  provider: ProviderId;
  baseUrl?: string;
  login?: LoginProviderId;
}

/** The login half of the panel callbacks; every member is optional, so an unwired row hides. */
export interface SignInCallbacks {
  loginList?(): Promise<LoginProviderInfo[]>;
  loginStart?(provider: LoginProviderId): Promise<LoginPrompt>;
  loginPoll?(flowId: string): Promise<LoginPollResult>;
  loginComplete?(flowId: string, code: string): Promise<LoginPollResult>;
  loginSignOut?(provider: LoginProviderId): Promise<void>;
  loginCancel?(flowId: string): Promise<void>;
  openExternal?(url: string): void;
}

/**
 * Sign-ins waiting on the browser, by login. Kept outside the row because an auto-save repaints
 * Settings and rebuilds it: the new row picks the running flow up instead of losing it.
 */
const flows = new Map<LoginProviderId, { prompt: LoginPrompt; code: string }>();
/** Repaints of the rows on screen, for a flow that starts after its own row was replaced. */
const rows = new Map<HTMLElement, () => void>();

/**
 * The sign-in row of one preset: run the provider's OAuth flow instead of pasting an API key.
 *
 * It owns its own small state machine — idle, waiting in the browser, polling — and stops as
 * soon as the panel that painted it is gone, so a repaint can never leave a second timer behind
 * or write a late answer into an element nobody is looking at any more.
 */
export function providerSignInRow(
  preset: SignInDraft,
  options: {
    callbacks: SignInCallbacks;
    /** Labels the control; Settings and the wizard wrap it their own way. */
    field: (label: string, child: HTMLElement) => HTMLElement;
    setNote: (text: string) => void;
    /** A field of the draft changed; `repaint` when another control on the card must follow. */
    touched: (repaint: boolean) => void;
    /** Whether the login the preset is on holds a token, so a model list can probe with it. */
    onState?: (signedIn: boolean) => void;
  },
): HTMLElement | null {
  const { callbacks, field, setNote, touched, onState } = options;
  if (!callbacks.loginList || !callbacks.loginStart || !callbacks.loginPoll) return null;

  const select = h('select', { class: 'settings-input' });
  const action = h('button', { class: 'btn small', type: 'button', text: 'Sign in' });
  const status = h('p', { class: 'sub', text: 'Reading sign-ins…' });
  const paste = h('input', {
    class: 'settings-input',
    type: 'text',
    placeholder: 'Paste the code from the page you were sent to',
  });
  const pasteButton = h('button', { class: 'btn small', type: 'button', text: 'Finish sign-in' });
  const head = h('div', { class: 'settings-row' }, select, action);
  const pasteRow = h('div', { class: 'settings-row' }, paste, pasteButton);
  pasteRow.style.display = 'none';
  // Column, not a bare div: the picker and its button share a row, the code box the flow asks
  // for gets one of its own, and the note goes under both.
  const row = h('div', { class: 'signin-field' }, head, pasteRow, status);
  const wrapper = field('Sign in', row);

  let logins: LoginProviderInfo[] = [];
  let timer: number | undefined;

  const stop = (): void => {
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
  };
  const alive = (): boolean => document.body.contains(row);

  /** Show a running flow and poll it until it ends or this row leaves the page. */
  const follow = (id: LoginProviderId, flow: { prompt: LoginPrompt; code: string }): void => {
    const { prompt } = flow;
    pasteRow.style.display = prompt.needsCode ? '' : 'none';
    paste.value = flow.code;
    action.textContent = 'Cancel';
    status.textContent = prompt.userCode
      ? `Type ${prompt.userCode} on the page that just opened.`
      : prompt.auto
        ? 'Finish on the page that just opened — this page updates by itself. Paste the code only if the browser never comes back.'
        : 'Finish on the page that just opened, then paste the code it shows.';
    timer = window.setInterval(() => {
      if (!alive()) {
        stop();
        return;
      }
      void (async () => {
        const result = await callbacks.loginPoll!(prompt.flowId);
        // The row that replaced this one polls too, and a cancelled flow is nobody's business.
        if (!alive() || flows.get(id) !== flow) return;
        await settle(id, result);
      })().catch((error) => {
        status.textContent = `sign-in: ${message(error)}`;
      });
    }, 2000);
  };

  const paintRow = (): void => {
    stop();
    pasteRow.style.display = 'none';
    clear(select);
    const matching = logins.filter((login) => login.provider === preset.provider);
    const none = h('option', { text: 'API key — no sign-in' });
    none.value = '';
    select.append(none);
    for (const login of matching) {
      const option = h('option', { text: login.label });
      option.value = login.id;
      select.append(option);
    }
    select.value = preset.login ?? '';
    select.style.display = matching.length ? '' : 'none';

    const current = matching.find((login) => login.id === preset.login);
    if (!current) {
      action.style.display = 'none';
      status.textContent = matching.length
        ? 'Sign in with a subscription instead of pasting a key.'
        : 'This provider has no sign-in — use an API key.';
      onState?.(false);
      return;
    }
    action.style.display = '';
    action.textContent = current.signedIn ? 'Sign out' : 'Sign in';
    if (current.signedIn) {
      const who = current.account ? `Signed in as ${current.account}. ` : 'Signed in. ';
      status.textContent =
        who +
        (current.expiresAt
          ? 'The token renews itself before it expires.'
          : 'The credential does not expire.');
    } else {
      status.textContent = current.hint;
    }
    const flow = flows.get(current.id);
    if (flow && !current.signedIn) follow(current.id, flow);
    onState?.(current.signedIn);
  };

  const reload = async (): Promise<void> => {
    try {
      logins = await callbacks.loginList!();
    } catch (error) {
      status.textContent = `sign-in: ${message(error)}`;
      return;
    }
    paintRow();
  };

  /** A finished flow: refresh the list, or say why it did not finish. */
  const settle = async (id: LoginProviderId, result: LoginPollResult): Promise<void> => {
    if (result.status === 'pending') return;
    stop();
    flows.delete(id);
    pasteRow.style.display = 'none';
    if (result.status === 'done') {
      setNote(`${result.provider ?? 'provider'} signed in`);
      touched(false);
      await reload();
      return;
    }
    status.textContent = `sign-in: ${result.error ?? 'failed'}`;
    action.textContent = 'Sign in';
  };

  select.addEventListener('change', () => {
    const next = logins.find((login) => login.id === select.value);
    preset.login = next?.id;
    if (next) {
      // A sign-in carries its own endpoint and default model; a preset that switched to Copilot
      // must not keep pointing at OpenAI's API.
      if (preset.provider !== next.provider) {
        preset.provider = next.provider;
        touched(true);
        return;
      }
      if (next.defaults.baseUrl) preset.baseUrl = next.defaults.baseUrl;
    }
    touched(false);
    paintRow();
  });

  action.addEventListener('click', () => {
    const login = logins.find((entry) => entry.id === preset.login);
    if (!login) return;
    const running = flows.get(login.id);
    if (running) {
      void callbacks.loginCancel?.(running.prompt.flowId);
      flows.delete(login.id);
      paintRow();
      return;
    }
    if (login.signedIn) {
      void (async () => {
        try {
          await callbacks.loginSignOut?.(login.id);
        } catch (error) {
          status.textContent = `sign-out: ${message(error)}`;
          return;
        }
        setNote(`${login.label} signed out`);
        await reload();
      })();
      return;
    }
    void (async () => {
      try {
        const prompt = await callbacks.loginStart!(login.id);
        flows.set(login.id, { prompt, code: '' });
        callbacks.openExternal?.(prompt.url);
        // This row may have been replaced while the flow was starting; tell whichever is shown.
        for (const [el, repaint] of rows) if (document.body.contains(el)) repaint();
      } catch (error) {
        status.textContent = `sign-in: ${message(error)}`;
      }
    })();
  });

  paste.addEventListener('input', () => {
    const flow = preset.login && flows.get(preset.login);
    if (flow) flow.code = paste.value;
  });

  pasteButton.addEventListener('click', () => {
    void (async () => {
      const id = preset.login;
      const flow = id && flows.get(id);
      if (!id || !flow) return;
      const result = await callbacks.loginComplete!(flow.prompt.flowId, paste.value);
      // A bad paste is retryable with the same flow, so only a finished flow reloads.
      if (result.status === 'failed' && result.error) {
        status.textContent = `sign-in: ${result.error}`;
        return;
      }
      await settle(id, result);
    })();
  });

  // Rows a repaint threw away are dropped here, so the map stays as small as the page.
  for (const el of rows.keys()) if (!document.body.contains(el)) rows.delete(el);
  rows.set(row, paintRow);
  void reload();
  return wrapper;
}

/** The message of a thrown thing, for the one-line status under the control. */
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
