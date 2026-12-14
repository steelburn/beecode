import { existsSync } from 'node:fs';
import { cp, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { SkillInfo } from '../../shared/protocol';
import { paths } from '../../shared/tools';

/** A skill as loaded from disk: metadata plus the markdown instructions. */
export interface SkillRecord {
  info: SkillInfo;
  /** Markdown body with the YAML front matter stripped. */
  body: string;
}

export interface SkillScanOptions {
  cwd: string;
  /** Extra roots from config (`skills.dirs`); relative paths resolve against `cwd`. */
  extraDirs?: string[];
  /** Hard cap on a single SKILL.md so one file cannot flood the context window. */
  maxBytes?: number;
}

/** A skill authored in place — what the agent's `skill_create` tool hands to the store. */
export interface SkillCreateInput {
  name: string;
  description?: string;
  /** Markdown playbook: the instructions the model follows when it loads the skill. */
  body: string;
  /** Replace an existing user skill of the same name (default: refuse rather than clobber). */
  overwrite?: boolean;
}

/**
 * An edit to an installed skill — what `skill.author` hands to the store.
 *
 * Only a name travels: the file to write is the one the last scan found, so a project skill
 * stays in the project and no caller can aim a write outside the scanned roots.
 */
export interface SkillAuthorInput {
  name: string;
  /** The markdown playbook — the body `skill.read` handed out, front matter excluded. */
  body: string;
  /** Replace the one-line summary; the stored description stays when omitted. */
  description?: string;
}

interface SkillRoot {
  dir: string;
  source: 'user' | 'project';
}

/** Default cap for a skill file (64 KiB is far more than a playbook needs). */
export const DEFAULT_SKILL_MAX_BYTES = 64 * 1024;

const CANDIDATE_FILES = ['SKILL.md', 'skill.md', 'README.md'];

/**
 * Discovers `SKILL.md` playbooks on disk and hands their instructions to the agent.
 *
 * Roots, in override order (later wins):
 *   ~/.beecode/skills/<name>/SKILL.md      (user)
 *   <cwd>/.beecode/skills/<name>/SKILL.md  (project)
 *   <extra dirs from config>               (project)
 *
 * A flat `<root>/<name>.md` works too. Front matter is a small `key: value` subset
 * (`name`, `description`) — no YAML parser is pulled in for that.
 */
/** Entry names of a directory, sorted; an unreadable or missing root simply contributes none. */
async function readDirNames(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort().slice(0, 200);
  } catch {
    return [];
  }
}

