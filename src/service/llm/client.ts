import type { LlmChunk, LlmMessage, LlmRequest, LlmToolSchema } from './types';
import { repairToolHistory } from './history';
import { clientIdentifier } from './identity';
import { LlmError, normalizeBaseUrl, refreshLoginCredential, resolveApiKey } from './types';

/** Sent with every Anthropic request that authenticates with a subscription token. */
const CLAUDE_CODE_PREAMBLE = "You are Claude Code, Anthropic's official CLI for Claude.";

/**
 * Streaming chat client for both wire formats beeCode supports:
 *  - OpenAI `/chat/completions` (also covers Azure OpenAI, Ollama, LM Studio, OpenRouter)
 *  - Anthropic `/messages`
 *
 * Deliberately dependency-free: `fetch` + a small SSE reader. Yields normalised
 * chunks so the agent loop never has to know which provider produced them.
 */
export async function* streamChat(req: LlmRequest): AsyncGenerator<LlmChunk> {
  // A signed-in preset carries an OAuth token, not a key: renew it here, once, before either
  // wire format reads it. A preset on an API key passes straight through.
  await refreshLoginCredential(req.preset);
  const firstTokenMs = req.firstTokenMs ?? FIRST_TOKEN_MS;
  const idleMs = req.idleMs ?? IDLE_MS;
  for (let attempt = 1; ; attempt += 1) {
    let delivered = false;
    // One controller per attempt: the watchdog tears this attempt's socket down without
    // touching the caller's signal, and a cancel is forwarded into it so that a person
    // pressing Cancel still wins over a provider that has gone quiet.
    const ctl = new AbortController();
    const cancel = () => ctl.abort();
    if (req.signal?.aborted) ctl.abort();
    else req.signal?.addEventListener('abort', cancel, { once: true });
    try {
      const attemptReq = { ...req, signal: ctl.signal };
      const stream = req.preset.provider === 'anthropic' ? streamAnthropic(attemptReq) : streamOpenAi(attemptReq);
      for await (const chunk of watched(stream, ctl, firstTokenMs, idleMs)) {
        delivered = true;
        yield chunk;
      }
      return;
    } catch (err) {
      // Once a chunk is out, a second run would duplicate text or tool calls. A silence
      // that ends an attempt before its first chunk is retried like any other drop; one
      // that ends it after a chunk is not — the partial answer is already with the caller.
      const dropped = err instanceof StreamDropError || err instanceof StreamSilenceError;
      if (delivered || attempt >= STREAM_ATTEMPTS || req.signal?.aborted || !dropped) throw err;
      await sleep(500 * attempt);
    } finally {
      req.signal?.removeEventListener('abort', cancel);
    }
  }
}

const STREAM_ATTEMPTS = 3;

/** The connection failed while the response body was being read. */
export class StreamDropError extends LlmError {}

/**
 * How long the provider may stay silent before the attempt is abandoned, in ms.
 *
 * `FIRST_TOKEN_MS` covers the wait from the request being sent to the first chunk: a
 * reasoning model can think for half a minute before it says anything, so 60 s leaves room
 * for that and still turns a wedged proxy or a half-open socket into an error a person can
 * read instead of an endless spinner. `IDLE_MS` covers the gap between any two chunks after
 * that: a live stream emits something every few seconds (text, reasoning, a tool call), so
 * 30 s of silence means the socket is gone. Both are overridable per request for tests.
 */
export const FIRST_TOKEN_MS = 60_000;
export const IDLE_MS = 30_000;

type Silence = 'first-token' | 'idle';

/** The provider went quiet: no first token, or nothing between two chunks. */
export class StreamSilenceError extends LlmError {
  constructor(
    readonly silence: Silence,
    readonly budgetMs: number,
  ) {
    const forHowLong = budgetMs < 1000 ? `${budgetMs} ms` : `${Math.round(budgetMs / 100) / 10} s`;
    super(
      silence === 'first-token'
        ? `The provider sent nothing for ${forHowLong}: the request was accepted but no first token ` +
          'arrived (beeCode\'s own timeout — this is not a cancellation).'
        : `The response stalled: nothing from the provider for ${forHowLong} after the last chunk ` +
          '(beeCode\'s own timeout — this is not a cancellation). Anything already received is kept.',
    );
    this.name = 'StreamSilenceError';
  }
}

