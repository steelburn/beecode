import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { SkillInstallInput } from '../../shared/protocol';
import { parseSkillInstallCommand } from '../../shared/skillCommand';
import { beeCodeHome } from '../../shared/tools';
import { skillMarkdownUrls } from '../gallery';
import { downloadSkill, downloadSkillFile } from './download';
import {
  missingFilesWarning,
  missingSkillFiles,
  skillReferences,
  writeSkillProvenance,
} from './package';
import { slug } from './store';
import { readZip } from './zip';

/** Cap on a dropped file, in bytes: the same spirit as `skills.maxBytes`, but generous. */
const MAX_INSTALL_BYTES = 5 * 1024 * 1024;
/** How many sibling files one install may fetch, and how large any single one may be. */
const MAX_SIBLINGS = 16;
const MAX_SIBLING_BYTES = 1024 * 1024;

export interface InstallFile {
  /** Path relative to the skill folder. */
  path: string;
  data: Buffer | string;
}

/** `name:` from the front matter, else the first heading, else the file/folder name. */
export function skillNameFromMarkdown(text: string, fallback: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const named = front ? /^[ \t]*name[ \t]*:[ \t]*(.+)$/im.exec(front[1]) : null;
  if (named) return cleanup(named[1]);
  const heading = /^#[ \t]+(.+)$/m.exec(text);
  if (heading) return cleanup(heading[1]);
  const base = (fallback.split(/[\\/]/).pop() ?? '').replace(/\.(md|markdown|zip)$/i, '');
  return base && base.toLowerCase() !== 'skill' ? base : 'skill';
}

function cleanup(value: string): string {
  return value.trim().replace(/^["']|["']$/g, '').trim();
}

/** Resolve `rel` under `base`, refusing anything that escapes it. */
function safePath(base: string, rel: string): string {
  const target = resolve(base, rel.replace(/\\/g, '/'));
  const inside = relative(base, target);
  if (!inside || isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) {
    throw new Error(`refusing to write outside the skills folder: ${rel}`);
  }
  return target;
}

/** What an install produced: the folders it wrote and anything its package is missing. */
export interface SkillInstallOutcome {
  installed: string[];
  /** One line per incomplete package — loud, because its instructions will fail. */
  warnings: string[];
}

async function writeSkill(
  root: string,
  name: string,
  files: InstallFile[],
  source?: string,
): Promise<{ folder: string; warnings: string[] }> {
  const folder = slug(name);
  const dir = join(root, folder);
  for (const file of files) {
    const target = safePath(dir, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.data);
  }
  // A markdown-only skill whose instructions run `scripts/…` installs here and then fails
  // on first use. Record what is missing, and say so in the install result.
  const markdown = files.find((file) => /(^|\/)skill\.md$/i.test(file.path));
  const instructions = markdown ? (typeof markdown.data === 'string' ? markdown.data : markdown.data.toString('utf8')) : '';
  const missing = instructions ? missingSkillFiles(instructions, files.map((file) => file.path)) : [];
  await writeSkillProvenance(dir, {
    ...(source ? { source } : {}),
    installedAt: new Date().toISOString(),
    ...(missing.length ? { missing } : {}),
  });
  return { folder, warnings: missing.length ? [missingFilesWarning(folder, missing)] : [] };
}

/** Archive paths are attacker-controlled: normalize and drop anything suspicious. */
function cleanName(name: string): string | undefined {
  const normalized = name.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (!parts.length) return undefined;
  if (parts.some((part) => part === '..' || part === '.')) return undefined;
  return parts.join('/');
}

/**
 * The files a skill's markdown points at — `assets/ocean.mjs`, `references/ocean.md`, a
 * `requirements.txt` — live beside the `SKILL.md` in its repository. A markdown-only install
 * leaves them behind, and the model then follows instructions for a file that is not there, so
 * they are read from the same directory the markdown came from.
 *
 * A sibling that does not answer is not a failed install: whatever arrives is written beside the
 * markdown and `missingSkillFiles` still reports the rest.
 */
export async function fetchSkillSiblings(
  skillUrl: string,
  markdown: string,
  load: (url: string) => Promise<Buffer> = (url) => downloadSkillFile(url, { maxBytes: MAX_SIBLING_BYTES }),
): Promise<InstallFile[]> {
  const base = skillBaseUrl(skillUrl);
  if (!base) return [];
  const files: InstallFile[] = [];
  for (const rel of skillReferences(markdown).slice(0, MAX_SIBLINGS)) {
    let url: URL;
    try {
      url = new URL(rel, base);
    } catch {
      continue;
    }
    if (url.origin !== base.origin) continue;
    try {
      files.push({ path: rel, data: await load(url.toString()) });
    } catch {
      // Reported by `missingSkillFiles` once the folder is written.
    }
  }
  return files;
}

/**
 * The directory a skill's markdown lives in, as the URL its relative references resolve against.
 *
 * A `blob/` page on github.com is not the file — the raw host is — so the page URL is rewritten
 * rather than fetched; a URL that names no file at all is skipped entirely.
 */
function skillBaseUrl(skillUrl: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(skillUrl);
  } catch {
    return undefined;
  }
  if (url.hostname === 'github.com') {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[2] !== 'blob' || parts.length < 5) return undefined;
    return new URL(`https://raw.githubusercontent.com/${parts[0]}/${parts[1]}/${parts.slice(3).join('/')}`);
  }
  return url;
}