/** `mtime:kind` stamp used by the root fingerprint. */
async function statStamp(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${Math.round(info.mtimeMs)}:${info.isDirectory() ? 'd' : 'f'}`;
  } catch {
    return '?';
  }
}

export class SkillStore {
  private skills = new Map<string, SkillRecord>();
  private scannedCwd = '';
  /** Digest of the roots at the last scan; a change means a skill appeared or changed on disk. */
  private scannedPrint = '';

  /** Re-scans every root. Cheap enough to run once per session/tool call. */
  async load(options: SkillScanOptions): Promise<SkillInfo[]> {
    const print = await this.fingerprint(options);
    const maxBytes = options.maxBytes ?? DEFAULT_SKILL_MAX_BYTES;
    const found = new Map<string, SkillRecord>();
    for (const root of this.roots(options)) {
      for (const record of await scanRoot(root, maxBytes)) {
        // Later roots are more specific, so a project skill overrides a user one.
        found.set(record.info.name, record);
      }
    }
    this.skills = found;
    this.scannedCwd = options.cwd;
    this.scannedPrint = print;
    return this.list();
  }

  /**
   * Scans only when the working directory, the root set or the files in the roots changed since
   * the last scan — so a skill installed while a session runs is picked up by the next step.
   */
  async ensure(options: SkillScanOptions): Promise<SkillInfo[]> {
    if (this.scannedCwd === options.cwd && this.scannedPrint === (await this.fingerprint(options))) {
      return this.list();
    }
    return this.load(options);
  }

  /**
   * Cheap digest of every root: the directory, each entry's name/kind/mtime and, for a skill
   * folder, the same one level deeper. Installing, editing or removing a skill changes it.
   */
  private async fingerprint(options: SkillScanOptions): Promise<string> {
    const parts: string[] = [];
    for (const root of this.roots(options)) {
      const entries: string[] = [];
      for (const name of await readDirNames(root.dir)) {
        const dir = join(root.dir, name);
        const stamp = await statStamp(dir);
        entries.push(`${name}=${stamp}`);
        if (stamp.endsWith(':d')) {
          const inner: string[] = [];
          for (const child of await readDirNames(dir)) {
            inner.push(`${child}=${await statStamp(join(dir, child))}`);
          }
          entries.push(`{${inner.join(',')}}`);
        }
      }
      parts.push(`${root.dir}@${await statStamp(root.dir)}[${entries.join(',')}]`);
    }
    return parts.join('|');
  }

  list(): SkillInfo[] {
    return [...this.skills.values()]
      .map((record) => record.info)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): SkillRecord | undefined {
    const key = slug(name);
    const direct = this.skills.get(key);
    if (direct) return direct;
    const lowered = name.trim().toLowerCase();
    return [...this.skills.values()].find((record) => record.info.name === lowered);
  }

  /**
   * Deletes one installed skill and re-scans.
   *
   * The target is the folder that holds the `SKILL.md` — so scripts and references next
   * to it go too — or the `.md` file itself for a skill that sits flat in a root. Only a
   * path inside a scan root is ever removed: a name that vanished since the last scan, or a
   * record pointing somewhere else, is refused instead of guessed at.
   */
  async remove(name: string, options: SkillScanOptions): Promise<{ removed: string; skills: SkillInfo[] }> {
    const record = this.get(name);
    if (!record) throw new Error(`no skill named "${name}"`);

    const file = resolve(record.info.path);
    const folder = dirname(file);
    const root = this.roots(options).find((entry) => within(entry.dir, file));
    if (!root) throw new Error(`"${name}" lives outside the skill folders — refusing to delete it`);

    const target = folder === resolve(root.dir) ? file : folder;
    await rm(target, { recursive: true, force: true });
    return { removed: target, skills: await this.load(options) };
  }

  /**
   * Copies a project skill into the user root, so it follows every workspace.
   *
   * The whole folder that holds the `SKILL.md` is copied — scripts and references come
   * along — to `~/.beecode/skills/<name>`. An existing global skill of the same name is
   * replaced only when `overwrite` is set, and it is deleted first so no stale file
   * survives the copy. A skill that already lives in the user root is refused instead of
   * being copied onto itself, and so is a record that points outside every scan root.
   */
  async promote(
    name: string,
    options: SkillScanOptions,
    opts: { overwrite?: boolean } = {},
  ): Promise<{ name: string; path: string; skills: SkillInfo[] }> {
    // Resolve the name against the disk, not the last scan: a skill added since then is
    // promotable without waiting for a reload.
    await this.load(options);
    const record = this.get(name);
    if (!record) throw new Error(`no skill named "${name}"`);

    const file = resolve(record.info.path);
    const root = this.roots(options).find((entry) => within(entry.dir, file));
    if (!root) throw new Error(`"${name}" is outside the skill folders — refusing to copy it`);
    if (root.source === 'user') {
      throw new Error(`"${record.info.name}" is already global in ${root.dir}`);
    }

    const targetRoot = join(paths().home, 'skills');
    const target = join(targetRoot, slug(record.info.name));
    if (existsSync(target)) {
      if (!opts.overwrite) {
        throw new Error(`a global skill named "${record.info.name}" already exists`);
      }
      await rm(target, { recursive: true, force: true });
    }
    await mkdir(targetRoot, { recursive: true });

    if (dirname(file) === resolve(root.dir)) {
      // A flat `<root>/<name>.md` becomes `<user>/skills/<name>/SKILL.md`.
      await mkdir(target, { recursive: true });
      await copyFile(file, join(target, 'SKILL.md'));
    } else {
      await cp(dirname(file), target, { recursive: true });
    }

    const skills = await this.load(options);
    return { name: record.info.name, path: join(target, 'SKILL.md'), skills };
  }

  /**
   * Writes a skill that was just authored into the user root as `<user>/skills/<name>/SKILL.md`.
   *
   * Installing copies somebody else's folder in; authoring writes one here. Keeping the write in
   * the store means the front matter, the folder layout and the size cap stay exactly the shape
   * the scanner accepts — and the rescan at the end makes the skill loadable in the same turn.
   * The name is slugified, because it doubles as the `skill` tool argument.
   */
  async create(
    input: SkillCreateInput,
    options: SkillScanOptions,
  ): Promise<{ name: string; path: string; overwritten: boolean; skills: SkillInfo[] }> {
    const name = slug(input.name);
    const body = input.body.replace(/\r\n/g, '\n').trim();
    if (!body) throw new Error('a skill needs instructions — the body the model follows');

    const text = skillFile(name, input.description, body);
    const maxBytes = options.maxBytes ?? DEFAULT_SKILL_MAX_BYTES;
    if (text.length > maxBytes) {
      throw new Error(
        `a skill of ${text.length} bytes is over the ${maxBytes}-byte cap — shorten the instructions`,
      );
    }

    const targetRoot = join(paths().home, 'skills');
    const target = join(targetRoot, name);
    const overwritten = existsSync(target);
    if (overwritten && !input.overwrite) {
      throw new Error(
        `a global skill named "${name}" already exists — pass overwrite to replace it`,
      );
    }
    if (overwritten) await rm(target, { recursive: true, force: true });
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'SKILL.md'), text, 'utf8');

    const skills = await this.load(options);
    return { name, path: join(target, 'SKILL.md'), overwritten, skills };
  }

  /**
   * Rewrites an installed skill's playbook where it already lives.
   *
   * The path comes from the scan, never from the caller: a project skill is saved back into the
   * project, a user skill into `~/.beecode/skills`. A folder the scan only found through its
   * `README.md` gains a `SKILL.md` beside it rather than having somebody's README shredded —
   * `SKILL.md` wins the candidate order, so the folder then reads from the new file. A name no
   * root matched falls through to `create` in the user root, which makes "save this playbook
   * as X" a single call from the editor.
   */
  async author(
    input: SkillAuthorInput,
    options: SkillScanOptions,
  ): Promise<{ skill: SkillInfo; content: string; created: boolean; skills: SkillInfo[] }> {
    const body = input.body.replace(/\r\n/g, '\n').trim();
    if (!body) throw new Error('a skill needs instructions — the body the model follows');

    await this.load(options);
    const record = this.get(input.name);

    if (!record) {
      const made = await this.create(
        { name: input.name, description: input.description, body },
        options,
      );
      const created = this.get(made.name)?.info;
      if (!created) throw new Error(`skill "${input.name}" could not be read back after saving`);
      return { skill: created, content: body, created: true, skills: made.skills };
    }

    const text = skillFile(record.info.name, input.description ?? record.info.description, body);
    const maxBytes = options.maxBytes ?? DEFAULT_SKILL_MAX_BYTES;
    if (text.length > maxBytes) {
      throw new Error(
        `the playbook is ${text.length} bytes, over the ${maxBytes}-byte cap — shorten it`,
      );
    }

    const target = /^readme\.md$/i.test(basename(record.info.path))
      ? join(dirname(record.info.path), 'SKILL.md')
      : record.info.path;
    await writeFile(target, text, 'utf8');

    const skills = await this.load(options);
    const skill = this.get(record.info.name)?.info;
    if (!skill) throw new Error(`skill "${record.info.name}" could not be read back after saving`);
    return { skill, content: body, created: false, skills };
  }

  /** System-prompt section; empty string when no skill is installed. */
  describe(): string {
    const skills = this.list();
    if (!skills.length) return '';
    const lines = [
      '## Skills',
      'Reusable playbooks are installed on disk. When one matches the task, call the',
      '`skill` tool with its name FIRST and follow the returned instructions.',
      '',
      ...skills.map((skill) => `- ${skill.name} (${skill.source}) — ${skill.description}`),
    ];
    return lines.join('\n');
  }

  private roots(options: SkillScanOptions): SkillRoot[] {
    const roots: SkillRoot[] = [{ dir: join(paths().home, 'skills'), source: 'user' }];
    roots.push({ dir: join(options.cwd, '.beecode', 'skills'), source: 'project' });
    for (const dir of options.extraDirs ?? []) {
      const trimmed = (dir ?? '').trim();
      if (trimmed) roots.push({ dir: resolve(options.cwd, trimmed), source: 'project' });
    }
    return roots;
  }
}

async function scanRoot(root: SkillRoot, maxBytes: number): Promise<SkillRecord[]> {
  let entries;
  try {
    entries = await readdir(root.dir, { withFileTypes: true });
  } catch {
    return []; // Missing root is normal: most users have no skills yet.
  }

  const records: SkillRecord[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const file = entry.isDirectory()
      ? findSkillFile(join(root.dir, entry.name))
      : entry.isFile() && entry.name.toLowerCase().endsWith('.md')
        ? join(root.dir, entry.name)
        : undefined;
    if (!file) continue;

    try {
      const text = await readFile(file, 'utf8');
      if (text.length > maxBytes) continue;
      const parsed = parseSkill(text, entry.name.replace(/\.md$/i, ''));
      records.push({
        info: {
          name: parsed.name,
          description: parsed.description,
          source: root.source,
          path: file,
        },
        body: parsed.body,
      });
    } catch {
      // An unreadable skill must never break discovery of the others.
    }
  }
  return records;
}

function findSkillFile(dir: string): string | undefined {
  for (const candidate of CANDIDATE_FILES) {
    const file = join(dir, candidate);
    if (existsSync(file)) return file;
  }
  return undefined;
}

/**
 * The inverse of `parseSkill`: the one `key: value` front matter the scanner reads, then the
 * playbook. The description is flattened to a single line because the parser reads line-wise.
 */
function skillFile(name: string, description: string | undefined, body: string): string {
  const summary = (description ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const head = ['---', `name: ${name}`];
  if (summary) head.push(`description: ${summary}`);
  head.push('---', '');
  return `${head.join('\n')}\n${body}\n`;
}

function parseSkill(text: string, fallbackName: string): { name: string; description: string; body: string } {
  const normalized = text.replace(/\r\n/g, '\n');
  let body = normalized;
  let name = '';
  let description = '';

  const front = /^---\n([\s\S]*?)\n---[ \t]*\n?/.exec(normalized);
  if (front) {
    body = normalized.slice(front[0].length);
    for (const line of front[1].split('\n')) {
      const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
      if (!match) continue;
      const key = match[1].toLowerCase();
      const value = match[2].trim().replace(/^["'](.*)["']$/, '$1');
      if (key === 'name' && value) name = value;
      else if (key === 'description' && value) description = value;
    }
  }

  const trimmedBody = body.trim();
  if (!name) {
    const heading = /^#\s+(.+)$/m.exec(trimmedBody);
    name = heading ? heading[1].trim() : fallbackName;
  }
  if (!description) description = firstParagraph(trimmedBody) || `${slug(name)} skill`;

  return { name: slug(name), description: truncate(description, 300), body: trimmedBody };
}

function firstParagraph(body: string): string {
  for (const block of body.split(/\n\s*\n/)) {
    const text = block.trim();
    if (!text || text.startsWith('#') || text.startsWith('```')) continue;
    return text.replace(/\s+/g, ' ');
  }
  return '';
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** True when `file` sits inside `dir` (or is `dir` itself). */
function within(dir: string, file: string): boolean {
  const rel = relative(resolve(dir), resolve(file));
  return !rel || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Skill names double as tool arguments, so they must be stable and URL-ish. */
export function slug(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[-_]+|[-_]+$/g, '') || 'skill'
  );
}
