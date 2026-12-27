import { spawn, spawnSync } from 'node:child_process';
import { findExecutable, findExecutableAsync, spawnSpec } from '../executables';
import { childEnvironment } from '../python';

export interface CliAgentConfig {
  id: string;
  label: string;
  command: string;
  args: string[];
  enabled: boolean;
  /** Added by the user instead of seeded from {@link AGENT_PRESETS}. */
  custom?: boolean;
}

/** Result of looking a command up on PATH. */
export interface CommandProbe {
  onPath: boolean;
  /** First line of `<command> --version`, when the CLI answers. */
  version?: string;
  detail?: string;
}

/**
 * Built-in catalogue of external coding agents beeCode knows how to drive.
 *
 * Detection walks this list on PATH: a binary that is found but not configured is
 * offered to the user in Settings instead of being silently ignored.
 */
export const AGENT_PRESETS: ReadonlyArray<Omit<CliAgentConfig, 'enabled'>> = [
  { id: 'claude', label: 'Claude Code', command: 'claude', args: ['-p'] },
  { id: 'codex', label: 'Codex CLI', command: 'codex', args: ['exec'] },
  { id: 'opencode', label: 'opencode', command: 'opencode', args: ['run'] },
  { id: 'gemini', label: 'Gemini CLI', command: 'gemini', args: ['-p'] },
  { id: 'aider', label: 'Aider', command: 'aider', args: ['--message'] },
  { id: 'hermes', label: 'Hermes', command: 'hermes', args: [] },
  { id: 'cursor-agent', label: 'Cursor Agent', command: 'cursor-agent', args: ['-p'] },
  { id: 'dsh', label: 'dsh', command: 'dsh', args: [] },
  // `pi` runs one-shot with `-p <prompt>`; without the flag it opens its own TUI and
  // the delegation would block until the timeout fires.
  { id: 'pi', label: 'pi', command: 'pi', args: ['-p'] },
];

/** Ids the runner reserves for itself — a CLI may not take them over. */
const RESERVED_IDS = new Set(['internal']);

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/**
 * Sanitize `subagents.cliAgents` coming from config.json or `agents.save`.
 *
 * An entry without a command is dropped (it could never run), ids are slugged and
 * deduped, and the reserved ids are refused — the same "narrow, never widen" rule the
 * plugin manifest follows. Unknown fields are discarded rather than copied through.
 */
export function normalizeCliAgents(input: unknown): CliAgentConfig[] {
  const agents: CliAgentConfig[] = [];
  const seen = new Set<string>();
  const commands = new Set<string>();
  for (const raw of Array.isArray(input) ? input : []) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const command = typeof entry.command === 'string' ? entry.command.trim() : '';
    if (!command) continue;
    // Only the SAME command twice is a duplicate. Two different commands can share a
    // basename (`C:\tools\run.cmd` and `D:\ci\run.cmd`), so a taken id is suffixed
    // instead of silently dropping the second entry the user added.
    const commandKey = command.toLowerCase();
    if (commands.has(commandKey)) continue;
    const base = slug(typeof entry.id === 'string' && entry.id.trim() ? entry.id : command.split(/[\\/]/).pop() ?? command);
    if (!base || RESERVED_IDS.has(base)) continue;
    let id = base;
    for (let n = 2; seen.has(id); n += 1) id = `${base}-${n}`;
    seen.add(id);
    commands.add(commandKey);
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg): arg is string => typeof arg === 'string' && arg.length > 0)
      : [];
    agents.push({
      id,
      label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim().slice(0, 60) : id,
      command: command.slice(0, 500),
      args: args.slice(0, 20),
      enabled: entry.enabled !== false,
      ...(entry.custom === true ? { custom: true } : {}),
    });
  }
  return agents;
}

const PROBE_TIMEOUT_MS = 4000;

