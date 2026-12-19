# Parallel work: four steps toward faster turns

A turn of the agent loop used to be strictly sequential: every tool call of an assistant
message waited for the one before it, and the only way to get two things done at once was
to delegate. The capability to fan out existed (`subagent_delegate` with several `tasks[]`),
but there was no rule for *when* to fan out and — more importantly — nothing worth fanning
out into, because both the internal subagent and the external CLI agents were read-only or
shared the same working directory.

This note covers the four steps that close that gap. Steps 1–3 are implemented; step 4 is a
design, deliberately left for later.

| Step | What | Status |
| --- | --- | --- |
| 1 | Parallel read-only tool calls in `AgentLoop` | implemented |
| 2 | A fan-out decision rule in the system prompt | implemented |
| 3 | `group` / `dependsOn` on to-do items | implemented |
| 4 | Worktree isolation for writing subagents | design only |

## 1. Parallel read-only tool calls

**Problem.** When the model emits four independent `fs_read` / `fs_search` calls in one
assistant message — which the repository-orientation conventions actively encourage — the
loop executed them one after another, paying full latency for each. Orientation is routinely
five to fifteen read-only calls per turn.

**Where.** `src/service/session/AgentLoop.ts`.

**The rule.** `isParallelSafeCall(lookup, call)` decides whether one call may run beside its
siblings. It is deliberately narrow — all five conditions must hold:

- the tool exists and is `mutating: false`;
- it exposes **no `preview`**: a preview is where "does this need the user?" is decided, and
  an approval prompt is single-slot session state (`session.pendingApproval`), so a call that
  might raise one must keep its batch to itself;
- it is not `neverAutoApprove` (an external MCP desktop driver is asked about every time);
- it is not in `SEQUENTIAL_TOOLS` (`ask_user` ends the turn, `subagent_delegate` owns its own
  concurrency);
- it is not in `SEQUENTIAL_FAMILIES` (`browser_`, `desktop_`): those are read-only in the
  policy sense but share one browser page or one desktop, so running them concurrently would
  make their order inside the turn meaningless.

**Batching.** `planToolBatches(lookup, calls)` walks the turn in order and collapses
*consecutive* parallel-safe calls into one batch; every other call gets a batch of its own.
The turn's order therefore survives around anything that writes, prompts or drives the
desktop: `[read, read, write, read]` becomes `[[read, read], [write], [read]]`.

**Execution.** `runReadOnlyBatch` runs a batch in bounded slices of `PARALLEL_READ_LIMIT` (6)
with `Promise.all` — a model that emits twenty reads in one block must not open twenty file
handles at once. All calls of a batch share one `ToolContext`, built by `toolContext(session)`,
which is now the single place that context is assembled. A throwing tool is captured per
call and turned into `{ "error": ... }` so it cannot take its siblings down.

**Ordering invariants.** Bookkeeping is *not* done inside the batch. `finishTool` runs after
all results are in, in call order, so the transcript entries, the `role: 'tool'` messages in
`session.messages` and the emitted `tool.result` events all keep the order the model asked
for. That matters: strict OpenAI-compatible providers (DeepSeek behind litellm, Azure) reject
the whole history with a 400 when a `tool_call` is left unanswered or answered out of order —
and the error only shows up on the *following* request. The filler loop that answers
unexecuted calls still runs afterwards and is unchanged.

**Tests.** `src/service/session/parallelTools.test.ts` pins the rule: read-only runs collapse,
a mutating call breaks the run, a preview-carrying tool never shares a batch, `ask_user` and
`neverAutoApprove` tools are excluded, stateful families stay sequential, and an unknown tool
still gets a batch of its own (it is the gate inside `executeTool` that reports it).

## 2. The fan-out decision rule in the system prompt

**Where.** `src/service/llm/prompts.ts` — a new `PARALLELISM` section, after `SUBAGENTS`.

The capability alone is not enough: models spot independence well but over-fan-out, and every
subagent is its own context and its own token spend. The rule is three lines of judgement:

- read-only calls emitted in the same message run at the same time — emit independent reads
  together instead of one per turn;
- anything that mutates still runs strictly in order and breaks the parallel run around it —
  never batch a mutation whose result you have not seen, never assume two mutations of the
  same file are independent;
- delegate only when the work splits into two or more self-contained pieces, and then put them
  in **one** `subagent_delegate` call with several `tasks[]`, not in several calls one after
  another. Do not delegate what one or two tool calls would finish.

The last point is the one that saves money rather than time.

## 3. `group` / `dependsOn` on to-do items

