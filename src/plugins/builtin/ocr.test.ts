/**
 * OCR plugin: the tier chain is the interesting part — a local engine that comes up short
 * must escalate to the next tier instead of returning half-read text, and a failing tier
 * must never abort the chain. The engines are injected, so none of this needs tesseract,
 * Windows or a model.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import type { PluginApi, PluginDesktopCapture, PluginDesktopTarget, PluginFsApi } from '../types';
import type { ToolContext } from '../../shared/tools';
import {
  buildVisionPrompt,
  clipText,
  isUnusable,
  languageFor,
  mimeFor,
  normalizeOcrText,
  ocrPlugin,
  ocrScreenTool,
  ocrTool,
  parseTesseractTsv,
  planFor,
  runOcr,
  stripVisionChatter,
  type OcrEngines,
  type OcrInput,
  type OcrOptions,
} from './ocr';

const ctx: ToolContext = {
  sessionId: 'session-1',
  cwd: 'C:\\work',
  mode: 'act',
  workspaceRoots: ['C:\\work'],
  depth: 0,
  signal: new AbortController().signal,
};

const input: OcrInput = { path: 'C:\\work\\shot.png', data: Buffer.from('png'), mime: 'image/png' };
const options: OcrOptions = { mode: 'auto', maxChars: 1000 };

/** Engines that fail unless a test wires them — the defaults hide mistakes. */
function engines(overrides: Partial<OcrEngines> = {}): OcrEngines {
  const boom = async () => {
    throw new Error('engine not wired for this test');
  };
  return { tesseract: boom, windows: boom, llm: boom, ...overrides };
}

const TSV = [
  'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
  '5\t1\t1\t1\t1\t1\t10\t10\t40\t12\t96\tInvoice',
  '5\t1\t1\t1\t1\t2\t60\t10\t40\t12\t94\t1042',
  '5\t1\t1\t1\t2\t1\t10\t30\t60\t12\t88\tTotal:',
  '5\t1\t1\t1\t2\t2\t80\t30\t60\t12\t80\t12.50',
].join('\n');

test('parseTesseractTsv: words are regrouped into lines and scored', () => {
  const parsed = parseTesseractTsv(TSV);
  assert.equal(parsed.text, 'Invoice 1042\nTotal: 12.50');
  assert.ok(parsed.confidence !== undefined);
  assert.equal(Math.round(parsed.confidence!), 90);
});

test('parseTesseractTsv: empty or header-only output is not a crash', () => {
  assert.deepEqual(parseTesseractTsv(''), { text: '' });
  assert.deepEqual(parseTesseractTsv('level\tpage_num\n'), { text: '' });
});

test('normalizeOcrText keeps line structure but kills padding', () => {
  assert.equal(normalizeOcrText('  a   b \r\n\r\n\r\n\r\nc\u00a0d  '), 'a b\n\nc d');
});

test('isUnusable: empty, too short or low confidence escalates', () => {
  assert.equal(isUnusable(''), true);
  assert.equal(isUnusable('  a  '), true);
  assert.equal(isUnusable('Invoice total', 30), true);
  assert.equal(isUnusable('Invoice total', 92), false);
  assert.equal(isUnusable('Invoice total'), false);
});

test('planFor maps the mode to the tiers actually run', () => {
  assert.deepEqual(planFor('auto'), ['tesseract', 'windows', 'llm']);
  assert.deepEqual(planFor('local'), ['tesseract', 'windows']);
  assert.deepEqual(planFor('llm'), ['llm']);
});

test('languageFor translates one hint into three dialects', () => {
  assert.equal(languageFor('tesseract', 'deu,eng'), 'deu+eng');
  assert.equal(languageFor('tesseract'), 'eng');
  assert.equal(languageFor('windows', 'deu'), 'de-DE');
  assert.equal(languageFor('windows', 'nonsense'), 'en-US');
  assert.equal(languageFor('windows', 'zh-Hans'), 'zh-Hans');
});

