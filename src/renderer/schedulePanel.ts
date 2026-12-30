// Schedules panel: the list, the rule editor and its draft state.
//
// Lifted whole out of panels.ts (which had grown past 5,000 lines) along the banner that
// already separated it. It depends on nothing in panels.ts but the callback contract.
import type { AgentMode, Schedule, ScheduleInput } from '../shared/protocol';
import { MODE_LABELS } from '../shared/modes';
import { describeKind, describeSchedule, formatMoment, formatWhen } from '../shared/schedule';
import { clear, h } from './dom';
import type { PanelCallbacks } from './panels';

/* ------------------------------------------------------------------ schedules */

/** The four modes a scheduled run can start in — the same set the composer offers. */
const SCHEDULE_MODES: AgentMode[] = ['ask', 'plan', 'act', 'autonomous'];

/** What the form starts with — a rule anyone can read at a glance. */
const DEFAULT_WHEN = 'daily:09:00';

/** How far ahead the hint's one-off example sits, so it is never already in the past. */
const EXAMPLE_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What the schedule form holds, kept outside the render on purpose: the page is repainted
 * whenever a schedule fires, and a draft living in the render closure went with the DOM. The
 * half-typed rule was lost — and, worse, so was `editing`, so the next Save quietly created a
 * duplicate instead of updating the schedule that was open.
 */
interface ScheduleDraft {
  editing?: string;
  name: string;
  prompt: string;
  when: string;
  cwd: string;
  mode: AgentMode;
  /** What the form last said, kept so a repaint does not wipe the message either. */
  note: string;
  failed: boolean;
}

let scheduleDraft: ScheduleDraft | undefined;

/** The last outcome of a row action, kept by schedule id so a repaint does not eat it. */
const scheduleNotes = new Map<string, { text: string; failed: boolean; sessionId?: string }>();

/** The schedule whose Delete was clicked once: the second click is the confirmation. */
let scheduleDeletePending: string | undefined;

function scheduleError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The hint's one-off example, always in the future — a past date is exactly the trap. */
function whenHint(): string {
  const soon = formatMoment(new Date(Date.now() + EXAMPLE_AHEAD_MS).toISOString());
  return `once:${soon} · every:30m · daily:09:00 · weekly:mon,thu@17:30`;
}

/**
 * The Scheduled runs page: the same list the `schedule` tool edits, so a schedule created in
 * chat shows up here and one created here is visible to the model.
 *
 * One form below the list instead of a modal: a schedule is a prompt plus a rule, so editing
 * in place keeps the whole set readable while one of them is open.
 */
