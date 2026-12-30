import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WhatsNewView } from '../shared/changelog';
import type { UpdateDownloadState, UpdateRelease } from '../shared/update';
import {
  closeWhatsNew,
  hasFullLog,
  paintWhatsNewDownload,
  presentWhatsNew,
  whatsNewForInstall,
  whatsNewForLog,
  whatsNewForRelease,
  whatsNewProgress,
  type WhatsNewElements,
  type WhatsNewModel,
} from './whatsNew';

const view = (overrides: Partial<WhatsNewView> = {}): WhatsNewView => ({
  currentVersion: '0.1.6',
  previousVersion: '0.1.5',
  entries: [{ version: '0.1.6', date: '2026-12-01', body: '- **Six.** New.' }],
  all: [
    { version: '0.1.6', date: '2026-12-01', body: '- **Six.** New.' },
    { version: '0.1.5', date: '2026-11-30', body: '- **Five.** Old.' },
  ],
  show: true,
  ...overrides,
});

const release = (overrides: Partial<UpdateRelease> = {}): UpdateRelease => ({
  version: '0.1.7',
  tag: 'v0.1.7',
  name: 'beeCode 0.1.7',
  notes: '### Added\n\n- **Seven.** Not installed yet.',
  url: 'https://example.test/releases/v0.1.7',
  publishedAt: '2026-12-02T10:00:00Z',
  asset: { name: 'beeCode Setup 0.1.7.exe', size: 1024, url: 'https://example.test/setup.exe' },
  ...overrides,
});

test('an update announces the sections since the last seen version', () => {
  const model = whatsNewForInstall(view());
  assert.equal(model.title, "What's new since 0.1.5");
  assert.equal(model.lead, 'You are running beeCode 0.1.6, updated from 0.1.5 — 1 release since then.');
  assert.deepEqual(model.sections.map((section) => section.version), ['0.1.6']);
  assert.deepEqual(model.full?.map((section) => section.version), ['0.1.6', '0.1.5']);
  assert.equal(model.download, undefined);
  assert.equal(hasFullLog(model), true);
});

test('a first install announces the release it came with', () => {
  const model = whatsNewForInstall(
    view({
      previousVersion: null,
      entries: [{ version: '0.1.6', date: '2026-12-01', body: '- six' }],
    }),
  );
  assert.equal(model.title, "What's new in beeCode 0.1.6");
  assert.match(model.lead, /is installed/);
  assert.equal(hasFullLog(model), true);
});

test('a skipped version is pluralised', () => {
  const model = whatsNewForInstall(
    view({
      previousVersion: '0.1.4',
      entries: [
        { version: '0.1.6', date: '2026-12-01', body: '- six' },
        { version: '0.1.5', date: '2026-11-30', body: '- five' },
      ],
    }),
  );
  assert.equal(model.lead, 'You are running beeCode 0.1.6, updated from 0.1.4 — 2 releases since then.');
});

test('the complete log is not offered when it holds nothing beyond the slice', () => {
  const model = whatsNewForInstall(view({ previousVersion: null, entries: view().all }));
  assert.equal(hasFullLog(model), false);
});

test('an available release shows its own notes and the download button', () => {
  const model = whatsNewForRelease(release(), '0.1.6', view().all);
  assert.equal(model.title, 'beeCode 0.1.7 is available');
  assert.equal(model.lead, 'You are running 0.1.6; this release was published 2026-12-02.');
  assert.deepEqual(model.sections, [
    { version: '0.1.7', date: '2026-12-02', body: '### Added\n\n- **Seven.** Not installed yet.' },
  ]);
  assert.equal(model.download, 'Download 0.1.7');
  assert.equal(hasFullLog(model), true);
});

test('a release without notes still says something', () => {
  const model = whatsNewForRelease(release({ notes: '   ', publishedAt: '' }), '0.1.6', []);
  assert.equal(model.lead, 'You are running 0.1.6.');
  assert.match(model.sections[0].body, /without notes/);
  assert.equal(model.sections[0].date, '');
  assert.equal(hasFullLog(model), false);
});

test('the changelog view lists everything, newest first, with no download button', () => {
  const model = whatsNewForLog(view());
  assert.equal(model.title, 'Changelog');
  assert.equal(model.lead, '2 releases, newest first — you are running beeCode 0.1.6.');
  assert.deepEqual(model.sections.map((section) => section.version), ['0.1.6', '0.1.5']);
  assert.equal(model.download, undefined);
  assert.equal(hasFullLog(model), false);
});

test('a single-release log is not pluralised', () => {
  const model = whatsNewForLog(view({ all: [view().all[0]] }));
  assert.equal(model.lead, '1 release, newest first — you are running beeCode 0.1.6.');
});

/* ------------------------------------------------------- the download's progress bar */

/** As much of an element as the dialog touches, and nothing more. */
class FakeElement {
  className = '';
  textContent = '';
  hidden = false;
  disabled = false;
  scrollTop = 0;
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  private classes = new Set<string>();

  classList = {
    add: (...names: string[]): void => {
      for (const name of names) this.classes.add(name);
    },
    remove: (...names: string[]): void => {
      for (const name of names) this.classes.delete(name);
    },
    contains: (name: string): boolean => this.classes.has(name),
    toggle: (name: string, on?: boolean): boolean => {
      const want = on ?? !this.classes.has(name);
      if (want) this.classes.add(name);
      else this.classes.delete(name);
      return want;
    },
  };