test('mimeFor only accepts formats the engines can open', () => {
  assert.equal(mimeFor('a\\b\\shot.PNG'), 'image/png');
  assert.equal(mimeFor('scan.tiff'), 'image/tiff');
  assert.equal(mimeFor('notes.txt'), undefined);
});

test('the vision prompt asks for a transcription, not an interpretation', () => {
  const prompt = buildVisionPrompt({ language: 'German', maxChars: 5000 });
  assert.match(prompt, /Transcribe all text/);
  assert.match(prompt, /do not translate, do not summarise/);
  assert.match(prompt, /mostly in German/);
  assert.match(prompt, /at most 5000 characters/);
});

test('stripVisionChatter unwraps fences and drops the empty sentinel', () => {
  assert.equal(stripVisionChatter('```\nHello\nworld\n```'), 'Hello\nworld');
  assert.equal(stripVisionChatter('NO_TEXT'), '');
  assert.equal(stripVisionChatter('  Hello  '), 'Hello');
});

test('clipText truncates loudly', () => {
  const clipped = clipText('abcdefghij', 4);
  assert.match(clipped, /^abcd\n… \[truncated at 4 characters\]$/);
  assert.equal(clipText('abc', 10), 'abc');
});

test('runOcr: a good local pass never touches the model', async () => {
  let visionCalls = 0;
  const outcome = await runOcr(
    engines({
      tesseract: async () => ({ text: 'Invoice 1042', confidence: 92 }),
      llm: async () => {
        visionCalls += 1;
        return 'nope';
      },
    }),
    input,
    options,
    ctx,
  );
  assert.equal(outcome.engine, 'tesseract');
  assert.equal(outcome.text, 'Invoice 1042');
  assert.equal(visionCalls, 0);
  assert.equal(outcome.attempts.length, 1);
});

test('runOcr: a missing tesseract install escalates to the next tier', async () => {
  const outcome = await runOcr(
    engines({
      tesseract: async () => {
        throw new Error('tesseract is not installed (not on PATH)');
      },
      windows: async () => ({ text: 'Invoice 1042' }),
    }),
    input,
    options,
    ctx,
  );
  assert.equal(outcome.engine, 'windows');
  assert.match(outcome.attempts[0]!.error!, /not installed/);
});

test('runOcr: a low-confidence local pass escalates to the model', async () => {
  const outcome = await runOcr(
    engines({
      tesseract: async () => ({ text: 'lnvoice 1O42', confidence: 31 }),
      windows: async () => ({ text: 'Inv' }),
      llm: async () => 'Invoice 1042',
    }),
    input,
    options,
    ctx,
  );
  assert.equal(outcome.engine, 'llm');
  assert.equal(outcome.text, 'Invoice 1042');
  assert.equal(outcome.attempts.length, 3);
});

test('runOcr: mode "local" refuses to call the model', async () => {
  let visionCalls = 0;
  await assert.rejects(
    runOcr(
      engines({
        tesseract: async () => ({ text: '' }),
        windows: async () => ({ text: '' }),
        llm: async () => {
          visionCalls += 1;
          return 'text';
        },
      }),
      input,
      { mode: 'local', maxChars: 1000 },
      ctx,
    ),
    /no engine could read this image/,
  );
  assert.equal(visionCalls, 0);
});

test('runOcr: mode "llm" skips the local tiers entirely', async () => {
  const outcome = await runOcr(
    engines({
      llm: async () => 'Invoice 1042',
    }),
    input,
    { mode: 'llm', maxChars: 1000 },
    ctx,
  );
  assert.equal(outcome.engine, 'llm');
  assert.equal(outcome.attempts.length, 1);
});

