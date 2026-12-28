/**
 * The renderer's view of a ```ui fence: the shared compiler in, transcript markup out.
 *
 * Deliberately one function — the renderer owns no rule about what a widget may say, only
 * where the result lands in the message. Keeping it here means `dom.ts` never learns the
 * escaping rules and the whole path stays unit-testable from node.
 */
import type { UiCompileResult } from '../shared/uiCompile';
import { uiCompile } from '../shared/uiCompile';

/**
 * Compile a closed `ui` fence body. A failure is a result, so the caller can show it.
 *
 * A widget that collects input is refused here rather than painted: the transcript is
 * rebuilt on every chunk and has nowhere to post an answer, so the answer would be lost.
 * Such a widget belongs in a live slate, which is where the promote path puts it.
 */
export function renderUiFence(source: string): UiCompileResult {
  const compiled = uiCompile(source);
  if (compiled.ok && compiled.submit) {
    return {
      ok: false,
      error:
        'this widget collects input, and only a slate can send it — the fence is promoted instead',
    };
  }
  return compiled;
}
