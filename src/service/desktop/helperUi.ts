/**
 * UI Automation on top of the resident helper: the element tree, pattern actions, text
 * read-back, and keyboard input verified by reading the text back.
 */
import type { HelperClient } from './helperClient';
import { HelperInput } from './helperInput';
import { PowerShellError } from './powershell';
import { mutationResult, sanitizeNodes } from './uiRecords';
import type { ElementSelector, TextReadback, TypeResult, UiNode, UiTreeResult, WindowInfo } from './types';

const ACTION_TIMEOUT_MS = 30_000;

function count(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
}

export class HelperUi {
  private readonly input: HelperInput;

  constructor(
    private readonly helper: Pick<HelperClient, 'request'>,
    private readonly resolveWindow: (handle: string) => Promise<WindowInfo | undefined>,
  ) {
    this.input = new HelperInput(helper as HelperClient);
  }

  async uiTree(handle: string, maxDepth: number, maxNodes: number): Promise<UiTreeResult> {
    const depth = count(maxDepth, 1, 24, 4);
    const nodes = count(maxNodes, 1, 4000, 200);
    const budgetMs = count(depth * nodes * 25, 10_000, 60_000, 15_000);
    const raw = await this.helper.request<{ nodes: UiNode[]; truncated: boolean; expanded: number }>(
      'tree',
      { handle, maxDepth: depth, maxNodes: nodes, budgetMs },
      budgetMs + 10_000,
    );
    const window = await this.resolveWindow(handle);
    if (!window) throw new PowerShellError(`window handle ${handle} went away during desktop_ui_tree`, '');
    return { window, nodes: sanitizeNodes(raw.nodes), truncated: raw.truncated, expanded: raw.expanded };
  }

  invoke(handle: string, selector: ElementSelector): Promise<{ ok: boolean; detail: string }> {
    return this.helper.request('invoke', { handle, selector }, ACTION_TIMEOUT_MS);
  }

  setValue(handle: string, selector: ElementSelector, value: string): Promise<{ ok: boolean; detail: string }> {
    return this.helper.request('setValue', { handle, selector, value }, ACTION_TIMEOUT_MS);
  }

  readText(handle: string, selector?: ElementSelector): Promise<TextReadback> {
    return this.helper.request('readText', { handle, selector }, ACTION_TIMEOUT_MS);
  }

  private async tryReadText(handle: string): Promise<TextReadback | undefined> {
    try {
      return await this.readText(handle);
    } catch {
      return undefined;
    }
  }

  async typeText(handle: string, text: string): Promise<TypeResult> {
    const before = await this.tryReadText(handle);
    await this.input.typeText(handle, text);
    await new Promise((done) => setTimeout(done, 35));
    const result = mutationResult(text, before, await this.tryReadText(handle));
    const wanted = text.replace(/\r\n/g, '\n').length;
    if (result.verified && result.delta !== undefined && result.delta < wanted) {
      throw new PowerShellError(
        `only ${result.delta} of ${wanted} characters reached window ${handle}. ` +
          `Read the tree back with desktop_ui_tree before typing again to avoid duplicating text.`,
        '',
      );
    }
    return result;
  }

  async hotkey(handle: string, keys: string): Promise<TypeResult> {
    const before = await this.tryReadText(handle);
    await this.input.sendKeys(handle, keys);
    await new Promise((done) => setTimeout(done, 35));
    return mutationResult('', before, await this.tryReadText(handle));
  }
}