/**
 * Iterates a provider stream under a silence budget: `firstTokenMs` until the first chunk,
 * `idleMs` between any two chunks.
 *
 * The wait is abandoned by us rather than left to the transport: a wedged proxy or a
 * half-open socket can hold a request open for ever without ever rejecting the read. On
 * expiry the attempt's controller is aborted — which is what actually tears the socket
 * down — and the iterator throws StreamSilenceError.
 */
async function* watched(
  stream: AsyncGenerator<LlmChunk>,
  ctl: AbortController,
  firstTokenMs: number,
  idleMs: number,
): AsyncGenerator<LlmChunk> {
  const it = stream[Symbol.asyncIterator]();
  let budget = firstTokenMs;
  let silence: Silence = 'first-token';
  let timedOut = false;
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten: (() => void) | undefined;
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        ctl.abort();
        reject(new StreamSilenceError(silence, budget));
      }, budget);
    });
    // A cancel must not wait for the budget: whoever aborts the attempt ends the wait
    // now, with the reason the abort carried — AbortError for a person pressing Cancel,
    // which is exactly how the caller tells that apart from the silence above.
    const cancelled = new Promise<never>((_, reject) => {
      const onAbort = () => {
        if (!timedOut) reject(ctl.signal.reason ?? new DOMException("aborted", "AbortError"));
      };
      if (ctl.signal.aborted) onAbort();
      else {
        ctl.signal.addEventListener('abort', onAbort, { once: true });
        unlisten = () => ctl.signal.removeEventListener('abort', onAbort);
      }
    });
    const next = it.next();
    // The read we walk away from still settles once the socket closes; nobody awaits it.
    next.catch(() => {});
    let step: IteratorResult<LlmChunk>;
    try {
      step = await Promise.race([next, expiry, cancelled]);
    } finally {
      clearTimeout(timer);
      unlisten?.();
    }
    if (step.done) return;
    budget = idleMs;
    silence = 'idle';
    yield step.value;
  }
}

/* --------------------------------------------------------------------- OpenAI */

async function* streamOpenAi(req: LlmRequest): AsyncGenerator<LlmChunk> {
  const base = normalizeBaseUrl(req.preset);
  const key = resolveApiKey(req.preset);
  const body = {
    model: req.preset.model,
    stream: true,
    stream_options: { include_usage: true },
    messages: toOpenAiMessages(req.messages),
    tools: req.tools.length ? req.tools.map(toOpenAiTool) : undefined,
    tool_choice: req.tools.length ? 'auto' : undefined,
    temperature: req.temperature ?? 0.2,
    max_tokens: req.maxTokens,
  };

  const send = (messages: LlmMessage[]) =>
    post(
      `${base}/chat/completions`,
      { ...body, messages: toOpenAiMessages(messages) },
      req.signal,
      {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        // Azure OpenAI accepts api-key instead of a bearer token.
        ...(req.preset.provider === 'azure-openai' && key ? { 'api-key': key } : {}),
        // Copilot's endpoint refuses a token from a caller that does not say which editor it is.
        ...(req.preset.login === 'github-copilot'
          ? { 'Copilot-Integration-Id': 'vscode-chat', 'Editor-Version': clientIdentifier() }
          : {}),
      },
    );

  // A strict gateway rejects the *whole* request for one defect in it, and the defects are
  // independent — a request can carry both. Repair and resend instead of giving up, each
  // repair at most once, so a rejected turn degrades (no vision) instead of dying.
  const sendWithRepairs = async (): Promise<Response> => {
    let messages = req.messages;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await send(messages);
      } catch (err) {
        lastError = err;
        // A text-only model rejects a screenshot ("You have uploaded an unsupported image").
        // Losing vision must not lose the turn: drop the images and tell the model, so it
        // falls back to desktop_ui_tree and the text tool results.
        if (isImageRejection(err) && hasImages(messages)) {
          messages = withoutImages(messages);
          continue;
        }
        // A thinking model rejects a tool history whose assistant message drops the
        // reasoning field. It must be *present*; an empty string is accepted.
        if (isReasoningRejection(err) && hasBackfillableReasoning(messages)) {
          messages = withEmptyReasoning(messages);
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  };
  const res = await sendWithRepairs();

  const pending: Array<{ id: string; name: string; args: string }> = [];

  for await (const data of sseLines(res, req.signal)) {
    if (data === '[DONE]') break;
    let parsed: any;
    try {
      parsed = JSON.parse(data);
    } catch {
      continue;
    }
    if (parsed.error) throw new LlmError(String(parsed.error.message ?? parsed.error), 500);

    const choice = parsed.choices?.[0];
    const delta = choice?.delta;
    if (delta?.content) {
      const text = Array.isArray(delta.content)
        ? delta.content.map((c: any) => c?.text ?? '').join('')
        : String(delta.content);
      if (text) yield { type: 'text', text };
    }
    if (delta?.reasoning_content || delta?.reasoning) {
      yield { type: 'reasoning', text: String(delta.reasoning_content ?? delta.reasoning) };
    }
    if (Array.isArray(delta?.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const index = Number(tc.index ?? 0);
        pending[index] ??= { id: tc.id ?? `call_${index}`, name: '', args: '' };
        const slot = pending[index]!;
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name += tc.function.name;
        if (tc.function?.arguments) slot.args += tc.function.arguments;
      }
    }
    if (parsed.usage) {
      yield {
        type: 'usage',
        inputTokens: Number(parsed.usage.prompt_tokens ?? 0),
        outputTokens: Number(parsed.usage.completion_tokens ?? 0),
      };
    }
    if (choice?.finish_reason) {
      for (const call of pending) {
        if (!call || !call.name) continue;
        yield { type: 'tool-call', call: { id: call.id, name: call.name, args: parseArgs(call.args) } };
      }
      pending.length = 0;
      yield { type: 'finish', reason: String(choice.finish_reason) };
    }
  }
}

function toOpenAiMessages(messages: LlmMessage[]) {
  return repairToolHistory(messages).map((m) => {
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
    if (m.role === 'assistant') {
      const out: Record<string, unknown> = { role: 'assistant', content: m.content || null };
      // DeepSeek's thinking mode refuses a history that drops its own reasoning
      // ("The `reasoning_content` in the thinking mode must be passed back to the API").
      // An empty string is meaningful (see withEmptyReasoning): it is the only accepted
      // stand-in for reasoning the model did not emit, so it must reach the wire.
      if (m.reasoning !== undefined && m.reasoning !== null) out.reasoning_content = m.reasoning;
      if (m.toolCalls?.length) {
        out.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
        }));
      }
      return out;
    }
    if (m.images?.length) {
      const parts: unknown[] = [{ type: 'text', text: m.content }];
      for (const img of m.images) {
        parts.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } });
      }
      return { role: m.role, content: parts };
    }
    return { role: m.role, content: m.content };
  });
}

