import type {
  AgentMode,
  ApprovalRequest,
  SessionSnapshot,
  SessionStatus,
  SessionSummary,
  TranscriptEntry,
  ServiceEvent,
  ToolCallRecord,
  BeeCodeConfig,
  SlateRef,
  SessionOrigin,
  SubagentCapability,
  AuditEntry,
} from '../../shared/protocol';
import type { ToolContext, ToolDefinition, ToolResult } from '../../shared/tools';
import { streamChat, StreamDropError } from '../llm/client';

/** Dropped replies in a row the loop recovers from before it gives up. */
const MAX_DROP_RECOVERIES = 3;

/** Times a reply with a broken ```ui fence is handed back before it ships as raw source. */
export const MAX_UI_RETRIES = 2;

/** Sent to the model after its reply ran into the output token limit. */
const LIMIT_NOTE =
  '[beeCode] Your previous reply was cut off at the output token limit. Tool calls that have no result were not run. ' +
  'Continue the task in smaller pieces: one tool call per reply, and keep each file under about 150 lines, splitting larger ones.';

/** Sent to the model, not shown as a user turn, after its reply was cut off. */
const DROP_NOTE =
  '[beeCode] Your previous reply was cut off because the connection dropped. Tool calls that have no result were not run. ' +
  'Continue the task in smaller pieces: one tool call per reply, and keep each file under about 150 lines, splitting larger ones.';
import {
  fenceTitle,
  openPromotableFence,
  promotableFences,
  uiFenceErrors,
  type UiFenceError,
} from '../../shared/slateFence';
import { buildSystemPrompt } from '../llm/prompts';
import { pythonSummary } from '../python';
import type { LlmChunk, LlmImage, LlmMessage, LlmToolSchema } from '../llm/types';
import type { PromptImage } from '../../shared/promptImages';
import type { Logger } from '../logger';
import type { ToolRegistry } from '../tools/registry';

/**
 * The slate a tool result points at, read from `meta.slate`. Returns undefined for every
 * other tool, so a malformed payload loses the card instead of breaking the tool result.
 */
function slateRefFrom(meta: Record<string, unknown> | undefined): SlateRef | undefined {
  const raw = meta?.slate;
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  const kind = value.kind;
  if (typeof value.id !== 'string' || typeof value.title !== 'string') return undefined;
  if (kind !== 'markdown' && kind !== 'html' && kind !== 'csv') return undefined;
  return {
    id: value.id,
    title: value.title,
    kind,
    version: typeof value.version === 'number' ? value.version : 1,
    versions: typeof value.versions === 'number' ? value.versions : 1,
  };
}

/** A prompt that arrived while a turn was running and has not been folded into it yet. */
export interface SteeringMessage {
  text: string;
  attachments: string[];
  /** Images sent with the prompt; they follow the text into the conversation. */
  images?: PromptImage[];
}

export interface SessionState {
  id: string;
  title: string;
  cwd: string;
  /**
   * Workspace root the session was opened in. Kept beside `cwd` because the user may move a
   * session's working directory; which workspace it belongs to does not change.
   */
  workspace?: string;
  /**
   * What started the session. Absent reads as the user's own chat; housekeeping sets its own
   * runs to `housekeeping` so the rail can group them under "Background".
   */
  origin?: SessionOrigin;
  /** Last time the user opened this transcript; see `SessionSummary.openedAt`. */
  openedAt?: string;
  /**
   * Prompts the user submitted while this turn was running. The loop folds them into the next
   * step instead of waiting for the turn to end; anything still here when the turn finishes is
   * re-queued as the next turn, so such a message is never dropped.
   */
  steering: SteeringMessage[];
  mode: AgentMode;
  model: string;
  /**
   * Model the user picked from the provider's own list, overriding the preset's configured
   * one. Undefined or empty means the preset decides.
   */
  modelName?: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  entries: TranscriptEntry[];
  messages: LlmMessage[];
  usage: { inputTokens: number; outputTokens: number };
  parentSessionId?: string;
  depth: number;
  /**
   * Tool groups the parent granted this nested session (see SUBAGENT_CAPABILITIES). Empty on
   * a top-level session, where the full registry applies instead.
   */
  capabilities?: SubagentCapability[];
  /** Session this one was forked from; unlike a subagent child, a fork is a session of its own. */
  forkOf?: string;
  /** Tool names auto-approved for the rest of this session ("allow for session"). */
  autoApprovedTools: Set<string>;
  /**
   * Shell prefixes this run may use without a card, written by hand into the schedule entry
   * (`grants` in scheduler.json). Treated like an `autoRun` entry, for this run only.
   */
  shellGrants?: string[];
  pendingApproval?: ApprovalRequest;
  abort?: AbortController;
  busy: boolean;
  /** True when this session was rehydrated from disk rather than created this run. */
  restored?: boolean;
}

