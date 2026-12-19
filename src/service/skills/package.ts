import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * A skill is a package, not a paragraph.
 *
 * A gallery entry whose `SKILL.md` says "run `scripts/thumbnail.py`" and "`pip install -r
 * requirements.txt`" is useless if only the markdown arrived: the model reads the
 * instructions, tries the script, and finds nothing — with no hint that the package was
 * incomplete. This module is the check that stops that being silent:
 *
 *   - the files a skill's instructions point at are extracted from the markdown;
 *   - whatever is not in the installed folder is reported as *missing*, at install time and
 *     again whenever the skill is handed to the model;
 *   - the source URL and install date are kept in a sidecar next to the skill, so the
 *     provenance of the instructions themselves is visible.
 */

/** Sidecar written beside a skill's `SKILL.md`. Never scanned as a skill: only `.md` is. */
export const SKILL_PROVENANCE_FILE = '.beecode-skill.json';

export interface SkillProvenance {
  /** The URL the skill was downloaded from, or the name of the dropped file. */
  source?: string;
  /** ISO instant of the install. */
  installedAt?: string;
  /** Files the instructions point at that were not in the package at install time. */
  missing?: string[];
}

/** The package manifests a skill can depend on — their absence is a broken skill too. */
const MANIFESTS = ['requirements.txt', 'package.json', 'pyproject.toml', 'environment.yml'];

/** The relative paths a skill's instructions tell the model to run or read. */
export function skillReferences(markdown: string): string[] {
  const found = new Set<string>();
  const pathPattern = /(?:^|[\s(`'"*/])((?:scripts|assets|references)\/[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]{1,5})/g;
  for (const match of markdown.matchAll(pathPattern)) found.add(normalise(match[1]));
  for (const manifest of MANIFESTS) {
    const escaped = manifest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[\\s(\`'"*/])${escaped}\\b`, 'i').test(markdown)) found.add(manifest);
  }
  return [...found].sort();
}

function normalise(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
}

/** What a `SKILL.md` points at that the package does not carry. */
export function missingSkillFiles(markdown: string, present: readonly string[]): string[] {
  const have = new Set(present.map(normalise));
  return skillReferences(markdown).filter((reference) => !have.has(normalise(reference)));
}

/** Every file under a skill folder, relative and POSIX-style. */
export async function skillFolderFiles(dir: string, depth = 0): Promise<string[]> {
  const files: string[] = [];
  if (depth > 3) return files;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      for (const nested of await skillFolderFiles(join(dir, entry.name), depth + 1)) {
        files.push(`${entry.name}/${nested}`);
      }
    } else if (entry.isFile()) {
      files.push(entry.name);
    }
  }
  return files;
}

export async function readSkillProvenance(dir: string): Promise<SkillProvenance | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, SKILL_PROVENANCE_FILE), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    const provenance: SkillProvenance = {};
    if (typeof record.source === 'string' && record.source.trim()) provenance.source = record.source.trim();
    if (typeof record.installedAt === 'string' && record.installedAt.trim()) {
      provenance.installedAt = record.installedAt.trim();
    }
    if (Array.isArray(record.missing)) {
      provenance.missing = record.missing.filter((value): value is string => typeof value === 'string');
    }
    return provenance;
  } catch {
    return null;
  }
}

export async function writeSkillProvenance(dir: string, provenance: SkillProvenance): Promise<void> {
  try {
    await mkdir(dirname(join(dir, SKILL_PROVENANCE_FILE)), { recursive: true });
    await writeFile(join(dir, SKILL_PROVENANCE_FILE), `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  } catch {
    /* provenance is a courtesy — a read-only folder must not fail an install */
  }
}

/** The markdown a skill folder holds: its `SKILL.md`, else the first `.md` file. */
export async function skillMarkdown(dir: string): Promise<string | undefined> {
  const files = await skillFolderFiles(dir);
  const named = files.find((file) => file.toLowerCase() === 'skill.md');
  const markdown = named ?? files.find((file) => /\.(md|markdown)$/i.test(file) && !file.includes('/'));
  if (!markdown) return undefined;
  try {
    return await readFile(join(dir, markdown), 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * The state of a skill package on disk: which referenced files are missing and where the
 * skill came from. Recomputed rather than cached, so a user who adds the script by hand
 * sees the warning disappear.
 */
export async function skillPackageReport(dir: string): Promise<{ missing: string[]; provenance: SkillProvenance }> {
  const markdown = await skillMarkdown(dir);
  const files = await skillFolderFiles(dir);
  const provenance = (await readSkillProvenance(dir)) ?? {};
  const missing = markdown ? missingSkillFiles(markdown, files) : [];
  return { missing, provenance };
}

/** The one-line warning an install result and a `skill` reply both carry. */
export function missingFilesWarning(name: string, missing: readonly string[]): string {
  return (
    `skill "${name}" is incomplete: its instructions point at ${missing.join(', ')} — ` +
    'those files are not installed, so any step that runs them will fail'
  );
}
