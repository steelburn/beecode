/**
 * The GPU half of the ASR capability probe (docs/asr-tiering.md).
 *
 * `app.getGPUInfo('complete')` only exists in the Electron main process, while the service that
 * spawns `whisper-cli` is a plain Node process. So the main process reads the GPU once at startup
 * and writes what it found to `gpu.json` under the beeCode home; the probe reads that file. One
 * small JSON file is a cheaper bridge than an RPC the service would have to wait for before it
 * could answer its first transcription.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AsrGpu } from '../shared/asrTiering';
import { beeCodeHome } from '../shared/tools';

/** NVIDIA's PCI vendor id — the only vendor whisper.cpp has a CUDA backend for. */
const NVIDIA_VENDOR_ID = 0x10de;
const GIB = 1024 ** 3;

/** The shape `app.getGPUInfo('complete')` answers with, narrowed to what is read here. */
interface CompleteGpuInfo {
  gpuDevice?: { vendorId?: number; deviceId?: number; active?: boolean; deviceString?: string }[];
  auxAttributes?: { videoMemory?: number };
}

/**
 * Turn `app.getGPUInfo('complete')` output into the two fields the tier table cares about.
 *
 * Apple silicon reports no VRAM at all — unified memory *is* the RAM, and T3 there means "the
 * platform can run the f16 turbo model", not "a discrete card with 6 GB". CUDA is inferred from
 * the PCI vendor id, and its VRAM from `auxAttributes.videoMemory`, which is 0 on drivers that do
 * not report it: an unreported card stays below the 6 GB T3 rule rather than being assumed big.
 */
export function gpuFromInfo(info: CompleteGpuInfo | undefined, platform: string, arch: string): AsrGpu {
  if (platform === 'darwin' && arch === 'arm64') return { kind: 'apple-silicon', vramGB: 0 };
  const devices = Array.isArray(info?.gpuDevice) ? info.gpuDevice : [];
  const nvidia = devices.find((device) => device.vendorId === NVIDIA_VENDOR_ID);
  if (!nvidia) return { kind: 'none', vramGB: 0 };
  const bytes = info?.auxAttributes?.videoMemory;
  const vramGB = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? Math.round((bytes / GIB) * 10) / 10 : 0;
  return { kind: 'cuda', vramGB };
}

/** `gpu.json` — the file the service's probe reads. */
export function gpuInfoFile(): string {
  return join(beeCodeHome(), 'gpu.json');
}

/** Write the GPU facts for the service. Best effort: a missing file means "no GPU". */
export function writeGpuInfo(gpu: AsrGpu): void {
  try {
    mkdirSync(beeCodeHome(), { recursive: true });
    writeFileSync(gpuInfoFile(), `${JSON.stringify(gpu)}\n`, 'utf8');
  } catch {
    /* read-only home: the probe simply sees no GPU and picks a RAM tier */
  }
}

/**
 * Read the GPU from Electron and publish it. Called once, after `app.whenReady()`: the GPU
 * process is still starting before that, and `getGPUInfo` would answer with an empty device list.
 */
export async function captureGpuInfo(
  getGpuInfo: (infoType: 'complete') => Promise<unknown>,
  platform: string = process.platform,
  arch: string = process.arch,
): Promise<AsrGpu> {
  const answer = await getGpuInfo('complete').catch(() => undefined);
  const gpu: AsrGpu =
    platform === 'darwin' && arch === 'arm64'
      ? { kind: 'apple-silicon', vramGB: 0 }
      : gpuFromInfo(answer as CompleteGpuInfo | undefined, platform, arch);
  writeGpuInfo(gpu);
  return gpu;
}
