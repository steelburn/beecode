import type {
  HousekeepingConfig,
  HousekeepingReport,
  HousekeepingSignal,
  HousekeepingState,
  HousekeepingSuggestion,
} from '../shared/protocol';
import { clear, h } from './dom';

/**
 * The Housekeeping panel: what the background pass concluded, and the one place where its
 * recommendations can be accepted.
 *
 * The panel is a pure render of the stored report — the pass itself runs on its own timer in
 * the service, so opening this panel never triggers work and never calls a model. Nothing
 * here applies itself: every row waits for a click, and the archive waits for a confirm.
 */
export interface HousekeepingCallbacks {
  /** Run a pass now, regardless of the timer. */
  run(): void;
  apply(id: string): void;
  dismiss(id: string): void;
  /** Undo a dismissal, so a buried recommendation is offered again. */
  undismiss(id: string): void;
  archive(ids: string[]): void;
  /** Put an archived transcript back in the rail. */
  restore(id: string): void;
  /** Save the cadence / switches through `config.set`, the same path Settings uses. */
  setConfig(patch: Partial<HousekeepingConfig>): void;
}

export interface HousekeepingModel {
  state?: HousekeepingState;
  config?: HousekeepingConfig;
  /** True while the service is running a pass — the button reflects it. */
  running?: boolean;
  /** Set after the last action, so a failure is not silent. */
  hint?: { text: string; tone: 'ok' | 'error' };
}

/** Cadence options. The interval is in hours because that is what the config stores. */
const CADENCE: ReadonlyArray<{ hours: number; label: string }> = [
  { hours: 6, label: 'Every 6 hours' },
  { hours: 12, label: 'Twice a day' },
  { hours: 24, label: 'Daily' },
  { hours: 72, label: 'Every 3 days' },
  { hours: 168, label: 'Weekly' },
];

/** A confirm step lives here: the archive button never fires on the first click. */
let pendingArchive: string[] = [];
/** Candidates the user ticked to leave where they are, for this report only. */
let skipped = new Set<string>();
/** The report the skip set belongs to — a new pass clears it. */
let skippedFor = '';

/** `3 d ago` / `in 5 h` — short enough for a status line. */
function when(at: string | undefined, now: Date): string {
  if (!at) return 'never';
  const then = new Date(at).getTime();
  if (!Number.isFinite(then)) return 'never';
  const minutes = Math.round((now.getTime() - then) / 60000);
  const future = minutes < 0;
  const span = Math.abs(minutes);
  const text =
    span < 2
      ? 'just now'
      : span < 60
        ? `${span} min`
        : span < 48 * 60
          ? `${Math.round(span / 60)} h`
          : `${Math.round(span / (48 * 60))} d`;
  if (text === 'just now') return text;
  return future ? `in ${text}` : `${text} ago`;
}

function kilobytes(bytes: number | undefined): string {
  const value = bytes ?? 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} kB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function signalById(report: HousekeepingReport, id: string): HousekeepingSignal | undefined {
  return report.signals.find((signal) => signal.id === id);
}

/** The evidence behind one suggestion: the deterministic lines the digest counted. */
function evidenceNode(report: HousekeepingReport, suggestion: HousekeepingSuggestion): HTMLElement {
  const wrap = h('div', { class: 'hk-evidence' });
  let lines = 0;
  for (const id of suggestion.signals) {
    const signal = signalById(report, id);
    if (!signal) continue;
    wrap.append(
      h('div', { class: 'hk-evidence-line', text: `${signal.count}× ${signal.summary}` }),
    );
    for (const item of signal.evidence.slice(0, 3)) {
      wrap.append(
        h('div', {
          class: 'hk-evidence-raw mono',
          text: [item.at, item.tool ?? item.action, item.outcome, item.target]
            .filter(Boolean)
            .join('  ·  '),
        }),
      );
      lines += 1;
    }
  }
  if (!lines && !wrap.children.length) {
    wrap.append(h('div', { class: 'hint', text: 'No raw lines kept for this one.' }));
  }
  return wrap;
}

