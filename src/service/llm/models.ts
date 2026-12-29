import { LOGIN_PROVIDER_IDS } from '../../shared/protocol';
import type { LoginProviderId, ModelPreset, ProviderId } from '../../shared/protocol';
import { clientIdentifier } from './identity';
import { normalizeBaseUrl, refreshLoginCredential, resolveApiKey } from './types';
import { readModelModalities, type ModelModalities } from '../media/capabilities';
import type { MediaModality } from '../../shared/modelCapability';

export interface ModelListInput {
  /** Preset being edited, so a key already stored in secrets.json is used. */
  presetId?: string;
  provider?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  /** Sign-in the preset runs on, so the probe uses the same token a request would. */
  login?: string;
  /** Key typed into Settings but not saved yet — wins over the stored one. */
  apiKey?: string;
}

export interface ModelListResult {
  models: string[];
  /** Input/output modalities per model id, read from the same catalogue rows (when advertised). */
  modalities?: Record<string, ModelModalities>;
  /** Set when no endpoint answered; `models` is then empty and the picker keeps its value. */
  warning?: string;
}

const PROBE_TIMEOUT_MS = 8000;

/**
 * Read the model ids an endpoint advertises, for the Settings model dropdown.
 *
 * Deliberately never throws: Settings calls this while the user is still typing a base URL or a
 * key, so an unreachable endpoint or a rejected key has to come back as a `warning` instead of
 * an error the panel would have to catch. Key resolution follows the normal either/or order
 * (draft key → stored key → env var → keyless), which is what lets a local endpoint be probed
 * without any credentials at all.
 */
export async function listModels(input: ModelListInput): Promise<ModelListResult> {
  const preset: ModelPreset = {
    id: input.presetId || 'probe',
    label: 'probe',
    provider: toProvider(input.provider),
    model: '',
    baseUrl: input.baseUrl?.trim() || undefined,
    apiKeyEnv: input.apiKeyEnv?.trim() || undefined,
    login: toLogin(input.login),
  };
  // A sign-in token is read through the same resolver a chat request uses, so it has to be
  // current first — Copilot's is minted from the GitHub one, and both can expire.
  if (!input.apiKey?.trim()) {
    try {
      await refreshLoginCredential(preset);
    } catch (error) {
      // A sign-in that is missing or expired is a note under the field, not a failed probe:
      // the refresher's sentence already says where to sign in.
      return { models: [], warning: error instanceof Error ? error.message : String(error) };
    }
  }
  const key = input.apiKey?.trim() || probeKey(preset);
  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': clientIdentifier() };
  if (key) {
    if (preset.provider === 'anthropic') {
      // A subscription token is a bearer and needs the beta header; an API key is x-api-key.
      if (preset.login === 'anthropic') {
        headers.authorization = `Bearer ${key}`;
        headers['anthropic-beta'] = 'oauth-2025-04-20';
      } else {
        headers['x-api-key'] = key;
      }
      headers['anthropic-version'] = '2023-06-01';
    } else if (preset.provider === 'azure-openai') {
      headers['api-key'] = key;
    } else {
      headers.authorization = `Bearer ${key}`;
      if (preset.login === 'github-copilot') {
        headers['Copilot-Integration-Id'] = 'vscode-chat';
        headers['Editor-Version'] = clientIdentifier();
      }
    }
  }

  const failures: string[] = [];
  for (const url of candidates(preset)) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (!response.ok) {
        failures.push(`${url} returned HTTP ${response.status}`);
        continue;
      }
      const payload = await response.json();
      const models = modelIds(payload);
      if (models.length) {
        const modalities = modelModalities(payload);
        return isOpenRouter(preset)
          ? await withMediaListings(url, models, modalities, headers)
          : { models, modalities };
      }
      failures.push(`${url} listed no models`);
    } catch (error) {
      failures.push(`${url}: ${(error as Error).message}`);
    }
  }
  return {
    models: [],
    warning: failures.length ? `no model list — ${failures.join('; ')}` : 'no endpoint to probe',
  };
}

/** Narrow an untrusted RPC string to a known provider id. */
function toProvider(value: string | undefined): ProviderId {
  switch (value) {
    case 'openai':
    case 'anthropic':
    case 'azure-openai':
    case 'ollama':
      return value;
    default:
      return 'openai-compatible';
  }
}

/** Narrow an untrusted RPC string to a sign-in this build ships, or drop it. */
function toLogin(value: string | undefined): LoginProviderId | undefined {
  const id = value?.trim().toLowerCase();
  return (LOGIN_PROVIDER_IDS as readonly string[]).includes(id ?? '') ? (id as LoginProviderId) : undefined;
}

