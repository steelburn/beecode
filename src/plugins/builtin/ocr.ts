import { spawn } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { ToolContext } from '../../shared/tools';
import { num, str } from '../args';
import {
  failResult,
  okResult,
  PLUGIN_API_VERSION,
  type PluginApi,
  type PluginDefinition,
  type PluginDesktopCapture,
} from '../types';

/**
 * OCR built as a chain, cheapest tier first:
 *
 *   1. `tesseract` — the real thing when it is installed: word boxes and a confidence
 *      score, so a bad pass is detectable instead of silently wrong.
 *   1b. tesseract again, on a 2x copy and with sparse-text segmentation — earned only by a
 *      pass that came back with text it does not trust, and cheaper than either tier below.
 *   2. the Windows OCR engine (`Windows.Media.Ocr`, shipped with Windows 10+) via a small
 *      PowerShell shim — no install, no language packs beyond the user's own.
 *   3. the configured model, which reads the image directly.
 *
 * A short, empty or low-confidence result escalates — and the chain reports the *best*
 * attempt it made, not the last one. Tier 3 is the fallback, never the default: it costs
 * tokens and a round trip.
 */

/** Local OCR of one image. */
export interface OcrLocalResult {
  text: string;
  /** 0-100 when the engine reports it (tesseract); undefined otherwise. */
  confidence?: number;
  /** The engine stopped early: the text is a prefix of what is in the image. */
  truncated?: boolean;
  /** What this pass actually was, when it differs from the tier default. */
  variant?: string;
}

export type OcrEngineName = 'tesseract' | 'windows' | 'llm';

/** `auto` escalates through every tier, `local` never calls the model. */
export type OcrMode = 'auto' | 'local' | 'llm';

export interface OcrInput {
  path: string;
  data: Buffer;
  mime: string;
}

export interface OcrOptions {
  mode: OcrMode;
  /** Engine-specific hint; normalised per tier by `languageFor`. */
  language?: string;
  /** Tesseract page-segmentation mode. */
  psm?: number;
  maxChars: number;
}

export interface OcrAttempt {
  engine: OcrEngineName;
  text: string;
  confidence?: number;
  error?: string;
  /** e.g. `psm 11 at 2x` when the attempt was a refinement pass. */
  variant?: string;
  /** The model hit its output limit, so this text is cut off. */
  truncated?: boolean;
  ms: number;
}

export interface OcrOutcome {
  text: string;
  engine: OcrEngineName;
  confidence?: number;
  attempts: OcrAttempt[];
  /** The model hit its output limit: the text is only the beginning. */
  truncated?: boolean;
}

/** The three tiers, injectable so the chain can be tested without binaries or a model. */
export interface OcrEngines {
  tesseract(input: OcrInput, options: OcrOptions, ctx: ToolContext): Promise<OcrLocalResult>;
  windows(input: OcrInput, options: OcrOptions, ctx: ToolContext): Promise<OcrLocalResult>;
  llm(input: OcrInput, options: OcrOptions, ctx: ToolContext): Promise<OcrLocalResult>;
  /**
   * The refinement tier: tesseract again on a bigger copy. Optional — a host with no image
   * scaler simply skips it.
   */
  refine?(input: OcrInput, options: OcrOptions, ctx: ToolContext): Promise<OcrLocalResult>;
}

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
/** Tesseract word confidence below this means the pass mostly guessed. */
const MIN_CONFIDENCE = 55;
/** Confidence this high is still worth reporting when no tier came back clean. */
const KEEP_CONFIDENCE = 40;
/**
 * A tesseract pass below this is worth one refinement attempt. Measured: the clean cases
 * report 89-96 and gain nothing, while 7 px text reports 63 at 8.4% CER and drops to 1.0%
 * at 2x. Real screenshots sit at 67-82, so a capture (psm 11 first) rarely pays for it.
 */
