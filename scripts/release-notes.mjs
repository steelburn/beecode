// Prints one release's CHANGELOG section, ready to be a GitHub release body.
//
// The release workflow runs it (`node scripts/release-notes.mjs v0.4.2 > notes.md`) so the
// published notes are the changelog entry itself, written by the release commit, instead of a
// second copy that drifts. The `## [x.y.z] - date` heading is dropped: the release title
// already carries the version. The section is CRLF in the file and LF on the way out, and it
// runs to the next `## [`, so a version must match exactly (`0.4.2` does not match `0.4.20`).
//
// Usage: node scripts/release-notes.mjs v<version> [path/to/CHANGELOG.md]
import fs from 'node:fs';
import path from 'node:path';

const tag = process.argv[2] ?? '';
const version = tag.replace(/^v/, '');
if (!version) {
  console.error('usage: node scripts/release-notes.mjs v<version> [CHANGELOG.md]');
  process.exit(1);
}

const file = process.argv[3] ?? path.join(process.cwd(), 'CHANGELOG.md');
const lines = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');

const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
if (start < 0) {
  console.error(`${file}: no '## [${version}]' section — is the version released?`);
  process.exit(1);
}
let end = lines.findIndex((l, i) => i > start && l.startsWith('## ['));
if (end < 0) end = lines.length;

const body = lines.slice(start + 1, end).join('\n').trim();
if (!body) {
  console.error(`${file}: '## [${version}]' has no entries under it`);
  process.exit(1);
}
process.stdout.write(body + '\n');
