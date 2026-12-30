// Small form widgets the settings panels share: the input style, a multi-line text
// area and the checkbox row. Lifted out of panels.ts so a panel that no longer lives
// there can use them without importing the monolith.
import { h } from './dom';

export const inputStyle = {
  width: '100%',
  marginTop: '6px',
  padding: '6px 8px',
  background: 'var(--bg-inset)',
  color: 'var(--text)',
  border: '1px solid var(--border)',
  borderRadius: '7px',
  fontFamily: 'inherit',
  fontSize: 'var(--font-size-12)',
} as const;

export function textArea(value: string, onChange: (value: string) => void): HTMLElement {
  const area = h('textarea', { rows: Math.min(6, Math.max(2, value.split('\n').length)) });
  Object.assign(area.style, inputStyle, { resize: 'vertical', fontFamily: 'ui-monospace, monospace' });
  area.value = value;
  area.addEventListener('change', () => onChange(area.value));
  return area;
}

export function toggle(label: string, checked: boolean, onChange: (checked: boolean) => void): HTMLElement {
  /**
   * The state has to appear on the click, not on the next paint. `.chip` hides its input,
   * so the `on` class is the entire visible state of the switch: painting it only at build
   * time left every switch in Settings → General looking dead until Save rebuilt the
   * section, which read as "the toggles do not work".
   */
  const chip = h(
    'label',
    { class: `chip${checked ? ' on' : ''}`, style: 'margin-bottom:8px' },
    h('input', {
      type: 'checkbox',
      checked,
      on: {
        change: (event: Event) => {
          const input = event.target as HTMLInputElement;
          chip.classList.toggle('on', input.checked);
          onChange(input.checked);
        },
      },
    }),
    document.createTextNode(label),
  );
  return chip;
}