  replaceChildren(...nodes: FakeElement[]): void {
    this.children = nodes;
  }

  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }

  focus(): void {}
}

const element = (hidden = false): FakeElement => {
  const node = new FakeElement();
  node.classList.toggle('hidden', hidden);
  return node;
};

/** A click on the Download button, without a window to build a MouseEvent from. */
const press = (els: WhatsNewElements): void =>
  (els.download.onclick as unknown as ((event: unknown) => void) | null)?.(null);

/** The footer as index.html builds it, plus the fake document the lead line needs. */
function dialog(): { els: WhatsNewElements; restore(): void } {
  const store = globalThis as unknown as Record<string, unknown>;
  const saved = store.document;
  store.document = { createElement: () => new FakeElement() };
  const els = {
    backdrop: element(true),
    title: new FakeElement(),
    body: new FakeElement(),
    full: element(true),
    download: element(true),
    progress: element(true),
    progressLabel: new FakeElement(),
    progressTrack: element(true),
    progressFill: new FakeElement(),
    close: new FakeElement(),
  } as unknown as WhatsNewElements;
  return { els, restore: () => (store.document = saved) };
}

const offerModel = (): WhatsNewModel => ({
  title: 'beeCode 0.4.6 is available',
  lead: 'You are running 0.4.4; this release was published 2026-12-30.',
  sections: [],
  download: 'Download 0.4.6',
});

const downloading = (received: number, total: number): UpdateDownloadState => ({
  state: 'downloading',
  version: '0.4.6',
  received,
  total,
});

test('a download in flight is a bar filled as far as the bytes have come', () => {
  const progress = whatsNewProgress(downloading(40, 100));
  assert.deepEqual(progress, {
    label: 'Downloading 40%',
    percent: 40,
    bar: true,
    busy: true,
  });
});

test('a download without a size reports bytes instead of a percentage', () => {
  const progress = whatsNewProgress(downloading(2048, 0));
  assert.equal(progress?.percent, undefined);
  assert.equal(progress?.bar, true);
  assert.match(progress?.label ?? '', /^Downloading /);
});

test('the bar holds at full while the installer starts, then runs unbounded', () => {
  assert.equal(
    whatsNewProgress({ state: 'ready', version: '0.4.6', file: 'setup.exe' })?.percent,
    100,
  );
  const installing = whatsNewProgress({ state: 'installing', version: '0.4.6', file: 'setup.exe' });
  assert.equal(installing?.percent, undefined);
  assert.equal(installing?.busy, true);
  assert.equal(installing?.label, 'Installing…');
});

test('a failed download drops the bar and offers the button again', () => {
  const failed = whatsNewProgress({ state: 'error', version: '0.4.6', message: 'no route' });
  assert.equal(failed?.bar, false);
  assert.equal(failed?.busy, false);
  assert.match(failed?.label ?? '', /no route/);
  assert.equal(whatsNewProgress({ state: 'idle' }), undefined);
});

test('pressing Download swaps the button for the bar and fires exactly once', () => {
  const { els, restore } = dialog();
  try {
    let presses = 0;
    presentWhatsNew(els, offerModel(), {
      onDownload: () => (presses += 1),
      onClose: () => {},
    });

    assert.equal(els.download.classList.contains('hidden'), false);
    assert.equal(els.download.disabled, false);
    assert.equal(els.progress.classList.contains('hidden'), true);

    press(els);
    assert.equal(presses, 1);
    assert.equal(els.download.classList.contains('hidden'), true);
    assert.equal(els.download.disabled, true);
    assert.equal(els.progress.classList.contains('hidden'), false);
    assert.equal(els.progressLabel.textContent, 'Starting the download…');

    // A second press — a real double click, or a programmatic one — starts nothing.
    press(els);
    press(els);
    assert.equal(presses, 1);

    paintWhatsNewDownload(downloading(40, 100));
    assert.equal(els.progressLabel.textContent, 'Downloading 40%');
    assert.equal(els.progressTrack.classList.contains('hidden'), false);
    assert.equal(els.progressTrack.classList.contains('unsized'), false);
    assert.equal(els.progressFill.style.width, '40%');

    paintWhatsNewDownload({ state: 'installing', version: '0.4.6', file: 'setup.exe' });
    assert.equal(els.progressLabel.textContent, 'Installing…');
    assert.equal(els.progressTrack.classList.contains('unsized'), true);

    // The installer never came: the message stays, and Download is back for the retry.
    paintWhatsNewDownload({ state: 'error', version: '0.4.6', message: 'no route' });
    assert.equal(els.progressTrack.classList.contains('hidden'), true);
    assert.match(els.progressLabel.textContent, /no route/);
    assert.equal(els.download.classList.contains('hidden'), false);
    assert.equal(els.download.disabled, false);
  } finally {
    restore();
  }
});

test('a dialog that offers no download says nothing about one running elsewhere', () => {
  const { els, restore } = dialog();
  try {
    presentWhatsNew(els, whatsNewForInstall(view()), { onClose: () => {} });
    paintWhatsNewDownload(downloading(40, 100));
    assert.equal(els.progress.classList.contains('hidden'), true);
    assert.equal(els.download.classList.contains('hidden'), true);

    // …and closing the dialog detaches it from the progress stream.
    closeWhatsNew(els);
    paintWhatsNewDownload(downloading(80, 100));
    assert.equal(els.progressLabel.textContent, '');
  } finally {
    restore();
  }
});