export interface AgentLoopDeps {
  tools: (session: SessionState) => ToolRegistry;
  config: () => BeeCodeConfig;
  emit: (event: ServiceEvent) => void;
  /**
   * Lift the long fenced html / svg blocks out of an assistant message and return the
   * refs to card plus the text to show instead. The store write stays in the service,
   * so this loop keeps its single job: driving the model.
   */
  promoteSlates: (session: SessionState, text: string) => Promise<{ refs: SlateRef[]; text: string }>;
  log: Logger;
  /** Audit trail: an unattended run's refusal (headless), and every card hands-off mode stops at. */
  recordAudit?: (entry: Omit<AuditEntry, 'id' | 'at'>) => void;
  /**
   * Whether a human can answer an approval card on this run. The desktop app always can; the
   * headless HTTP service has no window, so an unattended run there is refused instead of being
   * left waiting at a card nobody will see.
   */
  canAskUser: () => boolean;
  /** Whatever store is active — legacy JSON or NoteStore — rendered as prompt text. */
    memory: { describe(cwd: string, active?: string[]): Promise<string> };
  /** Permission policy rendered for the system prompt. */
  describePolicy: () => string;
  listAgents: () => import('../../shared/protocol').AgentInfo[];
  /** Skill catalogue for the current working directory, rendered for the prompt. */
  listSkills: (cwd: string) => Promise<string>;
  /**
   * Prepare the working directory the prompt is about to name: today, the `.beecode/tmp/`
   * scratch folder the SCRATCH FILES block points the model at. Awaited so the folder is
   * there before the first tool call, and best-effort so a read-only workspace still runs.
   */
  prepareWorkspace: (cwd: string) => Promise<void>;
  /** MCP server catalogue, rendered for the prompt. */
  describeMcp: () => string;
  /** Read-only knowledge folders rendered for the prompt ('' when none is attached). */
  describeKnowledge: () => Promise<string>;
  requestApproval: (session: SessionState, request: Omit<ApprovalRequest, 'id' | 'sessionId' | 'requestedAt'>) => Promise<'allow' | 'allow-session' | 'deny'>;
  /**
   * Whether a file tool may read this path — the same gate the tools answer to, asked
   * before the turn starts so an unreadable attachment can be named as one.
   */
  canReadFile: (path: string, session: SessionState) => boolean;
}

const MAX_TOOL_RESULT_CHARS = 24_000;

/** How many independent read-only calls of one turn may run at the same time. */
const PARALLEL_READ_LIMIT = 6;

/**
 * Tools that never share a batch with a sibling: they end the turn (`ask_user` waits for the
 * user) or delegate work that owns its own concurrency.
 */
const SEQUENTIAL_TOOLS: ReadonlySet<string> = new Set(['ask_user', 'subagent_delegate']);

/**
 * Read-only tool families that still share mutable state — one desktop, one browser page — so
 * their order inside the turn carries meaning even though each call is `mutating: false`.
 */
const SEQUENTIAL_FAMILIES: readonly string[] = ['browser_', 'desktop_'];

/** Just the lookup the batching rule needs — a ToolRegistry satisfies it. */
export interface ToolLookup {
  get(name: string): ToolDefinition | undefined;
}

/**
 * Whether one tool call may run beside its siblings from the same assistant turn.
 *
 * Read-only *and* unable to prompt: an approval prompt is single-slot session state
 * (`session.pendingApproval`), so a call that might raise one has to keep a batch to itself —
 * and a tool carrying a `preview` is exactly where "does this need the user?" is decided.
 * Stateful read-only families (one desktop, one browser page) also stay sequential: run
 * concurrently, their order inside the turn would mean nothing.
 */
export function isParallelSafeCall(lookup: ToolLookup, call: ToolCallRecord): boolean {
  const tool = lookup.get(call.name);
  if (!tool || tool.mutating || tool.neverAutoApprove || tool.preview) return false;
  if (SEQUENTIAL_TOOLS.has(call.name)) return false;
  return !SEQUENTIAL_FAMILIES.some((prefix) => call.name.startsWith(prefix));
}

/**
 * Split one assistant turn's calls into ordered batches. Consecutive parallel-safe calls
 * collapse into a single batch — they run together — and every other call gets a batch of
 * its own, so the turn's order is preserved around anything that writes, prompts or drives
 * the desktop.
 */
export function planToolBatches(lookup: ToolLookup, calls: ToolCallRecord[]): ToolCallRecord[][] {
  const batches: ToolCallRecord[][] = [];
  let open: ToolCallRecord[] | undefined;
  for (const call of calls) {
    if (isParallelSafeCall(lookup, call)) {
      if (!open) {
        open = [];
        batches.push(open);
      }
      open.push(call);
      continue;
    }
    open = undefined;
    batches.push([call]);
  }
  return batches;
}