/**
 * Install skills from a dropped file.
 *
 * A `SKILL.md` installs as `~/.beecode/skills/<name>/SKILL.md`; a ZIP installs every
 * folder that carries a `SKILL.md`, keeping its files (scripts, references) alongside it.
 * Reads are read-only elsewhere, so this is the only write path into the skills roots and
 * it stays inside the user-level folder the loader already scans.
 */
export async function installSkills(
  input: SkillInstallInput,
  source?: string,
  siblings: InstallFile[] = [],
): Promise<SkillInstallOutcome> {
  const root = join(beeCodeHome(), 'skills');
  const installed: string[] = [];
  const warnings: string[] = [];
  const record = (written: { folder: string; warnings: string[] }): void => {
    installed.push(written.folder);
    warnings.push(...written.warnings);
  };

  // A pasted install line (`npx skills add owner/repo@slug`) names a repo rather than a file.
  // The gallery resolver already knows the `SKILL.md` layouts such a repo uses, so the line is
  // read back into repo + skill and its candidates are tried in that same order: the first one
  // that downloads is installed through the URL branch below, provenance and all.
  if (typeof input.command === 'string' && input.command.trim() && !input.text && !input.base64 && !input.url) {
    const command = parseSkillInstallCommand(input.command);
    if (!command) throw new Error('that is not an `npx skills add owner/repo[@slug]` line');
    const skill = command.skill ?? command.repo.split('/').pop() ?? '';
    const candidates = skillMarkdownUrls(command.repo, skill, command.path ? { path: command.path } : {});
    let failure: Error | undefined;
    for (const candidate of candidates) {
      try {
        return await installSkills({ url: candidate }, candidate);
      } catch (error) {
        failure = error as Error;
      }
    }
    throw new Error(`no installable SKILL.md in ${command.repo}${failure ? ` (${failure.message})` : ''}`);
  }

  // A URL install is downloaded first and then handed to the same code a dropped file
  // takes, so naming, validation and the /skills/<slug>/ layout cannot drift apart.
  if (typeof input.url === 'string' && input.url.trim() && !input.text && !input.base64) {
    const url = input.url.trim();
    const artifact = await downloadSkill(url);
    const text = artifact.data.toString('utf8');
    // A ZIP carries its own assets; a bare `SKILL.md` does not, so the files its instructions
    // point at are fetched from the same directory before anything is written.
    const extra = artifact.zip ? [] : await fetchSkillSiblings(url, text);
    return installSkills(
      artifact.zip
        ? { fileName: artifact.fileName, base64: artifact.data.toString('base64') }
        : { fileName: artifact.fileName, text },
      url,
      extra,
    );
  }

  if (typeof input.text === 'string' && input.text.trim()) {
    if (Buffer.byteLength(input.text) > MAX_INSTALL_BYTES) throw new Error('that skill file is too large');
    const name = skillNameFromMarkdown(input.text, input.fileName ?? '');
    record(
      await writeSkill(
        root,
        name,
        [{ path: 'SKILL.md', data: input.text }, ...siblings],
        source ?? input.fileName,
      ),
    );
    return { installed, warnings };
  }

  if (!input.base64) throw new Error('drop a SKILL.md file or a .zip archive');

  const buffer = Buffer.from(input.base64, 'base64');
  if (buffer.length > MAX_INSTALL_BYTES) throw new Error('that archive is too large');
  const entries = readZip(buffer)
    .map((entry) => ({ name: cleanName(entry.name), data: entry.data }))
    .filter((entry): entry is { name: string; data: Buffer } => Boolean(entry.name));
  const total = entries.reduce((sum, entry) => sum + entry.data.length, 0);
  if (total > MAX_INSTALL_BYTES) throw new Error('that archive expands beyond the install limit');

  // A skill is a folder holding a SKILL.md; the sibling files travel with it.
  const groups = new Map<string, Array<{ name: string; data: Buffer }>>();
  for (const entry of entries) {
    const parts = entry.name.split('/');
    const at = parts.findIndex((part) => part.toLowerCase() === 'skill.md');
    if (at < 0) continue;
    const dir = parts.slice(0, at).join('/');
    const bucket = groups.get(dir) ?? [];
    bucket.push(entry);
    groups.set(dir, bucket);
  }
  for (const entry of entries) {
    if (groups.size === 0) break;
    for (const [dir, bucket] of groups) {
      if (dir && entry.name.startsWith(`${dir}/`) && !bucket.some((file) => file.name === entry.name)) {
        bucket.push(entry);
      }
    }
  }

  if (groups.size) {
    for (const [dir, bucket] of groups) {
      const markdown = bucket.find((file) => file.name.toLowerCase().endsWith('skill.md'));
      const prefix = dir ? `${dir}/` : '';
      const files = bucket.map((file) => ({ path: file.name.slice(prefix.length), data: file.data }));
      const fallback = dir ? dir.split('/').pop() ?? '' : input.fileName ?? '';
      const name = skillNameFromMarkdown(markdown ? markdown.data.toString('utf8') : '', fallback);
      record(await writeSkill(root, name, files, source ?? input.fileName));
    }
    return { installed, warnings };
  }

  // No SKILL.md anywhere: a loose markdown file at the archive root is still a skill.
  const loose = entries.filter((entry) => !entry.name.includes('/') && /\.(md|markdown)$/i.test(entry.name));
  if (!loose.length) throw new Error('the archive holds no SKILL.md');
  for (const entry of loose) {
    const text = entry.data.toString('utf8');
    const name = skillNameFromMarkdown(text, entry.name);
    record(await writeSkill(root, name, [{ path: 'SKILL.md', data: entry.data }], source ?? input.fileName));
  }
  return { installed, warnings };
}
