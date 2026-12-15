/**
 * The beeCode help, spoken to any MCP client over stdio.
 *
 * This is the second face of the catalogue the in-app Help tab renders: the same topics,
 * offered as three read-only tools (`help_topics`, `help_search`, `help_read`) and as one
 * MCP resource per topic (`beecode-help://<id>`). An agent — beeCode itself, or any other
 * MCP client — can therefore ask what the app does instead of guessing.
 *
 * Bundled to `dist/help-mcp.js` with Node builtins only: it is spawned as its own process
 * next to the other bundles, must start instantly, and must never write anything but
 * protocol on stdout.
 */

import { createInterface } from 'node:readline';
import { HELP_CATEGORIES, HELP_TOPICS, findHelpTopic } from '../shared/helpTopics';
import { searchHelp } from '../shared/helpSearch';
import { serviceVersion } from '../service/version';

/** Identity this server reports in `initialize`. */
export const HELP_SERVER_NAME = 'beecode-help';

/** The revision answered when the client asks for one we do not know. */
export const HELP_PROTOCOL_VERSION = '2024-11-05';

/** The MCP revisions this server can speak. */
const KNOWN_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];

/** Resource URIs are `beecode-help://<topic id>`. */
export const HELP_RESOURCE_SCHEME = 'beecode-help';

const DEFAULT_SEARCH_LIMIT = 10;

/** Told to the client at `initialize`; the first thing an agent reads. */
const INSTRUCTIONS =
  'beeCode help. Call help_search with a question or a word, then help_read for the whole topic. ' +
  'help_topics lists everything by category. Every topic is also a resource at beecode-help://<id>.';