function toOpenAiTool(tool: LlmToolSchema) {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}

/* ------------------------------------------------------------------ Anthropic */

/** Room for a whole file in one reply; a model with a lower ceiling gets the fallback. */
const ANTHROPIC_MAX_TOKENS = 32000;
const ANTHROPIC_FALLBACK_MAX_TOKENS = 8192;
const CACHE = { type: 'ephemeral' } as const;

/**
 * The system prompt as cacheable blocks. A subscription token needs the preamble to stay a
 * block of its own, first.
 */
function anthropicSystem(system: string, signedIn: boolean): unknown[] | undefined {
  if (!system) return undefined;
  return [
    ...(signedIn ? [{ type: 'text', text: CLAUDE_CODE_PREAMBLE }] : []),
    { type: 'text', text: system, cache_control: CACHE },
  ];
}

/** Marks the end of the history, so the next step reads everything before it from cache. */
function withHistoryCache(
  messages: Array<{ role: 'user' | 'assistant'; content: unknown[] }>,
): Array<{ role: 'user' | 'assistant'; content: unknown[] }> {
  const last = messages[messages.length - 1];
  const block = last?.content[last.content.length - 1] as { type?: string; text?: string } | undefined;
  // The API refuses a cache marker on an empty text block.
  if (!last || !block || (block.type === 'text' && !block.text)) return messages;
  const content = [...last.content.slice(0, -1), { ...block, cache_control: CACHE }];
  return [...messages.slice(0, -1), { ...last, content }];
}

