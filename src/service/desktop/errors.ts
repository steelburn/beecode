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
 * SendKeys has no injection surface (the chord goes through a properly quoted PowerShell
 * literal); this only rejects control characters and absurd lengths.
 */
export function assertSafeKeyChord(keys: string): void {
  if (!keys.length || keys.length > 64 || !/^[\x20-\x7E]+$/.test(keys)) {
    throw new DesktopError(`Unsupported key chord: ${JSON.stringify(keys)}`, '');
  }
}
