/**
 * Probe (run by `scripts/probes/probe-download.mjs`): does a page download in the sandboxed
 * browser session really land in `<workspace>/Downloads`, and where exactly?
 *
 * Three runs in one process, each against its own workspace (and therefore its own cookie
 * partition, because `browserSession()` only installs the download handler once per
 * partition):
 *   1. sequential — two downloads of the same suggested name, awaited one after the other,
 *      so folder creation AND the collision suffix (`probe (1).txt`) are exercised;
 *   2. concurrent — two same-name downloads fired before either finishes, which shows the
 *      de-duplication is not race-safe: both resolve to the same path and one file survives;
 *   3. no workspace — the same download, which must be refused with nothing written.
 *
 * All three go through `browserSession()` from `src/main/browser/session.ts`, i.e. the real
 * `will-download` handler the dock uses; only the surrounding UI is left out.
 */
import { app, BrowserWindow, WebContentsView } from 'electron';
import { createServer, type Server } from 'node:http';
import { existsSync, readdirSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { browserSession } from '../../src/main/browser/session';
import { downloadsDir } from '../../src/main/browser/downloads';
import type { BrowserDownloadInfo } from '../../src/shared/browser';

function arg(name: string): string {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  if (!hit) throw new Error(`missing --${name}=…`);
  return hit.slice(name.length + 3);
}

const workspace = arg('workspace');
const workspaceTwo = arg('workspace2');
const reportPath = arg('report');

const BODY = 'beeCode download probe\n';
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(100);
  }
  return check();
}

/** A tiny server whose only job is to hand out one attachment with a fixed name. */
function serve(): Promise<{ server: Server; url: string }> {
  return new Promise((done) => {
    const server = createServer((_request, response) => {
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-disposition': 'attachment; filename="probe.txt"',
        'content-length': String(Buffer.byteLength(BODY)),
      });
      response.end(BODY);
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      done({ server, url: `http://127.0.0.1:${port}/probe.txt` });
    });
  });
}

interface RunResult {
  downloads: BrowserDownloadInfo[];
  files: { path: string; bytes: number; head: string }[];
  elapsedMs: number;
}

async function run(workspaceRoot: string | undefined, url: string, count: number, sequential: boolean): Promise<RunResult> {
  const downloads: BrowserDownloadInfo[] = [];
  const started = Date.now();
  const ses = browserSession({
    workspace: workspaceRoot,
    userAgent: 'chrome',
    // In-memory, like the dock's default: no cookies survive the run.
    persistSession: false,
    onDownload: (info) => void downloads.push(info),
  });
  const win = new BrowserWindow({ show: false, width: 900, height: 700 });
  const view = new WebContentsView({
    webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 900, height: 700 });
  for (let index = 0; index < count; index += 1) {
    const before = downloads.length;
    view.webContents.downloadURL(url);
    if (!sequential) continue;
    // `onDownload` fires from the item's `done` handler, i.e. after the bytes are on disk,
    // so one reported download is one settled download.
    await waitFor(() => downloads.length > before, 30_000);
    await sleep(200);
  }
  await waitFor(() => downloads.length >= count, 30_000);
  await sleep(300);
  view.webContents.close();
  win.destroy();

  const files = downloads
    .filter((download) => download.path && existsSync(download.path))
    .map((download) => ({
      path: download.path as string,
      bytes: statSync(download.path as string).size,
      head: readFileSync(download.path as string, 'utf8').slice(0, 40),
    }));
  return { downloads, files, elapsedMs: Date.now() - started };
}

async function main(): Promise<void> {
  await app.whenReady();
  app.on('window-all-closed', () => undefined);
  const { server, url } = await serve();

  const targetDir = downloadsDir(workspace);
  const existedBefore = existsSync(targetDir);
  const sequential = await run(workspace, url, 2, true);
  const afterSequential = existsSync(targetDir) ? readdirSync(targetDir) : [];
  // A second run in the SAME workspace would reuse the already-hardened partition, where the
  // first run's onDownload stays installed (`hardened.has(partition) → return`, session.ts:72).
  // So the concurrency case gets its own workspace, hence its own partition.
  const concurrent = await run(workspaceTwo, url, 2, false);
  const concurrentDir = downloadsDir(workspaceTwo);
  const afterConcurrent = existsSync(concurrentDir) ? readdirSync(concurrentDir) : [];
  const withoutWorkspace = await run(undefined, url, 1, true);
  const strayInWorkspaceRoot = readdirSync(workspace);

  server.close();
  writeFileSync(
    reportPath,
    `${JSON.stringify(
      {
        workspace,
        downloadsDir: targetDir,
        existedBefore,
        afterFolder: afterSequential.length > 0,
        folderEntries: afterSequential,
        concurrentDir,
        afterConcurrent,
        sequential,
        concurrent,
        withoutWorkspace,
        strayInWorkspaceRoot,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  app.exit(0);
}

main().catch((error: unknown) => {
  writeFileSync(reportPath, `${JSON.stringify({ error: String(error) }, null, 2)}\n`, 'utf8');
  app.exit(1);
});
