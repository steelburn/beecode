/**
 * MCP setup wizard — review → install → verify.
 *
 * A gallery MCP used to be a single click: the definition was written, the child may or may not
 * have started, and the panel said "added". This walks the user through what will actually run,
 * then proves it by connecting: the server answers and lists its tools, or it comes back with its
 * own stderr and the next thing to try.
 */
import {
  applyArgEdits,
  describeServer,
  isPlaceholderEnvValue,
  placeholderArgs,
  serverNameFrom,
  unresolvedEnvKeys,
  verifyAdvice,
} from '../shared/mcpSetup';
import type {
  GalleryDetail,
  GalleryItem,
  GalleryMcpConfig,
  McpAddResult,
  McpRemoveResult,
  McpServerConfig,
  McpSnippetResult,
  McpVerifyResult,
} from '../shared/protocol';
import { h } from './dom';

export interface McpWizardDeps {
  /** Read the gallery entry (its description, install command and server definition). */
  detail(id: string): Promise<GalleryDetail>;
  /** Adopt a pasted `{"mcpServers": {...}}` block when the page carries no definition. */
  fromSnippet(snippet: string, name?: string): Promise<McpSnippetResult>;
  /** Persist one server definition. */
  add(name: string, server: McpServerConfig): Promise<McpAddResult>;
  /** Connect it for real and report what happened. */
  verify(name: string): Promise<McpVerifyResult>;
  /** Drop it again: a definition that never started should not need a trip to config.json. */
  remove(name: string): Promise<McpRemoveResult>;
  /** Called when a server is live, so the panel can re-read the server list. */
  changed(): Promise<void> | void;
}

interface WizardState {
  loading: boolean;
  error?: string;
  busy?: string;
  name: string;
  server?: McpServerConfig;
  /** Values the user typed over the page's placeholders. */
  env: Record<string, string>;
  /** Replacements for placeholder arguments, keyed by position. */
  args: Record<number, string>;
  snippet: string;
  result?: McpVerifyResult;
  overwritten: boolean;
}

const TOOLS_SHOWN = 12;

export function openMcpSetupWizard(deps: McpWizardDeps, item: GalleryItem): void {
  const state: WizardState = {
    loading: true,
    name: serverNameFrom(item.name || item.slug),
    env: {},
    args: {},
    snippet: '',
    overwritten: false,
  };

  const body = h('div', { class: 'mcp-wizard-body' });
  const steps = h('div', { class: 'mcp-wizard-steps' });
  const close = (): void => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') close();
  };
  const backdrop = h(
    'div',
    { class: 'modal-backdrop' },
    h(
      'div',
      { class: 'modal mcp-wizard' },
      h(
        'div',
        { class: 'modal-head' },
        h('span', { text: `Add ${item.name}` }),
        h('button', { class: 'btn', text: 'Close', on: { click: close } }),
      ),
      steps,
      body,
    ),
  );
  document.body.append(backdrop);
  document.addEventListener('keydown', onKey);

  const paintSteps = (): void => {
    const reached = state.result ? 3 : state.busy ? 2 : state.server ? 1 : 0;
    const labels = ['Review', 'Install', 'Verify'];
    steps.replaceChildren(
      ...labels.map((label, index) =>
        h('span', {
          class: `mcp-wizard-step${index <= reached ? ' done' : ''}${index === reached ? ' current' : ''}`,
          text: `${index + 1} ${label}`,
        }),
      ),
    );
  };

  const row = (label: string, ...content: Array<Node | string>): HTMLElement =>
    h('div', { class: 'mcp-wizard-row' }, h('span', { text: label }), h('div', {}, ...content));

  const field = (value: string, onInput: (next: string) => void, placeholder = ''): HTMLInputElement => {
    const input = h('input', { class: 'mcp-wizard-input', type: 'text', value, placeholder });
    input.addEventListener('input', () => onInput(input.value));
    return input;
  };

  /** The values still standing in for a credential, and an input for each. */
  const envRows = (server: McpServerConfig): HTMLElement[] => {
    const env = server.env ?? {};
    const keys = Object.keys(env);
    if (!keys.length) return [];
    return [
      row(
        'Environment',
        ...keys.map((key) => {
          const placeholder = isPlaceholderEnvValue(env[key]);
          const input = field(
            state.env[key] ?? (placeholder ? '' : env[key]),
            (next) => {
              state.env[key] = next;
            },
            placeholder ? `value for ${key}` : '',
          );
          input.type = /TOKEN|KEY|SECRET|PASSWORD/i.test(key) ? 'password' : 'text';
          return h(
            'label',
            { class: 'mcp-wizard-env' },
            h('span', { text: key }),
            input,
            placeholder ? h('span', { class: 'mcp-wizard-missing', text: 'needs a value' }) : null,
          );
        }),
      ),
    ];
  };

  const adopt = (server: McpServerConfig | GalleryMcpConfig, name?: string): void => {
    state.server = {
      transport: server.transport,
      enabled: true,
      timeoutMs: 30_000,
      ...(server.command ? { command: server.command } : {}),
      ...(server.args ? { args: server.args } : {}),
      ...(server.url ? { url: server.url } : {}),
      ...(server.env ? { env: server.env } : {}),
    };
    if (name) state.name = name;
    state.env = {};
    state.args = {};
    state.error = undefined;
    paint();
  };

  const fromDetail = (detail: GalleryDetail): void => {
    if (detail.mcp) adopt({ ...detail.mcp }, serverNameFrom(item.name || item.slug));
    else paint();
  };