const REFINE_CONFIDENCE = 70;
/** Fewer non-space characters than this means the engine found no text at all. */
const MIN_CHARS = 4;
const DEFAULT_MAX_CHARS = 20_000;
const ENGINE_TIMEOUT_MS = 90_000;
/** psm 3 is page segmentation — right for a document, wrong for a UI screenshot (psm 11). */
const PSM_DOCUMENT = 3;
const PSM_SCREEN = 11;
/** The refinement pass: tesseract again, upscaled and with sparse-text segmentation. */
const REFINE_SCALE = 2;
const REFINE_VARIANT = `psm ${PSM_SCREEN} at ${REFINE_SCALE}x`;
/**
 * Up to this many pixels the 2x copy is worth it. Measured on a 1200x760 screenshot the
 * 2x copy cost 1.7 s more and read *less* (565 against 585 chars), because the text was
 * already big enough for tesseract: the retry degenerates to a plain psm 11 pass there.
 */
const REFINE_MAX_PIXELS = 600_000;
/** Formats whose size cannot be read cheaply: judge by bytes instead. */
const REFINE_MAX_BYTES = 400 * 1024;
/** UI text runs ~3 characters per output token; the transcript needs room for all of them. */
const CHARS_PER_TOKEN = 3;
const MIN_VISION_TOKENS = 2000;
const MAX_VISION_TOKENS = 8000;

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

/** The tiers a mode runs, in order. */
export function planFor(mode: OcrMode): OcrEngineName[] {
  if (mode === 'llm') return ['llm'];
  if (mode === 'local') return ['tesseract', 'windows'];
  return ['tesseract', 'windows', 'llm'];
}

/**
 * Collapses the ragged whitespace OCR produces without destroying line structure —
 * tesseract pads with spaces and drops leading indentation inconsistently.
 */