test('runOcr: every tier failing reports why, per tier', async () => {
  await assert.rejects(
    runOcr(
      engines({
        tesseract: async () => {
          throw new Error('tesseract is not installed (not on PATH)');
        },
        windows: async () => ({ text: '' }),
        llm: async () => {
          throw new Error('the model saw no legible text');
        },
      }),
      input,
      options,
      ctx,
    ),
    (error: Error) =>
      /tesseract is not installed/.test(error.message) &&
      /windows: found no text/.test(error.message) &&
      /the model saw no legible text/.test(error.message),
  );
});

test('runOcr: when no tier is usable the longest text still wins', async () => {
  const outcome = await runOcr(
    engines({
      tesseract: async () => ({ text: 'ab' }),
      windows: async () => {
        throw new Error('the Windows OCR engine is only available on Windows');
      },
    }),
    input,
    { mode: 'local', maxChars: 1000 },
    ctx,
  );
  assert.equal(outcome.engine, 'tesseract');
  assert.equal(outcome.text, 'ab');
});

function fakeApi(
  overrides: {
    llmAvailable?: boolean;
    bytes?: Buffer;
    desktopAvailable?: boolean;
    capture?: (target: PluginDesktopTarget) => Promise<PluginDesktopCapture>;
  } = {},
): PluginApi {
  const api = {
    manifest: ocrPlugin.manifest,
    log: { info() {}, warn() {}, error() {} },
    registerTool() {},
    fs: {
      resolve: (_ctx: ToolContext, path: string) => (isAbsolute(path) ? path : join(ctx.cwd, path)),
      readBuffer: async () => overrides.bytes ?? Buffer.from('image-bytes'),
    } as unknown as PluginFsApi,
    host: { call: async () => ({}) },
    llm: {
      available: overrides.llmAvailable ?? true,
      model: 'test-model',
      complete: async () => 'Invoice 1042',
    },
    desktop: {
      available: overrides.desktopAvailable ?? true,
      capture: overrides.capture ?? (async () => screenCapture()),
    },
  };
  return api as unknown as PluginApi;
}

test('ocr_image: reports the tier that produced the text', async () => {
  const api = fakeApi();
  const tool = ocrTool(
    api,
    engines({
      tesseract: async () => ({ text: 'Invoice 1042\nTotal: 12.50', confidence: 91 }),
    }),
  );
  const result = await tool.handler({ path: 'shot.png' }, ctx);
  assert.equal(result.failed, undefined);
  assert.match(result.content, /Invoice 1042/);
  assert.match(result.content, /engine: tesseract/);
  assert.equal(result.meta?.engine, 'tesseract');
});

test('ocr_image: falls back to the model and says so', async () => {
  const tool = ocrTool(
    fakeApi(),
    engines({
      tesseract: async () => ({ text: '' }),
      windows: async () => {
        throw new Error('the Windows OCR engine is only available on Windows');
      },
      llm: async () => 'Invoice 1042',
    }),
  );
  const result = await tool.handler({ path: 'C:\\work\\shot.png' }, ctx);
  assert.match(result.content, /engine: llm/);
  assert.match(result.content, /after tesseract 0 chars, windows failed/);
});

test('ocr_image: refuses a non-image and an empty file in band', async () => {
  const tool = ocrTool(fakeApi(), engines());
  const wrongType = await tool.handler({ path: 'notes.txt' }, ctx);
  assert.equal(wrongType.failed, true);
  assert.match(wrongType.content, /Not an image/);

  const empty = await ocrTool(fakeApi({ bytes: Buffer.alloc(0) }), engines()).handler({ path: 'shot.png' }, ctx);
  assert.equal(empty.failed, true);
  assert.match(empty.content, /is empty/);
});

test('ocr_image: says which permission is missing when the model is out of reach', async () => {
  const tool = ocrTool(fakeApi({ llmAvailable: false }));
  const result = await tool.handler({ path: 'shot.png', engine: 'llm' }, ctx);
  assert.equal(result.failed, true);
  assert.match(result.content, /llm:invoke/);
});

test('the plugin asks for exactly the permissions it uses', () => {
  assert.deepEqual(ocrPlugin.manifest.permissions, ['files:read', 'llm:invoke', 'desktop:capture']);
  assert.equal(typeof ocrPlugin.activate, 'function');
});