**Problem.** The to-do list carried status only, so "these three go together, this one waits
for them" existed as prose in the model's reasoning and was lost on compaction. A plan the
user can read could not express parallelism.

**Model.** `TodoItem` in `src/shared/protocol.ts` gained two optional fields:

| Field | Meaning |
| --- | --- |
| `group` | items carrying the same label may be worked on at the same time — one parallel wave |
| `dependsOn` | ids of the items that must reach `completed` before this one starts |

**Store.** `src/service/stores.ts`. `TodoInput` is the loose shape the tool accepts;
`normalizeDependsOn` accepts either an item id (`t2`) or its 1-based position (`2`) — a fresh
list has no ids yet, but the model does know the order it is writing — dedupes, and ignores
anything else instead of failing the write. `pruneDependsOn` then drops dependencies that name
the item itself (a self-edge would deadlock the plan) or an item the list no longer contains;
it runs on `write`, `replace` and `restore`, so a persisted plan cannot come back with dangling
references.

**Tool.** `todo_write` in `src/service/tools/control.ts`: two new schema properties and a
description that states the rule — items that can be worked on at the same time share a
`group`, an item that has to wait names the others in `dependsOn`, and never a dependency
inside one group. `todo_read` returns the fields as they are.

**What it is not.** The store schedules nothing. `group` and `dependsOn` are annotations: they
let the model write a plan that shows the parallel structure, re-derive it after a compaction,
and let a renderer show it. Dependencies win over groups — an item that waits is not parallel,
whatever its group says.

**Tests.** Three cases at the end of `src/service/stores.test.ts`: group labelling and
position-to-id resolution, a dependency naming something outside the list, and a self-edge.

## 4. Worktree isolation for writing subagents (design only)

This is the step that turns "faster research" into "faster delivery", and it is the one that
needs new machinery.

**The gap.** Today "parallel" means parallel *research*. The internal subagent runs from
`SUBAGENT_TOOL_ALLOWLIST` (`src/service/tools/index.ts` — no `fs_write`, no `edit_file`, no
shell), widened only by the capabilities its parent granted (`SUBAGENT_CAPABILITIES`; `browser`
today adds the internal browser's tool group and nothing else), and external CLI agents run in
the parent session's `cwd`. Two external agents editing one working tree race, and two `git`
commands in one repository contend on `index.lock`.
Note that beeCode has no worktree support of its own today, so this step starts from zero —
the commit / push / pull-request worktree tooling in the ADO Code harness is a different
codebase and is not reachable from here.

**Sketch.** `subagent_delegate` gains an opt-in `isolation: 'worktree'` per task:

1. the runner creates `git worktree add <scratch>/<runId> -b beecode/<runId>` and runs the
   subagent with `cwd` set to it — creation itself must be serialized, because `git` takes
   `index.lock` on the parent repository;
2. the task description tells the subagent it is alone in its tree, so it may commit freely;
3. on completion the parent receives a branch name, a diff summary and a file list — never a
   silent merge. Merging is the parent's decision, and a conflict is its to resolve.

**Open questions to settle before building it.**

- *Dependencies:* `node_modules` and `dist` are not in the worktree, so a subagent that runs
  `npm test` pays a reinstall. Symlink the parent's `node_modules`, or declare the worktree
  isolate-only and forbid verification inside it.
- *Uncommitted parent changes* are invisible to a worktree — a subagent that "fixes" something
  the parent has not committed works from the last commit.
- *Merge story*, pick one: leave the branches to the user; or the parent applies each diff
  with `git apply --3way` in order; or one task merges at a time and the rest rebase.
- *Concurrency:* `maxConcurrent` on the subagent runner already defaults to 3
  (`src/shared/defaults.ts:81`), which is a sensible cap for worktrees too.
- *Scope:* an external CLI agent accepts a `cwd` only through its own flags; that per-agent
  plumbing has to exist before isolation can apply to them.

## Not in scope for this pass

- The to-do panel in the renderer does not show `group` / `dependsOn` yet. Surfacing a
  parallel wave there is a small webview-ui change and a natural follow-up.
- Nothing computes the next *ready* item from `dependsOn`; the plan describes parallelism but
  does not drive execution. That is the next step if the to-do list should schedule work.
- A plugin or MCP tool that declares `mutating: false` without a preview joins the fan-out.
  A plugin that lies about being read-only will now race; the built-in tools are fine.

## Verification

`npm run typecheck` plus the touched suites:

```sh
npm test -- parallelTools stores control service
```

`service` covers the loop end to end (463 tests passing at the time of writing), `control` the
tool registry and the `todo_write` schema, `stores` the to-do normalisation.
