// Reads one release's CHANGELOG section — the body of that version's GitHub release.
//
// The release jobs run it (`node scripts/release-notes.mjs v0.4.2 > notes.md`) so the published
// notes are the changelog entry itself, written by the release commit, instead of a second
// copy that drifts. `scripts/publish-release.mjs` imports `releaseNotes` for the same reason.
//
// The `## [x.y.z] - date` heading is dropped — the release title already carries the version —
// and the section runs to the next `## [`. The version must match exactly, so `0.4.2` never
// reads `0.4.20`. The file is CRLF and the output is LF.
//
// Usage: node scripts/release-notes.mjs v<version> [path/to/CHANGELOG.md]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The Markdown body of one release, without its heading. Throws when the CHANGELOG has no such
 * section or the section is empty — both mean the version was never released.
 */
export function releaseNotes(tag, file = path.join(process.cwd(), 'CHANGELOG.md')) {
  const version = String(tag).replace(/^v/, '');
  if (!version) throw new Error('no version given');
  if (!fs.existsSync(file)) throw new Error(`${file}: not found`);

  const lines = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start < 0) throw new Error(`${file}: no '## [${version}]' section — is the version released?`);
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## ['));
  if (end < 0) end = lines.length;

  const body = lines.slice(start + 1, end).join('\n').trim();
  if (!body) throw new Error(`${file}: '## [${version}]' has no entries under it`);
  return body;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tag = process.argv[2] ?? '';
  try {
    if (!tag) throw new Error('usage: node scripts/release-notes.mjs v<version> [CHANGELOG.md]');
    process.stdout.write(releaseNotes(tag, process.argv[3] ?? undefined) + '\n');
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
