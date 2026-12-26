/**
 * Probe (run by `scripts/probes/probe-voice-pack.mjs`): with a voice pack installed, does the app
 * offer the voices it can say — in the composer picker and in Settings → TTS — and does Hear
 * really speak the voice it names?
 *
 * It drives the REAL app (`package.json`'s main, `dist/main.js`) rather than a test harness: the
 * app is booted against a scratch BEECODE_HOME whose `toolchain` is a junction onto the real
 * ~/.beecode/toolchain, so the genuinely installed pack is found while the user's own config is
 * never written. The clip that reaches the audio element is read back as bytes and measured, so
 * "Hear works" means a 24 kHz WAV came out and two voices measure differently.
 *
 * Two boots: TTS on (the feature) and TTS off (the negative — no pack, nothing offered).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';

/** Where the runner put the report; the whole probe writes nothing else the caller reads. */
const reportPath = process.argv
  .find((a) => a.startsWith('--report='))
  ?.slice('--report='.length);

/** Which engine speaks: the Python pack (kokoro) or the file-per-voice one (piper). */
const engine =
  process.argv.find((a) => a.startsWith('--engine='))?.slice('--engine='.length) === 'piper'
    ? 'piper'
    : 'kokoro';

const root = process.cwd();
const scratch = join(root, '.local', 'dist-test', 'probe-voice-pack');
const home = join(scratch, 'home');
const userData = join(scratch, 'user-data');

const log = (line: string): void => console.log(`[probe-voice-pack] ${line}`);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Empty the scratch home without touching what its `toolchain` link points at: a recursive rm
 * walks *through* a Windows junction, so the second boot of this probe used to delete the real
 * `~/.beecode/toolchain` through the link the first boot had just made. Every entry is dropped
 * by name instead, the link is removed on its own, and the folder itself only goes once nothing
 * links out of it any more.
 */
function dropScratchHome(): void {
  const link = join(home, 'toolchain');
  if (existsSync(home)) {
    for (const entry of readdirSync(home)) {
      if (entry === 'toolchain') continue;
      rmSync(join(home, entry), { recursive: true, force: true });
    }
  }
  try {
    lstatSync(link);
    // rmdirSync drops the junction itself; a recursive rm would follow it to the real folder.
    rmdirSync(link);
  } catch {
    // no scratch home yet, or nothing linked in it
  }
  let linked = false;
  try {
    lstatSync(link);
    linked = true;
  } catch {
    // the link is gone, which is what this wants
  }
  if (!linked) rmSync(home, { recursive: true, force: true });
}

/** The scratch home the app boots against: the user's config, the real toolchain, our own clock. */
function writeScratchHome(tts: boolean): void {
  dropScratchHome();
  mkdirSync(join(home, 'workspace'), { recursive: true });
  const real = join(homedir(), '.beecode');
  const base = (
    existsSync(join(real, 'config.json'))
      ? JSON.parse(readFileSync(join(real, 'config.json'), 'utf8'))
      : {}
  ) as Record<string, unknown>;
  const media = (base.media ?? {}) as Record<string, unknown>;
  const config = {
    ...base,
    // never the user's own folder: a stray write would land in their real workspace
    workspace: { ...((base.workspace ?? {}) as object), root: join(home, 'workspace'), recent: [] },
    media: {
      ...media,
      tts: { ...((media.tts ?? {}) as object), enabled: tts, presetId: 'local', localEngine: engine },
    },
  };
  writeFileSync(join(home, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  writeFileSync(
    join(home, 'onboarding.json'),
    `${JSON.stringify({ complete: true, completedAt: new Date().toISOString(), version: app.getVersion() }, null, 2)}\n`,
    'utf8',
  );
  const toolchain = join(real, 'toolchain');
  if (!existsSync(toolchain)) {
    throw new Error(`no toolchain at ${toolchain} — install the pack first (npm run media:fetch)`);
  }
  symlinkSync(toolchain, join(home, 'toolchain'), process.platform === 'win32' ? 'junction' : 'dir');
}

/** The app itself, on a devtools port, with the scratch home. */
function launchApp(port: number): ChildProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, BEECODE_HOME: home };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'ELECTRON_ENABLE_LOGGING']) {
    delete env[key];
  }
  // --user-data-dir keeps localStorage (beecode.voice.name) out of the user's real profile.
  return spawn(
    process.execPath,
    [root, `--remote-debugging-port=${port}`, `--user-data-dir=${userData}`],
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
}

interface PageTarget {
  url: string;
  webSocketDebuggerUrl: string;
}

