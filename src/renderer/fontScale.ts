/**
 * Text size — the one display preference that resizes the app itself.
 *
 * The stylesheet has one type scale: four rungs (`--font-size-12`…`--font-size-17`, plus the
 * 11px and 19px ends of it) that every rule reads instead of a literal px. Each rung is
 * `calc(<its own px> * var(--font-scale))`, so this module has to write exactly one custom
 * property on `<html>` and the whole window — transcript, rail, panels, dialogs — follows,
 * the way the colour scheme follows one attribute. Nothing else is restated: a rule that
 * spelled out `font-size: 12px` would be a hole in the setting, which is why the stylesheet
 * has none left.
 *
 * The scale is a percentage rather than a size: 100% is the design, and the slider runs from
 * a cramped 85% to a very readable 160%, so the young, the old and the merely close to the
 * screen all get there with one drag.
 */
import { h } from './dom';

export const FONT_SCALE_STORAGE_KEY = 'beecode.fontScale';
/** Four steps below the design size, twelve above — in 5% increments, all of it readable. */
export const FONT_SCALE_MIN = 0.85;
export const FONT_SCALE_MAX = 1.6;
export const FONT_SCALE_STEP = 0.05;
export const FONT_SCALE_DEFAULT = 1;

/**
 * Snap a value onto the slider's own steps and hold it inside the range.
 *
 * Snapping here, not only in the input, is what keeps a stored 1.037 from producing a
 * readout no slider stop can reach. Anything that is not a size at all — a missing key, an
 * empty value, a word where a number belongs, a zero — is the design size, rather than being
 * read as "as small as possible" and leaving the reader wondering what happened.
 */
export function clampFontScale(value: unknown): number {
  const raw = typeof value === 'string' ? value.trim() : value;
  if (raw === '' || raw === null || raw === undefined) return FONT_SCALE_DEFAULT;
  const numeric = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) return FONT_SCALE_DEFAULT;
  const snapped = Math.round(numeric / FONT_SCALE_STEP) * FONT_SCALE_STEP;
  const held = Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, snapped));
  // Two decimals: 0.05 steps accumulate float dust (1.0500000000000003) that the readout
  // would round differently from the stored value.
  return Math.round(held * 100) / 100;
}

export function fontScalePercent(scale: number): number {
  return Math.round(scale * 100);
}

/** The stored scale, or the design size for a fresh profile or an unreadable store. */
export function readFontScale(storage: Pick<Storage, 'getItem'> = localStorage): number {
  try {
    const stored = storage.getItem(FONT_SCALE_STORAGE_KEY);
    return stored === null ? FONT_SCALE_DEFAULT : clampFontScale(stored);
  } catch {
    return FONT_SCALE_DEFAULT;
  }
}

/** Persist the scale; returns what was actually kept. */
export function writeFontScale(
  scale: number,
  storage: Pick<Storage, 'setItem'> = localStorage,
): number {
  const kept = clampFontScale(scale);
  try {
    storage.setItem(FONT_SCALE_STORAGE_KEY, String(kept));
  } catch {
    /* a window with storage switched off still resizes for as long as it is open */
  }
  return kept;
}

/**
 * Write the scale onto the document element — the only thing a resize needs to do.
 *
 * The property is written inline on `<html>`, which every rung's `calc()` reads, so the
 * change lands in one paint and no component knows the size changed.
 */
export function applyFontScale(scale: number): number {
  const kept = clampFontScale(scale);
  document.documentElement.style.setProperty('--font-scale', String(kept));
  return kept;
}

export interface FontScaleControl {
  /** The scale in force, as a multiplier (1 = the design size). */
  current(): number;
  /** Persist and apply one scale — the same write a slider drag makes. */
  apply(scale: number): void;
}

/**
 * The controls of the slider: a live percentage, the track with a small and a large A at its
 * ends, and a Reset that only appears once the size is off the design.
 *
 * A drag applies on every `input` event, so the page behind the control grows with the
 * thumb — the setting is judged by looking at the app, not at a number.
 */
function scaleControls(control: FontScaleControl): {
  head: HTMLElement[];
  track: HTMLElement;
  hint: HTMLElement;
} {
  const readout = h('span', { class: 'font-scale-value' });
  const track = h('input', {
    class: 'font-scale-input',
    type: 'range',
    min: String(FONT_SCALE_MIN),
    max: String(FONT_SCALE_MAX),
    step: String(FONT_SCALE_STEP),
    'aria-label': 'Text size',
    on: {
      input: (event: Event) => {
        control.apply(Number((event.target as HTMLInputElement).value));
        paint();
      },
    },
  });
  const reset = h('button', {
    class: 'btn ghost small font-scale-reset',
    type: 'button',
    text: 'Reset',
    title: `Back to ${fontScalePercent(FONT_SCALE_DEFAULT)}%`,
    on: {
      click: () => {
        control.apply(FONT_SCALE_DEFAULT);
        paint();
      },
    },
  });

  /** Paint from the app's state — the one source of truth, like the scheme grid. */
  const paint = (): void => {
    const scale = clampFontScale(control.current());
    // Rewriting `value` mid-drag does not disturb the thumb: the browser has already moved
    // it, and the snapped value it reports is the one it moved to.
    track.value = String(scale);
    readout.textContent = `${fontScalePercent(scale)}%`;
    reset.hidden = scale === FONT_SCALE_DEFAULT;
  };
  // Each control repaints the row itself instead of asking its caller to: a rebuild would
  // drop the keyboard focus and the thumb mid-drag.
  paint();

  return {
    head: [readout, reset],
    track: h(
      'div',
      { class: 'font-scale-track' },
      h('span', { class: 'font-scale-aa small', 'aria-hidden': 'true', text: 'A' }),
      track,
      h('span', { class: 'font-scale-aa large', 'aria-hidden': 'true', text: 'A' }),
    ),
    hint: h('p', {
      class: 'sub font-scale-hint',
      text: 'Every label, transcript line and panel resizes with it, the moment the slider moves.',
    }),
  };
}

/**
 * The top bar panel's row: its own title, the track and the hint — no card, because the
 * panel is the surface.
 */
export function fontScaleSlider(control: FontScaleControl): HTMLElement {
  const { head, track, hint } = scaleControls(control);
  return h(
    'div',
    { class: 'font-scale-row' },
    h(
      'div',
      { class: 'font-scale-head' },
      h('span', { class: 'font-scale-title', text: 'Text size' }),
      ...head,
    ),
    track,
    hint,
  );
}

/** Settings → Appearance and the setup wizard's Appearance page: the row inside its card. */
export function fontScaleCard(control: FontScaleControl): HTMLElement {
  const { head, track, hint } = scaleControls(control);
  return h(
    'div',
    { class: 'card settings-head font-scale' },
    h('h4', { text: 'Text size' }),
    h('div', { class: 'font-scale-head' }, ...head),
    track,
    hint,
  );
}
