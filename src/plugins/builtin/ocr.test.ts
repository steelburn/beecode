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
  findTesseract,
  mimeFor,
  normalizeOcrText,
  ocrPlugin,
  ocrScreenTool,
  ocrTool,
  parseTesseractTsv,
  pickBest,
  planFor,
  pngSize,
  resetTesseractLookup,
  runOcr,
  stripVisionChatter,
  tesseractCandidates,
  visionBudget,
  worthUpscaling,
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
        return { text: 'nope', truncated: false };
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
      llm: async () => ({ text: 'Invoice 1042', truncated: false }),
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
          return { text: 'text', truncated: false };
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
      llm: async () => ({ text: 'Invoice 1042', truncated: false }),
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
      llm: async () => ({ text: 'Invoice 1042', truncated: false }),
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

/* -------------------------------------------------------------------- pngSize */

/** A PNG-shaped buffer: signature, IHDR head, then width and height. */
function pngOf(width: number, height: number, padding = 0): Buffer {
  const data = Buffer.alloc(24 + padding);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(data, 0);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}

function inputOf(data: Buffer, path = 'shot.png'): OcrInput {
  return { path, data, mime: mimeFor(path) ?? 'image/png' };
}

test('pngSize: reads the dimensions out of a PNG header', () => {
  assert.deepEqual(pngSize(pngOf(1280, 720)), { width: 1280, height: 720 });
});

test('pngSize: rejects data that is not a PNG, or carries no dimensions', () => {
  assert.equal(pngSize(Buffer.from('screen-png-bytes')), undefined);
  assert.equal(pngSize(pngOf(1280, 720).subarray(0, 20)), undefined);
  assert.equal(pngSize(pngOf(0, 720)), undefined);
});

test('worthUpscaling: a screenshot too big in pixels is not worth the 2x copy', () => {
  // Measured on 1200x760: the 2x copy cost 1.7 s more and read less (565 against 585 chars).
  assert.equal(worthUpscaling(inputOf(pngOf(1200, 760))), false);
  assert.equal(worthUpscaling(inputOf(pngOf(800, 600))), true);
});

test('worthUpscaling: the threshold is on pixels, not on one side', () => {
  assert.equal(worthUpscaling(inputOf(pngOf(600, 300))), true);
  assert.equal(worthUpscaling(inputOf(pngOf(2001, 300))), false);
});

test('worthUpscaling: for formats without a readable header, bytes are the proxy', () => {
  const jpeg = (bytes: number) => inputOf(Buffer.alloc(bytes, 7), 'shot.jpg');
  assert.equal(worthUpscaling(jpeg(400 * 1024)), true);
  assert.equal(worthUpscaling(jpeg(400 * 1024 + 1)), false);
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
      llm: async () => ({ text: 'Foreground window text', truncated: false }),
    }),
  );
  const result = await tool.handler({}, ctx);
  assert.equal(result.failed, undefined);
  assert.equal(result.meta?.engine, 'llm');
  assert.match(result.content, /Foreground window text/);
  assert.match(result.content, /after tesseract failed: tesseract is not installed/);
  assert.match(result.content, /windows 0 chars/);
});


test("findTesseract honours TESSERACT_PATH before anything else", async () => {
  const previous = process.env.TESSERACT_PATH;
  process.env.TESSERACT_PATH = process.execPath;
  resetTesseractLookup();
  try {
    assert.equal(await findTesseract(), process.execPath);
  } finally {
    if (previous === undefined) delete process.env.TESSERACT_PATH;
    else process.env.TESSERACT_PATH = previous;
    resetTesseractLookup();
  }
});

// The candidate list is built from %ProgramFiles% and friends — the Windows installer is
// the only one that leaves tesseract off PATH.
test("tesseractCandidates knows the install folders the installer never puts on PATH", {
  skip: process.platform === 'win32' ? false : 'the install folders are Windows env vars',
}, () => {
  assert.ok(tesseractCandidates().some((candidate) => candidate.includes('Tesseract-OCR')));
});

test("visionBudget leaves the model room for the whole transcript, within bounds", () => {
  assert.equal(visionBudget(300), 2000);
  assert.equal(visionBudget(12_000), 4000);
  assert.equal(visionBudget(1_000_000), 8000);
});