/** Ceiling for the "raise the step limit" button, so a runaway loop cannot be uncapped. */
export const MAX_STEP_LIMIT = 400;

/**
 * The limit the transcript's bump button offers: double the current limit so a long
 * task can finish in one go, capped at {@link MAX_STEP_LIMIT}. Returns the current
 * limit unchanged when there is nothing left to give, which also hides the button.
 */
export function nextStepLimit(current: number): number {
  const safe = Number.isFinite(current) ? Math.max(1, Math.floor(current)) : 1;
  return Math.min(safe * 2, Math.max(safe, MAX_STEP_LIMIT));
}

/**
 * The note the loop leaves when it runs out of steps, with the bump button attached when
 * there is room left to raise the limit.
 */
export function stepLimitNote(maxSteps: number): Omit<TranscriptEntry, 'id' | 'at'> {
  const limit = nextStepLimit(maxSteps);
  const canRaise = limit > maxSteps;
  return {
    role: 'system',
    text: canRaise
      ? `Stopped after ${maxSteps} steps without finishing. Continue the task or raise the step limit.`
      : `Stopped after ${maxSteps} steps without finishing. Continue the task or raise agent.maxSteps in settings.`,
    actions: canRaise ? [{ kind: 'raise-max-steps', current: maxSteps, next: limit }] : undefined,
  };
}

/** The transcript note under a reply whose ```ui fence did not compile. */
export function uiFenceRetryNote(errors: UiFenceError[], attempt: number, max: number): string {
  const detail = errors.map((entry) => `widget ${entry.index}: ${entry.error}`).join('; ');
  return `_A \`\`\`ui fence did not render (${detail}). Asking for a correction (${attempt}/${max})._`;
}

/**
 * What the model is told after a ```ui fence of its reply failed to compile.
 *
 * The error is the compiler's own message, so the fix is mechanical: the same reply, with the
 * named widget repaired. The transcript keeps the broken reply, so the retry is a new message
 * rather than an edit.
 */
export function uiFenceRetryPrompt(errors: UiFenceError[]): string {
  return [
    '[beeCode] Your previous reply was not shown as written: a ```ui fence in it did not compile,',
    'so it would have been painted as its own source. Compile errors:',
    ...errors.map((entry) => `- widget ${entry.index}: ${entry.error}`),
    'Emit the reply again with the widget fixed: one `root = …` assignment as the entry, only the',
    'documented components with their documented arguments, and quoted string literals.',
  ].join('\n');
}

/**
 * The prompt as the model sees it. Attachments are listed with their absolute path so a
 * file tool can read them; the transcript entry keeps the plain text plus the chip list,
 * so the UI never shows the instruction twice.
 *
 * An attachment the file policy will refuse is called out as such, together with the way
 * through: copy it into the workspace and read the copy. Without that the model asks for
 * the file, takes the refusal as a tool error and only then works out what to do — three
 * steps and a red card in the transcript for what the composer usually prevents already.
 */
export function promptWithAttachments(
  text: string,
  attachments: string[],
  unreadable: string[] = [],
): string {
  if (!attachments.length) return text;
  const blocked = new Set(unreadable);
  const list = attachments
    .map((path) =>
      blocked.has(path)
        ? `- ${path} (outside the workspace: the file policy refuses a direct read — copy it into the workspace first, then read the copy)`
        : `- ${path}`,
    )
    .join(`\n`);
  return `${text}\n\nAttached files (absolute paths — read them with the file tools before you answer):\n${list}`;
}

/**
 * The agentic loop: stream a completion, execute the requested tools under the
 * permission gate, feed results back, repeat until the model stops asking for tools.
 *
 * All side effects funnel through `executeTool`, which is also where every approval
 * decision is made — the model cannot bypass it because it never executes anything
 * itself.
 */
export class AgentLoop {
  constructor(private readonly deps: AgentLoopDeps) {}

