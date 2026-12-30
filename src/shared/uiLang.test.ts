import assert from 'node:assert/strict';
import test from 'node:test';
import { uiParse, type UiElement, type UiValue } from './uiLang';

function root(source: string): UiElement {
  const parsed = uiParse(source);
  if (!parsed.ok) throw new Error(`expected a parse, got: ${parsed.error}`);
  return parsed.root;
}

function error(source: string): string {
  const parsed = uiParse(source);
  if (parsed.ok) throw new Error('expected a parse error');
  return parsed.error;
}

test('uiParse reads a statement list and references by name', () => {
  const parsed = root(
    [
      'root = Stack([summary, files])',
      'summary = Callout("3 files changed", tone="info")',
      'files = Table(["File"], [["a.ts"]], caption="Unstaged")',
    ].join('\n'),
  );
  assert.equal(parsed.name, 'Stack');
  const children = parsed.args[0]?.value;
  assert.ok(Array.isArray(children));
  assert.equal(children.length, 2);
  assert.equal((children[0] as UiElement).name, 'Callout');
  assert.equal((children[1] as UiElement).name, 'Table');
});

test('uiParse binds positional and named arguments and keeps the order', () => {
  const parsed = root('root = Callout("hello", tone="warn", title="Heads up")');
  assert.deepEqual(
    parsed.args.map((arg) => [arg.key ?? null, arg.value]),
    [
      [null, 'hello'],
      ['tone', 'warn'],
      ['title', 'Heads up'],
    ],
  );
});

test('uiParse handles values, comments, multi-line arrays and nested components', () => {
  const parsed = root(
    [
      '# a widget with every value kind',
      'root = Stack(',
      '  [',
      '    Callout("two", tone="ok"),   # trailing comment',
      '    List(items=["a", "b"], ordered=true)',
      '  ]',
      ')',
      'counts = KeyValue(items=[{label: "rows", value: 12}, ["cols", 3]])',
    ].join('\n'),
  );
  assert.equal(parsed.name, 'Stack');
  assert.equal(parsed.line, 2);
  const list = (parsed.args[0]?.value as UiValue[])[1] as UiElement;
  const ordered = list.args.find((arg) => arg.key === 'ordered');
  assert.equal(ordered?.value, true);
});

test('uiParse escapes inside strings and rejects unterminated ones', () => {
  const parsed = root('root = Callout("a \\"quoted\\" line\\nsecond")');
  assert.equal(parsed.args[0]?.value, 'a "quoted" line\nsecond');
  assert.match(error('root = Callout("open'), /line 1: unterminated string/);
});

test('uiParse takes the only widget as the entry when root is missing', () => {
  const parsed = root(['tbl = Table(["Engine", "Verdict"], [["faster-whisper", "speed only"]])', 'note = "plain text"'].join('\n'));
  assert.equal(parsed.name, 'Table');
  assert.equal(parsed.line, 1);
});

test('uiParse reports the missing root when the entry is ambiguous', () => {
  assert.equal(
    error(['first = Callout("a")', 'second = Callout("b")'].join('\n')),
    'no root: assign the widget to `root = …` (components: first, second)',
  );
  assert.equal(error('count = 3'), 'no root: assign the widget to `root = …`');
});

test('uiParse reports an unknown reference with its line', () => {
  assert.equal(error('root = Stack([missing])'), 'line 1: unknown reference "missing"');
});

test('uiParse refuses a reference cycle instead of recursing', () => {
  const message = error(['root = Stack([a])', 'a = Stack([b])', 'b = Stack([a])'].join('\n'));
  assert.match(message, /"a" refers to itself/);
});

test('uiParse refuses a duplicate assignment and a capitalised name', () => {
  assert.match(error(['root = Callout("a")', 'other = List(["x"])', 'other = List(["y"])'].join('\n')), /"other" is assigned twice/);
  assert.match(error('Root = Stack([])'), /must start lower-case/);
});

test('uiParse refuses an uncalled component and keeps the line number', () => {
  assert.equal(error('root = Callout\nmore = 1'), 'line 1: Callout is a component — call it, Callout(…)');
});

test('uiParse refuses a root that is not a component', () => {
  assert.equal(
    error('root = "just a string"'),
    'root must be a component call, e.g. `root = Stack([...])`',
  );
});

test('uiParse reports unbalanced brackets rather than throwing', () => {
  assert.match(error('root = Stack([\n'), /unclosed array/);
  assert.match(error('root = Stack(Callout("a")'), /unclosed call to Stack/);
  assert.match(error('root = Stack([1 2])'), /expected "," or "\]"/);
});
