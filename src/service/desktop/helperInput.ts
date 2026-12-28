/**
 * Pointer and keyboard input on top of the resident helper. The helper does the proving (the
 * window is foreground, and owns the pixel) and refuses before anything is sent.
 *
 * Text read-back needs UI Automation, so until the helper has it `typed` results are
 * unverified. Pointer markers belong to the driver that assembles these operations.
 */
import type { HelperClient } from './helperClient';
import { assertSafeKeyChord } from './powershell';
import { MAX_TYPED_CHARS, type TypeResult } from './types';

interface Point {
  x: number;
  y: number;
}

export class HelperInput {
  constructor(
    private readonly client: HelperClient,
    /** How long the pointer takes to reach its target; 0 jumps. */
    private readonly glideMs = 0,
  ) {}

  click(handle: string, x: number, y: number): Promise<Point> {
    return this.client.request<Point>('click', { handle, x, y, glideMs: this.glideMs });
  }

  drag(handle: string, from: Point, to: Point): Promise<{ from: Point; to: Point; steps: number }> {
    return this.client.request('drag', { handle, from, to, glideMs: this.glideMs });
  }

  async typeText(handle: string, text: string): Promise<TypeResult> {
    if (text.length > MAX_TYPED_CHARS) {
      throw new Error(
        `refusing to type ${text.length} characters (limit ${MAX_TYPED_CHARS}) — use desktop_set_value for bulk text`,
      );
    }
    const { typed } = await this.client.request<{ typed: number }>('type', { handle, text }, 30_000);
    return { typed, appended: false, verified: false };
  }

  async sendKeys(handle: string, keys: string): Promise<TypeResult> {
    assertSafeKeyChord(keys);
    await this.client.request('keys', { handle, keys });
    return { typed: keys.length, appended: false, verified: false };
  }
}