export function normalizeOcrText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trimEnd()}\n… [truncated at ${maxChars} characters]`;
}

/**
 * Parses `tesseract … tsv`: one row per word, grouped back into lines by
 * page/block/paragraph/line and joined with single spaces. Returns the average word
 * confidence (0-100), which is what makes a weak pass detectable.
 */
export function parseTesseractTsv(tsv: string): OcrLocalResult {
  const rows = tsv.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (rows.length < 2) return { text: '' };
  const header = rows[0]!.split('\t');
  const iText = header.indexOf('text');
  if (iText < 0) return { text: '' };
  const iConf = header.indexOf('conf');
  const iPage = header.indexOf('page_num');
  const iBlock = header.indexOf('block_num');
  const iPar = header.indexOf('par_num');
  const iLine = header.indexOf('line_num');

  const lines = new Map<string, string[]>();
  const order: string[] = [];
  const confidences: number[] = [];
  for (const row of rows.slice(1)) {
    const cells = row.split('\t');
    const text = (cells[iText] ?? '').trim();
    if (!text) continue;
    const key = [cells[iPage], cells[iBlock], cells[iPar], cells[iLine]].join('/');
    let words = lines.get(key);
    if (!words) {
      words = [];
      lines.set(key, words);
      order.push(key);
    }
    words.push(text);
    const confidence = Number(cells[iConf]);
    if (iConf >= 0 && Number.isFinite(confidence) && confidence >= 0) confidences.push(confidence);
  }
  const text = order.map((key) => lines.get(key)!.join(' ')).join('\n');
  if (confidences.length === 0) return { text };
  return { text, confidence: confidences.reduce((sum, value) => sum + value, 0) / confidences.length };
}

/** True when a tier's result is too thin to trust — the trigger to escalate. */
export function isUnusable(text: string, confidence?: number): boolean {
  if (text.replace(/\s/g, '').length < MIN_CHARS) return true;
  return confidence !== undefined && confidence < MIN_CONFIDENCE;
}

/**
 * Language hints differ per tier: tesseract takes `eng`/`eng+deu`, Windows OCR a BCP-47
 * tag, the model plain English. One hint in, one tag per tier out.
 */
export function languageFor(engine: OcrEngineName, language?: string): string {
  const raw = (language ?? '').trim();
  if (engine === 'tesseract') return raw ? raw.replace(/[,;]/g, '+').replace(/\s+/g, '') : 'eng';
  if (engine === 'llm') return raw;
  return WINDOWS_LANGUAGES[raw.toLowerCase()] ?? (/^[a-z]{2}-[A-Za-z]{2,4}$/.test(raw) ? raw : 'en-US');
}

const WINDOWS_LANGUAGES: Record<string, string> = {
  eng: 'en-US',
  deu: 'de-DE',
  ger: 'de-DE',
  fra: 'fr-FR',
  fre: 'fr-FR',
  nld: 'nl-NL',
  dut: 'nl-NL',
  spa: 'es-ES',
  ita: 'it-IT',
  por: 'pt-PT',
  pol: 'pl-PL',
  rus: 'ru-RU',
  swe: 'sv-SE',
  dan: 'da-DK',
  jpn: 'ja-JP',
  kor: 'ko-KR',
  chi_sim: 'zh-Hans',
  chi_tra: 'zh-Hant',
  ara: 'ar-SA',
};

/**
 * Output room for a whole transcript. A fixed 2000 tokens cut dense screens off mid-page —
 * and the cut-off transcript looked exactly like a complete one.
 */
export function visionBudget(maxChars: number): number {
  return Math.min(MAX_VISION_TOKENS, Math.max(MIN_VISION_TOKENS, Math.ceil(maxChars / CHARS_PER_TOKEN)));
}

export function buildVisionPrompt(options: { language?: string; maxChars: number }): string {
  const language = (options.language ?? '').trim();
  return [
    'Transcribe all text visible in this image.',
    'Keep the original line breaks and reading order; keep a table row on one line with single spaces between cells;',
    'keep numbers, casing and punctuation exactly as printed; do not translate, do not summarise, add no commentary.',
    language ? `The text is mostly in ${language}.` : '',
    'If the image has no legible text, answer with exactly NO_TEXT.',
    `Answer with the transcription only, at most ${options.maxChars} characters.`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** Drops the wrappers a chat model likes to add around a transcription. */
export function stripVisionChatter(raw: string): string {
  let text = raw.replace(/\r\n?/g, '\n').trim();
  const fenced = /^```[A-Za-z]*\n([\s\S]*?)\n```$/.exec(text);
  if (fenced) text = fenced[1]!.trim();
  text = text.replace(/^```[A-Za-z]*\s*/, '').replace(/\s*```$/, '');
  if (/^NO_TEXT[\s.!]*$/i.test(text)) return '';
  return normalizeOcrText(text);
}

export function mimeFor(path: string): string | undefined {
  return IMAGE_MIME[extname(path).toLowerCase()];
}

/**
 * Runs the tier plan. An unusable result escalates instead of being returned, and a failing
 * tier never aborts the chain: each attempt is recorded and the next one runs.
 *
 * Two things happen before the chain pays for a slower tier: a pass below REFINE_CONFIDENCE
 * earns the refinement attempt (2x, psm 11), and whatever the chain ends with is the *best*
 * attempt it made rather than the last one — see `pickBest`.
 */
export async function runOcr(
  engines: OcrEngines,
  input: OcrInput,
  options: OcrOptions,
  ctx: ToolContext,
): Promise<OcrOutcome> {
  const attempts: OcrAttempt[] = [];
  const attempt = async (engine: OcrEngineName, run?: () => Promise<OcrLocalResult>): Promise<OcrAttempt> => {
    const started = Date.now();
    try {
      const local = run
        ? await run()
        : engine === 'llm'
          ? await engines.llm(input, options, ctx)
          : await engines[engine](input, options, ctx);
      const recorded: OcrAttempt = {
        engine,
        text: normalizeOcrText(local.text),
        confidence: local.confidence,
        variant: local.variant,
        truncated: local.truncated,
        ms: Date.now() - started,
      };
      attempts.push(recorded);
      return recorded;
    } catch (error) {
      const failed: OcrAttempt = { engine, text: '', error: (error as Error).message, ms: Date.now() - started };
      attempts.push(failed);
      return failed;
    }
  };

  for (const engine of planFor(options.mode)) {
    const first = await attempt(engine);
    // A weak tesseract pass is refined before anything slower is paid for — including when it
    // merely clears MIN_CONFIDENCE: 63 reads 7 px text at 8.4% CER where 2x reads 1.0%.
    const worthRefining =
      engine === 'tesseract' &&
      engines.refine !== undefined &&
      first.error === undefined &&
      first.text.length > 0 &&
      (first.confidence ?? 100) < REFINE_CONFIDENCE;
    if (worthRefining) {
      if (isSettled(await attempt('tesseract', () => engines.refine!(input, options, ctx)))) break;
      continue;
    }
    if (isSettled(first)) break;
  }

  const best = pickBest(attempts);
  if (!best) {
    const reasons = attempts
      .map((item) => `${item.engine}: ${item.error ?? (item.truncated ? 'hit its output limit before writing any text' : 'found no text')}`)
      .join('; ');
    throw new Error(`no engine could read this image (${reasons})`);
  }
  return {
    text: clipText(best.text, options.maxChars),
    engine: best.engine,
    confidence: best.confidence,
    truncated: best.truncated,
    attempts,
  };
}

/** Has this attempt earned a stop, or does the chain keep going? */
function isSettled(attempt: OcrAttempt): boolean {
  return attempt.error === undefined && attempt.text.length > 0 && !isUnusable(attempt.text, attempt.confidence);
}

/**
 * Which attempt to report once the chain stops.
 *
 * Measured on real screenshots, this order beats both "the last tier wins" and "the longest
 * text wins": a tesseract pass reporting 51% read 11 px dense text at 22.7% CER where the
 * Windows engine's longer, unscoreable pass managed 35.6%. So a confidence that clears
 * MIN_CONFIDENCE wins outright, a confidence that clears KEEP_CONFIDENCE still beats an
 * engine that reports nothing at all, and length only decides between equals.
 */
export function pickBest(attempts: OcrAttempt[]): OcrAttempt | undefined {
  const candidates = attempts.filter((item) => item.text.length > 0);
  if (candidates.length === 0) return undefined;
  const substantial = candidates.filter((item) => item.text.replace(/\s/g, '').length >= MIN_CHARS);
  const pool = substantial.length > 0 ? substantial : candidates;
  const clean = pool.filter((item) => (item.confidence ?? -1) >= MIN_CONFIDENCE);
  if (clean.length > 0) return clean.reduce(better);
  const trusted = pool.filter((item) => (item.confidence ?? -1) >= KEEP_CONFIDENCE);
  if (trusted.length > 0) return trusted.reduce(better);
  const unscoreable = pool.filter((item) => item.confidence === undefined);
  return (unscoreable.length > 0 ? unscoreable : pool).reduce(better);
}

/** Confidence first (unknown counts as none), then how much text came back. */
function better(a: OcrAttempt, b: OcrAttempt): OcrAttempt {
  const aScore = a.confidence ?? -1;
  const bScore = b.confidence ?? -1;
  if (aScore !== bScore) return bScore > aScore ? b : a;
  return b.text.length > a.text.length ? b : a;
}

/** One process, stdout only, killed on abort or timeout. */
function exec(command: string, args: string[], ctx?: ToolContext): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, signal: ctx?.signal });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${command} timed out after ${ENGINE_TIMEOUT_MS} ms`));
    }, ENGINE_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        error.code === 'ENOENT'
          ? new Error(`${command} is not installed (not on PATH)`)
          : new Error(`${command} could not start: ${error.message}`),
      );
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(stdout);
      const detail = stderr.trim().split(/\r?\n/)[0];
      reject(new Error(`${command} exited with code ${code}${detail ? `: ${detail}` : ''}`));
    });
  });
}