export interface JsonRpcError {
  code: number;
  message: string;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

/** One MCP tool description. Annotations are all read-only marks: help changes nothing. */
const READ_ONLY = {
  readOnlyHint: true,
  idempotentHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

const TOOLS = [
  {
    name: 'help_topics',
    description:
      'List the beeCode help topics — id, title, category and one-sentence summary of each. ' +
      'Pass a category to narrow the list.',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: [...HELP_CATEGORIES],
          description: 'Only topics in this category.',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'help_search',
    description:
      'Search the beeCode help. Every word of the query must appear in a topic; title matches ' +
      'rank above body matches. Returns id, title, category, summary and the matching line.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for, e.g. "approve a shell command".' },
        limit: { type: 'number', description: `Most hits to return (default ${DEFAULT_SEARCH_LIMIT}).` },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'help_read',
    description: 'Read one beeCode help topic in full: its Markdown body, verbatim.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Topic id, as returned by help_topics or help_search.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resourceUri(id: string): string {
  return `${HELP_RESOURCE_SCHEME}://${id}`;
}

/** `{ content: [{ type: 'text' }] }` — the MCP tool-result shape. */
function toolText(text: string, isError = false): unknown {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

/** The tool result for `help_topics`. */
function listTopics(args: Record<string, unknown>): unknown {
  const category = args.category;
  if (category !== undefined && typeof category !== 'string') {
    return toolText('category must be a string. Known categories: ' + HELP_CATEGORIES.join(', '), true);
  }
  if (category !== undefined && !HELP_CATEGORIES.includes(category as (typeof HELP_CATEGORIES)[number])) {
    return toolText(
      `Unknown category "${category}". Known categories: ${HELP_CATEGORIES.join(', ')}.`,
      true,
    );
  }
  const topics = category
    ? HELP_TOPICS.filter((topic) => topic.category === category)
    : HELP_TOPICS;
  const listed = topics.map((topic) => ({
    id: topic.id,
    title: topic.title,
    category: topic.category,
    summary: topic.summary,
  }));
  return toolText(JSON.stringify(listed, null, 2));
}

/** The tool result for `help_search`. */
function searchTopics(args: Record<string, unknown>): unknown {
  const query = args.query;
  if (typeof query !== 'string' || !query.trim()) {
    return toolText('query is required: a word or a question to look for.', true);
  }
  const limit =
    typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.floor(args.limit)
      : DEFAULT_SEARCH_LIMIT;
  const hits = searchHelp(query, limit);
  if (hits.length === 0) {
    return toolText(
      `No beeCode help topic matches "${query.trim()}". Call help_topics for everything there is.`,
    );
  }
  return toolText(
    JSON.stringify(
      hits.map((hit) => ({
        id: hit.id,
        title: hit.title,
        category: hit.category,
        summary: hit.summary,
        snippet: hit.snippet,
      })),
      null,
      2,
    ),
  );
}

/** The tool result for `help_read`. */
function readTopic(args: Record<string, unknown>): unknown {
  const id = args.id;
  if (typeof id !== 'string' || !id.trim()) {
    return toolText('id is required: a topic id from help_topics.', true);
  }
  const topic = findHelpTopic(id.trim());
  if (!topic) {
    return toolText(
      `Unknown topic "${id}". Available ids: ${HELP_TOPICS.map((entry) => entry.id).join(', ')}.`,
      true,
    );
  }
  return toolText(
    JSON.stringify(
      {
        id: topic.id,
        title: topic.title,
        category: topic.category,
        summary: topic.summary,
        body: topic.body,
      },
      null,
      2,
    ),
  );
}

/** Dispatch one `tools/call`. Unknown tools are a protocol error, not a tool error. */
function callTool(params: Record<string, unknown>): { result?: unknown; error?: JsonRpcError } {
  const name = params.name;
  const args = isRecord(params.arguments) ? params.arguments : {};
  if (name === 'help_topics') return { result: listTopics(args) };
  if (name === 'help_search') return { result: searchTopics(args) };
  if (name === 'help_read') return { result: readTopic(args) };
  return { error: { code: -32602, message: `Unknown tool: ${String(name)}` } };
}

/** Every topic as a resource descriptor. */
function listResources(): unknown {
  return {
    resources: HELP_TOPICS.map((topic) => ({
      uri: resourceUri(topic.id),
      name: topic.id,
      title: topic.title,
      description: topic.summary,
      mimeType: 'text/markdown',
    })),
  };
}

/** The Markdown body behind a `beecode-help://<id>` URI. */
function readResource(params: Record<string, unknown>): { result?: unknown; error?: JsonRpcError } {
  const uri = params.uri;
  const notFound = {
    error: { code: -32002, message: `Resource not found: ${String(uri)}` },
  };
  if (typeof uri !== 'string' || !uri.startsWith(`${HELP_RESOURCE_SCHEME}://`)) return notFound;
  const topic = findHelpTopic(uri.slice(HELP_RESOURCE_SCHEME.length + 3));
  if (!topic) return notFound;
  return {
    result: {
      contents: [{ uri, mimeType: 'text/markdown', text: topic.body }],
    },
  };
}

/** The manifest that answers `initialize`. */
function initializeResult(params: Record<string, unknown>): unknown {
  const asked = params.protocolVersion;
  const protocolVersion =
    typeof asked === 'string' && KNOWN_PROTOCOL_VERSIONS.includes(asked) ? asked : HELP_PROTOCOL_VERSION;
  return {
    protocolVersion,
    capabilities: {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
    },
    serverInfo: { name: HELP_SERVER_NAME, version: serviceVersion() },
    instructions: INSTRUCTIONS,
  };
}

/**
 * Answer one JSON-RPC message.
 *
 * Returns `undefined` for anything that needs no reply — a notification, or a notification
 * shaped message with no id — because writing a response to one is a protocol violation.
 */
export function handleMessage(message: unknown): JsonRpcResponse | undefined {
  if (!isRecord(message)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const rawId = message.id;
  const id = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;
  const hasId = id !== null;
  const method = message.method;
  if (typeof method !== 'string') {
    return hasId
      ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: method must be a string' } }
      : undefined;
  }
  const params = isRecord(message.params) ? message.params : {};

  // Notifications: never answered, whatever the method.
  if (!hasId) return undefined;

  switch (method) {
    case 'initialize':
      return { jsonrpc: '2.0', id, result: initializeResult(params) };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    case 'tools/call': {
      const called = callTool(params);
      return called.error
        ? { jsonrpc: '2.0', id, error: called.error }
        : { jsonrpc: '2.0', id, result: called.result };
    }
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: listResources() };
    case 'resources/templates/list':
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    case 'resources/read': {
      const read = readResource(params);
      return read.error
        ? { jsonrpc: '2.0', id, error: read.error }
        : { jsonrpc: '2.0', id, result: read.result };
    }
    case 'logging/setLevel':
      return { jsonrpc: '2.0', id, result: {} };
    default:
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
  }
}

/** Parse one line of the stream and answer it, or undefined when it needs no reply. */
export function respondToLine(line: string): string | undefined {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
  }
  const response = handleMessage(message);
  return response === undefined ? undefined : JSON.stringify(response);
}

export interface HelpServerIo {
  input: NodeJS.ReadableStream;
  output: { write(chunk: string): unknown };
  errors?: { write(chunk: string): unknown };
}

/**
 * Serve the protocol on a byte stream pair: one JSON message per line in, one per line out.
 *
 * stdout carries nothing else — a stray `console.log` would corrupt the session — so the
 * only diagnostics allowed here go to `errors` (stderr for the stdio transport).
 */
export function runStdio(io: HelpServerIo): void {
  const lines = createInterface({ input: io.input, crlfDelay: Infinity });
  lines.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const reply = respondToLine(trimmed);
    if (reply !== undefined) io.output.write(reply + '\n');
  });
  lines.on('error', (error: Error) => {
    io.errors?.write(`[help-mcp] ${error.message}\n`);
  });
}

const USAGE = `beeCode help, served over the Model Context Protocol (stdio).

Usage: node dist/help-mcp.js [--transport=stdio]

Tools:
  help_topics [category]    list the help topics
  help_search query [limit] search them
  help_read id              read one in full

Resources: beecode-help://<topic id>, one per topic.

Register it in ~/.beecode/config.json under mcpServers, or in any MCP client:
  { "command": "node", "args": ["<path to>/dist/help-mcp.js"] }
`;

/**
 * Whether this module is the CLI, rather than a library import or a bundled test file.
 *
 * Under `node --test` the bundle IS the entry point, so `require.main === module` alone would
 * start the stdio server on the runner's own stdin and keep the test process alive for ever.
 */
function invokedDirectly(): boolean {
  if (process.env.NODE_TEST_CONTEXT) return false;
  return typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module;
}

function main(argv: string[]): number {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (argv.includes('--version')) {
    process.stdout.write(serviceVersion() + '\n');
    return 0;
  }
  for (const arg of argv) {
    if (arg.startsWith('--transport=') && arg !== '--transport=stdio') {
      process.stderr.write(`[help-mcp] only the stdio transport is supported (got ${arg})\n`);
      return 2;
    }
    if (!arg.startsWith('--transport=')) {
      process.stderr.write(`[help-mcp] unknown option ${arg} (try --help)\n`);
      return 2;
    }
  }
  runStdio({ input: process.stdin, output: process.stdout, errors: process.stderr });
  return 0;
}

if (invokedDirectly()) {
  const code = main(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
