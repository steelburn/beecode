import type { SlateKind } from './protocol';
import type { SlateRecipeStep } from './slateRecipe';
import type { SlateSubmitSchema } from './slateSubmit';
import {
  SLATE_SEED_JSON,
  SLATE_SERVE_NAME,
  SLATE_SERVE_SCRIPT,
  SLATE_SINK_DB,
  SLATE_SINK_JSONL,
} from './slateServe';
import { UI_RUNTIME_FILE, UI_RUNTIME_VERSION, recompilableRuntime } from './uiRuntime';
import { UI_RUNTIME_TEXT } from './uiRuntimeBundle';

/**
 * A promoted slate is an app of the workspace, and an app has a manifest: what it is,
 * which version its entry file holds and which files it ships. The same manifest is
 * written next to a promoted slate (`app.json`) and into every archive, so the unpacked
 * copy explains itself without the app that produced it.
 */

export const SLATE_APP_SCHEMA = 'beecode.slate.app/v1';

/**
 * The file a packaged slate opens. It is named for what it is rather than for its version,
 * because an archive is an artifact and not the store: the version number is in the
 * manifest, where a reader expects to find it.
 */
export function slateEntryName(kind: SlateKind): string {
  if (kind === 'html') return 'index.html';
  return kind === 'markdown' ? 'document.md' : 'data.csv';
}

/** The stable name of a version file inside an archive (`versions/003-plan.html`). */
export function slateVersionArchiveName(file: string): string {
  return `versions/${file}`;
}

export interface SlateAppVersion {
  n: number;
  file: string;
  bytes: number;
  createdAt: string;
  /** The form this version accepts, when it has one. */
  submit?: SlateSubmitSchema;
  /** The submit runtime the version's page was written for. */
  runtime?: number;
  /** What the version was built from — references only. */
  recipe?: SlateRecipeStep[];
}

/** What a manifest needs from the store, so the builder does not depend on the store. */
export interface SlateManifestSource {
  id: string;
  title: string;
  kind: SlateKind;
  current: number;
  createdAt: string;
  updatedAt: string;
  promotedAt?: string;
  live?: boolean;
  origins?: string[];
  versions: SlateAppVersion[];
}

/** The runtime a page that collects input asks for by name. */
export interface SlateAppRuntime {
  version: number;
  file: string;
}

export interface SlateAppManifest {
  schema: typeof SLATE_APP_SCHEMA;
  id: string;
  title: string;
  kind: SlateKind;
  /** The version the entry file holds. */
  version: number;
  /** Entry file, relative to the app folder. */
  entry: string;
  createdAt: string;
  updatedAt: string;
  /**
   * The submit runtime the entry file asks for. Present only when the page collects input —
   * the one case where a script ships next to it.
   */
  runtime?: SlateAppRuntime;
  /** Set for a workspace app: when it left its session. */
  promotedAt?: string;
  /** Scripts may run, and which origins they may reach. */
  live: boolean;
  origins: string[];
  versions: SlateAppVersion[];
  /** Set inside an archive: when the archive was written. */
  packagedAt?: string;
  /** The entry version's form and recipe, when it has them. */
  submit?: SlateSubmitSchema;
  recipe?: SlateRecipeStep[];
}

export interface SlateManifestOptions {
  /** Version the manifest describes; defaults to the slate's current one. */
  version?: number;
  /** Entry file name, relative to the app folder. */
  entry: string;
  /** Stamp of the packaging run — present only inside an archive. */
  packagedAt?: string;
}