/** Look a command up on PATH and read its version. Never throws. */
export function probeCommand(command: string): CommandProbe {
  if (!command.trim()) return { onPath: false, detail: 'no command configured' };
  try {
    // PATH plus the conventional install roots: a CLI installed per-user, or by an
    // installer that never refreshed the session PATH, is still installed.
    const location = findExecutable(command);
    if (!location) return { onPath: false, detail: `${command} not found on PATH` };
    // `spawnSpec` starts a `.cmd` shim (codex.cmd, claude.cmd) through `cmd /d /s /c` with
    // quoted args instead of `shell: true` — which Node 24 flags as DEP0190.
    const spec = spawnSpec(location, ['--version']);
    const versionRun = spawnSync(spec.file, spec.args, {
      windowsHide: true,
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      env: childEnvironment(),
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const version = String(versionRun.stdout ?? versionRun.stderr ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return {
      onPath: true,
      version: version ? version.slice(0, 120) : undefined,
      detail: location?.trim(),
    };
  } catch (err) {
    return { onPath: false, detail: (err as Error).message };
  }
}

/**
 * Non-blocking twin of {@link probeCommand}: the same answer, but the spawns never freeze
 * the event loop. `agents.list` runs on every boot and a CLI that is slow to print its
 * version used to stall every other request in the service for seconds.
 */
export async function probeCommandAsync(command: string): Promise<CommandProbe> {
  if (!command.trim()) return Promise.resolve({ onPath: false, detail: 'no command configured' });
  const location = await findExecutableAsync(command);
  if (!location) return { onPath: false, detail: `${command} not found on PATH` };
  return new Promise<CommandProbe>((resolve) => {
    let out = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (probe: CommandProbe) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(probe);
    };
    try {
      const spec = spawnSpec(location, ['--version']);
      const child = spawn(spec.file, spec.args, {
        windowsHide: true,
        env: childEnvironment(),
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
      timer = setTimeout(() => {
        child.kill();
        settle({ onPath: true, detail: location.trim() });
      }, PROBE_TIMEOUT_MS);
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      const collect = (chunk: string) => {
        if (out.length < 4096) out += chunk;
      };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      child.on('error', (err) => settle({ onPath: false, detail: err.message }));
      child.on('close', () => {
        const version = out
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0);
        settle({
          onPath: true,
          version: version ? version.slice(0, 120) : undefined,
          detail: location.trim(),
        });
      });
    } catch (err) {
      settle({ onPath: false, detail: (err as Error).message });
    }
  });
}

export interface CliRunResult {
  exitCode: number | null;
  output: string;
  error?: string;
  timedOut: boolean;
}

/**
 * Thin adapter over an external coding-agent CLI (codex / claude / gemini / aider …).
 *
 * beeCode only needs one contract: `<command> <configured args…> <prompt>` writing
 * progress to stdout. That keeps new agents a config entry instead of a class, which is
 * also how ado-code's adapter registry stays small.
 */
export class CliAgentAdapter {
  constructor(readonly config: CliAgentConfig) {}

  get id(): string {
    return this.config.id;
  }

  get label(): string {
    return this.config.label;
  }

  /**
   * `where` / `which` probe plus a `--version` read — availability and version are
   * reported to the UI so the user can see which detection result they are trusting.
   */
  probe(): { available: boolean; detail?: string; version?: string; onPath: boolean } {
    if (!this.config.enabled) {
      return { available: false, onPath: false, detail: 'disabled in config' };
    }
    const probe = probeCommand(this.config.command);
    return {
      available: probe.onPath,
      onPath: probe.onPath,
      version: probe.version,
      detail: probe.onPath
        ? probe.version ?? probe.detail
        : `${this.config.command} not found on PATH`,
    };
  }

  buildArgv(prompt: string): string[] {
    return [...this.config.args, prompt];
  }

  async run(
    prompt: string,
    options: {
      cwd: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      onOutput?: (chunk: string) => void;
    },
  ): Promise<CliRunResult> {
    const timeoutMs = options.timeoutMs ?? 15 * 60_000;
    const argv = this.buildArgv(prompt);

    return new Promise<CliRunResult>((resolve) => {
      let output = '';
      let settled = false;
      let timedOut = false;

      // Resolved the way probeCommand resolves it: an installer that never refreshed the
      // session PATH leaves the CLI installed but invisible to a bare spawn.
      const command = findExecutable(this.config.command) ?? this.config.command;
      // The prompt rides in `argv`, so quoting is what keeps a `.cmd` shim working:
      // `spawnSpec` quotes every arg for `cmd.exe` (see `quoteForCmd`).
      const spec = spawnSpec(command, argv);
      const child = spawn(spec.file, spec.args, {
        cwd: options.cwd,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        env: { ...childEnvironment(), BEECODE_SUBAGENT: '1' },
      });

      const finish = (result: CliRunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);

      const onAbort = () => child.kill();
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const capture = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        output += text;
        options.onOutput?.(text);
      };

      child.stdout?.on('data', capture);
      child.stderr?.on('data', capture);
      child.on('error', (err) => finish({ exitCode: -1, output, error: err.message, timedOut }));
      child.on('close', (code) =>
        finish({
          exitCode: code,
          output,
          error:
            code === 0
              ? undefined
              : timedOut
                ? `timed out after ${timeoutMs}ms`
                : `exited with code ${code}`,
          timedOut,
        }),
      );
    });
  }
}