async function waitForPage(port: number): Promise<PageTarget> {
  for (let i = 0; i < 90; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = (await res.json()) as PageTarget[];
      const page = targets.find((t) => /index\.html|app\.html/i.test(t.url));
      if (page?.webSocketDebuggerUrl) return page;
    } catch {
      /* not up yet */
    }
    await sleep(1000);
  }
  throw new Error('the renderer page never appeared on the devtools port');
}

/** Just enough of the devtools protocol to evaluate in the page and wait for the answer. */
class Devtools {
  private next = 1;
  private readonly pending = new Map<number, (msg: any) => void>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const msg = JSON.parse(String((event as MessageEvent).data));
      const done = this.pending.get(msg.id);
      if (done) {
        this.pending.delete(msg.id);
        done(msg);
      }
    });
  }

  static async open(url: string): Promise<Devtools> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error(`devtools would not open ${url}`)), {
        once: true,
      });
    });
    return new Devtools(socket);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 180_000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression: string): Promise<any> {
    const out = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (out.exceptionDetails) {
      throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
    }
    return out.result?.value;
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      /* already gone */
    }
  }
}

// ── the page scripts ────────────────────────────────────────────────────────────────────────────

/** What the service says about voices, as the renderer asks it. */
const STATE = `(async () => {
  const state = await window.beeCode.invoke('media.voice', {});
  return {
    tts: !!state.tts,
    voice: state.voice ?? null,
    reason: state.reason ?? null,
    pack: state.pack
      ? { engine: state.pack.engine, defaultVoice: state.pack.defaultVoice, voices: state.pack.voices }
      : null,
  };
})()`;

const COMPOSER = `(() => {
  const more = document.getElementById('voice-more');
  const pick = document.getElementById('voice-pick');
  const hear = document.getElementById('voice-hear');
  const vis = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
  // The reply-voice controls live in one popup behind the microphone's chevron
  // (docs/voice-mode.md), so the picker is only on screen while it is open: open it the way
  // a user does, read it, and close it again so the next step sees a clean composer.
  const menuButtonVisible = vis(more);
  if (menuButtonVisible && more.getAttribute('aria-expanded') !== 'true') more.click();
  const report = {
    menuButtonVisible,
    pickerVisible: vis(pick),
    pickerOptions: pick ? [...pick.options].map((o) => ({ value: o.value, label: o.textContent.trim() })) : [],
    hearVisible: vis(hear),
    hearTitle: hear ? hear.title : '',
    storedPick: localStorage.getItem('beecode.voice.name'),
  };
  if (more.getAttribute('aria-expanded') === 'true') more.click();
  return report;
})()`;

/** Catch the clip on its way to the audio element, and keep the player that got it. */
const ARM = `(() => {
  window.__probeClips = [];
  if (!window.__probeArmed) {
    window.__probeArmed = true;
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => { window.__probeClips.push(blob); return create(blob); };
    const Native = window.Audio;
    window.__probePlayers = [];
    window.Audio = function (...args) {
      const el = new Native(...args);
      window.__probePlayers.push(el);
      return el;
    };
    window.Audio.prototype = Native.prototype;
  }
  return true;
})()`;

/** Read the clip back as bytes, plus whether the player actually ran with it. */
const CAPTURE = `
  const started = Date.now();
  let blob = null;
  while (Date.now() - started < 60000) {
    await new Promise((r) => setTimeout(r, 250));
    if (window.__probeClips.length) { blob = window.__probeClips[window.__probeClips.length - 1]; break; }
  }
  if (!blob) return { error: 'no clip reached the audio element within 60 s' };
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  const player = window.__probePlayers[window.__probePlayers.length - 1] ?? null;
  await new Promise((r) => setTimeout(r, 900));
  return {
    ms: Date.now() - started,
    bytes: bytes.length,
    b64: btoa(bin),
    played: !!player && !player.paused && player.currentTime > 0,
    currentTime: player ? Number(player.currentTime.toFixed(2)) : 0,
  };`;

const hearInComposer = (voice: string | null): string => `(async () => {
  const pick = document.getElementById('voice-pick');
  const hear = document.getElementById('voice-hear');
  if (!pick || !hear) return { error: 'the composer has no voice picker or Hear button' };
  if (${JSON.stringify(voice)} !== null) {
    pick.value = ${JSON.stringify(voice)};
    pick.dispatchEvent(new Event('change', { bubbles: true }));
  }
  window.__probeClips.length = 0;
  window.__probePlayers.length = 0;
  hear.click();
  ${CAPTURE}
})()`;

