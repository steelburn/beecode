import { serviceVersion } from '../version';

/**
 * How this app names itself to an LLM provider: `beecode/<version>`.
 *
 * It travels as the `User-Agent` on every model request, and as Copilot's `Editor-Version`,
 * which wants the caller to name itself in the same shape. Without it the provider only sees
 * the bare Node runtime the fetch call runs on, so its logs and rate-limit reports cannot tell
 * beeCode — or which build of it — apart.
 */
export function clientIdentifier(): string {
  return `beecode/${serviceVersion()}`;
}
