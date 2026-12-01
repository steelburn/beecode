/**
 * The "What's new" dialog — the one surface that shows changes: after an install or an update
 * (the sections since the version this app last ran), and on demand from Settings or from the
 * update badge, where it offers the release that is waiting to be installed.
 *
 * The builders are pure, so what the dialog *says* is testable without a DOM; `presentWhatsNew`
 * only paints what they produced and swaps in the complete log when asked.
 */

import type { ChangelogEntry, WhatsNewView } from '../shared/changelog';
import type { UpdateRelease } from '../shared/update';
import { renderMarkdown } from './dom';

/** One painted section: the heading's version and date, and its markdown body. */
export interface WhatsNewSection {
  version: string;
  date: string;
  body: string;
}

export interface WhatsNewModel {
  title: string;
  /** The line under the title: which version is running, and since when. */
  lead: string;
  /** The sections on screen — all of them, or the slice the user has not seen yet. */
  sections: WhatsNewSection[];
  /** The complete log, when `sections` is only a slice of it. */
  full?: WhatsNewSection[];
  /** Label of the primary button, or undefined when there is nothing to install. */
  download?: string;
}

export interface WhatsNewElements {
  backdrop: HTMLElement;
  title: HTMLElement;
  body: HTMLElement;
  full: HTMLButtonElement;
  download: HTMLButtonElement;
  close: HTMLButtonElement;
}

const toSection = (entry: ChangelogEntry): WhatsNewSection => ({
  version: entry.version,
  date: entry.date,
  body: entry.body,
});

/**
 * What an install or an update announces: the sections since the version that last ran. A
 * first install has no "since", so it shows the release it got and says so.
 */
export function whatsNewForInstall(view: WhatsNewView): WhatsNewModel {
  const count = view.entries.length;
  const title = view.previousVersion
    ? `What's new since ${view.previousVersion}`
    : `What's new in beeCode ${view.currentVersion}`;
  const lead = view.previousVersion
    ? `You are running beeCode ${view.currentVersion}, updated from ${view.previousVersion} — ` +
      `${count === 1 ? '1 release' : `${count} releases`} since then.`
    : `beeCode ${view.currentVersion} is installed. Here is what came with it.`;
  return { title, lead, sections: view.entries.map(toSection), full: view.all.map(toSection) };
}

/**
 * What the update notice shows: the notes of the release that is waiting, with the download
 * button that is the whole point of the dialog. `all` is the complete log, offered behind it.
 */
export function whatsNewForRelease(
  release: UpdateRelease,
  currentVersion: string,
  all: ChangelogEntry[],
): WhatsNewModel {
  const published = release.publishedAt.slice(0, 10);
  return {
    title: `beeCode ${release.version} is available`,
    lead: `You are running ${currentVersion}${published ? `; this release was published ${published}` : ''}.`,
    sections: [
      {
        version: release.version,
        date: published,
        body: release.notes.trim() || '_The release was published without notes — see the release page._',
      },
    ],
    full: all.map(toSection),
    download: `Download ${release.version}`,
  };
}

/** The complete log, for someone who asked to see it rather than being told. */
export function whatsNewForLog(view: WhatsNewView): WhatsNewModel {
  return {
    title: 'Changelog',
    lead: `${view.all.length === 1 ? '1 release' : `${view.all.length} releases`}, newest first — you are running beeCode ${view.currentVersion}.`,
    sections: view.all.map(toSection),
  };
}

/** Only offer the log behind the slice when the log actually holds more than it. */
export function hasFullLog(model: WhatsNewModel): boolean {
  return Boolean(model.full && model.full.length > model.sections.length);
}

export interface WhatsNewHandlers {
  /** The primary button was pressed; absent when the model carries no download. */
  onDownload?: () => void;
  onClose: () => void;
}

/**
 * Paint the dialog and show it. Everything a second press of "complete changelog" needs is in
 * the model, so no call has to go back over the bridge for it.
 */
export function presentWhatsNew(
  els: WhatsNewElements,
  model: WhatsNewModel,
  handlers: WhatsNewHandlers,
): void {
  const paint = (sections: WhatsNewSection[], title: string): void => {
    els.title.textContent = title;
    els.body.replaceChildren(leadLine(model.lead), ...sections.map(sectionBlock));
    els.body.scrollTop = 0;
  };

  paint(model.sections, model.title);

  const full = hasFullLog(model);
  els.full.classList.toggle('hidden', !full);
  els.full.textContent = 'See complete changelog';
  els.full.onclick = (): void => {
    paint(model.full ?? model.sections, 'Changelog');
    els.full.classList.add('hidden');
  };

  els.download.classList.toggle('hidden', !model.download);
  els.download.textContent = model.download ?? '';
  els.download.onclick = (): void => handlers.onDownload?.();

  els.close.onclick = (): void => handlers.onClose();
  els.backdrop.classList.remove('hidden');
  els.backdrop.hidden = false;
  els.close.focus();
}

export function closeWhatsNew(els: WhatsNewElements): void {
  els.backdrop.classList.add('hidden');
  els.backdrop.hidden = true;
  els.body.replaceChildren();
}

export function isWhatsNewOpen(els: WhatsNewElements): boolean {
  return !els.backdrop.classList.contains('hidden');
}

function leadLine(lead: string): HTMLElement {
  const element = document.createElement('p');
  element.className = 'whats-new-lead';
  element.textContent = lead;
  return element;
}

function sectionBlock(section: WhatsNewSection): HTMLElement {
  const block = document.createElement('section');
  block.className = 'whats-new-entry';

  const head = document.createElement('div');
  head.className = 'whats-new-head';
  const version = document.createElement('span');
  version.className = 'whats-new-version';
  version.textContent = section.version;
  head.append(version);
  if (section.date) {
    const date = document.createElement('span');
    date.className = 'whats-new-date';
    date.textContent = section.date;
    head.append(date);
  }

  const body = document.createElement('div');
  body.className = 'whats-new-text';
  body.innerHTML = renderMarkdown(section.body);

  block.append(head, body);
  return block;
}