const openTtsSettings = `(async () => {
  document.getElementById('open-settings').click();
  let nav = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    await new Promise((r) => setTimeout(r, 200));
    nav = document.querySelector('[data-settings="experimental"]');
    if (nav && nav.offsetParent !== null) break;
  }
  if (!nav) return { error: 'the settings nav never showed the Experimental section' };
  nav.click();
  const t1 = Date.now();
  while (Date.now() - t1 < 20000) {
    await new Promise((r) => setTimeout(r, 200));
    if (document.querySelector('.voice-pack-row')) break;
  }
  const rows = [...document.querySelectorAll('.voice-pack-row')];
  return {
    rows: rows.length,
    heard: document.querySelectorAll('.voice-pack-hear').length,
    heardNames: [...document.querySelectorAll('.voice-pack-hear')].map((b) => b.title || b.textContent.trim()),
    picked: (document.querySelector('.voice-pack-name.is-picked') || {}).dataset?.voice ?? null,
    freeText: !!document.querySelector('#settings-body input[type="text"]') && !rows.length,
  };
})()`;

const hearInSettings = (voice: string): string => `(async () => {
  const name = [...document.querySelectorAll('.voice-pack-name')].find(
    (b) => b.dataset.voice === ${JSON.stringify(voice)},
  );
  const row = name ? name.closest('.voice-pack-row') : null;
  const hear = row ? row.querySelector('.voice-pack-hear') : null;
  if (!hear) return { error: 'no Hear button for ' + ${JSON.stringify(voice)} };
  window.__probeClips.length = 0;
  window.__probePlayers.length = 0;
  hear.click();
  ${CAPTURE}
})()`;

/** Put the stored pick back: the app writes localStorage, and it may be the user's own profile. */
const restorePick = (value: string | null): string => `(() => {
  if (${JSON.stringify(value)} === null) localStorage.removeItem('beecode.voice.name');
  else localStorage.setItem('beecode.voice.name', ${JSON.stringify(value)});
  return localStorage.getItem('beecode.voice.name');
})()`;

// ── the wav, measured ───────────────────────────────────────────────────────────────────────────

interface Wav {
  format?: number;
  channels?: number;
  rate?: number;
  bits?: number;
  seconds?: number;
  rms?: number;
  peak?: number;
  zcr?: number;
  error?: string;
}

/**
 * What the clip sounds like, numerically. RMS says how loud, zero-crossings-per-second tracks the
 * pitch of the voice — enough to tell two voices apart without listening.
 */
function analyzeWav(base64: string): Wav {
  const buf = Buffer.from(base64, 'base64');
  if (buf.length < 44) return { error: 'clip too short to be a wav' };
  let off = 12;
  let fmt: Omit<Wav, 'seconds' | 'rms' | 'peak' | 'zcr'> | null = null;
  let data: Buffer | null = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = buf.subarray(off + 8, off + 8 + size);
    if (id === 'fmt ') {
      fmt = {
        format: body.readUInt16LE(0),
        channels: body.readUInt16LE(2),
        rate: body.readUInt32LE(4),
        bits: body.readUInt16LE(14),
      };
    }
    if (id === 'data') data = body;
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data) return { error: 'wav without fmt/data' };
  const count = Math.floor(data.length / 2);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) samples[i] = data.readInt16LE(i * 2);
  let sum = 0;
  let peak = 0;
  let crossings = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sum += s * s;
    const magnitude = Math.abs(s);
    if (magnitude > peak) peak = magnitude;
    if (i > 0 && (samples[i - 1] < 0) !== (s < 0)) crossings++;
  }
  const seconds = samples.length / (fmt.rate || 24000) / (fmt.channels || 1);
  return {
    format: fmt.format,
    channels: fmt.channels,
    rate: fmt.rate,
    bits: fmt.bits,
    seconds: Number(seconds.toFixed(2)),
    rms: Number(Math.sqrt(sum / Math.max(1, samples.length)).toFixed(1)),
    peak,
    zcr: Number((crossings / Math.max(0.001, seconds)).toFixed(0)),
  };
}

/** How far apart two takes are, in percent of the first. */
function apart(a: Wav, b: Wav): { rmsPercent: number; zcrPercent: number } {
  const percent = (x: number | undefined, y: number | undefined): number =>
    Number((((Number(y) - Number(x)) / Math.max(1, Number(x))) * 100).toFixed(1));
  return { rmsPercent: percent(a.rms, b.rms), zcrPercent: percent(a.zcr, b.zcr) };
}

// ── the run ─────────────────────────────────────────────────────────────────────────────────────

type Take = {
  label: string;
  voice: string | null;
  ms?: number;
  played?: boolean;
  bytes?: number;
} & Wav;

async function boot(tts: boolean, port: number): Promise<{ dv: Devtools; child: ChildProcess }> {
  writeScratchHome(tts);
  const child = launchApp(port);
  child.stdout?.on('data', (c) => process.stdout.write(String(c)));
  child.stderr?.on('data', (c) => process.stderr.write(String(c)));
  const page = await waitForPage(port);
  const dv = await Devtools.open(page.webSocketDebuggerUrl);
  return { dv, child };
}

