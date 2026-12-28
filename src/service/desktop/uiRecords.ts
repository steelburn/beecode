/** Result shaping for the helper driver, so every operation reports evidence the same way. */
import { type TextReadback, type TypeResult, type UiNode, isPlausibleBounds } from './types';

/**
 * Defence in depth for geometry that reached JS anyway: a rect that is not a rectangle is
 * dropped and the node marked offscreen, so no caller can click at x: -31994 believing it
 * is a real screen position.
 */
export function sanitizeNodes(nodes: UiNode[]): UiNode[] {
  return nodes.map((node) => {
    const bounds = isPlausibleBounds(node.bounds) ? node.bounds : undefined;
    return { ...node, bounds, isOffscreen: Boolean(node.isOffscreen) || !bounds };
  });
}

/**
 * Turns "I sent keys, it returned ok" into "I sent keys, and here is what the target now
 * contains". Newlines land as CRLF in most editors, so `delta` may exceed the number of
 * characters typed; `appended` compares the normalised text instead.
 */
export function mutationResult(
  input: string,
  before: TextReadback | undefined,
  after: TextReadback | undefined,
): TypeResult {
  const normalize = (value: string) => value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const wanted = normalize(input);
  const observed = after ? normalize(after.text) : '';
  const comparable =
    after && after.truncated && wanted.length > observed.length ? wanted.slice(0, observed.length) : wanted;
  const delta = before && after ? after.length - before.length : undefined;
  const appended = observed.length > 0 && comparable.length > 0 && observed.endsWith(comparable);
  return {
    typed: input.length,
    readback: after,
    lengthBefore: before?.length,
    lengthAfter: after?.length,
    delta,
    appended,
    verified: Boolean(after) && (appended || (delta !== undefined && delta !== 0)),
  };
}
