import type { HostRequests } from '../shared/browser';
import type { PluginPermission } from '../shared/protocol';
import type { ToolContext, ToolDefinition, ToolResult } from '../shared/tools';

/**
 * The plugin contract.
 *
 * A plugin is a small object with a manifest and an `activate` function: it registers
 * tools on the agent and reaches the outside world only through `api.fs` / `api.host`,
 * which are gated by the permissions declared in the manifest. Builtin plugins are
 * bundled with the build (src/plugins/builtin); user plugins are plain CommonJS modules
 * in `~/.beecode/plugins/<id>/` and need no build step.
 *
 * Keep this file free of Electron and service imports — external plugins load it as-is.
 */

/** Bumped when the contract changes in a way that breaks existing plugins. */
export const PLUGIN_API_VERSION = 1;

/** Every permission a manifest may ask for. Anything else is dropped at load time. */
export const PLUGIN_PERMISSIONS: readonly PluginPermission[] = [
  'files:read',
  'files:write',
  'pdf:view',
  'pdf:render',
  'llm:invoke',
  'desktop:capture',
] as const;

/** Host methods a plugin may reach, each gated by the permission listed below. */
export interface PluginHostMethods {
  'pdf/open': HostRequests['pdf/open'];
  'pdf/render': HostRequests['pdf/render'];
}

export type PluginHostMethod = keyof PluginHostMethods;

/** The permissions a plugin must declare before it may call a host method. */
export const HOST_METHOD_PERMISSION: Record<PluginHostMethod, readonly PluginPermission[]> = {
  'pdf/open': ['pdf:view'],
  // Rendering writes a file, so `files:write` is required as well — otherwise the host
  // method would be a way around the file policy `api.fs` enforces.
  'pdf/render': ['pdf:render', 'files:write'],
};

export interface PluginManifest {
  /** kebab-case and stable: keys the toggle in config.json and the audit trail. */
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  /** Contract version the plugin was written against (defaults to PLUGIN_API_VERSION). */
  api?: number;
  /** Everything outside the plugin's own state must be declared here. */
  permissions?: PluginPermission[];
}

/** Permission-gated file access — the same policy the built-in file tools obey. */
export interface PluginFsApi {
  /** Absolute path for `path`, resolved against the session cwd. */
  resolve(ctx: ToolContext, path: string): string;
  /**
   * Runs the file policy for a write without writing anything, so a plugin can gate work it
   * is about to do (create a directory, hand the path to a host method). Returns the absolute
   * path and throws when the policy denies it.
   */
  assertWrite(ctx: ToolContext, path: string): string;
  readText(ctx: ToolContext, path: string): Promise<string>;
  readBuffer(ctx: ToolContext, path: string): Promise<Buffer>;
  writeText(ctx: ToolContext, path: string, text: string): Promise<string>;
  writeBuffer(ctx: ToolContext, path: string, data: Buffer): Promise<string>;
}

/** Permission-gated access to the Electron host. */
export interface PluginHostApi {
  call<M extends PluginHostMethod>(
    method: M,
    params: PluginHostMethods[M]['params'],
  ): Promise<PluginHostMethods[M]['result']>;
}

export interface PluginLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** One-shot model call a plugin may make through `api.llm`. */
export interface PluginLlmRequest {
  /** Instructions that frame the call: role, tone, output format. */
  system?: string;
  /** The question about the input. */
  prompt: string;
  /** Images attached to the prompt (base64 payloads without the `data:` prefix). */
  images?: Array<{ mime: string; data: string }>;
  maxTokens?: number;
  temperature?: number;
}

/**
 * Permission-gated access to the configured model (`llm:invoke`).
 *
 * Deliberately one-shot: a plugin asks a question and gets text back. It cannot stream,
 * call tools or see the conversation, so a plugin cannot take over the agent loop.
 */
export interface PluginLlmApi {
  /** False when no model is wired, or the manifest does not declare `llm:invoke`. */
  readonly available: boolean;
  /** Model id the host would call — for meta and logs. */
  readonly model?: string;
  complete(request: PluginLlmRequest, ctx: ToolContext): Promise<PluginLlmCompletion>;
}

/** What one `api.llm.complete` answers with. */
export interface PluginLlmCompletion {
  text: string;
  /**
   * The model stopped at `maxTokens`, so `text` is a prefix of the answer — a transcription
   * that silently lost its tail is worse than one that says so.
   */
  truncated: boolean;
  /** Provider-reported reason, e.g. `stop` or `length`. */
  finishReason?: string;
}

/** Service-side bridge that backs `api.llm`. */
export interface PluginLlmBridge {
  model?: string;
  complete(request: PluginLlmRequest, ctx: ToolContext): Promise<PluginLlmCompletion>;
}

/** Addresses the window to capture: an app id the policy permits, or an exact handle. */
export interface PluginDesktopTarget {
  app?: string;
  handle?: string;
}

/** One captured window as base64 PNG, plus what the desktop layer resolved it to. */
export interface PluginDesktopCapture {
  /** Base64 PNG — no `data:` prefix. */
  png: string;
  width: number;
  height: number;
  /** The window the capture came from; `exe` is the process that owns its content. */
  window: { handle: string; title: string; exe?: string };
}

/**
 * Permission-gated desktop *capture* (`desktop:capture`).
 *
 * Read-only by construction: a plugin can look at a window the policy already permits, but it
 * cannot click, type or close anything. The service resolves the target and runs the same
 * policy and audit as the desktop tools, so naming a window here is not a way around them.
 */
export interface PluginDesktopApi {
  /** False when no capture bridge is wired, or the manifest lacks `desktop:capture`. */
  readonly available: boolean;
  /**
   * Captures the target window. With neither `app` nor `handle` the service uses the window
   * in the foreground, and refuses with a message rather than picking something at random.
   */
  capture(target: PluginDesktopTarget): Promise<PluginDesktopCapture>;
}

/** Service-side bridge that backs `api.desktop`. */
export interface PluginDesktopBridge {
  capture(target: PluginDesktopTarget): Promise<PluginDesktopCapture>;
}

export interface PluginApi {
  readonly manifest: Readonly<PluginManifest>;
  readonly log: PluginLogger;
  /** Adds a tool to the agent catalogue. Names are global — collisions are rejected. */
  registerTool(tool: ToolDefinition): void;
  readonly fs: PluginFsApi;
  readonly host: PluginHostApi;
  readonly llm: PluginLlmApi;
  readonly desktop: PluginDesktopApi;
}

/** A plugin as the host knows it: manifest plus the activation hooks. */
export interface PluginDefinition {
  manifest: PluginManifest;
  source: 'builtin' | 'user';
  /** Directory a user plugin was loaded from. */
  path?: string;
  activate(api: PluginApi): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

/** Shape an external `plugin.js` must export. */
export interface PluginModule {
  activate(api: PluginApi): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

/* ------------------------------------------------------------------ results */

/** Convenience helpers so plugins never build a ToolResult by hand. */
export function okResult(content: string, meta?: Record<string, unknown>): ToolResult {
  return meta ? { content, meta } : { content };
}

export function failResult(content: string, meta?: Record<string, unknown>): ToolResult {
  return meta ? { content, failed: true, meta } : { content, failed: true };
}
