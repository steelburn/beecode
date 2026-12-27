import type { AppInfo } from '../shared/bridge';
import { clear, h } from './dom';

/** Where the source and the releases live; the one link the page offers. */
export const REPO_URL = 'https://github.com/steelburn/beecode';

/**
 * What the About page asks the renderer around it to do. Every entry is an action the rest
 * of Settings already offers, so the page keeps no state of its own.
 */
export interface AboutCallbacks {
  /** Run the manual update check; the answer paints in the Updates card and the status line. */
  check(): void;
  /** Open the changelog, or the release notes of an update that is waiting to install. */
  notes(): void;
  /** Open the project page in the browser. */
  openRepo(): void;
}

/** One label/value line: what the app is made of, or where it keeps something. */
export interface AboutFact {
  label: string;
  value: string;
}

const PLATFORM_NAMES: Record<string, string> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
};

/**
 * What the app runs on, as the host reported it. Pure, so the wording is testable without a
 * window: the renderer only paints these rows.
 */
export function runtimeFacts(info: AppInfo | undefined): AboutFact[] {
  if (!info) return [];
  const platform = PLATFORM_NAMES[info.platform] ?? info.platform;
  return [
    { label: 'Version', value: info.version },
    { label: 'Electron', value: info.electron || '—' },
    { label: 'Chromium', value: info.chrome || '—' },
    { label: 'Node', value: info.node || '—' },
    { label: 'Platform', value: `${platform} · ${info.arch || '—'}` },
  ];
}

/**
 * Where beeCode keeps its files. The paths are shown, not opened: the file manager may only
 * be pointed at the workspace and the memory/media folders inside the config home
 * (main/revealTargets.ts), so a button here would be refused.
 */
export function folderFacts(info: AppInfo | undefined): AboutFact[] {
  if (!info) return [];
  const facts: AboutFact[] = [{ label: 'Config folder', value: info.home }];
  facts.push(
    info.workspace
      ? { label: 'Workspace', value: info.workspace }
      : { label: 'Workspace', value: 'not chosen yet' },
  );
  if (info.servicePid !== undefined) {
    facts.push({ label: 'Service', value: `pid ${info.servicePid}` });
  }
  return facts;
}

/** One label/value line of the Runtime and Folders cards. */
function factRow(fact: AboutFact): HTMLElement {
  return h(
    'div',
    { class: 'about-row' },
    h('span', { class: 'about-key', text: fact.label }),
    h('code', { class: 'about-value', text: fact.value, title: fact.value }),
  );
}

/**
 * Settings → About: what this build is, what it runs on and where it keeps its files.
 *
 * The Updates card is not part of this page: `renderUpdateSection` paints it, and the
 * settings dialog appends it below whatever this renders (see paintUpdates in main.ts).
 */
export function renderAbout(host: HTMLElement, info: AppInfo | undefined, cb: AboutCallbacks): void {
  // The dialog paints every section into the same host, so this one clears what the last
  // section left, exactly as renderAppearance and the other section renderers do.
  clear(host);
  const name = info?.name ?? 'beeCode';
  const version = info?.version;
  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: version ? `${name} ${version}` : name }),
      h('p', {
        class: 'sub',
        text:
          'An agentic desktop application. It watches and drives the applications you ' +
          'permit, and hands work to subagents when a task is better split up.',
      }),
      h(
        'div',
        { class: 'settings-actions' },
        h('button', {
          class: 'btn small',
          type: 'button',
          text: 'Check for updates',
          on: { click: () => cb.check() },
        }),
        h('button', {
          class: 'btn small',
          type: 'button',
          text: 'Release notes',
          on: { click: () => cb.notes() },
        }),
        h('button', {
          class: 'btn small',
          type: 'button',
          text: 'Source on GitHub',
          on: { click: () => cb.openRepo() },
        }),
      ),
    ),
  );

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Runtime' }),
      h('p', { class: 'sub', text: 'The build this window is running and what it is built on.' }),
      ...runtimeFacts(info).map(factRow),
    ),
  );

  host.append(
    h(
      'div',
      { class: 'card' },
      h('h4', { text: 'Folders' }),
      h('p', {
        class: 'sub',
        text: 'Config, sessions, skills and notes live in the config folder, not in the workspace.',
      }),
      ...folderFacts(info).map(factRow),
    ),
  );
}