/** Build the manifest for one version of a slate. */
export function slateAppManifest(
  source: SlateManifestSource,
  options: SlateManifestOptions,
): SlateAppManifest {
  const version = options.version ?? source.current;
  const picked = source.versions.find((candidate) => candidate.n === version);
  if (!picked) throw new Error(`slate "${source.id}" has no version ${version}`);
  // The form and the recipe belong to the version the entry file holds, so an unpacked
  // copy still knows what it accepts and where it came from.
  // An archive has to carry the runtime its page asks for. This build ships one, so a
  // version written for a newer one cannot be packaged here.
  if (!recompilableRuntime(picked.runtime)) {
    throw new Error(
      `version ${version} of slate "${source.id}" was written for submit runtime ${picked.runtime}, newer than the ${UI_RUNTIME_VERSION} this build ships`,
    );
  }
  const carriable = {
    ...(picked.submit ? { submit: picked.submit } : {}),
    ...(picked.submit && picked.runtime
      ? { runtime: { version: picked.runtime, file: UI_RUNTIME_FILE } }
      : {}),
    ...(picked.recipe?.length ? { recipe: [...picked.recipe] } : {}),
  };
  const manifest: SlateAppManifest = {
    schema: SLATE_APP_SCHEMA,
    id: source.id,
    title: source.title,
    kind: source.kind,
    version: picked.n,
    entry: options.entry,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
    live: source.live === true,
    origins: [...(source.origins ?? [])],
    // Per-version facts only: the form and the recipe are stated once, below, for the
    // version the entry file holds — repeating them per version would bloat every archive.
    versions: source.versions.map((info) => ({
      n: info.n,
      file: info.file,
      bytes: info.bytes,
      createdAt: info.createdAt,
    })),
  };
  if (source.promotedAt) manifest.promotedAt = source.promotedAt;
  if (options.packagedAt) manifest.packagedAt = options.packagedAt;
  Object.assign(manifest, carriable);
  return manifest;
}

/** One file in the archive, before the ZIP writer turns it into bytes. */
export interface SlateArchiveFile {
  name: string;
  data: string;
}

export interface SlateArchivePlan {
  /** Every file, in the order it should be written. */
  files: SlateArchiveFile[];
  /** The names to report to the user, without the folder prefix. */
  names: string[];
}