  async run(
    session: SessionState,
    userText: string,
    attachments: string[] = [],
    images: PromptImage[] = [],
  ): Promise<void> {
    const config = this.deps.config();
    const maxSteps = Math.max(1, config.agent.maxSteps);
    session.abort = new AbortController();
    session.busy = true;

    const attached = attachments.map((path) => path.trim()).filter((path) => path.length > 0);
    const userEntry = this.appendEntry(session, {
      role: 'user',
      text: userText,
      attachments: attached.length ? attached : undefined,
    });
    // The transcript is the only place a sent prompt becomes visible, so the user entry
    // has to be broadcast like every other one. Without this, pressing Enter, clicking a
    // question option or starting from a quickstart example looks like it went nowhere.
    this.deps.emit({ type: 'session.entry', payload: { sessionId: session.id, entry: { ...userEntry } } });
    session.messages.push({
      role: 'user',
      content: promptWithAttachments(userText, attached, this.unreadableAttachments(session, attached)),
      ...(images.length ? { images } : {}),
    });
    this.setStatus(session, 'thinking');
    // §4.4: Block C is a *pull* — a note attaches only after this turn touches a file its
    // refs name, so the set has to live across the steps of one turn.
    const touched = new Set<string>();
    let drops = 0;
    let uiRetries = 0;
    let dropped = false;
    let cutNote = DROP_NOTE;

    try {
      for (let step = 0; step < maxSteps; step += 1) {
        // A prompt sent while this turn runs steers it: it enters the conversation as a user
        // message before the next completion, so the agent can change course mid-turn.
        if (dropped) session.messages.push({ role: 'user', content: cutNote });
        dropped = false;
        this.drainSteering(session);
        const preset = config.models.find((m) => m.id === session.model) ?? config.models[0];
        if (!preset) throw new Error('no model is configured — run setup to sign in or add a provider and key');
        // The picker lists models per provider, so the session carries the chosen name next
        // to the preset: the preset still supplies provider, endpoint and key.
        const picked = session.modelName?.trim();
        const active = picked ? { ...preset, model: picked } : preset;

        const tools = this.deps.tools(session);
        const schemas: LlmToolSchema[] = tools.schemas();
        // The prompt tells the model where scratch output goes, so the folder is created first.
        await this.deps.prepareWorkspace(session.cwd);
        const system = buildSystemPrompt({
          mode: session.mode,
          verbosity: config.agent.verbosity,
          cwd: session.cwd,
          platform: process.platform,
          python: pythonSummary(),
          allowedApps: this.deps.describePolicy(),
          agentName: 'beeCode',
          subagents: this.deps.listAgents(),
            memory: await this.deps.memory.describe(session.cwd, [...touched]),
          skills: await this.deps.listSkills(session.cwd),
          mcp: this.deps.describeMcp(),
          knowledge: await this.deps.describeKnowledge(),
          isSubagent: session.depth > 0,
          capabilities: session.capabilities ?? [],
        });

        const messages: LlmMessage[] = [{ role: 'system', content: system }, ...session.messages];
        const assistantEntry = this.appendEntry(session, { role: 'assistant', text: '' });
        const textParts: string[] = [];
        const reasoningParts: string[] = [];
        const calls: ToolCallRecord[] = [];

        let hitLimit = false;
        try {
          for await (const chunk of streamChat({
            preset: active,
            messages,
            tools: schemas,
            signal: session.abort.signal,
          })) {
            if (chunk.type === 'finish' && chunk.reason === 'max_tokens') hitLimit = true;
            this.handleChunk(session, chunk, assistantEntry, textParts, reasoningParts, calls);
          }
          if (!hitLimit) drops = 0;
          else if (drops >= MAX_DROP_RECOVERIES) {
            throw new Error(
              `the model hit its output token limit ${drops + 1} times in a row. Ask for smaller files.`,
            );
          } else {
            drops += 1;
            dropped = true;
            cutNote = LIMIT_NOTE;
          }
        } catch (err) {
          if (!(err instanceof StreamDropError) || session.abort.signal.aborted) throw err;
          if (drops >= MAX_DROP_RECOVERIES) {
            throw new Error(
              `the model connection dropped ${drops + 1} times in a row (${err.message}). ` +
                'The endpoint or a proxy in front of it is probably timing out long replies: ask for smaller files, or check its stream timeout.',
            );
          }
          drops += 1;
          dropped = true;
          cutNote = DROP_NOTE;
        }

        if (dropped && calls.length === 0) {
          const partial = textParts.join('').trim();
          if (partial) {
            session.messages.push({
              role: 'assistant',
              content: partial,
              ...(reasoningParts.length ? { reasoning: reasoningParts.join('') } : {}),
            });
          }
          const cause = cutNote === LIMIT_NOTE ? 'Reply hit the output limit' : 'Connection dropped mid-reply';
          const notice = `_${cause}. Retrying in smaller pieces (${drops}/${MAX_DROP_RECOVERIES})._`;
          assistantEntry.text = partial ? `${partial}\n\n${notice}` : notice;
          await this.promoteEntry(session, assistantEntry);
          this.deps.emit({ type: 'session.entry', payload: { sessionId: session.id, entry: { ...assistantEntry } } });
          continue;
        }

        if (calls.length === 0) {
          const reply = textParts.join('').trim() || '(no response)';
          // A fence that does not compile is painted as source and the model never learns it
          // happened, so the error goes back to it instead: one more completion is cheaper
          // than a reply that shipped its own markup. Budgeted, and skipped once cancelled.
          const uiErrors =
            uiRetries < MAX_UI_RETRIES && session.abort?.signal.aborted !== true
              ? uiFenceErrors(reply)
              : [];
          assistantEntry.text = reply;
          session.messages.push({
            role: 'assistant',
            content: reply,
            ...(assistantEntry.reasoning ? { reasoning: assistantEntry.reasoning } : {}),
          });
          if (uiErrors.length > 0) {
            uiRetries += 1;
            assistantEntry.text = `${reply}\n\n${uiFenceRetryNote(uiErrors, uiRetries, MAX_UI_RETRIES)}`;
            await this.promoteEntry(session, assistantEntry);
            this.deps.emit({ type: 'session.entry', payload: { sessionId: session.id, entry: { ...assistantEntry } } });
            session.messages.push({ role: 'user', content: uiFenceRetryPrompt(uiErrors) });
            // Repairing a widget is not a step of work: the retry is budgeted by MAX_UI_RETRIES
            // instead, so a one-step session still gets its correction.
            step -= 1;
            continue;
          }
          await this.promoteEntry(session, assistantEntry);
          this.deps.emit({ type: 'session.entry', payload: { sessionId: session.id, entry: { ...assistantEntry } } });
          this.setStatus(session, 'idle');
          return;
        }

        assistantEntry.text = textParts.join('').trim();
        if (reasoningParts.length) assistantEntry.reasoning = reasoningParts.join('');
        assistantEntry.toolCalls = calls;
        session.messages.push({
          role: 'assistant',
          content: assistantEntry.text,
          toolCalls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args })),
          // Reasoning models (DeepSeek thinking mode) require their own reasoning to come
          // back on the next request; dropping it is a hard 400.
          ...(assistantEntry.reasoning ? { reasoning: assistantEntry.reasoning } : {}),
        });
        await this.promoteEntry(session, assistantEntry);
        this.deps.emit({ type: 'session.entry', payload: { sessionId: session.id, entry: { ...assistantEntry } } });

