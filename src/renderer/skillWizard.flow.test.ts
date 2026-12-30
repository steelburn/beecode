import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  GalleryDetail,
  GalleryInstallResult,
  GalleryItem,
  GalleryListResult,
  SkillInfo,
  SkillListResult,
} from '../shared/protocol';

/**
 * The wizard is a DOM component, so the flow is driven through the smallest document that can
 * hold its node tree: enough to build buttons, read their labels and click them.
 */
class El {
  className = '';
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  handlers = new Map<string, Array<(event: unknown) => void>>();
  children: Array<El | string> = [];
  private ownText = '';
  constructor(readonly tag: string) {}

  get textContent(): string {
    return (
      this.ownText +
      this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join('')
    );
  }
  set textContent(value: string) {
    this.ownText = value;
    this.children = [];
  }
  get innerHTML(): string {
    return this.ownText;
  }
  set innerHTML(value: string) {
    this.ownText = value;
  }
  append(...nodes: Array<El | string>): void {
    for (const node of nodes) if (node !== null && node !== undefined) this.children.push(node);
  }
  appendChild(node: El | string): void {
    this.children.push(node);
  }
  replaceChildren(...nodes: Array<El | string>): void {
    this.children = nodes;
  }
  remove(): void {
    body.children = body.children.filter((child) => child !== this);
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  addEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler);
    this.handlers.set(type, list);
  }
  click(): void {
    for (const handler of this.handlers.get('click') ?? []) handler({});
  }
}

const body = new El('body');
(globalThis as unknown as { document: unknown }).document = {
  body,
  createElement: (tag: string) => new El(tag),
  createTextNode: (text: string) => text,
  addEventListener: () => {},
  removeEventListener: () => {},
};

/** Every element under `root`, depth first. */
function walk(root: El): El[] {
  const out: El[] = [];
  for (const child of root.children) {
    if (typeof child === 'string') continue;
    out.push(child, ...walk(child));
  }
  return out;
}

function byClass(root: El, className: string): El {
  const found = walk(root).find((el) => el.className.split(/\s+/).includes(className));
  assert.ok(found, `no .${className} in:\n${root.textContent}`);
  return found;
}

function button(root: El, label: string): El {
  const found = walk(root).find((el) => el.tag === 'button' && el.textContent === label);
  assert.ok(found, `no "${label}" button in:\n${root.textContent}`);
  return found;
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const entry: GalleryItem = {
  id: 'skill:skills.sh/mengto/skills/3d-high-poly-models',
  kind: 'skill',
  slug: '3d-high-poly-models',
  name: '3d-high-poly-models',
  url: 'https://skills.sh/mengto/skills/3d-high-poly-models',
  source: 'skills.sh',
};

const neighbour: GalleryItem = {
  id: 'skill:skills.sh/mengto/skills/3d-high-resolution-textures',
  kind: 'skill',
  slug: '3d-high-resolution-textures',
  name: '3d-high-resolution-textures',
  url: 'https://skills.sh/mengto/skills/3d-high-resolution-textures',
  source: 'skills.sh',
};

const detail = {
  item: entry,
  summary: 'Create or integrate highly detailed 3D models.',
  skillPath: 'skills/3d-high-poly-models/SKILL.md',
  skillFiles: ['skills/3d-high-poly-models/SKILL.md'],
} as unknown as GalleryDetail;

const shelf = [
  {
    name: '3d-high-poly-models',
    path: 'C:\\home\\.beecode\\skills\\3d-high-poly-models\\SKILL.md',
    source: 'user',
  },
  {
    name: 'anti-ai-slop-writing',
    path: 'C:\\home\\.beecode\\skills\\anti-ai-slop-writing\\SKILL.md',
    source: 'user',
  },
] as unknown as SkillInfo[];

const installed: GalleryInstallResult = {
  kind: 'skill',
  installed: ['3d-high-poly-models'],
  skills: shelf,
};

type Deps = Parameters<typeof import('./skillWizard').openSkillInstallWizard>[0];

/** Open the wizard on `entry`, review it and press Install, so the panel sits on Verify. */
async function installedOnce(more: Deps['more']): Promise<void> {
  body.children = [];
  const { openSkillInstallWizard } = await import('./skillWizard');
  openSkillInstallWizard(
    {
      detail: async () => detail,
      install: async () => installed,
      list: async () => ({ skills: shelf }) as SkillListResult,
      more,
      read: async () => ({ text: '# 3d-high-poly-models' }),
    } as unknown as Deps,
    entry,
  );
  await settle();
  button(body, 'Install').click();
  await settle();
  await settle();
  assert.match(byClass(body, 'wizard-body').textContent, /Installed 3d-high-poly-models/);
}

test('Install another no longer names — or offers — the skill that just installed', async () => {
  await installedOnce(async () => ({ items: [entry, neighbour] }) as unknown as GalleryListResult);

  button(body, 'Install another').click();
  await settle();
  await settle();

  // The header used to stay on "Install <the skill just verified>", so the picker looked like
  // the wizard had come back to that same entry.
  assert.equal(byClass(body, 'modal-head').textContent, 'Install another skillClose');
  const picker = byClass(body, 'wizard-body').textContent;
  assert.match(picker, /Pick another skill to review/);
  assert.match(picker, /3d-high-resolution-textures/);
  assert.doesNotMatch(picker, /3d-high-poly-models/);

  // Picking an entry names it again, so the header and the review agree.
  button(body, '3d-high-resolution-textures').click();
  await settle();
  await settle();
  assert.equal(byClass(body, 'modal-head').textContent, 'Install 3d-high-resolution-texturesClose');
});

test('a search that matched only the installed entry widens to the rest of the gallery', async () => {
  const asked: Array<{ query?: string }> = [];
  await installedOnce(async (input) => {
    asked.push(input);
    // Mirrors the card's view: the search is still applied by the host, so only the entry the
    // user installed answers it; dropping the query brings the rest of the category back.
    const items = input.query === '' ? [entry, neighbour] : [entry];
    return { items } as unknown as GalleryListResult;
  });

  button(body, 'Install another').click();
  await settle();
  await settle();
  await settle();

  assert.deepEqual(asked, [{ kind: 'skill', limit: 12 }, { kind: 'skill', limit: 12, query: '' }]);
  const picker = byClass(body, 'wizard-body').textContent;
  assert.match(picker, /Nothing else matched the search/);
  assert.match(picker, /3d-high-resolution-textures/);
});
