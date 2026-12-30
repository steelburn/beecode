import assert from 'node:assert/strict';
import test from 'node:test';
import { uiCompile, uiDocument } from './uiCompile';
import { uiComponentNames, uiPrompt } from './uiRegistry';

function html(source: string): string {
  const result = uiCompile(source);
  if (!result.ok) throw new Error(`expected a compile, got: ${result.error}`);
  return result.html;
}

function error(source: string): string {
  const result = uiCompile(source);
  if (result.ok) throw new Error('expected a compile error');
  return result.error;
}

test('uiCompile emits a widget figure with the stylesheet inlined', () => {
  const compiled = html('root = Callout("2 files changed", tone="warn")');
  assert.match(compiled, /^<figure class="ui-block" data-ui="1"><style>\.ui-block\{/);
  assert.match(compiled, /<div class="ui-callout ui-callout-warn"><p>2 files changed<\/p><\/div>/);
});

test('uiCompile renders a table with header cells and every row', () => {
  const compiled = html(
    'root = Table(["File", "Change"], [["a.ts", "+12"], ["b.ts", "-3"]], caption="Unstaged")',
  );
  assert.match(compiled, /<figcaption>Unstaged<\/figcaption>/);
  assert.match(compiled, /<thead><tr><th>File<\/th><th>Change<\/th><\/tr><\/thead>/);
  assert.match(compiled, /<td>a\.ts<\/td><td>\+12<\/td>/);
  assert.match(compiled, /<td>b\.ts<\/td><td>-3<\/td>/);
});

test('uiCompile draws a lone widget that was not assigned to root', () => {
  const compiled = html(
    ['tbl = Table(["Tier", "Model"], [["T0", "base-q5_0"], ["T2", "large-v3-turbo-q5_0"]], caption="Recommendation tiers")'].join(
      '\n',
    ),
  );
  assert.match(compiled, /<figcaption>Recommendation tiers<\/figcaption>/);
  assert.match(compiled, /<td>T2<\/td><td>large-v3-turbo-q5_0<\/td>/);
});

test('uiCompile renders tabs as native disclosure panels with the first one open', () => {
  const compiled = html(
    'root = Tabs([{label: "Diff", content: List(["a"])}, {label: "Notes", content: Callout("later")}])',
  );
  assert.equal(compiled.match(/<details class="ui-tab"/g)?.length, 2);
  assert.match(compiled, /<details class="ui-tab" open><summary>Diff<\/summary>/);
  assert.match(compiled, /<details class="ui-tab"><summary>Notes<\/summary>/);
  assert.ok(!compiled.includes('<script'));
});

test('uiCompile escapes every model-supplied value', () => {
  const compiled = html(
    [
      'root = Stack([',
      '  Callout("<img src=x onerror=alert(1)>", title="a & b"),',
      '  Table(["<th>"], [["</td></tr><script>alert(1)</script>"]])',
      '])',
    ].join('\n'),
  );
  assert.ok(!compiled.includes('<img'));
  assert.ok(!compiled.includes('<script>'));
  assert.ok(!compiled.includes('<th><th>'));
  assert.match(compiled, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(compiled, /<th>&lt;th&gt;<\/th>/);
  assert.match(compiled, /&lt;\/td&gt;&lt;\/tr&gt;&lt;script&gt;/);
  assert.match(compiled, /<span class="ui-callout-title">a &amp; b<\/span>/);
});

test('uiCompile keeps quotes inside text and attributes inert', () => {
  const compiled = html('root = Callout("say \\"hi\\" and \'bye\'")');
  assert.match(compiled, /<p>say &quot;hi&quot; and &#39;bye&#39;<\/p>/);
  assert.ok(!compiled.includes('"hi"'));
});

test('uiCompile reports an unknown component with the line that named it', () => {
  assert.equal(
    error(['root = Stack([a])', 'a = Sparkle("x")'].join('\n')),
    `line 2: unknown component "Sparkle" (known: ${uiComponentNames().join(', ')})`,
  );
});

test('uiCompile reports a missing required prop', () => {
  assert.equal(error('root = Table(["File"])'), 'line 1: Table is missing required prop "rows"');
  assert.equal(error('root = Stack()'), 'line 1: Stack is missing required prop "children"');
});

test('uiCompile reports an unknown prop and a prop given twice', () => {
  assert.match(error('root = Callout("a", toan="warn")'), /line 1: Callout has no prop "toan"/);
  assert.match(error('root = Callout("a", text="b")'), /line 1: Callout: prop "text" given twice/);
  assert.match(error('root = Callout("a", "info", "t", "extra")'), /line 1: Callout: too many positional arguments/);
});

test('uiCompile checks a prop type and a closed set', () => {
  assert.match(error('root = Callout(3)'), /line 1: Callout: prop "text" must be string, got number/);
  assert.equal(
    error('root = Callout("a", tone="loud")'),
    'line 1: Callout: prop "tone" must be one of info, warn, ok, danger, got "loud"',
  );
  assert.match(
    error('root = Stack([Callout("a"), "text"])'),
    /line 1: Stack: prop "children" must be a list of components/,
  );
});

test('uiCompile reports a row that is not a list of cells', () => {
  assert.match(
    error('root = Table(["File"], ["not a row"])'),
    /line 1: Table: row 1 must be an array of cells/,
  );
});

test('uiCompile accepts a widget whose root is a single component', () => {
  assert.match(html('root = List(["one", "two"], ordered=true)'), /<ol><li>one<\/li><li>two<\/li><\/ol>/);
});

test('uiCompile never throws on garbage', () => {
  for (const source of ['', '   ', 'root =', '!!!', 'root = Stack([Stack([Stack([']) {
    const result = uiCompile(source);
    assert.equal(result.ok, false, `expected a failure for ${JSON.stringify(source)}`);
    if (!result.ok) assert.ok(result.error.length > 0);
  }
});

test('uiDocument wraps the widget in a page a slate can serve', () => {
  const page = uiDocument('root = Callout("hi")', { title: 'Two <files>' });
  assert.equal(page.ok, true);
  if (!page.ok) return;
  assert.match(page.content, /^<!doctype html>\n<html lang="en">/);
  assert.match(page.content, /<title>Two &lt;files&gt;<\/title>/);
  assert.match(page.content, /<body class="ui-doc">\n<figure class="ui-block"/);
  assert.ok(!page.content.includes('<script'));
});

test('uiDocument refuses a widget that does not compile, with the error', () => {
  const page = uiDocument('root = Nope()');
  assert.equal(page.ok, false);
  if (page.ok) return;
  assert.match(page.error, /unknown component "Nope"/);
});

test('the prompt list is generated from the registry, so it cannot drift', () => {
  const prompt = uiPrompt();
  for (const name of uiComponentNames()) assert.ok(prompt.includes(`- ${name}(`), `${name} missing from the prompt`);
  assert.match(prompt, /- Table\(columns: textList, rows: array, caption\?: string\)/);
  assert.match(prompt, /- Callout\(text: string, tone\?: "info"\|"warn"\|"ok"\|"danger" = "info"/);
  // The prompt says which components ask the reader something, because that is what
  // decides whether a widget can live in a transcript or needs a slate.
  assert.match(prompt, /- Choice\(.*\) — .*\(collects input/);
  assert.ok(!prompt.includes('- Callout(') || !prompt.includes('a lead-in (collects input'));
});

test('uiCompile derives the form a widget collects from the components it used', () => {
  const result = uiCompile('root = Choice("Ship it?", ["Yes", "No"])');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.submit, {
    fields: [
      { name: 'choice', type: 'select', label: 'Ship it?', options: ['Yes', 'No'], required: true },
    ],
  });
  assert.match(result.html, /<form class="ui-form" data-ui-form>/);
  assert.match(result.html, /<input type="radio" name="choice" value="Yes" required>/);
  // The markup stays inert: the runtime is the document's, never the widget's.
  assert.ok(!result.html.includes('<script'));
});

test('a display-only widget declares no form at all', () => {
  const result = uiCompile('root = Table(["File"], [["a.ts"]])');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.submit, undefined);
});

test('uiCompile refuses a field name the sink would refuse', () => {
  assert.match(
    error('root = Ask("Why?", name="Why Not")'),
    /line 1: Ask: "name" must be a field name/,
  );
});

test('uiCompile refuses two widgets that post the same field', () => {
  assert.equal(
    error('root = Stack([Ask("a"), Ask("b")])'),
    'two widgets post the same field "answer"',
  );
});

test('uiDocument carries the submit runtime for an input widget and only then', () => {
  const page = uiDocument('root = Ask("What next?")', { title: 'Next' });
  assert.equal(page.ok, true);
  if (!page.ok) return;
  assert.deepEqual(page.submit, {
    fields: [{ name: 'answer', type: 'text', label: 'What next?', required: true }],
  });
  // The runtime is a file the page asks for, never a script inside the markup the model
  // wrote — which is what lets a host serve it under script-src 'self'.
  assert.ok(page.content.includes('<script src="ui-runtime.js" defer></script>'));
  assert.match(page.content, /<\/script>\n<\/body>/);
  assert.ok(!page.content.includes('<script>('));
  const plain = uiDocument('root = Callout("hi")');
  assert.equal(plain.ok, true);
  if (!plain.ok) return;
  assert.equal(plain.submit, undefined);
  assert.ok(!plain.content.includes('<script'));
});