test("runOcr: a weak tesseract pass is refined at 2x before the slower tiers", async () => {
  let windowsCalls = 0;
  let refineCalls = 0;
  const outcome = await runOcr(
    engines({
      tesseract: async () => ({ text: 'dense text', confidence: 51 }),
      refine: async () => {
        refineCalls += 1;
        return { text: 'dense text, now readable', confidence: 78, variant: 'psm 11 at 2x' };
      },
      windows: async () => {
        windowsCalls += 1;
        return { text: 'windows guess' };
      },
    }),
    input,
    { mode: 'auto', maxChars: 1000 },
    ctx,
  );
  assert.equal(refineCalls, 1);
  assert.equal(windowsCalls, 0);
  assert.equal(outcome.engine, 'tesseract');
  assert.equal(outcome.text, 'dense text, now readable');
  assert.equal(outcome.attempts[1]!.variant, 'psm 11 at 2x');
});

test("runOcr: a clean pass does not pay for the refinement retry", async () => {
  let refineCalls = 0;
  const outcome = await runOcr(
    engines({
      tesseract: async () => ({ text: 'clean text', confidence: 88 }),
      refine: async () => {
        refineCalls += 1;
        return { text: 'cleaner text' };
      },
    }),
    input,
    { mode: 'local', maxChars: 1000 },
    ctx,
  );
  assert.equal(refineCalls, 0);
  assert.equal(outcome.text, 'clean text');
});

test("runOcr: an image with no text skips the refinement pass", async () => {
  let refineCalls = 0;
  await assert.rejects(
    runOcr(
      engines({
        tesseract: async () => ({ text: '' }),
        refine: async () => {
          refineCalls += 1;
          return { text: 'too late' };
        },
        windows: async () => ({ text: '' }),
        llm: async () => ({ text: '', truncated: false }),
      }),
      input,
      { mode: 'local', maxChars: 1000 },
      ctx,
    ),
    /no engine could read this image/,
  );
  assert.equal(refineCalls, 0);
});

test("runOcr: keep-best prefers a reported confidence over a longer silent pass", async () => {
  const outcome = await runOcr(
    engines({
      tesseract: async () => ({ text: 'short', confidence: 51 }),
      windows: async () => ({ text: 'a much longer transcript from the other engine' }),
    }),
    input,
    { mode: 'local', maxChars: 1000 },
    ctx,
  );
  assert.equal(outcome.engine, 'tesseract');
  assert.equal(outcome.text, 'short');
});

test("runOcr: a truncated model transcript is flagged, not passed off as complete", async () => {
  const outcome = await runOcr(
    engines({
      tesseract: async () => ({ text: '' }),
      windows: async () => {
        throw new Error('the Windows OCR engine is only available on Windows');
      },
      llm: async () => ({ text: 'the beginning of a very long screen', truncated: true }),
    }),
    input,
    { mode: 'auto', maxChars: 1000 },
    ctx,
  );
  assert.equal(outcome.engine, 'llm');
  assert.equal(outcome.truncated, true);
});

test("pickBest: too-thin text never wins on confidence alone", () => {
  const best = pickBest([
    { engine: 'tesseract', text: 'ab', confidence: 96, ms: 1 },
    { engine: 'windows', text: 'a full window of text', ms: 1 },
  ]);
  assert.equal(best?.engine, 'windows');
});

test("ocr_image asks for document segmentation, ocr_screen for sparse text", async () => {
  const seen: Array<number | undefined> = [];
  const spy = engines({
    tesseract: async (_input, options) => {
      seen.push(options.psm);
      return { text: 'text from the window', confidence: 90 };
    },
  });
  await ocrTool(fakeApi(), spy).handler({ path: 'C:\\work\\shot.png' }, ctx);
  await ocrScreenTool(fakeApi({ capture: async () => screenCapture() }), spy).handler({}, ctx);
  assert.deepEqual(seen.slice(0, 2), [3, 11]);
});

test("ocr_screen says so when the model ran out of output tokens", async () => {
  const tool = ocrScreenTool(
    fakeApi({ capture: async () => screenCapture() }),
    engines({
      tesseract: async () => ({ text: '' }),
      windows: async () => ({ text: '' }),
      llm: async () => ({ text: 'line one of a huge wall of text', truncated: true }),
    }),
  );
  const result = await tool.handler({}, ctx);
  assert.match(result.content, /hit its output limit/);
});
test('ocr_image blames the budget, not the screenshot, when the model spends it all thinking', async () => {
  // Measured against deepseek-flash: 2000 output tokens of reasoning, finish=length, content "".
  const tool = ocrTool(
    fakeApi(),
    engines({
      llm: async () => ({ text: '', truncated: true }),
    }),
  );
  const result = await tool.handler({ path: 'C:\\work\\shot.png', mode: 'llm' }, ctx);
  assert.equal(result.failed, true);
  assert.match(result.content, /hit its output limit/);
  assert.doesNotMatch(result.content, /saw no legible text/);
});