async function* streamAnthropic(req: LlmRequest): AsyncGenerator<LlmChunk> {
  const base = normalizeBaseUrl(req.preset);
  const key = resolveApiKey(req.preset);
  const rawSystem = req.messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  // An OAuth token is only honoured on a request that looks like it came from Claude Code:
  // the beta header below and this exact first line are both part of that contract.
  const signedIn = req.preset.login === 'anthropic';

  const body: Record<string, any> = {
    model: req.preset.model,
    max_tokens: req.maxTokens ?? ANTHROPIC_MAX_TOKENS,
    stream: true,
    system: anthropicSystem(rawSystem, signedIn),
    messages: withHistoryCache(toAnthropicMessages(req.messages)),
    tools: req.tools.length
      ? req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters,
          eager_input_streaming: true,
        }))
      : undefined,
    temperature: req.temperature ?? 0.2,
  };

  let res: Response;
  for (;;) {
    try {
      res = await post(`${base}/messages`, body, req.signal, {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        // A subscription token authenticates as a bearer; an API key travels in x-api-key.
        ...(key && signedIn
          ? { authorization: `Bearer ${key}`, 'anthropic-beta': 'oauth-2025-04-20' }
          : key
            ? { 'x-api-key': key }
            : {}),
      });
      break;
    } catch (err) {
      if (!dropRefused(body, err, req.maxTokens === undefined)) throw err;
    }
  }

  let currentTool: { id: string; name: string; json: string } | undefined;

  let startUsage: Record<string, number> = {};
  // A call whose arguments do not parse waits for the stop reason: cut off, it must not run.
  let unparsed: { id: string; name: string; json: string } | undefined;
  for await (const data of sseLines(res, req.signal)) {
    if (data === '[DONE]') break;
    let evt: any;
    try {
      evt = JSON.parse(data);
    } catch {
      continue;
    }
    if (evt.type === 'message_start') startUsage = evt.message?.usage ?? {};
    if (evt.type === 'error') throw new LlmError(String(evt.error?.message ?? 'anthropic error'), 500);

    if (evt.type === 'content_block_start') {
      const block = evt.content_block;
      if (block?.type === 'tool_use') currentTool = { id: block.id, name: block.name, json: '' };
      if (block?.type === 'text' && block.text) yield { type: 'text', text: block.text };
    } else if (evt.type === 'content_block_delta') {
      const d = evt.delta;
      if (d?.type === 'text_delta' && d.text) yield { type: 'text', text: d.text };
      if (d?.type === 'thinking_delta' && d.thinking) yield { type: 'reasoning', text: d.thinking };
      if (d?.type === 'input_json_delta' && currentTool) currentTool.json += d.partial_json ?? '';
    } else if (evt.type === 'content_block_stop') {
      if (currentTool) {
        if (isJson(currentTool.json)) yield toolCall(currentTool);
        else unparsed = currentTool;
        currentTool = undefined;
      }
    } else if (evt.type === 'message_delta') {
      const reason = String(evt.delta?.stop_reason ?? '');
      if (unparsed && reason !== 'max_tokens') yield toolCall(unparsed);
      unparsed = undefined;
      if (evt.usage) {
        const usage: Record<string, number> = { ...startUsage, ...evt.usage };
        yield {
          type: 'usage',
          inputTokens:
            Number(usage.input_tokens ?? 0) +
            Number(usage.cache_creation_input_tokens ?? 0) +
            Number(usage.cache_read_input_tokens ?? 0),
          outputTokens: Number(usage.output_tokens ?? 0),
        };
      }
      if (reason) yield { type: 'finish', reason };
    }
  }
  if (unparsed) yield toolCall(unparsed);
}

function isJson(raw: string): boolean {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

function toolCall(tool: { id: string; name: string; json: string }): LlmChunk {
  return { type: 'tool-call', call: { id: tool.id, name: tool.name, args: parseArgs(tool.json) } };
}

/** Removes whichever optional extra a 400 names. False when there is nothing left to remove. */
function dropRefused(body: Record<string, any>, err: unknown, ownLimit: boolean): boolean {
  if (!(err instanceof LlmError) || err.status !== 400) return false;
  if (/eager_input_streaming/.test(err.message) && body.tools?.some((t: any) => t.eager_input_streaming)) {
    body.tools = body.tools.map(({ eager_input_streaming: _, ...tool }: any) => tool);
    return true;
  }
  if (/cache_control/.test(err.message)) {
    const plain = JSON.stringify(body, (key, value) => (key === 'cache_control' ? undefined : value));
    if (plain === JSON.stringify(body)) return false;
    Object.assign(body, JSON.parse(plain));
    return true;
  }
  if (ownLimit && /max_tokens/.test(err.message) && body.max_tokens > ANTHROPIC_FALLBACK_MAX_TOKENS) {
    body.max_tokens = ANTHROPIC_FALLBACK_MAX_TOKENS;
    return true;
  }
  return false;
}

function toAnthropicMessages(messages: LlmMessage[]) {
  const out: Array<{ role: 'user' | 'assistant'; content: unknown[] }> = [];

  for (const m of repairToolHistory(messages)) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      const blocks: unknown[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const call of m.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args ?? {} });
      }
      if (blocks.length) pushMerged(out, 'assistant', blocks);
      continue;
    }
    if (m.role === 'tool') {
      pushMerged(out, 'user', [
        {
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content: m.content || '(empty)',
          is_error: m.toolFailed === true,
        },
      ]);
      continue;
    }
    // user
    const blocks: unknown[] = [{ type: 'text', text: m.content }];
    for (const img of m.images ?? []) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } });
    }
    pushMerged(out, 'user', blocks);
  }
  return out;
}