/**
 * Where tesseract actually lives. The Windows installer does not touch PATH, so spawning
 * `tesseract` fails on a machine that has it installed — and a dead tier 1 is expensive:
 * every call then pays for the Windows engine instead (measured: 1.0-1.2 s against
 * 0.35-0.45 s per call, 11.4% against 9.7% mean CER).
 */
export function tesseractCandidates(): string[] {
  const env = process.env;
  const candidates = [env.TESSERACT_PATH, env.TESSERACT_CMD];
  for (const root of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA, env.ProgramData]) {
    if (root) candidates.push(join(root, 'Tesseract-OCR', 'tesseract.exe'));
  }
  if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'Programs', 'Tesseract-OCR', 'tesseract.exe'));
  if (env.ProgramData) candidates.push(join(env.ProgramData, 'chocolatey', 'bin', 'tesseract.exe'));
  return candidates.filter((candidate): candidate is string => Boolean(candidate));
}

let located: Promise<string | undefined> | undefined;

/** The tesseract binary, or undefined when it is not installed. Cached for the process. */
export function findTesseract(): Promise<string | undefined> {
  located ??= (async () => {
    for (const candidate of tesseractCandidates()) {
      try {
        await access(candidate);
        return candidate;
      } catch {
        // not this one — keep looking
      }
    }
    try {
      const listed = await exec(process.platform === 'win32' ? 'where.exe' : 'which', ['tesseract']);
      return listed
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
    } catch {
      return undefined;
    }
  })();
  return located;
}