export function renderScheduler(host: HTMLElement, schedules: Schedule[], cb: PanelCallbacks): void {
  clear(host);

  if (!scheduleDraft) {
    scheduleDraft = {
      name: '',
      prompt: '',
      when: DEFAULT_WHEN,
      cwd: '',
      mode: 'act',
      note: '',
      failed: false,
    };
  }
  const draft = scheduleDraft;
  // An edit whose schedule is gone — deleted in chat, or on another surface — cannot be saved.
  if (draft.editing && !schedules.some((entry) => entry.id === draft.editing)) draft.editing = undefined;
  // Notes die with the row they belong to.
  for (const id of [...scheduleNotes.keys()]) {
    if (!schedules.some((entry) => entry.id === id)) scheduleNotes.delete(id);
  }
  if (scheduleDeletePending && !schedules.some((entry) => entry.id === scheduleDeletePending)) {
    scheduleDeletePending = undefined;
  }

  const title = h('h4', { text: 'New schedule' });
  const nameInput = h('input', {
    class: 'settings-input',
    id: 'schedule-name',
    type: 'text',
    placeholder: 'Morning triage',
  }) as HTMLInputElement;
  const whenInput = h('input', {
    class: 'settings-input',
    id: 'schedule-when',
    type: 'text',
    placeholder: DEFAULT_WHEN,
  }) as HTMLInputElement;
  // The rule is text because it is a rule, but nobody should have to type a date by hand to
  // schedule one run: the picker writes the same `once:` rule into the field beside it.
  const onceInput = h('input', {
    class: 'settings-input',
    id: 'schedule-once',
    type: 'datetime-local',
  }) as HTMLInputElement;
  const promptInput = h('textarea', {
    class: 'settings-input',
    id: 'schedule-prompt',
    placeholder: 'Summarise my inbox and list what needs a reply',
  }) as HTMLTextAreaElement;
  promptInput.rows = 3;
  const modeInput = h(
    'select',
    { class: 'settings-input', id: 'schedule-mode' },
    ...SCHEDULE_MODES.map((mode) => h('option', { value: mode, text: MODE_LABELS[mode].label })),
  ) as HTMLSelectElement;
  // The working folder is chosen, never typed: the workspaces the app already knows are one
  // click away, and anything else — a folder the user still has to create included — comes
  // from the native picker the rest of the app uses.
  const cwdInput = h('select', { class: 'settings-input', id: 'schedule-cwd' }) as HTMLSelectElement;
  const cwdBrowse = h('button', {
    class: 'btn ghost small',
    type: 'button',
    text: 'Choose…',
    title: 'Start this run in another folder — pick an existing one or create a new one',
  });

  /** Two paths name the same folder when they differ only in case or in a trailing separator. */
  function sameFolder(a: string, b: string): boolean {
    const norm = (value: string) => value.replace(/[\\/]+$/, '').toLowerCase();
    return norm(a) === norm(b);
  }

  /** Fill the picker: the default, every workspace the app knows, and the current choice. */
  function paintCwd(selected: string): void {
    const known = (cb.workspaceChoices?.() ?? []).filter((entry) => Boolean(entry));
    clear(cwdInput);
    cwdInput.append(h('option', { value: '', text: 'Workspace folder (default)' }));
    for (const entry of [...known, ...(selected ? [selected] : [])]) {
      const seen = Array.from(cwdInput.options).some((option) => sameFolder(option.value, entry));
      if (seen) continue;
      cwdInput.append(
        h('option', {
          value: entry,
          text: entry,
          title: entry,
        }),
      );
    }
    cwdInput.value = selected;
    if (cwdInput.selectedIndex < 0) cwdInput.value = '';
  }
  const feedback = h('div', { class: 'hint', text: '' });

  cwdBrowse.addEventListener('click', () => {
    void (async () => {
      try {
        const picked = await cb.pickDirectory?.({
          title: 'Working folder for this run — pick an existing folder or create one',
          defaultPath: cwdInput.value || undefined,
        });
        if (picked) {
          paintCwd(picked);
          draft.cwd = picked;
        }
      } catch (error) {
        say(scheduleError(error), true);
      }
    })();
  });

  const submit = h('button', { class: 'btn primary small', type: 'button', text: 'Add schedule' });
  const cancel = h('button', { class: 'btn ghost small', type: 'button', text: 'Cancel edit' });
  cancel.hidden = true;

  /** Push the draft into the fields. Everything the form shows comes from here. */
  function paintForm(): void {
    const editing = draft.editing ? schedules.find((entry) => entry.id === draft.editing) : undefined;
    title.textContent = editing ? `Edit “${editing.name}”` : 'New schedule';
    submit.textContent = editing ? 'Save changes' : 'Add schedule';
    cancel.hidden = !editing;
    nameInput.value = draft.name;
    promptInput.value = draft.prompt;
    whenInput.value = draft.when;
    modeInput.value = draft.mode;
    paintCwd(draft.cwd);
    paintOnce();
    feedback.textContent = draft.note;
    feedback.className = draft.failed ? 'hint error' : 'hint';
  }

  /** Read the fields back into the draft, so a repaint mid-typing restores what was typed. */
  function keep(): void {
    draft.name = nameInput.value;
    draft.prompt = promptInput.value;
    draft.when = whenInput.value;
    draft.cwd = cwdInput.value;
    draft.mode = modeInput.value as AgentMode;
  }

  /** A `once:` rule is the only one the date picker speaks for. */
  function paintOnce(): void {
    const rule = draft.when.trim();
    onceInput.value = rule.startsWith('once:') ? rule.slice('once:'.length).replace(' ', 'T') : '';
  }

  /** Say something in the form's own line — the place a Save error belongs. */
  function say(text: string, failed = false): void {
    draft.note = text;
    draft.failed = failed;
    feedback.textContent = text;
    feedback.className = failed ? 'hint error' : 'hint';
  }

  for (const input of [nameInput, promptInput, whenInput, modeInput, cwdInput]) {
    input.addEventListener('input', keep);
    input.addEventListener('change', keep);
  }
  whenInput.addEventListener('change', () => paintOnce());
  onceInput.addEventListener('change', () => {
    if (!onceInput.value) return;
    draft.when = `once:${onceInput.value.replace('T', ' ')}`;
    whenInput.value = draft.when;
  });

  function reset(): void {
    draft.editing = undefined;
    draft.name = '';
    draft.prompt = '';
    draft.when = DEFAULT_WHEN;
    draft.cwd = '';
    draft.mode = 'act';
    draft.note = '';
    draft.failed = false;
    paintForm();
  }

  function beginEdit(schedule: Schedule): void {
    draft.editing = schedule.id;
    draft.name = schedule.name;
    draft.prompt = schedule.prompt;
    draft.when = formatWhen(schedule);
    draft.cwd = schedule.cwd ?? '';
    draft.mode = schedule.mode;
    draft.note = '';
    draft.failed = false;
    paintForm();
    nameInput.focus();
  }

  async function save(): Promise<void> {
    keep();
    const input: ScheduleInput = {
      ...(draft.editing ? { id: draft.editing } : {}),
      name: draft.name.trim(),
      prompt: draft.prompt.trim(),
      when: draft.when.trim(),
      mode: draft.mode,
      // Sent even when empty: emptying the picker has to clear the folder the schedule used
      // before, and the service clears on an empty string rather than on a missing field.
      cwd: draft.cwd.trim(),
    };
    try {
      await cb.saveSchedule?.(input);
      reset();
      // The save repainted the page while the form still held the submitted values, so the
      // cleared form has to be pushed out once the draft is already reset.
      cb.repaint?.();
    } catch (error) {
      say(scheduleError(error), true);
    }
  }

  submit.addEventListener('click', () => void save());
  cancel.addEventListener('click', () => reset());

  /** Record what a row action did, next to that row instead of in the form's feedback line. */
  const rowNote = (id: string, text?: string, failed = false, sessionId?: string): void => {
    if (text) scheduleNotes.set(id, { text, failed, sessionId });
    else scheduleNotes.delete(id);
    cb.repaint?.();
  };

  const actionButton = (
    label: string,
    cls: string,
    onClick: () => void | Promise<void>,
  ): HTMLButtonElement => {
    const button = h('button', { class: cls, type: 'button', text: label });
    button.addEventListener('click', () => void onClick());
    return button;
  };

  const row = (schedule: Schedule): HTMLElement => {
    /** A one-off that fired, or whose time has passed: nothing is left to run. */
    const spent = schedule.kind === 'once' && !schedule.nextRunAt;
    const status = !schedule.enabled
      ? spent
        ? 'finished — nothing left to run'
        : 'paused'
      : schedule.nextRunAt
        ? `next ${formatMoment(schedule.nextRunAt)}`
        : 'no future run';
    const last = schedule.lastResult
      ? `${schedule.runCount} run${schedule.runCount === 1 ? '' : 's'} · last ${schedule.lastResult}`
      : 'never run';

    const buttons: HTMLButtonElement[] = [
      actionButton('Run now', 'btn small', async () => {
        try {
          const sessionId = await cb.runSchedule?.(schedule.id);
          rowNote(schedule.id, sessionId ? 'Started a session' : 'Started', false, sessionId);
        } catch (error) {
          rowNote(schedule.id, scheduleError(error), true);
        }
      }),
    ];
    // A spent one-off has nothing to pause or resume; only its prompt and timing can change.
    if (!spent) {
      buttons.push(
        actionButton(schedule.enabled ? 'Pause' : 'Resume', 'btn ghost small', async () => {
          try {
            await cb.saveSchedule?.({ id: schedule.id, enabled: !schedule.enabled });
            rowNote(schedule.id);
          } catch (error) {
            rowNote(schedule.id, scheduleError(error), true);
          }
        }),
      );
    }
    buttons.push(actionButton('Edit', 'btn ghost small', () => beginEdit(schedule)));
    if (scheduleDeletePending === schedule.id) {
      buttons.push(
        actionButton('Really delete', 'btn danger small', async () => {
          scheduleDeletePending = undefined;
          try {
            await cb.removeSchedule?.(schedule.id);
          } catch (error) {
            rowNote(schedule.id, scheduleError(error), true);
          }
          cb.repaint?.();
        }),
        actionButton('Keep', 'btn ghost small', () => {
          scheduleDeletePending = undefined;
          cb.repaint?.();
        }),
      );
    } else {
      buttons.push(
        actionButton('Delete', 'btn ghost small', () => {
          scheduleDeletePending = schedule.id;
          cb.repaint?.();
        }),
      );
    }

    const note = scheduleNotes.get(schedule.id);
    const sessionId = note?.sessionId;
    return h(
      'div',
      { class: 'sched-rule' },
      h(
        'div',
        { class: 'head' },
        h('strong', { class: 'name', text: schedule.name }),
        h('span', { class: spent ? 'badge spent' : 'badge', text: describeKind(schedule.kind) }),
      ),
      h('div', { class: 'sub', text: describeSchedule(schedule) }),
      h('div', { class: 'sub', text: `${status} · ${last}` }),
      schedule.prompt
        ? h('div', { class: 'sub prompt', text: schedule.prompt, title: schedule.prompt })
        : null,
      note
        ? h(
            'div',
            { class: note.failed ? 'hint error' : 'hint' },
            note.text,
            sessionId
              ? h('button', {
                  class: 'btn ghost small',
                  type: 'button',
                  text: 'Open session',
                  on: { click: () => void cb.openSession?.(sessionId) },
                })
              : null,
          )
        : null,
      h('div', { class: 'actions' }, ...buttons),
    );
  };

  paintForm();
  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Scheduled runs' }),
      h('p', {
        class: 'hint',
        text: 'Timed agent runs. Each fire opens its own session, so a background run never interrupts your chat.',
      }),
      h('p', {
        class: 'hint',
        text: 'A schedule only fires while beeCode is running: a slot missed while it was closed is skipped, not replayed when it starts again.',
      }),
      schedules.length === 0
        ? h('p', { class: 'hint', text: 'No schedules yet — add one below, or just ask in chat: “every weekday at 8, summarise my inbox”.' })
        : h('div', { class: 'sched-list' }, ...schedules.map(row)),
    ),
    h(
      'div',
      { class: 'card' },
      title,
      h(
        'div',
        { class: 'settings-field' },
        h('label', { for: 'schedule-name', text: 'Name' }),
        nameInput,
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { for: 'schedule-prompt', text: 'Prompt' }),
        promptInput,
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { for: 'schedule-when', text: 'When' }),
        whenInput,
        h('p', { class: 'hint', text: whenHint() }),
        h(
          'div',
          { class: 'settings-row' },
          h('label', { class: 'hint', for: 'schedule-once', text: 'One-off date and time' }),
          onceInput,
        ),
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { for: 'schedule-mode', text: 'Mode' }),
        modeInput,
      ),
      h(
        'div',
        { class: 'settings-field' },
        h('label', { for: 'schedule-cwd', text: 'Working folder' }),
        h('div', { class: 'settings-row' }, cwdInput, cwdBrowse),
        h('p', {
          class: 'hint',
          text: 'The workspace this run starts in. A folder outside them becomes a workspace of its own.',
        }),
      ),
      h('div', { class: 'actions' }, submit, cancel),
      feedback,
    ),
  );
}