function suggestionRow(
  report: HousekeepingReport,
  suggestion: HousekeepingSuggestion,
  applied: boolean,
  cb: HousekeepingCallbacks,
): HTMLElement {
  const row = h('div', { class: applied ? 'hk-row applied' : 'hk-row' });
  const head = h('div', { class: 'hk-row-head' });
  head.append(h('span', { class: 'hk-title', text: suggestion.title }));
  const actions = h('div', { class: 'hk-row-actions' });
  if (applied) {
    actions.append(h('span', { class: 'hk-tag', text: 'applied' }));
  } else if (suggestion.change) {
    actions.append(
      h('button', {
        class: 'btn primary small',
        text: 'Apply',
        type: 'button',
        on: { click: () => cb.apply(suggestion.id) },
      }),
    );
  }
  if (!applied) {
    actions.append(
      h('button', {
        class: 'btn ghost small',
        text: suggestion.reappeared ? 'Dismiss again' : 'Dismiss',
        type: 'button',
        title: suggestion.reappeared
          ? 'A second dismissal stops it coming back'
          : 'Hides it until the next pass',
        on: { click: () => cb.dismiss(suggestion.id) },
      }),
    );
  }
  head.append(actions);
  row.append(head);
  if (suggestion.reappeared && !applied) {
    row.append(
      h('div', {
        class: 'hint hk-reappeared',
        text: 'Dismissed before — dismissing again stops it coming back. Apply it, or leave it and it returns next pass.',
      }),
    );
  }
  if (suggestion.rationale) row.append(h('div', { class: 'hk-rationale', text: suggestion.rationale }));

  const seen = `${when(suggestion.firstSeen, new Date())} → ${when(suggestion.lastSeen, new Date())}`;
  row.append(h('div', { class: 'hk-meta', text: `${suggestion.signals.length} signal(s) · ${seen}` }));

  if (!suggestion.change && !applied) {
    row.append(h('div', { class: 'hint', text: 'Advice only — there is nothing in the policy to change.' }));
  }

  const details = h('details', { class: 'hk-details' });
  details.append(h('summary', { text: 'Evidence' }));
  details.append(evidenceNode(report, suggestion));
  row.append(details);
  return row;
}