/** Forgets the cached lookup — for tests, and for a tesseract installed mid-session. */
export function resetTesseractLookup(): void {
  located = undefined;
}

async function runTesseract(
  input: OcrInput,
  options: OcrOptions,
  ctx: ToolContext,
  pass: { path: string; psm: number; variant?: string } = { path: input.path, psm: options.psm ?? PSM_DOCUMENT },
): Promise<OcrLocalResult> {
  const binary = await findTesseract();
  if (!binary) {
    throw new Error(
      `tesseract is not installed (nothing on PATH, nothing in ${tesseractCandidates().length} install folders) — install it or set TESSERACT_PATH`,
    );
  }
  const args = [pass.path, 'stdout', '-l', languageFor('tesseract', options.language), '--psm', String(pass.psm), 'tsv'];
  const parsed = parseTesseractTsv(await exec(binary, args, ctx));
  return pass.variant ? { ...parsed, variant: pass.variant } : parsed;
}

/**
 * System.Drawing resize through PowerShell: the only image scaler this app can assume. It
 * costs ~0.5 s of process startup, which the refinement tier pays only when tesseract
 * could not vouch for its first pass.
 */
const UPSCALE_SCRIPT = `param(
  [Parameter(Mandatory = $true)][string]$In,
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$Scale = 2
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
[System.Drawing.Image]$source = [System.Drawing.Image]::FromFile($In)
try {
  [int]$width = [int]($source.Width * $Scale)
  [int]$height = [int]($source.Height * $Scale)
[System.Drawing.Bitmap]$target = New-Object System.Drawing.Bitmap $width, $height
[System.Drawing.Graphics]$canvas = [System.Drawing.Graphics]::FromImage($target)
  $canvas.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $canvas.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $canvas.DrawImage($source, 0, 0, $width, $height)
  $canvas.Dispose()
  $target.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
  $target.Dispose()
} finally {
  $source.Dispose()
}
`;

