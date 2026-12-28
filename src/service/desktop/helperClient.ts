/**
 * Client for the resident desktop helper (`native/desktop-helper`).
 *
 * One JSON request per stdin line, `{"id":1,"cmd":"list","args":{}}`; one JSON reply per
 * stdout line, `{"id":1,"ok":...}` or `{"id":1,"error":"..."}`.
 *
 * Only one request is on the wire at a time, so a timeout always belongs to the request that
 * hung. A helper that crashes or hangs is dropped and the next request starts a fresh one.
 * A request that was sent is never sent again — the action may already have happened —
 * while requests still waiting their turn are safe to run on the new process.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface HelperClientOptions {
  command: string;
  args?: string[];
  /** Default time allowed for one request. */
  timeoutMs?: number;
}

interface Pending {
  id: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export class HelperClient {
  private child?: ChildProcessWithoutNullStreams;
  private pending?: Pending;
  private queue: Promise<unknown> = Promise.resolve();
  private nextId = 1;
  private disposed = false;

  constructor(private readonly options: HelperClientOptions) {}

  request<T>(cmd: string, args: object = {}, timeoutMs = this.options.timeoutMs ?? 10_000): Promise<T> {
    const result = this.queue.then(() => this.send(cmd, args, timeoutMs));
    this.queue = result.catch(() => undefined);
    return result as Promise<T>;
  }

  dispose(): void {
    this.disposed = true;
    this.drop(new Error('desktop helper was stopped'));
  }

  private send(cmd: string, args: object, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.disposed) {
        reject(new Error('desktop helper was stopped'));
        return;
      }
      const child = this.child ?? this.start();
      const id = this.nextId++;
      const timer = setTimeout(
        () => this.drop(new Error(`desktop helper did not answer "${cmd}" within ${timeoutMs} ms`)),
        timeoutMs,
      );
      this.pending = { id, resolve, reject, timer };
      child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
    });
  }

  private start(): ChildProcessWithoutNullStreams {
    const child = spawn(this.options.command, this.options.args ?? [], { windowsHide: true });
    this.child = child;
    // A process that has been replaced may still report; only the current one counts.
    const fail = (reason: string) => {
      if (this.child === child) this.drop(new Error(reason));
    };
    child.on('error', (error) => fail(`desktop helper could not start: ${error.message}`));
    child.on('close', (code) => fail(`desktop helper exited (${code ?? 'killed'})`));
    // Writing to a helper that just died raises EPIPE here; `close` reports the failure.
    child.stdin.on('error', () => undefined);
    child.stderr.resume();
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.child === child) this.receive(line);
    });
    return child;
  }

  private receive(line: string): void {
    let reply: { id?: number; ok?: unknown; error?: string };
    try {
      reply = JSON.parse(line);
    } catch {
      this.drop(new Error('desktop helper sent an unreadable reply'));
      return;
    }
    const pending = this.pending;
    if (!pending || reply?.id !== pending.id) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    if (typeof reply.error === 'string') pending.reject(new Error(reply.error));
    else pending.resolve(reply.ok);
  }

  /** Kill the current process and fail the request it was working on. */
  private drop(error: Error): void {
    const child = this.child;
    const pending = this.pending;
    this.child = undefined;
    this.pending = undefined;
    child?.kill();
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.reject(error);
  }
}
