/**
 * The weight files the local media toolchain loads (docs/media-playback.md).
 *
 * A component is two halves: an executable, installed per component, and the weights it
 * loads. Every weight file lives in one shared folder under the toolchain home, so
 * reinstalling a binary never re-downloads a gigabyte of models and two components never
 * claim the same file.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  modelIsPinned,
  modelsFor,
  type ToolchainComponent,
  type ToolchainModel,
} from '../../shared/mediaToolchain';
import { beeCodeHome } from '../../shared/tools';

/** Hard ceiling on one weight file, so a manifest mistake cannot fill the disk. */
const MAX_MODEL_BYTES = 1024 * 1024 * 1024;
/** How long one weight file may take before the download is abandoned. */
const MODEL_TIMEOUT_MS = 30 * 60 * 1000;

/** Progress of one weight download, in the shape the Settings card already reads. */
export interface ModelProgress {
  id: string;
  stage: 'download' | 'verify' | 'done' | 'failed';
  received?: number;
  total?: number;
  /** The file being fetched, so a long download can name it. */
  message?: string;
}

export interface ModelInstallResult {
  ok: boolean;
  /** Weight files written by this call. */
  files: number;
  /** True when every file written was pinned and matched its SHA-256. */
  verified: boolean;
  error?: string;
}

/** Where weight files live: `~/.beecode/toolchain/models`. */
export function modelsDir(): string {
  return join(beeCodeHome(), 'toolchain', 'models');
}

/** Absolute path of one weight file. */
export function modelPath(model: ToolchainModel): string {
  return join(modelsDir(), model.file);
}

/** True when the file is on disk, at the size the manifest promised. */
export function modelPresent(model: ToolchainModel): boolean {
  try {
    return statSync(modelPath(model)).size === model.bytes;
  } catch {
    return false;
  }
}

/** The weight files a component still needs, in manifest order. */
export function missingModels(component: ToolchainComponent): ToolchainModel[] {
  return modelsFor(component).filter((model) => !modelPresent(model));
}

/** Bytes the missing weight files would cost to download. */
export function missingModelBytes(component: ToolchainComponent): number {
  return missingModels(component).reduce((sum, model) => sum + model.bytes, 0);
}

/** True when every weight file the component needs is on disk. */
export function modelsReady(component: ToolchainComponent): boolean {
  return missingModels(component).length === 0;
}

/**
 * Download the weight files a component is missing.
 *
 * Each file is one plain GET. The size is capped at what the manifest promised and, when
 * the manifest pins a hash, the bytes are verified *before* they are written — a truncated
 * or substituted download never lands in the models folder.
 */
export async function installModels(
  component: ToolchainComponent,
  onProgress: (progress: ModelProgress) => void = () => {},
): Promise<ModelInstallResult> {
  const id = component.id;
  const missing = missingModels(component);
  if (missing.length === 0) return { ok: true, files: 0, verified: true };

  const total = missing.reduce((sum, model) => sum + model.bytes, 0);
  let received = 0;
  let files = 0;
  let verified = true;

  for (const model of missing) {
    if (model.bytes > MAX_MODEL_BYTES) {
      const message = `weight file "${model.file}" is too large (${model.bytes} bytes)`;
      onProgress({ id, stage: 'failed', message });
      return { ok: false, files, verified, error: message };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
    try {
      onProgress({
        id,
        stage: 'download',
        received,
        total,
        message: `downloading ${model.file}`,
      });
      const response = await fetch(model.url, { signal: controller.signal, redirect: 'follow' });
      if (!response.ok) {
        throw new Error(`weight file "${model.file}" failed to download (${response.status})`);
      }
      const data = await readBody(response, model.bytes, (soFar) => {
        onProgress({
          id,
          stage: 'download',
          received: received + soFar,
          total,
          message: `downloading ${model.file}`,
        });
      });

      onProgress({
        id,
        stage: 'verify',
        received: received + data.length,
        total,
        message: model.file,
      });
      const pinned = modelIsPinned(model);
      if (pinned) {
        const digest = createHash('sha256').update(data).digest('hex');
        if (digest !== model.sha256.trim().toLowerCase()) {
          throw new Error(`weight file "${model.file}" does not match its pinned SHA-256`);
        }
      }
      verified = verified && pinned;

      mkdirSync(modelsDir(), { recursive: true });
      writeFileSync(modelPath(model), data);
      files += 1;
      received += data.length;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onProgress({ id, stage: 'failed', message });
      return { ok: false, files, verified, error: message };
    } finally {
      clearTimeout(timer);
    }
  }

  onProgress({ id, stage: 'done', received: total, total });
  return { ok: true, files, verified };
}

/** Delete the weight files a component downloaded, so the next install starts from zero. */
export async function removeModels(component: ToolchainComponent): Promise<boolean> {
  let removed = false;
  for (const model of modelsFor(component)) {
    const file = modelPath(model);
    if (!existsSync(file)) continue;
    await rm(file, { force: true });
    removed = true;
  }
  return removed;
}

/** Stream a response body, refusing anything larger than the manifest promised. */
async function readBody(
  response: Response,
  expected: number,
  onChunk: (received: number) => void,
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    received += value.length;
    if (received > expected) {
      await reader.cancel().catch(() => {});
      throw new Error(`download is larger than the ${expected} bytes the manifest promised`);
    }
    chunks.push(Buffer.from(value));
    onChunk(received);
  }
  return Buffer.concat(chunks);
}
