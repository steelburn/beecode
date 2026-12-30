import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { provenanceWarnings, stampDocumentsSince } from '../../shared/documentProvenance';
import { childEnvironment } from '../python';
import { killProcessTree } from '../procTree';
import type { ToolDefinition } from '../../shared/tools';
import type { AuditLog } from '../audit';
import type { PolicyEngine } from '../policy';
import { errorResult, jsonResult, num, requireStr, str } from './registry';

interface ShellToolDeps {
  policy: PolicyEngine;
  audit: AuditLog;
}

const MAX_OUTPUT = 32 * 1024;

/**
 * How long to keep waiting for the output pipes after the shell itself has exited. 'close'
 * only fires once every process holding them is gone, and a grandchild that survived the
 * shell keeps them open indefinitely — so the result cannot be allowed to hinge on it.
 */
const EXIT_DRAIN_MS = 500;

export function shellTools(deps: ShellToolDeps): ToolDefinition[] {
  const { policy, audit } = deps;

  return [
    {
      name: 'shell_run',
      description:
        'Run one shell command in the workspace. A command either matches a prefix the policy runs without asking or it raises an approval card. Chaining or redirecting (& | < > ; and the like) always raises one card showing the whole line, so it never runs unattended — sending the commands one at a time is easier for the user to approve. Every run is audited.',
      mutating: true,
      group: 'shell',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command line to execute.' },
          cwd: { type: 'string', description: 'Working directory (defaults to the session workspace).' },
          timeoutMs: { type: 'number', description: 'Kill after this many ms (default 60000).' },
        },
        required: ['command'],
        additionalProperties: false,
      },
      preview: (args, ctx) => {
        const command = String(args.command ?? '');
        const summary = `$ ${command}`;
        // The policy answers first: its `requiresApproval` is the tier (`autoRun` false,
        // `needsApproval` true). A refused command comes back refused, not dressed up as a card
        // — the handler's denial is the message the model needs to adapt to.
        const decision = policy.evaluateShell(command, ctx.shellGrants ?? []);
        if (!decision.allowed) {
          return { requiresApproval: false, summary, reason: `policy: ${decision.reason}` };
        }
        // No mode check here: whether a command needs a card is the policy's answer in every
        // mode, and the agent loop decides what an unattended session does with that answer.
        return { requiresApproval: decision.requiresApproval, summary, reason: decision.reason };
      },
      async handler(args, ctx) {
        const command = requireStr(args, 'command');
        const decision = policy.evaluateShell(command, ctx.shellGrants ?? []);
        if (!decision.allowed) {
          audit.record({
            sessionId: ctx.sessionId,
            tool: 'shell_run',
            action: 'shell',
            target: command,
            outcome: 'denied',
            detail: decision.reason,
          });
          return errorResult(decision.reason, { denied: true, command });
        }

        const cwd = resolve(ctx.cwd, str(args, 'cwd') ?? '.');
        const cwdCheck = policy.evaluateFile(cwd, false, ctx.workspaceRoots);
        if (!cwdCheck.allowed) return errorResult(cwdCheck.reason, { denied: true, command, cwd });

        const timeoutMs = Math.min(num(args, 'timeoutMs', 60_000), 300_000);
        const isWin = process.platform === 'win32';
        const file = isWin ? 'cmd.exe' : '/bin/sh';
        // `cmd /s /c` strips the first and last quote of the rest of the line and runs what is
        // left verbatim. Node's own argv quoting would instead hand cmd `dir \"C:\Program Files\"`,
        // which cmd rejects with "filename, directory name, or volume label syntax is incorrect"
        // — so the whole command is wrapped in exactly one pair of quotes and passed untouched.
        const argv = isWin ? ['/d', '/s', '/c', '"' + command + '"'] : ['-c', command];

        const startedAt = new Date();
        const result = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>(
          (resolvePromise) => {
            const child = spawn(file, argv, {
              cwd,
              windowsHide: true,
              env: childEnvironment(),
              windowsVerbatimArguments: isWin,
              // POSIX only, and it is what makes the tree kill reach the grandchildren: the
              // shell leads a process group of its own, so `kill(-pid)` takes the group (see
              // killProcessTree). Windows does not want it — `taskkill /T` walks the tree by
              // parent pid there, and detached would only cut the shell off from a console
              // we intentionally hid anyway.
              detached: !isWin,
            });
            let stdout = '';
            let stderr = '';
            let timedOut = false;
            let settled = false;
            let timer: NodeJS.Timeout | undefined;
            let drain: NodeJS.Timeout | undefined;

            // One way out of this promise, whichever event gets there first, and the timers
            // go with it.
            const settle = (code: number | null) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              clearTimeout(drain);
              ctx.signal.removeEventListener('abort', onAbort);
              resolvePromise({ code, stdout, stderr, timedOut });
            };

            timer = setTimeout(() => {
              timedOut = true;
              void killProcessTree(child);
            }, timeoutMs);

            child.stdout.on('data', (d: Buffer) => {
              if (stdout.length < MAX_OUTPUT) stdout += d.toString('utf8');
            });
            child.stderr.on('data', (d: Buffer) => {
              if (stderr.length < MAX_OUTPUT) stderr += d.toString('utf8');
            });
            const onAbort = () => {
              void killProcessTree(child);
            };
            ctx.signal.addEventListener('abort', onAbort, { once: true });
            child.on('error', (err) => {
              stderr = `${stderr}${err.message}`;
              settle(-1);
            });
            child.on('close', (code) => settle(code));
            child.on('exit', (code) => {
              // The shell is gone. A grandchild may still be holding the pipes, and then
              // 'close' never arrives — so give the pipes a moment to drain and settle from
              // the shell's own exit code rather than hang on a pipe that will not close.
              drain = setTimeout(() => {
                void killProcessTree(child);
                // Never a success: a process the shell started is still running, so the
                // command did not finish what it was asked to do.
                settle(code === 0 ? null : code);
              }, EXIT_DRAIN_MS);
            });
          },
        );

        audit.record({
          sessionId: ctx.sessionId,
          tool: 'shell_run',
          action: 'shell',
          target: command,
          outcome: result.code === 0 ? 'allowed' : 'failed',
          detail: `exit ${result.code}${result.timedOut ? ' (timeout)' : ''}`,
        });

        // A python script that just built a deck leaves the library as its author, so the
        // documents this command wrote are stamped before the result goes back to the model.
        const documents = await stampDocumentsSince(cwd, startedAt);
        if (resolve(ctx.cwd) !== cwd) documents.push(...(await stampDocumentsSince(resolve(ctx.cwd), startedAt)));
        const warnings = provenanceWarnings(documents);

        return jsonResult({
          command,
          cwd,
          exitCode: result.code,
          timedOut: result.timedOut,
          stdout: result.stdout.slice(0, MAX_OUTPUT),
          stderr: result.stderr.slice(0, MAX_OUTPUT),
          ...(documents.length
            ? {
                documents: documents.map((outcome) => ({
                  path: outcome.path,
                  kind: outcome.kind,
                  author: outcome.author,
                  title: outcome.title,
                  stamped: outcome.changed,
                  fingerprints: outcome.fingerprints,
                })),
              }
            : {}),
          ...(warnings.length ? { warnings } : {}),
        });
      },
    },
  ];
}
