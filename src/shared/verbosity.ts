/**
 * Reply verbosity: how much detail the assistant's answers carry, on a five-point scale.
 *
 * One number lives in config, rendered as a slider in first-run setup and in Configuration,
 * and read by the system prompt so the choice actually changes the replies.
 */
export type VerbosityLevel = 1 | 2 | 3 | 4 | 5;

export const VERBOSITY_MIN: VerbosityLevel = 1;
export const VERBOSITY_MAX: VerbosityLevel = 5;
export const VERBOSITY_DEFAULT: VerbosityLevel = 3;

/** The word shown next to the slider for each step. */
export const VERBOSITY_LABELS: Readonly<Record<VerbosityLevel, string>> = {
  1: 'Terse',
  2: 'Concise',
  3: 'Balanced',
  4: 'Detailed',
  5: 'Verbose',
};

/** Coerce anything (an old config, a slider string) into a valid level, defaulting mid-scale. */
export function clampVerbosity(value: unknown): VerbosityLevel {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return VERBOSITY_DEFAULT;
  return Math.min(VERBOSITY_MAX, Math.max(VERBOSITY_MIN, n)) as VerbosityLevel;
}

export function verbosityLabel(value: unknown): string {
  return VERBOSITY_LABELS[clampVerbosity(value)];
}

/** The one line the system prompt adds for the chosen level. */
export function verbosityDirective(value: unknown): string {
  switch (clampVerbosity(value)) {
    case 1:
      return 'Answer style: be as terse as possible. Give the answer, not the reasoning.';
    case 2:
      return 'Answer style: concise. Short answers, no filler, do not restate the question.';
    case 4:
      return 'Answer style: detailed. Explain the reasoning and include the facts, paths and outcomes needed.';
    case 5:
      return 'Answer style: verbose. Walk through your reasoning step by step and spell out every relevant detail.';
    default:
      return 'Answer style: balanced. Answer fully but stay to the point.';
  }
}