/** What an unpacked slate is and how to open or serve it. */
export function slateArchiveReadme(manifest: SlateAppManifest): string {
  const lines = [
    `# ${manifest.title}`,
    '',
    `A beeCode slate, packaged as a deployable app. Version ${manifest.version} of \`${manifest.id}\`.`,
    '',
    '## Open it',
    '',
    `- Double-click \`${manifest.entry}\` — it is a plain ${manifest.kind === 'html' ? 'page' : manifest.kind === 'markdown' ? 'Markdown document' : 'CSV table'} with no build step.`,
    '',
    '## Serve it',
    '',
    `\`${SLATE_SERVE_NAME}\` is a host for exactly this folder: one file, no dependencies, Node 22.5+. \`node ${SLATE_SERVE_NAME}\` serves it on http://127.0.0.1:8080/, and \`--port\` / \`--host\` move that.`,
    '',
    "- It sends the manifest origins as a `Content-Security-Policy`, so a live slate keeps the allowlist it was authored against instead of silently gaining the whole network.",
    `- Anything the form sends is kept in \`${SLATE_SINK_DB}\`, a SQLite file beside \`app.json\`: nothing to install, and any SQLite client can read it. A Node without \`node:sqlite\` (before 22.5) appends JSON lines to \`${SLATE_SINK_JSONL}\` instead, and \`--sink=jsonl\` asks for that on purpose. The host decides its \`node:sqlite\` flags before importing and re-executes itself once with what is missing, so the experimental warning stays off stderr.`,
    `- Nothing outside this folder is reachable, and \`${SLATE_SINK_DB}\` is never served over HTTP: publishing the folder does not publish what people sent.`,
    '- `--retention=DAYS` and `--keep=N` delete what is too old or too much, `--encrypt` (with `--key-file` or `SLATE_SERVE_KEY`) seals the answers with AES-256-GCM, and `--export=out.json` writes every submission back out, decrypted: the only read path, because an archive never serves its submissions.',
    '- It keeps accepting until the store refuses — a full disk answers `507` and nothing is lost. A ceiling is deliberate: the slate may declare one (`submit.limit`, adopted automatically) or the operator may pass `--max=N`, and with `--retention` the refusal says when it lifts.',
    '',
    '## What is inside',
    '',
    '- `app.json` — the manifest: id, kind, version, every version file, and what the app may reach.',
    `- \`${manifest.entry}\` — the packaged version.`,
    ...(manifest.runtime
      ? [
          `- \`${manifest.runtime.file}\` — the submit runtime the page loads (runtime ${manifest.runtime.version}); it has to stay beside \`${manifest.entry}\`.`,
        ]
      : []),
    '- `versions/` — the full history, oldest first.',
    `- \`${SLATE_SERVE_NAME}\` — the host this archive runs on (Node, no dependencies).`,
  ];
  if (manifest.submit) {
    const count = manifest.submit.fields.length;
    lines.push(
      '',
      '## Submissions',
      '',
      `The page declares a form (${count} field${count === 1 ? '' : 's'}). Under \`${SLATE_SERVE_NAME}\` its posts carry \`{ submissionId, fields }\` to \`POST /submit\` — the request the beeCode host answers — are validated field by field and land in \`${SLATE_SINK_DB}\`.`,
      '',
      `A row per submission: \`n\`, \`submission_id\`, \`received_at\` and \`fields\` as JSON. \`${SLATE_SEED_JSON}\` — what the slate collected while it was live — is imported on first start, so numbering continues instead of restarting. Two hosts may serve the same folder: SQLite serialises their writes, and a submission that still cannot be written is answered \`503\` with \`Retry-After\` rather than lost.`,
      '',
      'On a plain static host that form has nowhere to post: you would have to answer `POST /submit` yourself, or the results are lost.',
    );
  }
  if (manifest.live) {
    lines.push(
      '',
      '## Live scripts',
      '',
      `This slate runs its own scripts. It may reach: ${manifest.origins.length ? manifest.origins.join(', ') : 'nothing'}.`,
      `A CSP from \`${SLATE_SERVE_NAME}\` holds that allowlist; a static host that sends no such header hands the copy the whole network, so publish it only where the manifest word is enough.`,
    );
  }
  lines.push('', `Packaged ${manifest.packagedAt ?? manifest.updatedAt} by beeCode.`, '');
  return lines.join('\n');
}

/**
 * The archive layout: `<id>/` holds the manifest, the entry file, every version, the
 * submissions the live pages sent (if any, as `submissions.json` — the seed the host
 * imports into its SQLite sink on first start), the host and the readme. Names are
 * relative to the archive root, so unzipping produces one tidy folder.
 */
export function slateArchivePlan(input: {
  manifest: SlateAppManifest;
  entryContent: string;
  versions: { file: string; content: string }[];
  /** Serialised submissions, when the slate ever received any. */
  submissions?: string;
}): SlateArchivePlan {
  const { manifest } = input;
  const folder = manifest.id;
  const files: SlateArchiveFile[] = [
    { name: `${folder}/app.json`, data: `${JSON.stringify(manifest, null, 2)}\n` },
    { name: `${folder}/${manifest.entry}`, data: input.entryContent },
  ];
  for (const version of input.versions) {
    files.push({
      name: `${folder}/${slateVersionArchiveName(version.file)}`,
      data: version.content,
    });
  }
  if (input.submissions) {
    files.push({ name: `${folder}/submissions.json`, data: input.submissions });
  }
  if (manifest.runtime) {
    files.push({ name: `${folder}/${manifest.runtime.file}`, data: UI_RUNTIME_TEXT });
  }
  files.push({ name: `${folder}/${SLATE_SERVE_NAME}`, data: SLATE_SERVE_SCRIPT });
  files.push({ name: `${folder}/README.md`, data: slateArchiveReadme(manifest) });
  return { files, names: files.map((file) => file.name) };
}
