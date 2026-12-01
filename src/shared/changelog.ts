/**
 * Changelog reading. The build ships CHANGELOG.md next to the bundles, and two surfaces want
 * slices of it: the "What's new" dialog — shown the first time a build runs, and again when
 * someone asks — and the update notice, which wants the changes of the release it is offering.
 * Nothing here touches the file system or the network: markdown in, sections out, plus the
 * question "which of these are newer than the version the user last saw", so the interesting
 * part is testable without Electron.
 */

import { compareVersions } from './update';

export interface ChangelogEntry {
  /** The version the heading names, e.g. `0.1.6`. Brackets and any `v` prefix are gone. */
  version: string;
  /** The date the heading carries (`2026-12-01`), or '' when it carries none. */
  date: string;
  /** The section body, verbatim markdown, without the heading line. */
  body: string;
}

/** What the renderer renders: the slice to show, and the whole log behind it. */
export interface WhatsNewPayload {
  /** The version this build is (`app.getVersion()`), not the newest published one. */
  currentVersion: string;
  /** The version whose changes were last put in front of the user; null on a first install. */
  previousVersion: string | null;
  /** Changes the user has not seen, newest first. Empty when the log has nothing for them. */
  entries: ChangelogEntry[];
  /** Every section this build carries, newest first — the complete changelog. */
  all: ChangelogEntry[];
}

/** The same payload with the one decision only the main process can make. */
export interface WhatsNewView extends WhatsNewPayload {
  /** True when the changes since `previousVersion` have not been shown yet. */
  show: boolean;
}

/**
 * A release heading is `## [0.1.6] - 2026-12-01`; `[Unreleased]`, a bare `## 0.1.6` and any
 * other `##` prose are all accepted shapes, and only a heading that names a version becomes
 * an entry. `### Added` and deeper headings stay inside the body they belong to.
 */
const RELEASE_HEADING = /^##(?!#)\s+(.+)$/;
const VERSION_IN_HEADING = /^\[?v?([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)\]?/;
const DATE_IN_HEADING = /(\d{4}-\d{2}-\d{2})/;

/** Read CHANGELOG.md into sections, in file order (newest first in practice). */
export function parseChangelog(markdown: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  let heading: { version: string; date: string } | null = null;
  let body: string[] = [];

  const flush = (): void => {
    if (!heading) return;
    entries.push({ version: heading.version, date: heading.date, body: body.join('\n').trim() });
    heading = null;
    body = [];
  };

  for (const line of markdown.split(/\r?\n/)) {
    const match = RELEASE_HEADING.exec(line);
    if (!match) {
      // Text before the first release heading (the `# Changelog` preamble) belongs to nobody.
      if (heading) body.push(line);
      continue;
    }
    flush();
    heading = readHeading(match[1]);
  }
  flush();
  return entries;
}

function readHeading(text: string): { version: string; date: string } | null {
  const version = VERSION_IN_HEADING.exec(text.trim());
  if (!version) return null;
  const date = DATE_IN_HEADING.exec(text);
  return { version: version[1], date: date ? date[1] : '' };
}

/**
 * The sections a user has not seen yet: newer than `fromVersion`, and no newer than the build
 * that is running. With no `fromVersion` (a first install) it is the section for `toVersion`
 * alone — a fresh install has no "since", and the whole log would bury the one release that
 * matters; the dialog offers the complete log separately.
 *
 * A version the log does not know at all (a dev build, a tag that was never written up) yields
 * the newest section rather than nothing, so an install after an unwritten release still says
 * something; a version it *does* know and has nothing new for yields nothing, which is the
 * honest answer.
 */
export function changesSince(
  entries: ChangelogEntry[],
  fromVersion: string | null,
  toVersion: string,
): ChangelogEntry[] {
  if (!fromVersion) {
    const exact = entries.filter((entry) => compareVersions(entry.version, toVersion) === 0);
    return exact.length > 0 ? exact : entries.slice(0, 1);
  }
  const unseen = entries.filter(
    (entry) =>
      compareVersions(entry.version, fromVersion) > 0 &&
      compareVersions(entry.version, toVersion) <= 0,
  );
  if (unseen.length > 0) return unseen;
  // Nothing between the two, but the running version is not in the log either: the release that
  // shipped it was never written up, so the newest section is the closest thing to its notes.
  const logged = entries.some((entry) => compareVersions(entry.version, toVersion) === 0);
  return logged ? [] : entries.slice(0, 1);
}

/** One-line summary of the slice a dialog is showing, for its title or its log line. */
export function describeChanges(payload: WhatsNewPayload): string {
  const versions = payload.entries.map((entry) => entry.version);
  if (versions.length === 0) return `no changelog entries for ${payload.currentVersion}`;
  if (!payload.previousVersion) return `changelog for ${versions[0]}`;
  return `changelog since ${payload.previousVersion}: ${versions.join(', ')}`;
}
