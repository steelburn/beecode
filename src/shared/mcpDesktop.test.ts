import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  autoApprovable,
  desktopNotice,
  detectDesktopServer,
  readOnlyHonoured,
  type McpToolLike,
} from './mcpDesktop';

const tools = (...names: string[]): McpToolLike[] => names.map((name) => ({ name }));

test('detectDesktopServer: one input tool is enough', () => {
  const detection = detectDesktopServer('puppeteer', tools('click', 'navigate'));
  assert.equal(detection.desktop, true);
  assert.deepEqual(detection.hits, ['click']);
  assert.match(detection.reason ?? '', /pointer, the keyboard or the screen/);
});

test('detectDesktopServer: one screen tool is enough — a screenshot leaks what is on screen', () => {
  assert.equal(detectDesktopServer('vision', tools('screenshot')).desktop, true);
  assert.equal(detectDesktopServer('vision', tools('screen_capture')).desktop, true);
});

test('detectDesktopServer: a single window tool is not a desktop driver', () => {
  const detection = detectDesktopServer('windows', tools('list_windows'));
  assert.equal(detection.desktop, false);
  assert.deepEqual(detection.hits, []);
  assert.equal(detection.reason, undefined);
});

test('detectDesktopServer: two window tools are', () => {
  const detection = detectDesktopServer('windows', tools('list_windows', 'open_window'));
  assert.equal(detection.desktop, true);
  assert.deepEqual(detection.hits, ['list_windows', 'open_window']);
  assert.match(detection.reason ?? '', /manage desktop windows/);
});

test('detectDesktopServer: a family prefix is looked through', () => {
  // DeskDive spells its whole surface `desktop_*`; the prefix must not hide what the tool does.
  assert.equal(detectDesktopServer('mcp', tools('desktop_observe')).desktop, true);
  assert.equal(detectDesktopServer('mcp', tools('desktop_screenshot')).desktop, true);
  assert.equal(detectDesktopServer('mcp', tools('desktop_click')).desktop, true);
  // A prefixed name nothing recognises counts as a window tool, so one alone is not enough.
  assert.equal(detectDesktopServer('mcp', tools('desktop_frobnicate')).desktop, false);
  assert.equal(detectDesktopServer('mcp', tools('desktop_frobnicate', 'desktop_squash')).desktop, true);
});

test('detectDesktopServer: the server name alone is enough', () => {
  for (const server of ['cua-driver', 'cua', 'deskdive', 'computer-use', 'pyautogui', 'xdotool-mcp']) {
    const detection = detectDesktopServer(server, tools('list_tickets', 'create_ticket'));
    assert.equal(detection.desktop, true, `${server} should be recognised by name`);
    assert.match(detection.reason ?? '', /named after a computer-use driver/);
  }
});

test('detectDesktopServer: an ordinary server is left alone', () => {
  for (const [server, names] of [
    ['github', ['list_prs', 'get_file', 'create_issue']],
    ['ado', ['wit_query', 'repo_list', 'pipeline_run']],
    ['filesystem', ['read_file', 'write_file', 'list_directory']],
  ] as const) {
    const detection = detectDesktopServer(server, tools(...names));
    assert.equal(detection.desktop, false, `${server} must not be flagged`);
    assert.deepEqual(detection.hits, []);
  }
});

test('detectDesktopServer: name matching ignores case, separators and empties', () => {
  assert.equal(detectDesktopServer('Deck', tools('Left.Click')).desktop, true);
  assert.equal(detectDesktopServer('deck', tools('', '   ')).desktop, false);
  assert.equal(detectDesktopServer('deck', []).desktop, false);
});

test('readOnlyHonoured: a plain server keeps its own readOnlyHint', () => {
  const plain = detectDesktopServer('github', tools('get_file'));
  assert.equal(readOnlyHonoured(true, plain, undefined), true);
  assert.equal(readOnlyHonoured(false, plain, undefined), false);
});

test('readOnlyHonoured: a desktop driver grades its own homework', () => {
  const driver = detectDesktopServer('cua-driver', tools('click', 'get_window_state'));
  assert.equal(readOnlyHonoured(true, driver, undefined), false);
  assert.equal(readOnlyHonoured(true, driver, false), false);
  assert.equal(readOnlyHonoured(false, driver, true), false, 'a tool that never claimed read-only stays gated');
  assert.equal(readOnlyHonoured(true, driver, true), true, 'trustReadOnlyHint is the opt-in');
});

test('autoApprovable: desktop tools are never auto-approved unless trusted', () => {
  const plain = detectDesktopServer('github', tools('get_file'));
  const driver = detectDesktopServer('cua-driver', tools('click'));
  assert.equal(autoApprovable(plain, undefined), true);
  assert.equal(autoApprovable(driver, undefined), false);
  assert.equal(autoApprovable(driver, false), false);
  assert.equal(autoApprovable(driver, true), true);
});

test('desktopNotice: names the server, the tools and the way out', () => {
  const driver = detectDesktopServer('mcp', tools('click', 'type_text', 'press_key'));
  const notice = desktopNotice('mcp', driver);
  assert.match(notice, /on "mcp"/);
  assert.match(notice, /desktop/i);
  assert.match(notice, /"trustReadOnlyHint": true/);
  assert.match(notice, /`click`/);
});
