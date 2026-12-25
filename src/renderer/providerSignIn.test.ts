import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LoginPollResult, LoginPrompt, LoginProviderInfo } from '../shared/protocol';
import { providerSignInRow, type SignInCallbacks, type SignInDraft } from './providerSignIn';

/** As much of a DOM as the sign-in row touches. */
class FakeElement {
  className = '';
  textContent = '';
  value = '';
  type = '';
  placeholder = '';
  style: Record<string, string> = {};
  scrollTop = 0;
  scrollLeft = 0;
  isConnected = true;
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  listeners: Record<string, () => void> = {};
  constructor(readonly tag: string) {}
  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: FakeElement[]): void {
    this.children = nodes;
  }
  removeChild(node: FakeElement): void {
    this.children = this.children.filter((child) => child !== node);
  }
  setAttribute(): void {}
  addEventListener(name: string, handler: () => void): void {
    this.listeners[name] = handler;
  }
  contains(node: FakeElement): boolean {
    return node === this || this.children.some((child) => child.contains(node));
  }
  all(tag: string): FakeElement[] {
    return [...(this.tag === tag ? [this] : []), ...this.children.flatMap((c) => c.all(tag))];
  }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

test('a sign-in in progress survives the row being rebuilt', async () => {
  const body = new FakeElement('body');
  const ticks = new Map<number, () => void>();
  let nextTimer = 1;
  const globals = globalThis as unknown as Record<string, unknown>;
  const before = {
    document: globals.document,
    window: globals.window,
    requestAnimationFrame: globals.requestAnimationFrame,
  };
  globals.document = { body, createElement: (tag: string) => new FakeElement(tag) };
  globals.requestAnimationFrame = () => 0;
  globals.window = {
    setInterval: (run: () => void) => {
      ticks.set(nextTimer, run);
      return nextTimer++;
    },
    clearInterval: (id: number) => ticks.delete(id),
    requestAnimationFrame: () => 0,
  };

  try {
    const login = {
      id: 'copilot',
      label: 'Copilot',
      provider: 'openai-compatible',
      hint: 'hint',
      signedIn: false,
      defaults: { model: 'm' },
    } as unknown as LoginProviderInfo;
    let result = { status: 'pending' } as LoginPollResult;
    const polled: string[] = [];
    let release: (prompt: LoginPrompt) => void = () => {};
    const callbacks: SignInCallbacks = {
      loginList: async () => [{ ...login }],
      loginStart: () => new Promise<LoginPrompt>((resolve) => (release = resolve)),
      loginPoll: async (id) => {
        polled.push(id);
        return result;
      },
    };
    const preset = { provider: 'openai-compatible', login: 'copilot' } as unknown as SignInDraft;
    const mount = async (): Promise<FakeElement> => {
      const row = providerSignInRow(preset, {
        callbacks,
        field: (_label, child) => child,
        setNote: () => {},
        touched: () => {},
      }) as unknown as FakeElement;
      body.replaceChildren(row);
      await settle();
      return row;
    };

    const first = await mount();
    first.all('button')[0].listeners.click();
    // The auto-save repaint lands while the flow is still starting.
    const second = await mount();
    release({ flowId: 'f1', url: 'https://example.com', needsCode: true } as LoginPrompt);
    await settle();
    assert.equal(second.all('button')[0].textContent, 'Cancel');

    const input = second.all('input')[0];
    input.value = 'half-typed';
    input.listeners.input();

    // And another one lands while it is running.
    const third = await mount();
    assert.equal(third.all('button')[0].textContent, 'Cancel');
    assert.equal(third.all('input')[0].value, 'half-typed');

    for (const tick of [...ticks.values()]) tick();
    await settle();
    assert.deepEqual(polled, ['f1'], 'only the row on screen polls');

    login.signedIn = true;
    result = { status: 'done' } as LoginPollResult;
    for (const tick of [...ticks.values()]) tick();
    await settle();
    assert.equal(third.all('button')[0].textContent, 'Sign out');
    assert.equal(ticks.size, 0, 'a finished flow stops polling');
  } finally {
    Object.assign(globals, before);
  }
});
