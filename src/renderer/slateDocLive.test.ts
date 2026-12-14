import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SlateSummary } from '../shared/protocol';
import {
  AutoLiveGate,
  parseSlateOrigins,
  docLiveFailed,
  docLiveHoldsLive,
  docLiveStripExternal,
  fileDocLiveTarget,
  galleryLiveUp,
  slateDocLiveTarget,
  slateLiveBoundsOf,
  type DocLiveTarget,
} from './slateDocLive';

/**
 * The document tab may only offer the live page where running it is possible and permitted:
 * an html slate version, in Preview, of the session whose slates the renderer holds — or a
 * plain workspace .html file, in Preview, whose text the tab already holds. These tests pin
 * that down, because the alternative is a Run button whose only outcome is a refusal from the
 * host.
 */

const session = 'session-1';
const path = `/work/demo/.beecode/slates/${session}/slides/003-slides.html`;

function summary(overrides: Partial<SlateSummary> = {}): SlateSummary {
  return {
    id: 'slides',
    title: 'Slides',
    kind: 'html',
    current: 3,
    versions: [],
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('an html slate shown as Preview is a live target', () => {
  assert.deepEqual(
    slateDocLiveTarget(path, 'rendered', {
      sessionId: session,
      slates: [summary({ live: true, origins: ['https://api.example.com'] })],
    }),
    {
      kind: 'slate',
      sessionId: session,
      id: 'slides',
      version: 3,
      allowed: true,
      origins: ['https://api.example.com'],
    },
  );
});

test('a slate nobody agreed to is still a target — the tab has to be able to ask', () => {
  const target = slateDocLiveTarget(path, 'rendered', { sessionId: session, slates: [summary()] });
  assert.equal(target?.allowed, false);
  assert.deepEqual(target?.origins, []);
});

test('the code view has no page to cover, so it runs nothing', () => {
  assert.equal(
    slateDocLiveTarget(path, 'source', { sessionId: session, slates: [summary({ live: true })] }),
    undefined,
  );
});

test('only markup can run: a markdown or csv version is not a live target', () => {
  const markdown = `/work/demo/.beecode/slates/${session}/slides/003-slides.md`;
  assert.equal(
    slateDocLiveTarget(markdown, 'rendered', { sessionId: session, slates: [summary({ live: true })] }),
    undefined,
  );
});

test('a tab whose session is not the one on screen runs nothing', () => {
  assert.equal(
    slateDocLiveTarget(path, 'rendered', { sessionId: 'session-2', slates: [summary({ live: true })] }),
    undefined,
  );
  assert.equal(
    slateDocLiveTarget(path, 'rendered', { sessionId: undefined, slates: [summary({ live: true })] }),
    undefined,
  );
});

test('without a summary the consent is unknown, so there is nothing to offer', () => {
  assert.equal(slateDocLiveTarget(path, 'rendered', { sessionId: session, slates: [] }), undefined);
});

test('an ordinary file in the workspace is not a live target', () => {
  assert.equal(
    slateDocLiveTarget('/work/demo/slides.html', 'rendered', {
      sessionId: session,
      slates: [summary({ live: true })],
    }),
    undefined,
  );
});

test('a gallery tile has a way out to the browser only while its own page is up', () => {
  // A slate is run from its tile ("Run v1"), not from a document tab, so the tile is where the
  // loopback page has to be reachable from the user's own browser — and only while it exists.
  const live = { visible: true, sessionId: session, slateId: 'slides', version: 3 };
  assert.equal(galleryLiveUp(live, 'slides'), true);
  assert.equal(galleryLiveUp({ ...live, visible: false }, 'slides'), false);
  assert.equal(galleryLiveUp({ ...live, slateId: 'other' }, 'slides'), false);
  assert.equal(galleryLiveUp(undefined, 'slides'), false);
});

test('the live page belongs to a tab only for the same session, slate and version', () => {
  const target = slateDocLiveTarget(path, 'rendered', { sessionId: session, slates: [summary()] });
  const live = { visible: true, sessionId: session, slateId: 'slides', version: 3 };
  assert.equal(docLiveHoldsLive(live, target), true);
  // A new version is a different page: the tab of v2 must not move or keep the v3 page.
  assert.equal(docLiveHoldsLive({ ...live, version: 4 }, target), false);
  assert.equal(docLiveHoldsLive({ ...live, slateId: 'other' }, target), false);
  assert.equal(docLiveHoldsLive({ ...live, sessionId: 'session-2' }, target), false);
  assert.equal(docLiveHoldsLive({ ...live, visible: false }, target), false);
  assert.equal(docLiveHoldsLive(undefined, target), false);
  assert.equal(docLiveHoldsLive(live, undefined), false);
});

test('the automatic mode offers open-in-browser from the strip, because it hides the bar', () => {
  // The live bar is where "open in browser" lives, and features.slateLiveByDefault hides that
  // bar as soon as the page is up — so the strip has to offer the button itself, and only while
  // there is a page up to send to the user's own browser.
  const target = slateDocLiveTarget(path, 'rendered', { sessionId: session, slates: [summary()] });
  const live = { visible: true, sessionId: session, slateId: 'slides', version: 3 };
  assert.equal(docLiveStripExternal(live, target, true), true);
  // Without the automatic mode the bar is on screen and is the one place the button belongs.
  assert.equal(docLiveStripExternal(live, target, false), false);
  // Nothing up means nothing to send: no loopback address exists until the page is served.
  assert.equal(docLiveStripExternal({ ...live, visible: false }, target, true), false);
  assert.equal(docLiveStripExternal(undefined, target, true), false);
  // Another tab's page, and a tab with no page of its own, offer nothing.
  assert.equal(docLiveStripExternal({ ...live, version: 4 }, target, true), false);
  assert.equal(docLiveStripExternal(live, undefined, true), false);
});

test('a refused live page is reported to the tab it was for, not to every tab', () => {
  const target = slateDocLiveTarget(path, 'rendered', { sessionId: session, slates: [summary()] });
  const failed = {
    visible: false,
    sessionId: session,
    slateId: 'slides',
    version: 3,
    error: 'ERR_ABORTED (-3)',
  };
  assert.equal(docLiveFailed(failed, target), true);
  // The host runs one page at a time: someone else's refusal is not this tab's news.
  assert.equal(docLiveFailed({ ...failed, slateId: 'other' }, target), false);
  assert.equal(docLiveFailed({ ...failed, version: 4 }, target), false);
  assert.equal(docLiveFailed({ ...failed, sessionId: 'session-2' }, target), false);
  // A page that is up, or a state with no reason in it, is not a failure to report.
  assert.equal(docLiveFailed({ ...failed, visible: true }, target), false);
  assert.equal(docLiveFailed({ ...failed, error: '' }, target), false);
  assert.equal(docLiveFailed(undefined, target), false);
  assert.equal(docLiveFailed(failed, undefined), false);
});

test('a DOM rect becomes the window rectangle the native view is placed on', () => {
  assert.deepEqual(slateLiveBoundsOf({ left: 10.4, top: 20.6, width: 300.5, height: 199.2 }), {
    x: 10,
    y: 21,
    width: 301,
    height: 199,
  });
});

test('origins are typed one per line or comma-separated', () => {
  assert.deepEqual(
    parseSlateOrigins(' https://a.example.com\nhttps://b.example.com, https://c.example.com '),
    ['https://a.example.com', 'https://b.example.com', 'https://c.example.com'],
  );
  assert.deepEqual(parseSlateOrigins('   '), []);
});

test('a plain workspace html file is a live target in Preview', () => {
  const html = '<div id="app"></div><script>render()</script>';
  assert.deepEqual(fileDocLiveTarget('notes/demo.html', 'rendered', html), {
    kind: 'file',
    path: 'notes/demo.html',
    text: html,
    origins: [],
  });
  // .htm counts, and a Windows path is a path like any other.
  assert.equal(fileDocLiveTarget('C:\\work\\demo.htm', 'rendered', '<p>x</p>')?.kind, 'file');
  // What the user typed for the last run comes back with the target, so a repaint keeps it.
  assert.deepEqual(
    fileDocLiveTarget('notes/demo.html', 'rendered', html, {
      origins: ['https://api.example.com'],
    })?.origins,
    ['https://api.example.com'],
  );
});

test('a file is offered live only where there is a page to run', () => {
  const html = '<div id="app"></div>';
  // Code shows the source a reader can already read; that needs no sandbox.
  assert.equal(fileDocLiveTarget('notes/demo.html', 'source', html), undefined);
  assert.equal(fileDocLiveTarget('notes/readme.md', 'rendered', '# notes'), undefined);
  assert.equal(fileDocLiveTarget('notes/demo.html', 'rendered', ''), undefined);
  assert.equal(fileDocLiveTarget('notes/demo.html', 'rendered', null), undefined);
  assert.equal(fileDocLiveTarget('notes/demo.html', 'rendered', html, { binary: true }), undefined);
  // Above the host's own limit the bar could only ever refuse, so it is not offered at all.
  assert.equal(
    fileDocLiveTarget('notes/demo.html', 'rendered', 'x'.repeat(4 * 1024 * 1024 + 1)),
    undefined,
  );
});

test('a slate version is never offered as a plain file', () => {
  // The slate target carries the consent the store remembers; a file target carries none.
  assert.equal(fileDocLiveTarget(path, 'rendered', '<p>x</p>'), undefined);
});

test('the live page of a file belongs to the tab showing that file', () => {
  const target = fileDocLiveTarget('notes/demo.html', 'rendered', '<p>x</p>');
  const live = { visible: true, filePath: 'notes/demo.html' };
  assert.equal(docLiveHoldsLive(live, target), true);
  assert.equal(docLiveHoldsLive({ ...live, filePath: 'notes/other.html' }, target), false);
  assert.equal(docLiveHoldsLive({ ...live, visible: false }, target), false);
  // The host runs one page at a time: a slate page on screen is not this file's, and a file's
  // page is not a slate tab's — neither may claim the rectangle the other one holds.
  const slate = slateDocLiveTarget(path, 'rendered', { sessionId: session, slates: [summary()] });
  assert.equal(docLiveHoldsLive(live, slate), false);
  assert.equal(
    docLiveHoldsLive({ visible: true, sessionId: session, slateId: 'slides', version: 3 }, target),
    false,
  );
});

const DEMO: DocLiveTarget = {
  kind: 'slate',
  sessionId: 'session-1',
  id: 'demo',
  version: 1,
  allowed: true,
  origins: [],
};
/** The version file of DEMO, as the tab's path — what a closing tab releases. */
const DEMO_PATH = 'C:\\w\\.beecode\\slates\\session-1\\demo\\001-demo.html';

test('a slate is started by its first paint and not by the repaints after it', () => {
  const gate = new AutoLiveGate();
  assert.equal(gate.claim(DEMO, false), true, 'the tab paints and starts its own page');
  assert.equal(gate.claim(DEMO, false), false, 'a repaint may not start a second one');
});

test('a page the user stopped is not put back by a repaint, but the switch opens it', () => {
  const gate = new AutoLiveGate();
  assert.equal(gate.claim(DEMO, false), true);
  gate.stop(DEMO);
  assert.equal(gate.claim(DEMO, false), false, 'the repaint leaves the stopped page alone');
  gate.resume(DEMO);
  assert.equal(gate.claim(DEMO, false), true, 'the switch is a fresh request');
});

test('a slate closed and opened again runs live the way the first tab did', () => {
  // The regression: the latch outlived the tab, so a slate that had been live once could
  // never be live again — no matter how often it was reopened.
  const gate = new AutoLiveGate();
  assert.equal(gate.claim(DEMO, false), true, 'the first tab starts its page');
  gate.release(DEMO_PATH);
  assert.equal(gate.claim(DEMO, false), true, 'the tab opened after it starts as well');

  // And the same for a page the user closed by hand before the tab went away.
  gate.stop(DEMO);
  assert.equal(gate.claim(DEMO, false), false);
  gate.release(DEMO_PATH);
  assert.equal(gate.claim(DEMO, false), true);
});

test('a page that is up owes nothing, so losing it lets the next paint start it again', () => {
  const gate = new AutoLiveGate();
  assert.equal(gate.claim(DEMO, false), true, 'the start is on its way');
  assert.equal(gate.claim(DEMO, true), false, 'a page that is up starts nothing');
  assert.equal(gate.claim(DEMO, false), true, 'it went away, so it may come back');
});

test('a second version of the same slate is a different page', () => {
  const gate = new AutoLiveGate();
  assert.equal(gate.claim(DEMO, false), true);
  assert.equal(gate.claim({ ...DEMO, version: 2 }, false), true);
  assert.equal(gate.claim({ ...DEMO, version: 2 }, false), false);
});

test('a plain html file is remembered per path, and released the same way', () => {
  const gate = new AutoLiveGate();
  const page = (path: string): DocLiveTarget => ({ kind: 'file', path, text: '', origins: [] });
  const notes = page('C:\\w\\notes.html');
  assert.equal(gate.claim(notes, false), true);
  assert.equal(gate.claim(page('C:\\w\\other.html'), false), true);
  assert.equal(gate.claim(notes, false), false);
  gate.release('C:\\w\\notes.html');
  assert.equal(gate.claim(notes, false), true);
  // A path that names no slate and no page is simply nothing to forget.
  gate.release('C:\\w\\.beecode\\slates\\session-1\\demo\\notes.txt');
});
