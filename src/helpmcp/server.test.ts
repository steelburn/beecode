/**
 * The Help MCP server: the wire contract, not the prose.
 *
 * These pin what an MCP client relies on — the handshake, the three tools, the resource
 * URIs, and the rule that a notification is never answered. The last test is a drift guard:
 * the tool names the server advertises must be the ones the "Help as an MCP server" topic
 * (and therefore the in-app Help tab) tells the user about.
 */
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { HELP_TOPICS, findHelpTopic } from '../shared/helpTopics';
import {
  HELP_PROTOCOL_VERSION,
  HELP_SERVER_NAME,
  handleMessage,
  respondToLine,
  runStdio,
} from './server';

/** A request with an id, which always expects an answer. */
function request(method: string, params?: Record<string, unknown>, id: number = 1) {
  return handleMessage({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
}

/** The tool-call result as text, plus its error flag. */
function toolResult(response: { result?: unknown } | undefined): { text: string; isError: boolean } {
  const result = response?.result as
    | { content?: Array<{ type: string; text?: string }>; isError?: boolean }
    | undefined;
  const text = result?.content?.[0]?.text ?? '';
  return { text, isError: result?.isError === true };
}

/* --------------------------------------------------------------- handshake */

test('initialize: reports itself, its capabilities and the agreed revision', () => {
  const response = request('initialize', { protocolVersion: '2024-11-05' });
  const result = response?.result as {
    protocolVersion: string;
    capabilities: { tools?: unknown; resources?: unknown };
    serverInfo: { name: string; version: string };
    instructions: string;
  };
  assert.equal(result.protocolVersion, '2024-11-05');
  assert.equal(result.serverInfo.name, HELP_SERVER_NAME);
  assert.notEqual(result.serverInfo.version, '');
  assert.ok(result.capabilities.tools, 'tools capability missing');
  assert.ok(result.capabilities.resources, 'resources capability missing');
  assert.match(result.instructions, /help_search/);
});

test('initialize: an unknown revision falls back to the one we speak', () => {
  const response = request('initialize', { protocolVersion: '1999-01-01' });
  const result = response?.result as { protocolVersion: string };
  assert.equal(result.protocolVersion, HELP_PROTOCOL_VERSION);
});

test('a notification is never answered', () => {
  assert.equal(handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  assert.equal(handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled' }), undefined);
  // An unknown method without an id is still a notification: silence, not an error.
  assert.equal(handleMessage({ jsonrpc: '2.0', method: 'made/up' }), undefined);
});

test('an unknown method with an id is a -32601', () => {
  const response = request('made/up');
  assert.equal(response?.error?.code, -32601);
});

test('ping answers an empty result', () => {
  assert.deepEqual(request('ping')?.result, {});
});

/* ------------------------------------------------------------------ tools */

test('tools/list: three read-only tools with usable schemas', () => {
  const response = request('tools/list');
  const tools = (response?.result as { tools: Array<Record<string, unknown>> }).tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['help_topics', 'help_search', 'help_read'],
  );
  for (const tool of tools) {
    assert.ok(tool.description, `${String(tool.name)} has no description`);
    const schema = tool.inputSchema as { type?: string; properties?: Record<string, unknown> };
    assert.equal(schema.type, 'object');
    assert.ok(schema.properties, `${String(tool.name)} has no properties`);
    const annotations = tool.annotations as { readOnlyHint?: boolean };
    assert.equal(annotations.readOnlyHint, true, `${String(tool.name)} must be read-only`);
  }
  const search = tools.find((tool) => tool.name === 'help_search');
  const schema = search?.inputSchema as { required?: string[] };
  assert.deepEqual(schema.required, ['query']);
});

test('help_topics: lists the whole catalogue as JSON', () => {
  const { text, isError } = toolResult(request('tools/call', { name: 'help_topics', arguments: {} }));
  assert.equal(isError, false);
  const listed = JSON.parse(text) as Array<{ id: string; category: string }>;
  assert.equal(listed.length, HELP_TOPICS.length);
  assert.ok(listed.some((entry) => entry.id === 'welcome'));
});

test('help_topics: a category narrows the list, an unknown one is a tool error', () => {
  const narrowed = toolResult(
    request('tools/call', { name: 'help_topics', arguments: { category: 'Reference' } }),
  );
  const entries = JSON.parse(narrowed.text) as Array<{ category: string }>;
  assert.ok(entries.length > 0);
  assert.ok(entries.every((entry) => entry.category === 'Reference'));

  const bad = toolResult(
    request('tools/call', { name: 'help_topics', arguments: { category: 'Nonsense' } }),
  );
  assert.equal(bad.isError, true);
  assert.match(bad.text, /Unknown category/);
});

test('help_search: finds a topic by id-ish words and reports a snippet', () => {
  const { text, isError } = toolResult(
    request('tools/call', { name: 'help_search', arguments: { query: 'slate' } }),
  );
  assert.equal(isError, false);
  const hits = JSON.parse(text) as Array<{ id: string; snippet: string }>;
  assert.equal(hits[0]?.id, 'slates');
  assert.ok(hits[0]?.snippet.length);
});

test('help_search: no query is a tool error, no match is an answer', () => {
  const missing = toolResult(request('tools/call', { name: 'help_search', arguments: {} }));
  assert.equal(missing.isError, true);
  assert.match(missing.text, /query is required/);

  const none = toolResult(
    request('tools/call', { name: 'help_search', arguments: { query: 'zzzznotaword' } }),
  );
  assert.equal(none.isError, false);
  assert.match(none.text, /No beeCode help topic matches/);
});

test('help_read: returns the whole body of one topic', () => {
  const { text, isError } = toolResult(
    request('tools/call', { name: 'help_read', arguments: { id: 'modes' } }),
  );
  assert.equal(isError, false);
  const topic = JSON.parse(text) as { id: string; title: string; body: string };
  assert.equal(topic.id, 'modes');
  assert.equal(topic.body, findHelpTopic('modes')?.body);
  assert.match(topic.body, /Plan only/);
});

test('help_read: an unknown id is a tool error naming the real ones', () => {
  const { text, isError } = toolResult(
    request('tools/call', { name: 'help_read', arguments: { id: 'nope' } }),
  );
  assert.equal(isError, true);
  assert.match(text, /Unknown topic/);
  assert.match(text, /welcome/);
});

test('tools/call: an unknown tool is a protocol error, not a tool error', () => {
  const response = request('tools/call', { name: 'help_delete', arguments: {} });
  assert.equal(response?.error?.code, -32602);
  assert.equal(response?.result, undefined);
});

test('the advertised tools are the ones the help topic documents', () => {
  const topic = findHelpTopic('help-mcp');
  assert.ok(topic, 'the help-mcp topic is gone');
  const tools = (request('tools/list')?.result as { tools: Array<{ name: string }> }).tools;
  for (const tool of tools) {
    assert.ok(topic.body.includes(tool.name), `${tool.name} is not mentioned in the help-mcp topic`);
  }
});

/* -------------------------------------------------------------- resources */

test('resources/list: one resource per topic, addressed as beecode-help://<id>', () => {
  const result = request('resources/list')?.result as {
    resources: Array<{ uri: string; mimeType: string }>;
  };
  assert.equal(result.resources.length, HELP_TOPICS.length);
  assert.ok(result.resources.some((resource) => resource.uri === 'beecode-help://modes'));
  for (const resource of result.resources) {
    assert.equal(resource.mimeType, 'text/markdown');
  }
});

test('resources/read: hands back the Markdown body, and refuses everything else', () => {
  const read = request('resources/read', { uri: 'beecode-help://shortcuts' })?.result as {
    contents: Array<{ text: string; mimeType: string }>;
  };
  assert.equal(read.contents[0]?.text, findHelpTopic('shortcuts')?.body);
  assert.equal(read.contents[0]?.mimeType, 'text/markdown');

  assert.equal(request('resources/read', { uri: 'beecode-help://nope' })?.error?.code, -32002);
  assert.equal(request('resources/read', { uri: 'file:///etc/passwd' })?.error?.code, -32002);
  assert.equal(request('resources/read', {})?.error?.code, -32002);
});

/* ------------------------------------------------------------------ stdio */

test('respondToLine: a malformed line is a -32700, not a crash', () => {
  const reply = respondToLine('{not json');
  assert.ok(reply);
  const parsed = JSON.parse(reply) as { error?: { code: number }; id: null };
  assert.equal(parsed.error?.code, -32700);
  assert.equal(parsed.id, null);
  assert.equal(respondToLine('{ "jsonrpc": "2.0", "method": "notifications/initialized" }'), undefined);
});

test('runStdio: one JSON message per line, notifications stay silent', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: string[] = [];
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    for (const line of chunk.split('\n')) if (line.trim()) replies.push(line);
  });
  runStdio({ input, output });

  input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n');
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"help_search","arguments":{"query":"mcp"}}}\n');
  // A blank line between messages is tolerated, not answered.
  input.write('\n');
  input.end();

  await new Promise<void>((resolve) => input.on('end', () => setImmediate(resolve)));
  await new Promise<void>((resolve) => setImmediate(resolve));

  const ids = replies.map((line) => (JSON.parse(line) as { id: number }).id);
  assert.deepEqual(ids, [1, 2], 'only the two requests get a reply, in order');
  const second = JSON.parse(replies[1] ?? '{}') as { result?: unknown };
  assert.ok(toolResult(second).text.includes('mcp'), 'the second reply is the search result');
});