async function upscale(input: OcrInput, scale: number, ctx: ToolContext): Promise<{ path: string; discard(): Promise<void> }> {
  if (process.platform !== 'win32') throw new Error('no image scaler on this platform');
  const dir = await mkdtemp(join(tmpdir(), 'beecode-ocr-scale-'));
  const discard = async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    const script = join(dir, 'scale.ps1');
    const path = join(dir, `scale-${scale}x.png`);
    await writeFile(script, UPSCALE_SCRIPT, 'utf8');
    await exec(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-In', input.path, '-Out', path, '-Scale', String(scale)],
      ctx,
    );
    return { path, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}

/**
 * The refinement pass: the same engine again, on a 2x copy and with sparse-text
 * segmentation. Measured, this is the cheapest accuracy win tesseract has — upscaling took
 * 13 px text from 2.5% to 0.0% CER and 11 px dense text from 22.7% to 12.9%, and psm 11
 * recovers UI regions that psm 3's page segmentation drops. Falls back to plain psm 11 when
 * the image cannot be scaled.
 */
/** Width and height from the PNG header, without decoding the image. */
export function pngSize(data: Buffer): { width: number; height: number } | undefined {
  const signature = '89504e470d0a1a0a';
  if (data.length < 24 || data.subarray(0, 8).toString('hex') !== signature) return undefined;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (!width || !height) return undefined;
  return { width, height };
}

/**
 * Is a 2x copy worth the process round trip? Only for images whose text is small in pixels —
 * which is exactly what a big canvas cannot tell us, so size is the proxy.
 */
export function worthUpscaling(input: OcrInput): boolean {
  const size = pngSize(input.data);
  if (!size) return input.data.length <= REFINE_MAX_BYTES;
  return size.width * size.height <= REFINE_MAX_PIXELS;
}

export async function runTesseractRefined(input: OcrInput, options: OcrOptions, ctx: ToolContext): Promise<OcrLocalResult> {
  const plain = { path: input.path, psm: PSM_SCREEN, variant: `psm ${PSM_SCREEN}` };
  if (!worthUpscaling(input)) return runTesseract(input, options, ctx, plain);
  let scaled: { path: string; discard(): Promise<void> };
  try {
    scaled = await upscale(input, REFINE_SCALE, ctx);
  } catch {
    return runTesseract(input, options, ctx, plain);
  }
  try {
    return await runTesseract(input, options, ctx, { path: scaled.path, psm: PSM_SCREEN, variant: REFINE_VARIANT });
  } finally {
    await scaled.discard();
  }
}

/**
 * Windows.Media.Ocr through Windows PowerShell: the WinRT call is `IAsyncOperation`-shaped,
 * which needs the `AsTask` reflection dance. Windows OCR reports no confidence, so its
 * result is judged on length alone.
 */
const WINDOWS_OCR_SCRIPT = `param(
  [Parameter(Mandatory = $true)][string]$Path,
  [string]$Language = 'en-US'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
  })[0]
function Await($operation, $resultType) {
  $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
  $task.Wait(-1) > $null
  $task.Result
}
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = $null
try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($Language)) } catch { }
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine) { Write-Error 'no OCR language pack is installed'; exit 2 }
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
[Console]::Out.Write($result.Text)
`;

async function runWindowsOcr(input: OcrInput, options: OcrOptions, ctx: ToolContext): Promise<OcrLocalResult> {
  if (process.platform !== 'win32') throw new Error('the Windows OCR engine is only available on Windows');
  const dir = await mkdtemp(join(tmpdir(), 'beecode-ocr-'));
  try {
    const script = join(dir, 'ocr.ps1');
    await writeFile(script, WINDOWS_OCR_SCRIPT, 'utf8');
    const text = await exec(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Path', input.path, '-Language', languageFor('windows', options.language)],
      ctx,
    );
    return { text };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runVision(api: PluginApi, input: OcrInput, options: OcrOptions, ctx: ToolContext): Promise<OcrLocalResult> {
  if (!api.llm.available) {
    throw new Error('the vision model is not reachable from here (no model configured, or the llm:invoke permission is missing)');
  }
  const completion = await api.llm.complete(
    {
      system: 'You transcribe text from images verbatim. You never guess and never invent text.',
      prompt: buildVisionPrompt({ language: languageFor('llm', options.language), maxChars: options.maxChars }),
      images: [{ mime: input.mime, data: input.data.toString('base64') }],
      maxTokens: visionBudget(options.maxChars),
      temperature: 0,
    },
    ctx,
  );
  const text = stripVisionChatter(completion.text);
  if (!text) throw new Error(completion.truncated ? 'the model hit its output limit before writing any of the transcript' : 'the model saw no legible text');
  return { text, truncated: completion.truncated };
}

/** Tier 1-3 wired to the real world; tests inject fakes instead. */
export function defaultOcrEngines(api: PluginApi): OcrEngines {
  return {
    tesseract: runTesseract,
    refine: runTesseractRefined,
    windows: runWindowsOcr,
    llm: (input, options, ctx) => runVision(api, input, options, ctx),
  };
}

function describeAttempts(attempts: OcrAttempt[]): string {
  return attempts
    .map((attempt) => {
      const name = attempt.variant ? `${attempt.engine} (${attempt.variant})` : attempt.engine;
      if (attempt.error) return `${name} failed: ${attempt.error}`;
      return `${name} ${attempt.text.length} chars${attempt.truncated ? ", truncated" : ""}`;
    })
    .join(', ');
}

export function ocrTool(api: PluginApi, engines = defaultOcrEngines(api)) {
  return {
    name: 'ocr_image',
    description:
      'Extract the text from an image file — a screenshot, a photo, a scanned page. Runs local OCR ' +
      '(tesseract, retried once on a 2x copy when the first pass is weak, then the Windows engine) and ' +
      'falls back to the vision model when those come up short. Returns the transcribed text.',
    mutating: false,
    group: 'plugins' as const,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Image path, absolute or relative to the session cwd.' },
        engine: {
          type: 'string',
          enum: ['auto', 'local', 'llm'],
          description:
            'auto (default) escalates to the model when local OCR comes up short; local never calls the model; llm sends the image straight to the model.',
        },
        language: {
          type: 'string',
          description: 'Hint such as "eng", "deu" or "eng+deu"; a BCP-47 tag like "de-DE" also works.',
        },
        psm: {
          type: 'number',
          description: 'Tesseract page-segmentation mode: 6 for a single uniform block, 11 for sparse text, 3 for a whole page; ocr_screen defaults to 11, because a window is sparse text.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    summarize: (args: Record<string, unknown>) => `Read the text in ${String(args.path ?? '')}`,
    handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
      const raw = str(args, 'path');
      if (!raw) return failResult('ocr_image needs a "path" argument.');
      const path = api.fs.resolve(ctx, raw);
      const mime = mimeFor(path);
      if (!mime) return failResult(`Not an image beeCode can read: ${path} (png, jpg, webp, gif, bmp, tiff).`);
      let data: Buffer;
      try {
        data = await api.fs.readBuffer(ctx, raw);
      } catch (error) {
        return failResult(`Could not read ${path}: ${(error as Error).message}`);
      }
      if (data.length === 0) return failResult(`${path} is empty.`);
      if (data.length > MAX_IMAGE_BYTES) {
        return failResult(`${path} is ${(data.length / (1024 * 1024)).toFixed(1)} MB — too large to OCR (limit ${MAX_IMAGE_BYTES / (1024 * 1024)} MB).`);
      }
      const requested = str(args, 'engine') ?? 'auto';
      const mode: OcrMode = requested === 'local' || requested === 'llm' ? requested : 'auto';
      const options: OcrOptions = {
        mode,
        language: str(args, 'language'),
        psm: num(args, 'psm') ?? PSM_DOCUMENT,
        maxChars: DEFAULT_MAX_CHARS,
      };
      try {
        const outcome = await runOcr(engines, { path, data, mime }, options, ctx);
        const confidence = outcome.confidence === undefined ? '' : `, local confidence ${Math.round(outcome.confidence)}%`;
        const escalated = outcome.attempts.length > 1 ? ` after ${describeAttempts(outcome.attempts.slice(0, -1))}` : '';
        const cut = outcome.truncated ? '\n\n(the model hit its output limit — the text above is only the beginning of what is on screen)' : '';
        return okResult(`${outcome.text}${cut}\n\n(file: ${path} · engine: ${outcome.engine}${confidence}${escalated})`, {
          path,
          engine: outcome.engine,
          chars: outcome.text.length,
          confidence: outcome.confidence,
          attempts: outcome.attempts.map((attempt) => ({
            engine: attempt.engine,
            variant: attempt.variant,
            truncated: attempt.truncated,
            chars: attempt.text.length,
            confidence: attempt.confidence,
            error: attempt.error,
            ms: attempt.ms,
          })),
        });
      } catch (error) {
        return failResult(`OCR failed for ${path}: ${(error as Error).message}`);
      }
    },
  };
}

/**
 * Capture plus OCR in one step: the top half of a screenshot workflow that always ran together.
 * The capture goes through the desktop layer, so the permission policy and the audit log behave
 * exactly as they do for `desktop_screenshot`; what disappears is the file round trip — the PNG
 * lands in a temp directory, is OCR'd and is removed again.
 */
export function ocrScreenTool(api: PluginApi, engines = defaultOcrEngines(api)) {
  return {
    name: 'ocr_screen',
    description:
      'Capture a window and read its text in one step, without saving a screenshot first. Targets a ' +
      'window by permitted app id or handle, or the window in the foreground when neither is given. ' +
      'Runs the same OCR chain as ocr_image — tesseract at psm 11 because a window is sparse text, a 2x ' +
      'retry when that pass is weak, then the Windows engine — and falls back to the vision model when ' +
      'those come up short.',
    mutating: false,
    group: 'plugins' as const,
    inputSchema: {
      type: 'object',
      properties: {
        app: {
          type: 'string',
          description: 'Permitted app id, e.g. "notepad". Omit app and handle to read the foreground window.',
        },
        handle: { type: 'string', description: 'Exact window handle from desktop_list_windows.' },
        engine: {
          type: 'string',
          enum: ['auto', 'local', 'llm'],
          description:
            'auto (default) escalates to the model when local OCR comes up short; local never calls the model; llm sends the capture straight to the model.',
        },
        language: {
          type: 'string',
          description: 'Hint such as "eng", "deu" or "eng+deu"; a BCP-47 tag like "de-DE" also works.',
        },
        psm: {
          type: 'number',
          description:
            'Tesseract page-segmentation mode: 6 for a single uniform block, 11 for sparse text, 3 for a whole page; ocr_screen defaults to 11, because a window is sparse text.',
        },
      },
    },
    summarize: (args: Record<string, unknown>) => {
      const target = str(args, 'app') ?? str(args, 'handle');
      return target ? `Read the text on screen (${target})` : 'Read the text on screen';
    },
    handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
      if (!api.desktop.available) {
        return failResult(
          'ocr_screen needs desktop capture — the desktop:capture permission and a running desktop layer.',
        );
      }
      const requested = str(args, 'engine') ?? 'auto';
      const options: OcrOptions = {
        mode: requested === 'local' || requested === 'llm' ? requested : 'auto',
        language: str(args, 'language'),
        psm: num(args, 'psm') ?? PSM_SCREEN,
        maxChars: DEFAULT_MAX_CHARS,
      };
      let capture: PluginDesktopCapture;
      try {
        capture = await api.desktop.capture({ app: str(args, 'app'), handle: str(args, 'handle') });
      } catch (error) {
        return failResult(`Could not capture the screen: ${(error as Error).message}`);
      }
      const where =
        (capture.window.title || capture.window.handle) +
        (capture.window.exe ? ` (${capture.window.exe})` : '') +
        `, ${capture.width}x${capture.height}`;
      const data = Buffer.from(capture.png, 'base64');
      if (data.byteLength > MAX_IMAGE_BYTES) {
        const mb = (data.byteLength / (1024 * 1024)).toFixed(1);
        return failResult(`The capture of ${where} is ${mb} MB — over the ${MAX_IMAGE_BYTES / (1024 * 1024)} MB OCR limit.`);
      }
      const dir = await mkdtemp(join(tmpdir(), 'beecode-ocr-screen-'));
      try {
        const path = join(dir, 'screen.png');
        await writeFile(path, data);
        const outcome = await runOcr(engines, { path, data, mime: 'image/png' }, options, ctx);
        const confidence = outcome.confidence === undefined ? '' : `, local confidence ${Math.round(outcome.confidence)}%`;
        const escalated = outcome.attempts.length > 1 ? ` after ${describeAttempts(outcome.attempts.slice(0, -1))}` : '';
        const cut = outcome.truncated ? '\n\n(the model hit its output limit — the text above is only the beginning of what is on screen)' : '';
        return okResult(`${outcome.text}${cut}\n\n(capture: ${where} · engine: ${outcome.engine}${confidence}${escalated})`, {
          capture: capture.window,
          width: capture.width,
          height: capture.height,
          engine: outcome.engine,
          chars: outcome.text.length,
          confidence: outcome.confidence,
          escalated: outcome.attempts.length > 1,
          attempts: outcome.attempts.map((attempt) => ({
            engine: attempt.engine,
            variant: attempt.variant,
            truncated: attempt.truncated,
            chars: attempt.text.length,
            confidence: attempt.confidence,
            error: attempt.error,
            ms: attempt.ms,
          })),
        });
      } catch (error) {
        return failResult(`OCR of the screen (${where}) failed: ${(error as Error).message}`);
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

export const ocrPlugin: PluginDefinition = {
  source: 'builtin',
  manifest: {
    id: 'ocr',
    name: 'OCR',
    version: '1.1.0',
    description:
      'Reads text out of images and off the screen: tesseract or the Windows OCR engine first, the vision model when those come up short.',
    author: 'beeCode',
    api: PLUGIN_API_VERSION,
    permissions: ['files:read', 'llm:invoke', 'desktop:capture'],
  },
  activate(api) {
    api.log.info('registered ocr_image and ocr_screen');
    api.registerTool(ocrTool(api));
    api.registerTool(ocrScreenTool(api));
  },
};
