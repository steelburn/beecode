import assert from 'node:assert/strict';
import test from 'node:test';
import { fillPanelRail, railTabsFrom, type RailTabElement } from './panelRail';

/** The smallest button a stubbed document can build — enough for the rail to fill and be clicked. */
interface StubButton {
  type: string;
  className: string;
  title: string;
  dataset: { panel?: string };
  attributes: Map<string, string>;
  classes: Set<string>;
  children: unknown[];
  clicks: number;
  setAttribute(name: string, value: string): void;
  addEventListener(name: string, handler: () => void): void;
  append(child: unknown): void;
  click(): void;
  classList: { add(name: string): void; contains(name: string): boolean };
}

function stubDocument(): { createElement: (tag: string) => StubButton; made: StubButton[] } {
  const made: StubButton[] = [];
  const createElement = (): StubButton => {
    const handlers: Array<() => void> = [];
    const button: StubButton = {
      type: '',
      className: '',
      title: '',
      dataset: {},
      attributes: new Map(),
      classes: new Set(),
      children: [],
      clicks: 0,
      setAttribute(name, value) {
        this.attributes.set(name, value);
      },
      addEventListener(_name, handler) {
        handlers.push(handler);
      },
      append(child) {
        this.children.push(child);
      },
      click() {
        this.clicks += 1;
        for (const handler of handlers) handler();
      },
      classList: {
        add(name) {
          button.classes.add(name);
        },
        contains(name) {
          return button.classes.has(name);
        },
      },
    };
    made.push(button);
    return button;
  };
  return { createElement, made };
}

/** A stand-in for a `.panel-tabs .tab` button: only what the rail reads off it. */
function stubTab(panel: string | undefined, label: string, active = false): RailTabElement {
  return {
    dataset: { panel },
    textContent: label,
    classList: { contains: (name) => active && name === 'active' },
    querySelector: (selector) => (selector === 'svg' ? { cloneNode: () => 'icon' } : null),
  };
}

test('railTabsFrom mirrors the tab strip in order, and skips a tab that opens nothing', () => {
  const sources = railTabsFrom([
    stubTab('subagents', 'Subagents', true),
    stubTab('activity', 'Activity'),
    stubTab(undefined, 'Orphan'),
    stubTab('media', '   '),
  ]);
  assert.deepEqual(
    sources.map((s) => [s.name, s.label, s.active]),
    [
      ['subagents', 'Subagents', true],
      ['activity', 'Activity', false],
    ],
  );
});

test('fillPanelRail makes one icon button per panel tab, labelled for an icon-only control', () => {
  const doc = stubDocument();
  const host = { appended: [] as unknown[], append(node: unknown) { this.appended.push(node); } };
  const buttons = fillPanelRail(
    host,
    railTabsFrom([stubTab('subagents', 'Subagents', true), stubTab('slates', 'Slates')]),
    () => {},
    doc as unknown as Parameters<typeof fillPanelRail>[3],
  );

  assert.equal(buttons.length, 2);
  assert.deepEqual(
    buttons.map((b) => b.dataset.panel),
    ['subagents', 'slates'],
  );
  assert.deepEqual(
    buttons.map((b) => b.title),
    ['Subagents', 'Slates'],
  );
  // An icon-only button has no text to be read out, so the name has to come from the attributes.
  assert.equal(doc.made[0]?.className, 'panel-rail-tab');
  assert.equal(doc.made[0]?.attributes.get('role'), 'tab');
  assert.equal(doc.made[0]?.attributes.get('aria-label'), 'Subagents');
  assert.equal(doc.made[0]?.classes.has('active'), true);
  assert.equal(doc.made[1]?.classes.has('active'), false);
  assert.equal(doc.made[0]?.children.length, 1);
  assert.equal(host.appended.length, 2);
});

test('a rail icon reports the panel it names when clicked', () => {
  const doc = stubDocument();
  const chosen: string[] = [];
  const buttons = fillPanelRail(
    { append: () => {} },
    railTabsFrom([stubTab('subagents', 'Subagents'), stubTab('housekeeping', 'Housekeeping')]),
    (name) => chosen.push(name),
    doc as unknown as Parameters<typeof fillPanelRail>[3],
  );

  buttons[1]?.click();
  assert.deepEqual(chosen, ['housekeeping']);
});

test('a window with no rail in its markup simply gets none', () => {
  assert.deepEqual(fillPanelRail(null, [], () => {}), []);
  assert.deepEqual(fillPanelRail(undefined, [], () => {}), []);
});