/* -------------------------------------------------------------------- ocr_screen */

const SCREEN_PNG = Buffer.from('screen-png-bytes');

/** A capture of a window called Paint at 1280x720, whose pixels are SCREEN_PNG. */
function screenCapture(window: Partial<PluginDesktopCapture['window']> = {}): PluginDesktopCapture {
  return {
    png: SCREEN_PNG.toString('base64'),
    width: 1280,
    height: 720,
    window: { handle: 'hwnd-1', title: 'Paint', exe: 'mspaint.exe', ...window },
  };
}

test('ocr_screen: captures the window and OCRs the PNG it was handed', async () => {
  let seen: Buffer | undefined;
  let seenPath: string | undefined;
  const tool = ocrScreenTool(
    fakeApi(),
    engines({
      tesseract: async (input: OcrInput) => {
        seenPath = input.path;
        seen = readFileSync(input.path);
        return { text: 'Save changes?', confidence: 88 };
      },
    }),
  );
  const result = await tool.handler({ app: 'mspaint' }, ctx);
  assert.equal(result.failed, undefined);
  assert.match(result.content, /Save changes\?/);
  assert.match(result.content, /capture: Paint \(mspaint\.exe\), 1280x720/);
  assert.match(result.content, /engine: tesseract/);
  assert.deepEqual(seen, SCREEN_PNG);
  assert.deepEqual(result.meta?.capture, { handle: 'hwnd-1', title: 'Paint', exe: 'mspaint.exe' });
  assert.equal(existsSync(dirname(seenPath as string)), false, 'the temp capture is removed again');
});

test('ocr_screen: forwards the target, and asks for the foreground window when none is named', async () => {
  const targets: PluginDesktopTarget[] = [];
  const api = fakeApi({
    capture: async (target: PluginDesktopTarget) => {
      targets.push(target);
      return screenCapture();
    },
  });
  const tool = ocrScreenTool(api, engines({ tesseract: async () => ({ text: 'text', confidence: 99 }) }));
  await tool.handler({ app: 'notepad' }, ctx);
  await tool.handler({ handle: 'hwnd-9' }, ctx);
  await tool.handler({}, ctx);
  assert.deepEqual(targets, [
    { app: 'notepad', handle: undefined },
    { app: undefined, handle: 'hwnd-9' },
    { app: undefined, handle: undefined },
  ]);
});

test('ocr_screen: a refused capture is a failed result, not a throw', async () => {
  const api = fakeApi({
    capture: async () => {
      throw new Error('"notepad" is not permitted to be screenshotted');
    },
  });
  const tool = ocrScreenTool(api, engines({ tesseract: async () => ({ text: 'nope' }) }));
  const result = await tool.handler({ app: 'notepad' }, ctx);
  assert.equal(result.failed, true);
  assert.match(result.content, /Could not capture the screen: "notepad" is not permitted/);
});

test('ocr_screen: refuses when no capture bridge is wired', async () => {
  const tool = ocrScreenTool(fakeApi({ desktopAvailable: false }), engines());
  const result = await tool.handler({}, ctx);
  assert.equal(result.failed, true);
  assert.match(result.content, /desktop:capture/);
});

test('ocr_screen: escalates to the model when no local engine finds text', async () => {
  const tool = ocrScreenTool(
    fakeApi(),
    engines({
      tesseract: async () => {
        throw new Error('tesseract is not installed (not on PATH)');
      },
      windows: async () => ({ text: '' }),
      llm: async () => 'Foreground window text',
    }),
  );
  const result = await tool.handler({}, ctx);
  assert.equal(result.failed, undefined);
  assert.equal(result.meta?.engine, 'llm');
  assert.match(result.content, /Foreground window text/);
  assert.match(result.content, /after tesseract failed: tesseract is not installed/);
  assert.match(result.content, /windows 0 chars/);
});