function pushMerged(
  out: Array<{ role: 'user' | 'assistant'; content: unknown[] }>,
  role: 'user' | 'assistant',
  blocks: unknown[],
): void {
  const last = out[out.length - 1];
  if (last && last.role === role) last.content.push(...blocks);
  else out.push({ role, content: blocks });
}

/* -------------------------------------------------------------------- helpers */

async function post(
  url: string,
  body: unknown,
  signal: AbortSignal | undefined,
  headers: Record<string, string>,
): Promise<Response> {
  const payload = JSON.stringify(body);
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        // Every model request says who is calling: `beecode/<version>`.
        headers: { 'user-agent': clientIdentifier(), ...headers },
        body: payload,
        signal,
      });
      if (res.ok) return res;
      const text = errorBody(await res.text().catch(() => ''));
      if (res.status === 429 || res.status >= 500) {
        lastError = new LlmError(`${res.status} from ${url}: ${text.slice(0, 400)}`, res.status);
        await sleep(400 * 2 ** attempt);
        continue;
      }
      throw new LlmError(`${res.status} from ${url}: ${text.slice(0, 800)}`, res.status);
    } catch (err) {
      if (err instanceof LlmError && err.status && err.status < 500) throw err;
      if ((err as Error).name === 'AbortError') throw err;
      lastError = err as Error;
      await sleep(400 * 2 ** attempt);
    }
  }
  throw lastError ?? new LlmError(`request to ${url} failed`);
}

/** A proxy's HTML error page says nothing beyond its title; API error bodies pass through. */
function errorBody(text: string): string {
  if (!/^\s*<(!doctype|html)/i.test(text)) return text;
  return /<title>([^<]*)<\/title>/i.exec(text)?.[1]?.trim() || 'HTML error page';
}

async function* sseLines(res: Response, signal?: AbortSignal): AsyncGenerator<string> {
  if (!res.body) throw new LlmError('response has no body to stream');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      const { done, value } = await reader.read().catch((err: Error) => {
        if (signal?.aborted || err.name === 'AbortError') throw err;
        throw new StreamDropError(err.message);
      });
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.startsWith('data:')) yield line.slice(5).trim();
        idx = buffer.indexOf('\n');
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith('data:')) yield tail.slice(5).trim();
  } finally {
    reader.releaseLock?.();
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return { __raw: raw };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Does the request carry screenshot images at all? */
function hasImages(messages: LlmMessage[]): boolean {
  return messages.some((m) => Boolean(m.images?.length));
}

/** The same history with screenshots dropped, so the model is told rather than confused. */
function withoutImages(messages: LlmMessage[]): LlmMessage[] {
  return messages.map((m) =>
    m.images?.length
      ? {
          ...m,
          images: undefined,
          content: `${m.content} (${m.images.length} screenshot image(s) omitted: the selected model does not accept images, use desktop_ui_tree instead)`,
        }
      : m,
  );
}

/** Assistant tool-call messages with no reasoning, which a thinking model rejects. */
function hasBackfillableReasoning(messages: LlmMessage[]): boolean {
  return messages.some((m) => m.role === 'assistant' && Boolean(m.toolCalls?.length) && !m.reasoning);
}

/** The same history with an empty reasoning string on tool-call messages that carry none. */
function withEmptyReasoning(messages: LlmMessage[]): LlmMessage[] {
  return messages.map((m) =>
    m.role === 'assistant' && m.toolCalls?.length && !m.reasoning ? { ...m, reasoning: '' } : m,
  );
}

/** Gateway rejection caused by not replaying a thinking model's own reasoning. */
function isReasoningRejection(err: unknown): boolean {
  if (!(err instanceof LlmError) || err.status !== 400) return false;
  return /reasoning_content|thinking mode/i.test(err.message);
}

/** Gateway rejection caused by attaching an image to a model without vision. */
function isImageRejection(err: unknown): boolean {
  if (!(err instanceof LlmError) || err.status !== 400) return false;
  return /unsupported image|image.{0,60}(?:not (?:supported|allowed|permitted))|does not support (?:images|vision)/i.test(err.message);
}