/** Key lookup that treats "no key configured" as an empty key instead of an error. */
function probeKey(preset: ModelPreset): string | undefined {
  try {
    return resolveApiKey(preset);
  } catch {
    return undefined;
  }
}

/**
 * The media listings OpenRouter serves separately from its text catalogue.
 *
 * `GET /models` is the text list: a generation model is only listed under the modality filter
 * it belongs to, which is what the Image / Video / Audio tabs on openrouter.ai/models count
 * (`?output_modalities=image|video|audio`). Those ids appear nowhere in the plain response, so
 * without this the media rows can only ever see the handful of chat models that declare a
 * media modality.
 */
const OPENROUTER_MEDIA_MODALITIES = ['image', 'video', 'audio'] as const;

/** True when the preset points at OpenRouter, whose media listings need a separate fetch. */
function isOpenRouter(preset: ModelPreset): boolean {
  if (preset.login === 'openrouter') return true;
  try {
    return new URL(normalizeBaseUrl(preset)).hostname.endsWith('openrouter.ai');
  } catch {
    return false;
  }
}

/**
 * Merge OpenRouter's three modality-filtered listings into the plain one, by id.
 *
 * A filtered listing that fails costs nothing — the text catalogue is already in hand — so a
 * failure is swallowed rather than reported: the caller asked for models, not for diagnostics.
 */
async function withMediaListings(
  url: string,
  models: string[],
  modalities: Record<string, ModelModalities>,
  headers: Record<string, string>,
): Promise<ModelListResult> {
  const seen = new Set(models);
  const mergedModalities: Record<string, ModelModalities> = { ...modalities };
  for (const modality of OPENROUTER_MEDIA_MODALITIES) {
    try {
      const response = await fetch(`${url}?output_modalities=${modality}`, {
        headers,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (!response.ok) continue;
      const payload = await response.json();
      for (const id of modelIds(payload)) seen.add(id);
      for (const [id, value] of Object.entries(modelModalities(payload))) {
        const known = mergedModalities[id];
        mergedModalities[id] = known ? mergeModalities(known, value) : value;
      }
    } catch {
      // Ignored on purpose: the plain catalogue is still a usable answer.
    }
  }
  const merged = [...seen].sort((left, right) => left.localeCompare(right));
  return { models: merged, modalities: mergedModalities };
}

/** Union of two readings of one model, so an entry seen twice keeps both sets. */
function mergeModalities(left: ModelModalities, right: ModelModalities): ModelModalities {
  const union = (a: MediaModality[], b: MediaModality[]) => [...new Set([...a, ...b])];
  return { input: union(left.input, right.input), output: union(left.output, right.output) };
}

function candidates(preset: ModelPreset): string[] {
  const base = normalizeBaseUrl(preset);
  switch (preset.provider) {
    case 'anthropic':
      return [`${base}/models`];
    case 'azure-openai':
      // Azure lists deployments rather than models and requires an api-version.
      return [`${base}/models?api-version=2024-02-01`];
    case 'ollama':
      // Native tag list first (works on every Ollama build), then the OpenAI-compatible one.
      return [`${base.replace(/\/v1$/, '')}/api/tags`, `${base}/models`];
    default:
      return [`${base}/models`];
  }
}

/** Modalities per model id, for the rows that advertise them. Same row shapes as `modelIds`. */
function modelModalities(payload: unknown): Record<string, ModelModalities> {
  const container = isRecord(payload) ? payload : {};
  const rows = Array.isArray(payload)
    ? payload
    : arrayOf(container.data) ?? arrayOf(container.models) ?? [];
  const out: Record<string, ModelModalities> = {};
  for (const row of rows) {
    const id = readId(row);
    const modalities = readModelModalities(row);
    if (id && modalities) out[id] = modalities;
  }
  return out;
}

/**
 * Pull ids out of the response shapes seen in the wild: `{ data: [{ id }] }` (OpenAI,
 * Anthropic, most gateways), `{ models: [{ name }] }` (Ollama) or a bare array.
 */
function modelIds(payload: unknown): string[] {
  const container = isRecord(payload) ? payload : {};
  const rows = Array.isArray(payload)
    ? payload
    : arrayOf(container.data) ?? arrayOf(container.models) ?? [];
  const ids: string[] = [];
  for (const row of rows) {
    const id = typeof row === 'string' ? row : readId(row);
    if (id) ids.push(id);
  }
  return [...new Set(ids)].sort((left, right) => left.localeCompare(right));
}

function readId(row: unknown): string | undefined {
  if (!isRecord(row)) return undefined;
  for (const field of ['id', 'name', 'model', 'model_name']) {
    const value = row[field];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function arrayOf(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
