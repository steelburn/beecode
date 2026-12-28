/** A desktop action that could not be carried out; the message is shown to the model. */
export class DesktopError extends Error {
  constructor(
    message: string,
    readonly stderr = '',
  ) {
    super(message);
    this.name = 'DesktopError';
  }
}

/**
 * Guard for hotkey expressions such as `^s`, `%{TAB}` or `{ENTER}`.
 *
 * The chord uses SendKeys syntax and is parsed by the helper; this only rejects control
 * characters and absurd lengths.
 */
export function assertSafeKeyChord(keys: string): void {
  if (!keys.length || keys.length > 64 || !/^[\x20-\x7E]+$/.test(keys)) {
    throw new DesktopError(`Unsupported key chord: ${JSON.stringify(keys)}`, '');
  }
}