        let stopTurn = false;
        const executed = new Set<string>();
        const images: LlmImage[] = [];
        for (const batch of planToolBatches(tools, calls)) {
          if (session.abort.signal.aborted) break;
          for (const call of batch) {
            executed.add(call.id);
            // §4.4: the files this turn touches are what Block C matches note refs against.
            if (typeof call.args.path === 'string') touched.add(call.args.path);
          }
          // A batch longer than one holds read-only calls only (see planToolBatches): they
          // run together, and their results are then recorded in call order — a provider
          // rejects a history whose tool messages are missing or out of order.
          if (batch.length > 1) {
            const group = await this.runReadOnlyBatch(session, batch, tools);
            if (group.images.length) images.push(...group.images);
            for (let i = 0; i < batch.length; i += 1) {
              if (this.finishTool(session, batch[i], group.results[i]).stopTurn) stopTurn = true;
            }
            continue;
          }
          const call = batch[0];
          try {
            const outcome = await this.executeTool(session, call, tools);
            if (outcome.images?.length) images.push(...outcome.images);
            if (outcome.stopTurn) stopTurn = true;
          } catch (err) {
            // A throwing tool must still answer its tool_call — see the filler loop below.
            const message = err instanceof Error ? err.message : String(err);
            const outcome = this.finishTool(session, call, {
              content: JSON.stringify({ error: `tool failed: ${message}` }),
              failed: true,
            });
            if (outcome.stopTurn) stopTurn = true;
          }
        }
        // One tool message per tool_call, always: strict OpenAI-compatible providers
        // (DeepSeek behind litellm, Azure) reject the whole history with a 400 when a call
        // is left unanswered, and the error only appears on the *following* request.
        for (const call of calls) {
          if (executed.has(call.id)) continue;
          this.finishTool(session, call, {
            content: JSON.stringify({ error: 'not executed: the turn was cancelled before this call ran' }),
            failed: true,
          });
        }
        // Images come last so they cannot split the call/result block.
        if (images.length) {
          session.messages.push({ role: 'user', content: '(screenshot captured by desktop_screenshot)', images });
        }
        if (stopTurn) {
          this.setStatus(session, 'idle');
          return;
        }
        this.setStatus(session, 'thinking');
      }

      // Offer the bump where the user finds out they need it: the renderer turns the
      // action into a button, so nobody has to hunt for the setting behind the message.
      const note = this.appendEntry(session, stepLimitNote(maxSteps));
      this.deps.emit({ type: 'session.entry', payload: { sessionId: session.id, entry: note } });
      this.setStatus(session, 'idle');
    } catch (err) {
      const aborted = (err as Error).name === 'AbortError' || session.abort?.signal.aborted;
      const message = aborted ? 'Aborted by user' : err instanceof Error ? err.message : String(err);
      this.deps.log.error('agent loop failed', { sessionId: session.id, message });
      if (!aborted) {
        const entry = this.appendEntry(session, { role: 'system', text: `Error: ${message}` });
        this.deps.emit({ type: 'session.entry', payload: { sessionId: session.id, entry } });
      }
      this.setStatus(session, aborted ? 'aborted' : 'error');
      if (!aborted) this.deps.emit({ type: 'error', payload: { sessionId: session.id, message } });
    } finally {
      session.busy = false;
      session.abort = undefined;
      if (session.status === 'aborted') this.setStatus(session, 'idle');
      void userEntry;
    }
  }

  private handleChunk(
    session: SessionState,
    chunk: LlmChunk,
    entry: TranscriptEntry,
    textParts: string[],
    reasoningParts: string[],
    calls: ToolCallRecord[],
  ): void {
    switch (chunk.type) {
      case 'text':
        textParts.push(chunk.text);
        entry.text = textParts.join('');
this.emitFenceDelta(session, entry);
        this.deps.emit({
          type: 'assistant.delta',
          payload: { sessionId: session.id, entryId: entry.id, text: chunk.text },
        });
        break;
      case 'reasoning':
        reasoningParts.push(chunk.text);
        break;
      case 'tool-call':
        calls.push(chunk.call);
        this.deps.emit({ type: 'tool.call', payload: { sessionId: session.id, call: chunk.call } });
        break;
      case 'usage':
        session.usage.inputTokens += chunk.inputTokens;
        session.usage.outputTokens += chunk.outputTokens;
        break;
    }
  }

  /**
   * While a block that will become a slate is still streaming, report how it looks so
   * far: the gallery follows it in place instead of remounting on every chunk.
   */
  private emitFenceDelta(session: SessionState, entry: TranscriptEntry): void {
    const open = openPromotableFence(entry.text);
    if (!open) return;
    this.deps.emit({
      type: 'slate.delta',
      payload: {
        sessionId: session.id,
        entryId: entry.id,
        title: fenceTitle(open),
        kind: 'html',
        text: open.content,
        lines: open.lines,
        done: false,
      },
    });
  }

  /**
   * Promote this message's long fenced blocks into slates. The block leaves the display
   * text and a card takes its place; the model history keeps the full text it wrote, so
   * a follow-up turn can still refer to what it authored.
   */
  private async promoteEntry(session: SessionState, entry: TranscriptEntry): Promise<void> {
    const blocks = promotableFences(entry.text);
    if (blocks.length === 0) return;
    const last = blocks[blocks.length - 1];
    this.deps.emit({
      type: 'slate.delta',
      payload: {
        sessionId: session.id,
        entryId: entry.id,
        title: fenceTitle(last),
        kind: 'html',
        text: last.content,
        lines: last.lines,
        done: true,
      },
    });
    try {
      const promoted = await this.deps.promoteSlates(session, entry.text);
      if (promoted.refs.length === 0) return;
      entry.slates = promoted.refs;
      entry.text = promoted.text;
      for (const slate of promoted.refs) {
        this.deps.emit({ type: 'slate.update', payload: { sessionId: session.id, slate, entryId: entry.id } });
      }
    } catch (err) {
      this.deps.log.info('slate auto-promote failed', {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** The execution context handed to a tool — shared by the sequential and batched paths. */
  private toolContext(session: SessionState): ToolContext {
    return {
      sessionId: session.id,
      cwd: session.cwd,
      mode: session.mode,
      // An empty cwd stays empty: the registry refuses workspace-less file/shell calls
      // instead of letting them resolve against the process directory.
      workspaceRoots: session.cwd ? [session.cwd] : [],
      signal: session.abort?.signal ?? new AbortController().signal,
      parentSessionId: session.parentSessionId,
      depth: session.depth,
      shellGrants: session.shellGrants,
    };
  }

  /**
   * Run a batch of independent read-only calls at the same time and return their results in
   * call order. Bookkeeping is left to the caller, so the transcript entries, the
   * `role: 'tool'` messages and the emitted `tool.result` events all land in the order the
   * model asked for them.
   */
  private async runReadOnlyBatch(
    session: SessionState,
    calls: ToolCallRecord[],
    tools: ToolRegistry,
  ): Promise<{ results: ToolResult[]; images: LlmImage[] }> {
    this.setStatus(session, 'running-tool');
    const ctx = this.toolContext(session);
    const results: ToolResult[] = [];
    const images: LlmImage[] = [];
    // Bounded slices: a model that emits twenty reads in one block must not open twenty
    // file handles at once.
    for (let i = 0; i < calls.length; i += PARALLEL_READ_LIMIT) {
      const slice = calls.slice(i, i + PARALLEL_READ_LIMIT);
      const settled = await Promise.all(
        slice.map(async (call): Promise<ToolResult> => {
          try {
            return await tools.execute(call.name, call.args, ctx);
          } catch (err) {
            // A throwing sibling must not take the batch down with it: every call still
            // needs an answer, or the next request 400s on the unanswered tool_call.
            const message = err instanceof Error ? err.message : String(err);
            return { content: JSON.stringify({ error: `tool failed: ${message}` }), failed: true };
          }
        }),
      );
      for (const result of settled) {
        results.push(result);
        const payload = result.meta?.images as LlmImage[] | undefined;
        if (payload?.length) images.push(...payload);
      }
    }
    return { results, images };
  }

  /** Permission gate + execution + transcript bookkeeping for one tool call. */
  private async executeTool(
    session: SessionState,
    call: ToolCallRecord,
    tools: ToolRegistry,
  ): Promise<{ stopTurn: boolean; images?: LlmImage[] }> {
    const tool = tools.get(call.name);
    if (!tool) {
      return this.finishTool(session, call, {
        content: JSON.stringify({ error: `unknown tool "${call.name}"`, available: tools.names() }),
        failed: true,
      });
    }

    // Plan mode never mutates: refuse before any approval prompt so the model adapts.
    if (session.mode === 'plan' && tool.mutating) {
      return this.finishTool(session, call, {
        content: JSON.stringify({
          error: `plan mode is read-only — "${call.name}" was not executed. Present the plan instead.`,
        }),
        failed: true,
      });
    }

    const ctx = this.toolContext(session);

    const preview = tool.preview
      ? await tool.preview(call.args, ctx)
      : {
          requiresApproval: tool.mutating,
          summary: `${call.name} ${JSON.stringify(call.args).slice(0, 160)}`,
          reason: 'mutating tool',
        };

    const config = this.deps.config();
    // A tool flagged `neverAutoApprove` (an external MCP desktop driver) is asked about every
    // time: neither `agent.autoApproveTools` nor a remembered "allow for session" may skip the
    // prompt.
    const pinned = tool.neverAutoApprove === true;
    const autoApproved =
      !pinned &&
      (session.autoApprovedTools.has(call.name) ||
        config.agent.autoApproveTools.includes(call.name));

    // Unattended is not the same as approved — and unattended is not the same as answered. When
    // nobody can answer a card, which is the headless service, a call the policy puts behind one
    // is refused here instead of being waved through: the model gets a reason it can plan around,
    // the transcript keeps what it wanted, and the audit trail records the refusal next to what
    // actually ran. Where a human can answer — the desktop app — the card goes up and the run
    // waits for it, because a refusal there is the one answer nobody gave. A tool listed in
    // `agent.autoApproveTools` still runs either way: that is the user's own standing decision,
    // not the mode widening the policy.
    if (
      preview.requiresApproval &&
      !autoApproved &&
      session.mode === 'autonomous' &&
      !this.deps.canAskUser()
    ) {
      this.deps.recordAudit?.({
        sessionId: session.id,
        tool: call.name,
        action: 'autonomous-refusal',
        target: preview.summary,
        outcome: 'denied',
        detail: `refused in autonomous mode: ${preview.reason}`,
      });
      return this.finishTool(session, call, {
        content: JSON.stringify({
          // No "find another way": an approval gate exists to be the one way. What is useful is
          // the path, the rule that held it, and the fact that the user can allow it themselves.
          error:
            `${call.name} needs a human's approval and this run is unattended (autonomous mode), ` +
            `so it was not executed. ${preview.reason}. Propose the action to the user — they can ` +
            'approve it or widen what is allowed themselves; do not look for a way around the gate.',
          needsApproval: true,
        }),
        failed: true,
      });
    }

    if (preview.requiresApproval && !autoApproved) {
      this.setStatus(session, 'awaiting-approval');
      const decision = await this.deps.requestApproval(session, {
        toolName: call.name,
        toolArgs: call.args,
        summary: preview.summary,
        reason: preview.reason,
        options: pinned ? ['allow', 'deny'] : ['allow', 'allow-session', 'deny'],
      });
      session.pendingApproval = undefined;
      // In hands-off mode the card is the escalation: the trail records that an unattended run
      // stopped to ask and what came back, so a run that was let through stays distinguishable
      // from one that never asked.
      if (session.mode === 'autonomous') {
        this.deps.recordAudit?.({
          sessionId: session.id,
          tool: call.name,
          action: 'approval',
          target: preview.summary,
          outcome: decision === 'deny' ? 'denied' : 'allowed',
          detail: `asked in autonomous (hands-off) mode: ${preview.reason}`,
        });
      }
      if (decision === 'deny') {
        this.setStatus(session, 'running-tool');
        return this.finishTool(session, call, {
          content: JSON.stringify({ error: 'the user denied this action', denied: true }),
          failed: true,
        });
      }
      if (decision === 'allow-session' && !pinned) session.autoApprovedTools.add(call.name);
    }

    this.setStatus(session, 'running-tool');
    const result = await tools.execute(call.name, call.args, ctx);

    // A screenshot payload travels as an image message (vision models), not as text.
    // It is deliberately NOT pushed here: the caller appends images only after every tool
    // reply of the turn, because a user message inside a tool_calls block is rejected by
    // strict OpenAI-compatible servers (DeepSeek/litellm) with a 400 on the next request.
    const images = (result.meta?.images as LlmImage[] | undefined) ?? [];

    const stopTurn = result.meta?.awaitingUser === true;
    const finished = this.finishTool(session, call, result);
    return { stopTurn: stopTurn || finished.stopTurn, images };
  }

  private finishTool(
    session: SessionState,
    call: ToolCallRecord,
    result: { content: string; failed?: boolean; meta?: Record<string, unknown> },
  ): { stopTurn: boolean } {
    const text = result.content.length > MAX_TOOL_RESULT_CHARS
      ? `${result.content.slice(0, MAX_TOOL_RESULT_CHARS)}…[truncated]`
      : result.content;
    const entry = this.appendEntry(session, {
      role: 'tool',
      text,
      toolCallId: call.id,
      toolName: call.name,
      toolArgs: call.args,
      toolResult: text,
      failed: result.failed === true,
      ...(slateRefFrom(result.meta) ? { slate: slateRefFrom(result.meta) } : {}),
    });
    session.messages.push({
      role: 'tool',
      content: text,
      toolCallId: call.id,
      toolName: call.name,
      toolFailed: result.failed === true,
    });
    this.deps.emit({
      type: 'tool.result',
      payload: {
        sessionId: session.id,
        callId: call.id,
        name: call.name,
        result: text,
        failed: result.failed === true,
        args: call.args,
        meta: result.meta,
      },
    });
    // A slate tool result carries its identity in `meta.slate`: the transcript renders a
    // one-line card from it and the gallery refreshes on the event, so the document body
    // never has to travel through the chat.
    const slate = slateRefFrom(result.meta);
    if (slate) this.deps.emit({ type: 'slate.update', payload: { sessionId: session.id, slate } });
    void entry;
    return { stopTurn: false };
  }

  /**
   * Attachments a file tool will be refused: everything outside the workspace, the session
   * folder and the knowledge shelves. The prompt names them so the model copies them in
   * instead of taking the refusal as its first instruction.
   */
  private unreadableAttachments(session: SessionState, attachments: string[]): string[] {
    return attachments.filter((path) => !this.deps.canReadFile(path, session));
  }

  /**
   * Fold prompts the user sent mid-turn into the conversation before the next completion. Each
   * one is broadcast as a tagged user entry, so the transcript shows it arrived during the turn.
   */
  private drainSteering(session: SessionState): void {
    const pending = session.steering.splice(0);
    for (const message of pending) {
      const attached = message.attachments.map((path) => path.trim()).filter((path) => path.length > 0);
      const entry = this.appendEntry(session, {
        role: 'user',
        text: message.text,
        attachments: attached.length ? attached : undefined,
        steering: true,
      });
      this.deps.emit({ type: 'session.entry', payload: { sessionId: session.id, entry: { ...entry } } });
      session.messages.push({
        role: 'user',
        content: promptWithAttachments(
          message.text,
          attached,
          this.unreadableAttachments(session, attached),
        ),
        ...(message.images?.length ? { images: message.images } : {}),
      });
    }
  }

  private appendEntry(session: SessionState, entry: Omit<TranscriptEntry, 'id' | 'at'>): TranscriptEntry {
    const full: TranscriptEntry = {
      id: `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      at: new Date().toISOString(),
      ...entry,
    };
    session.entries.push(full);
    session.updatedAt = full.at;
    return full;
  }

  private setStatus(session: SessionState, status: SessionStatus): void {
    session.status = status;
    session.updatedAt = new Date().toISOString();
    this.deps.emit({ type: 'session.status', payload: { sessionId: session.id, status } });
  }
}

export function summarizeSession(session: SessionState): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    ...(session.origin ? { origin: session.origin } : {}),
    cwd: session.cwd,
    workspace: session.workspace ?? session.cwd,
    mode: session.mode,
    model: session.model,
    ...(session.modelName ? { modelName: session.modelName } : {}),
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.openedAt ? { openedAt: session.openedAt } : {}),
    messageCount: session.entries.filter((e) => e.role === 'user' || e.role === 'assistant').length,
    parentSessionId: session.parentSessionId,
    forkOf: session.forkOf,
  };
}

export function snapshotSession(session: SessionState): SessionSnapshot {
  return {
    ...summarizeSession(session),
    entries: session.entries.map((e) => ({ ...e })),
    pendingApproval: session.pendingApproval ? { ...session.pendingApproval } : undefined,
    usage: { ...session.usage },
    restored: session.restored === true ? true : undefined,
  };
}
