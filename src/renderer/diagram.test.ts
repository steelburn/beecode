import assert from 'node:assert/strict';
import test from 'node:test';
import { flowchartSvg, parseDiagram, renderDiagram, sequenceSvg } from './diagram';

test('parseDiagram reads a dotted link whose label has no spaces around it', () => {
  const parsed = parseDiagram(
    [
      'flowchart LR',
      '  subgraph core[Core]',
      '    C[Rust core] -.optional.-> P[Python adapters<br/>Office COM]',
      '    P -.->|"quoted"| C',
      '  end',
    ].join('\n'),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok || parsed.kind !== 'flowchart') throw new Error('expected a flowchart');
  assert.deepEqual(
    parsed.flowchart.edges.map((edge) => [edge.from, edge.to, edge.label, edge.dashed]),
    [
      ['C', 'P', 'optional', true],
      ['P', 'C', 'quoted', true],
    ],
  );
  assert.equal(parsed.flowchart.nodes.find((n) => n.id === 'P')?.label, 'Python adapters\nOffice COM');
});

test('parseDiagram reads a flowchart with shapes, edge labels and chains', () => {
  const parsed = parseDiagram(
    ['flowchart TD', '  A[Start] --> B{Ok?}', '  B -->|yes| C(Finish)', '  B -. no .-> A'].join('\n'),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok || parsed.kind !== 'flowchart') throw new Error('expected a flowchart');
  const { flowchart } = parsed;
  assert.equal(flowchart.direction, 'TD');
  assert.deepEqual(
    flowchart.nodes.map((node) => [node.id, node.label, node.shape]),
    [
      ['A', 'Start', 'rect'],
      ['B', 'Ok?', 'diamond'],
      ['C', 'Finish', 'round'],
    ],
  );
  assert.deepEqual(
    flowchart.edges.map((edge) => [edge.from, edge.to, edge.label, edge.dashed]),
    [
      ['A', 'B', '', false],
      ['B', 'C', 'yes', false],
      ['B', 'A', 'no', true],
    ],
  );
});

test('parseDiagram ranks a cycle instead of looping forever', () => {
  const parsed = parseDiagram('graph LR\n A --> B\n B --> C\n C --> A\n A --> D');
  assert.equal(parsed.ok, true);
  if (!parsed.ok || parsed.kind !== 'flowchart') throw new Error('expected a flowchart');
  const svg = flowchartSvg(parsed.flowchart);
  assert.match(svg, /^<svg class="diagram-svg"/);
  assert.match(svg, /viewBox="0 0 \d+ \d+"/);
  assert.equal(svg.match(/class="dg-edge"/g)?.length, 4, 'the back edge is still drawn');
});

test('parseDiagram reads a sequence diagram with a note', () => {
  const parsed = parseDiagram(
    ['sequenceDiagram', '  participant A as Alice', '  A ->> B: hello', '  Note over A,B: retry', '  B --> A: ack'].join('\n'),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok || parsed.kind !== 'sequence') throw new Error('expected a sequence diagram');
  assert.deepEqual(
    parsed.sequence.participants.map((participant) => [participant.id, participant.label]),
    [
      ['A', 'Alice'],
      ['B', 'B'],
    ],
  );
  assert.deepEqual(
    parsed.sequence.steps.map((step) => (step.kind === 'note' ? ['note', step.note.label] : ['msg', step.message.label])),
    [
      ['msg', 'hello'],
      ['note', 'retry'],
      ['msg', 'ack'],
    ],
  );
  assert.match(sequenceSvg(parsed.sequence), /class="dg-note"/);
});

test('parseDiagram names the supported types instead of guessing', () => {
  const parsed = parseDiagram('classDiagram\n  Animal <|-- Duck');
  assert.equal(parsed.ok, false);
  if (parsed.ok) throw new Error('expected a failure');
  assert.match(parsed.error, /unsupported diagram type "classDiagram"/);

  const bad = parseDiagram('flowchart TD\n  A[Start] -->');
  assert.equal(bad.ok, false);
  if (bad.ok) throw new Error('expected a failure');
  assert.match(bad.error, /cannot read the node after/);
});

test('renderDiagram escapes node labels and keeps the source out of a rendered block', () => {
  const html = renderDiagram('flowchart LR\n A["<b>hi</b> & bye"] --> B[done]');
  assert.match(html, /^<figure class="diagram-block">/);
  assert.match(html, /&lt;b&gt;hi&lt;\/b&gt; &amp; bye/);
  assert.ok(!html.includes('<b>hi</b>'));
  assert.ok(!html.includes('<pre'), 'a rendered diagram is not also shown as code');
});

test('renderDiagram falls back to an error card that keeps the source readable', () => {
  const html = renderDiagram('sequenceDiagram\n  this is not a message');
  assert.match(html, /<figure class="diagram-block diagram-error">/);
  assert.match(html, /Diagram not rendered/);
  assert.match(html, /<pre>sequenceDiagram/);
});