async function stop(child: ChildProcess, dv: Devtools): Promise<void> {
  dv.close();
  child.kill();
  await sleep(1500);
}

async function main(): Promise<void> {
  if (!reportPath) throw new Error('--report=<path> is required');
  mkdirSync(scratch, { recursive: true });

  // ── the feature: TTS on, the pack installed ──────────────────────────────────────────────────
  log('booting the app with TTS on');
  const { dv, child } = await boot(true, 9333);
  let report: Record<string, unknown>;
  try {
    const state = await dv.evaluate(STATE);
    log(`media.voice → tts=${state.tts} pack=${state.pack ? state.pack.voices.length : 'none'}`);

    const composer = await dv.evaluate(COMPOSER);
    await dv.evaluate(ARM);

    const voices: string[] = state.pack?.voices ?? [];
    if (voices.length < 3) {
      // Below three there is nothing to compare: the runner judges the pack size, this only stops
      // the probe from measuring one voice against itself.
      throw new Error(`the pack names ${voices.length} voices — three are needed to tell them apart`);
    }
    const first = voices.includes('af_heart') ? 'af_heart' : (voices[0] ?? '');
    const second = voices.includes('am_puck') ? 'am_puck' : (voices.find((v) => v !== first) ?? '');
    const third = voices.includes('bf_emma')
      ? 'bf_emma'
      : (voices.find((v) => v !== first && v !== second) ?? '');

    const takes: Take[] = [];
    const listen = async (label: string, voice: string, clip: any): Promise<void> => {
      const wav = analyzeWav(clip.b64 ?? '');
      takes.push({ label, voice: clip.voice ?? voice, ms: clip.ms, played: clip.played, bytes: clip.bytes, ...wav });
      log(
        `${label} → ${voice}: ${wav.seconds ?? '?'}s ${wav.rate ?? '?'}Hz rms=${wav.rms ?? '?'} zcr=${wav.zcr ?? '?'} played=${clip.played}`,
      );
    };

    // Same voice twice is the control: a different voice has to be further apart than that.
    await listen('composer', first, await dv.evaluate(hearInComposer(first)));
    await listen('control', first, await dv.evaluate(hearInComposer(first)));
    await listen('composer', second, await dv.evaluate(hearInComposer(second)));

    // takes[0] and takes[1] are the same voice twice; takes[2] is a different voice.
    const control = apart(takes[0], takes[1]);
    const differ = apart(takes[0], takes[2]);

    // ── Settings → Experimental → TTS ──────────────────────────────────────────────────────────
    log('opening Settings → TTS');
    const settings = await dv.evaluate(openTtsSettings);
    const heardClip = settings?.error ? { error: settings.error } : await dv.evaluate(hearInSettings(third ?? first));
    const heardWav = heardClip?.error ? heardClip : analyzeWav(heardClip.b64 ?? '');
    if (settings && !settings.error) {
      log(`settings rows=${settings.rows} hear buttons=${settings.heard} picked=${settings.picked}`);
    }

    const storedPick = composer?.storedPick ?? null;
    const restored = await dv.evaluate(restorePick(storedPick));

    report = {
      state,
      pack: state.pack,
      composer: {
        menuButtonVisible: composer.menuButtonVisible,
        pickerVisible: composer.pickerVisible,
        pickerOptions: composer.pickerOptions,
        hearVisible: composer.hearVisible,
        hearTitle: composer.hearTitle,
      },
      takes,
      compare: { control, voices: differ },
      settings: { ...settings, clip: { voice: third ?? first, ...heardWav } },
      pick: { before: storedPick, after: restored },
    };
  } finally {
    await stop(child, dv);
  }

  // ── the negative: TTS off, so there is no pack to offer ──────────────────────────────────────
  log('booting the app with TTS off');
  const off = await boot(false, 9334);
  try {
    const state = await off.dv.evaluate(STATE);
    const composer = await off.dv.evaluate(COMPOSER);
    report.negative = {
      tts: state.tts,
      reason: state.reason,
      pack: state.pack,
      pickerVisible: composer.pickerVisible,
      menuButtonVisible: composer.menuButtonVisible,
      hearVisible: composer.hearVisible,
    };
    log(`TTS off → tts=${state.tts} pack=${state.pack ?? 'none'} picker=${composer.pickerVisible}`);
  } finally {
    await stop(off.child, off.dv);
  }

  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  log(`wrote ${reportPath}`);
  app.exit(0);
}

main().catch((error: unknown) => {
  const text = String((error as Error)?.stack ?? error);
  if (reportPath) writeFileSync(reportPath, `${JSON.stringify({ error: text }, null, 2)}\n`, 'utf8');
  console.error(`[probe-voice-pack] ${text}`);
  app.exit(1);
});