/** The argument list with the user's replacements applied. */
  const enteredArgs = (server: McpServerConfig): string[] => applyArgEdits(server.args, state.args);

  /**
   * Argument stand-ins the page left (`--repository path/to/git/repo`), each with the field that
   * replaces it. They cannot go in the env block: the server takes them as ordinary arguments and
   * exits on the literal text.
   */
  const argRows = (server: McpServerConfig): HTMLElement[] => {
    const pending = placeholderArgs(server.args);
    if (!pending.length) return [];
    const inputs = pending.map((arg) => {
      const input = field(
        enteredArgs(server)[arg.index] ?? arg.value,
        (next) => {
          state.args[arg.index] = next;
        },
        'the real value',
      );
      return h('label', { class: 'mcp-wizard-env' }, h('span', { text: `argument ${arg.index + 1}` }), input);
    });
    return [
      row('Arguments', ...inputs),
      h('p', {
        class: 'mcp-wizard-missing',
        text: `The page prints a stand-in for ${pending.length === 1 ? 'an argument' : 'arguments'} — replace it before installing, or the server exits on it.`,
      }),
    ];
  };

  const install = async (): Promise<void> => {
    if (!state.server) return;
    state.busy = 'Adding the server…';
    state.error = undefined;
    paint();
    try {
      const server: McpServerConfig = {
        ...state.server,
        ...(state.server.args?.length ? { args: enteredArgs(state.server) } : {}),
        env: enteredEnv(state.server),
      };
      // A remaining stand-in means the server starts and dies on it: stop before writing.
      const pending = placeholderArgs(server.args).filter((arg) => arg.strong);
      if (pending.length) {
        state.error = `Replace the stand-in argument${pending.length === 1 ? '' : 's'} first: ${pending
          .map((arg) => arg.value)
          .join(', ')}`;
        return;
      }
      const added = await deps.add(state.name, server);
      state.name = added.name;
      state.overwritten = added.overwritten;
      state.busy = 'Connecting…';
      paint();
      state.result = await deps.verify(added.name);
      await deps.changed();
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    } finally {
      state.busy = undefined;
      paint();
    }
  };

  /** Page placeholders are replaced by what the user typed; real values stay untouched. */
  const enteredEnv = (server: McpServerConfig): Record<string, string> | undefined => {
    const env = { ...(server.env ?? {}) };
    for (const [key, value] of Object.entries(state.env)) {
      if (value.trim()) env[key] = value.trim();
    }
    return Object.keys(env).length ? env : undefined;
  };

  const readSnippet = async (): Promise<void> => {
    const text = state.snippet.trim();
    if (!text) return;
    state.busy = 'Reading the definition…';
    state.error = undefined;
    paint();
    try {
      const parsed = await deps.fromSnippet(text, state.name);
      state.name = parsed.name;
      adopt({ ...parsed.server }, parsed.name);
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    } finally {
      state.busy = undefined;
      paint();
    }
  };

  const paint = (): void => {
    paintSteps();
    if (state.loading) {
      body.replaceChildren(h('p', { class: 'note', text: `Reading ${item.name} from the gallery…` }));
      return;
    }
    const children: Array<Node | string> = [];
    if (state.error) children.push(h('p', { class: 'mcp-wizard-fail', text: state.error }));
    if (state.busy) children.push(h('p', { class: 'note', text: state.busy }));

    if (state.result) {
      children.push(...resultNodes(state.result));
    } else if (state.server) {
      children.push(...reviewNodes(state.server));
    } else {
      children.push(...snippetNodes());
    }

    if (!state.result && !state.busy) {
      children.push(
        h(
          'div',
          { class: 'mcp-wizard-foot' },
          h('button', {
            class: 'btn primary',
            text: state.server ? 'Install & verify' : 'Read definition',
            on: { click: () => void (state.server ? install() : readSnippet()) },
          }),
          h('span', {
            class: 'mcp-wizard-hint',
            text: state.server
              ? 'Nothing is saved until the server answers.'
              : 'Paste the JSON block from the page to continue.',
          }),
        ),
      );
    }
    body.replaceChildren(...children);
  };

  const reviewNodes = (server: McpServerConfig): Array<Node | string> => {
    const unresolved = unresolvedEnvKeys({ ...(server.env ?? {}), ...state.env });
    return [
      row('Name', field(state.name, (next) => {
        state.name = next;
      })),
      row('Transport', h('span', { class: 'mcp-wizard-code', text: server.transport })),
      row(
        server.transport === 'http' ? 'URL' : 'Command',
        h('code', { class: 'mcp-wizard-code', text: describeServer(server) }),
      ),
      ...envRows(server),
      ...argRows(server),
      unresolved.length
        ? h('p', {
            class: 'mcp-wizard-missing',
            text: `Still a placeholder: ${unresolved.join(', ')} — the server probably needs a real value.`,
          })
        : h('p', { class: 'note', text: 'The definition looks complete. Install and verify to prove it starts.' }),
    ];
  };

  const snippetNodes = (): Array<Node | string> => {
    const area = h('textarea', {
      class: 'mcp-wizard-input mcp-wizard-area',
      placeholder: '{"mcpServers": {"filesystem": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:\\\\data"]}}}',
      rows: 6,
    }) as HTMLTextAreaElement;
    area.value = state.snippet;
    area.addEventListener('input', () => {
      state.snippet = area.value;
    });
    return [
      h('p', {
        class: 'note',
        text: `${item.name} has no definition this installer can adopt on its own. Open the page, copy its JSON block and paste it here.`,
      }),
      h('a', { class: 'mcp-wizard-link', href: item.url, target: '_blank', rel: 'noreferrer', text: item.url }),
      area,
    ];
  };

  const resultNodes = (result: McpVerifyResult): Array<Node | string> => {
    const advice = verifyAdvice(result);
    if (result.ok) {
      const shown = result.tools.slice(0, TOOLS_SHOWN).map((tool) => tool.name);
      const more = result.tools.length - shown.length;
      return [
        h('p', { class: 'mcp-wizard-ok', text: advice }),
        row('Server', h('span', { class: 'mcp-wizard-code', text: `${result.serverName ?? state.name} ${result.version ?? ''}`.trim() })),
        row(
          'Tools',
          h(
            'div',
            { class: 'mcp-wizard-tools' },
            ...shown.map((name) => h('code', { class: 'mcp-wizard-code', text: name })),
            more > 0 ? h('span', { class: 'note', text: `…and ${more} more` }) : null,
          ),
        ),
        state.overwritten ? h('p', { class: 'note', text: `Replaced the existing "${state.name}" definition.` }) : null,
        h(
          'div',
          { class: 'mcp-wizard-foot' },
          h('button', { class: 'btn primary', text: 'Done', on: { click: close } }),
        ),
      ].filter(Boolean) as Array<Node | string>;
    }
    return [
      h('p', { class: 'mcp-wizard-fail', text: advice }),
      result.error ? h('p', { class: 'note', text: result.error }) : null,
      result.stderr.length
        ? h('pre', { class: 'mcp-wizard-log', text: result.stderr.join('\n') })
        : h('p', { class: 'note', text: 'The server printed nothing to stderr.' }),
      h(
        'div',
        { class: 'mcp-wizard-foot' },
        h('button', {
          class: 'btn',
          text: 'Verify again',
          on: {
            click: () => {
              state.result = undefined;
              void retry();
            },
          },
        }),
        h('button', { class: 'btn', text: 'Back to review', on: { click: () => {
          state.result = undefined;
          paint();
        } } }),
        h('button', { class: 'btn', text: 'Close', on: { click: close } }),
        h('button', {
          class: 'btn',
          text: 'Remove it',
          on: {
            click: () => {
              void (async () => {
                try {
                  await deps.remove(state.name);
                } catch (error) {
                  state.error = error instanceof Error ? error.message : String(error);
                }
                await deps.changed();
                close();
              })();
            },
          },
        }),
        h('span', { class: 'mcp-wizard-hint', text: `Saved as "${state.name}" — go back to the review step, or drop it again with Remove it.` }),
      ),
    ].filter(Boolean) as Array<Node | string>;
  };

  const retry = async (): Promise<void> => {
    state.busy = 'Connecting…';
    paint();
    try {
      state.result = await deps.verify(state.name);
      await deps.changed();
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    } finally {
      state.busy = undefined;
      paint();
    }
  };

  paint();
  void deps
    .detail(item.id)
    .then((detail) => {
      state.loading = false;
      fromDetail(detail);
    })
    .catch((error: unknown) => {
      state.loading = false;
      state.error = error instanceof Error ? error.message : String(error);
      paint();
    });
}