export function renderHousekeeping(host: HTMLElement, model: HousekeepingModel, cb: HousekeepingCallbacks): void {
  clear(host);
  // Not `panel-body` again: the host already is one, and a second scroll container inside
  // it is rebuilt on every render — which threw the reader back to the top on each click.
  const body = h('div', { class: 'hk-panel' });
  host.append(body);

  const config = model.config;
  const state = model.state;
  const report = state?.report;
  const now = new Date();

  /* ---------------------------------------------------------------- status */

  const status = h('div', { class: 'card hk-head' });
  status.append(h('h4', { text: 'Housekeeping' }));
  status.append(
    h('div', {
      class: 'sub',
      text: 'Runs on its own, reads the audit trail and the session list, and proposes cleanups. Nothing is applied until you say so.',
    }),
  );

  const statusLine = h('div', { class: 'hk-status' });
  statusLine.append(
    h('span', { text: `Last pass: ${when(state?.lastRunAt, now)}` }),
    h('span', { text: '·' }),
    h('span', { text: `Next: ${when(state?.nextRunAt, now)}` }),
  );
  if (report) {
    statusLine.append(
      h('span', { text: '·' }),
      h('span', { text: `${report.auditEntries} audit line(s), ${report.signals.length} signal(s)` }),
    );
  }
  status.append(statusLine);

  const controls = h('div', { class: 'hk-controls' });
  const runButton = h('button', {
    class: 'btn primary small',
    type: 'button',
    text: model.running ? 'Running…' : 'Run now',
    on: { click: () => cb.run() },
  });
  if (model.running) runButton.setAttribute('disabled', 'true');
  controls.append(runButton);

  if (config) {
    const cadence = h('select', { class: 'settings-input hk-cadence' });
    const options = CADENCE.some((row) => row.hours === config.intervalHours)
      ? CADENCE
      : [...CADENCE, { hours: config.intervalHours, label: `Every ${config.intervalHours} h` }].sort(
          (a, b) => a.hours - b.hours,
        );
    for (const row of options) {
      const option = h('option', { text: row.label });
      option.value = String(row.hours);
      if (row.hours === config.intervalHours) option.selected = true;
      cadence.append(option);
    }
    cadence.addEventListener('change', () => cb.setConfig({ intervalHours: Number(cadence.value) }));
    controls.append(cadence);

    const localLabel = h('label', { class: 'hk-switch' });
    const local = h('input', { type: 'checkbox' });
    local.checked = config.useModel;
    local.addEventListener('change', () => cb.setConfig({ useModel: local.checked }));
    localLabel.append(local, h('span', { text: 'Let the model phrase the findings (off = local only)' }));
    controls.append(localLabel);

    const autoLabel = h('label', { class: 'hk-switch' });
    const auto = h('input', { type: 'checkbox' });
    auto.checked = config.autoArchive;
    auto.addEventListener('change', () => cb.setConfig({ autoArchive: auto.checked }));
    autoLabel.append(auto, h('span', { text: 'Archive without asking' }));
    controls.append(autoLabel);
  }
  status.append(controls);

  if (!config?.enabled) {
    status.append(
      h('div', { class: 'hint', text: 'Housekeeping is switched off in the config — the timer will not fire.' }),
    );
  }
  if (model.hint) {
    status.append(h('div', { class: model.hint.tone === 'error' ? 'hk-hint error' : 'hk-hint', text: model.hint.text }));
  }
  body.append(status);

  if (!report) {
    const empty = h('div', { class: 'card' });
    empty.append(
      h('div', { class: 'empty', text: 'No report yet. The first pass runs a few minutes after start — or press Run now.' }),
    );
    body.append(empty);
    return;
  }

  /* ----------------------------------------------------------- suggestions */

  const suggestionsCard = h('div', { class: 'card' });
  suggestionsCard.append(h('h4', { text: `Recommendations (${report.suggestions.length})` }));
  if (!report.suggestions.length) {
    suggestionsCard.append(h('div', { class: 'empty', text: 'Nothing to recommend from the last window.' }));
  }
  const appliedIds = new Set(report.applied.map((row) => row.id));
  for (const suggestion of report.suggestions) {
    suggestionsCard.append(suggestionRow(report, suggestion, appliedIds.has(suggestion.id), cb));
  }
  for (const suggestion of report.applied) {
    if (report.suggestions.some((row) => row.id === suggestion.id)) continue;
    suggestionsCard.append(suggestionRow(report, suggestion, true, cb));
  }
  body.append(suggestionsCard);

  /* ---------------------------------------------------------------- buried */

  const buried = report.buried ?? [];
  if (buried.length) {
    const buriedCard = h('div', { class: 'card hk-buried' });
    buriedCard.append(h('h4', { text: `Dismissed twice (${buried.length})` }));
    buriedCard.append(
      h('div', {
        class: 'sub',
        text: 'They stopped coming back because you dismissed them twice. Bring one back and it is proposed again on the next pass.',
      }),
    );
    const buriedList = h('div', { class: 'hk-buried-list' });
    for (const item of buried) {
      const line = h('div', { class: 'hk-buried-row' });
      line.append(h('span', { class: 'hk-buried-title', text: item.title, title: item.title }));
      line.append(
        h('button', {
          class: 'btn ghost small',
          text: 'Undo dismissal',
          type: 'button',
          title: 'Forget both dismissals and offer this again',
          on: { click: () => cb.undismiss(item.id) },
        }),
      );
      buriedList.append(line);
    }
    buriedCard.append(buriedList);
    body.append(buriedCard);
  }

  /* --------------------------------------------------------------- archive */

  const archiveCard = h('div', { class: 'card' });
  const candidates = report.archiveCandidates;
  archiveCard.append(h('h4', { text: `Old sessions (${candidates.length})` }));
  if (!candidates.length) {
    archiveCard.append(
      h('div', { class: 'empty', text: 'Nothing here the user stopped opening.' }),
    );
  } else {
    archiveCard.append(
      h('div', {
        class: 'sub',
        text: `${candidates.length} session(s), ${kilobytes(report.archiveBytes)}. Archiving zips them into sessions/archive and takes them out of the rail; nothing is deleted.`,
      }),
    );
    if (skippedFor !== report.ranAt) {
      skippedFor = report.ranAt;
      skipped = new Set<string>();
      pendingArchive = [];
    }
    const list = h('div', { class: 'hk-archive-list' });
    for (const row of candidates.slice(0, 40)) {
      const line = h('div', { class: 'hk-archive-row' });
      const label = h('label', { class: 'hk-switch' });
      const keep = h('input', { type: 'checkbox' });
      keep.checked = !skipped.has(row.id);
      keep.title = 'Untick to leave this session where it is';
      keep.addEventListener('change', () => {
        if (keep.checked) skipped.delete(row.id);
        else skipped.add(row.id);
        pendingArchive = [];
        renderHousekeeping(host, model, cb);
      });
      const stack = h('span', { class: 'hk-archive-body' });
      stack.append(h('span', { class: 'hk-archive-title', text: row.title || row.id, title: row.title || row.id }));
      stack.append(
        h('span', {
          class: 'hk-archive-meta',
          text: `${row.idleDays} d idle · ${row.messages} msg${row.bytes ? ` · ${kilobytes(row.bytes)}` : ''}`,
        }),
      );
      label.append(keep, stack);
      line.append(label);
      list.append(line);
    }
    if (candidates.length > 40) {
      list.append(h('div', { class: 'hint', text: `… and ${candidates.length - 40} more.` }));
    }
    archiveCard.append(list);

    const ids = candidates.map((row) => row.id).filter((id) => !skipped.has(id));
    const confirming = pendingArchive.length > 0;
    const confirmBox = h('div', { class: 'hk-controls' });
    if (confirming) {
      confirmBox.append(
        h('span', { text: `Archive ${pendingArchive.length} session(s) into sessions/archive?` }),
      );
      confirmBox.append(
        h('button', {
          class: 'btn primary small',
          type: 'button',
          text: 'Archive',
          on: {
            click: () => {
              const wanted = pendingArchive;
              pendingArchive = [];
              cb.archive(wanted);
            },
          },
        }),
      );
      confirmBox.append(
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: 'Cancel',
          on: {
            click: () => {
              pendingArchive = [];
              renderHousekeeping(host, model, cb);
            },
          },
        }),
      );
    } else if (ids.length) {
      confirmBox.append(
        h('button', {
          class: 'btn small',
          type: 'button',
          text: `Archive ${ids.length} session(s)`,
          on: {
            click: () => {
              pendingArchive = ids;
              renderHousekeeping(host, model, cb);
            },
          },
        }),
      );
    } else {
      confirmBox.append(h('span', { class: 'hint', text: 'Every candidate is left alone — nothing to archive.' }));
    }
    archiveCard.append(confirmBox);
  }
  body.append(archiveCard);

  /* -------------------------------------------------------------- archived */

  // What already left the rail. Without this card the archive is a one-way door: the zips sit
  // on disk and nothing in the app says what is in them or how to get one back.
  const stored = state?.archived ?? [];
  const archivedCard = h('div', { class: 'card' });
  archivedCard.append(h('h4', { text: `Archived (${stored.length})` }));
  if (!stored.length) {
    archivedCard.append(
      h('div', {
        class: 'empty',
        text: 'Nothing archived yet — archived sessions are zipped into sessions/archive, never deleted.',
      }),
    );
  } else {
    archivedCard.append(
      h('div', {
        class: 'sub',
        text: 'Out of the rail, still on disk. Restore puts one back; it also shows up in the rail search.',
      }),
    );
    const archivedList = h('div', { class: 'hk-archived-list' });
    for (const row of stored.slice(0, 60)) {
      const line = h('div', { class: 'hk-archived-row' });
      const stack = h('div', { class: 'hk-archived-body' });
      stack.append(h('span', { class: 'hk-archived-title', text: row.title || row.id, title: row.title || row.id }));
      stack.append(
        h('span', {
          class: 'hk-archived-meta',
          text: [
            row.archivedAt,
            row.messageCount ? `${row.messageCount} msg` : '',
            kilobytes(row.bytes),
          ]
            .filter((part) => part.length > 0)
            .join(' · '),
        }),
      );
      line.append(stack);
      line.append(
        h('button', {
          class: 'btn ghost small',
          type: 'button',
          text: 'Restore',
          title: 'Put this session back in the rail',
          on: { click: () => cb.restore(row.id) },
        }),
      );
      archivedList.append(line);
    }
    archivedCard.append(archivedList);
    if (stored.length > 60) {
      archivedCard.append(
        h('div', { class: 'hint', text: `… and ${stored.length - 60} more in the archive` }),
      );
    }
  }
  body.append(archivedCard);
}
