import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { provenanceWarnings, stampDocumentsSince } from '../../shared/documentProvenance';
import { childEnvironment } from '../python';
import type { ToolDefinition } from '../../shared/tools';
import type { AuditLog } from '../audit';
import type { PolicyEngine } from '../policy';
import { errorResult, jsonResult, num, requireStr, str } from './registry';

interface ShellToolDeps {
  policy: PolicyEngine;
  audit: AuditLog;
}

const MAX_OUTPUT = 32 * 1024;

export function shellTools(deps: ShellToolDeps): ToolDefinition[] {
  const { policy, audit } = deps;

  return [
    {
      name: 'shell_run',
      description:
        'Run one shell command in the workspace. A command either matches a prefix the policy runs without asking or it raises an approval card. Chaining or redirecting (& | < > ; and the like) is refused: run one command per call. Every run is audited.',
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
            });
            let stdout = '';
            let stderr = '';
            let timedOut = false;
            const timer = setTimeout(() => {
              timedOut = true;
              child.kill();
            }, timeoutMs);

            child.stdout.on('data', (d: Buffer) => {
              if (stdout.length < MAX_OUTPUT) stdout += d.toString('utf8');
            });
            child.stderr.on('data', (d: Buffer) => {
              if (stderr.length < MAX_OUTPUT) stderr += d.toString('utf8');
            });
            const onAbort = () => child.kill();
            ctx.signal.addEventListener('abort', onAbort, { once: true });
            child.on('error', (err) => {
              clearTimeout(timer);
              resolvePromise({ code: -1, stdout, stderr: `${stderr}${err.message}`, timedOut });
            });
            child.on('close', (code) => {
              clearTimeout(timer);
              ctx.signal.removeEventListener('abort', onAbort);
              resolvePromise({ code, stdout, stderr, timedOut });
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
