/**
 * The colour-scheme picker, shared by the setup wizard's appearance page and Settings →
 * Appearance.
 *
 * Both surfaces show the same list and make the same write, so a scheme cannot be chosen in
 * one place and remembered in another: the app hands this module a control that lists the
 * schemes it can show and applies one, and the two callers only differ in what they paint
 * around the grid. Text size sits beside the schemes for the same reason: it is the other
 * half of "how the app looks to me", and both surfaces offer it from the same control.
 */
import type { ThemePalette } from '../shared/themePalette';
import { type ChatVerbosityControl, chatVerbosityPicker } from './chatVerbosity';
import { clear, h } from './dom';
import { fontScaleCard, type FontScaleControl } from './fontScale';
import { systemPrefersDark } from './theme';
import { themeCardSwatch, themeCards } from './themeCard';

/** One scheme as the app can show it: the stored choice and its name. */
export interface ThemeOption {
  choice: string;
  label: string;
}

export interface ThemeControl {
  /** Every scheme the app can show, in the order the top bar's panel lists them. */
  options(): ThemeOption[];
  /** The catalogue the cards paint from, so the grid shows the panel's own miniature. */
  palettes(): readonly ThemePalette[];
  /** The scheme in force now. */
  current(): string;
  /** Persist and apply one scheme — the same write a card in the ◐ panel makes. */
  apply(choice: string): void;
}

/**
 * A grid of scheme buttons. The one in force is marked `active`, and picking another applies
 * it at once rather than on Save: the page behind the dialog repaints with it, so the choice
 * is judged by looking at the app and not at a swatch. The grid marks the new scheme itself, so
 * `onChoose` only has the caller's own text left to refresh.
 */
export function themeChoiceGrid(
  control: ThemeControl,
  onChoose?: (choice: string) => void,
): HTMLElement {
  const grid = h('div', {
    class: 'theme-grid',
    role: 'radiogroup',
    'aria-label': 'Colour scheme',
  });
  const buttons: Array<{ choice: string; el: HTMLButtonElement }> = [];

  /**
   * Repaint the group from the app's state — the one source of truth for what is in force.
   * The grid marks itself instead of asking its caller to rebuild: a rebuild would replace the
   * button under the pointer, drop the keyboard focus out of the group and jump the page back
   * to the top, which is a bad way to judge a colour scheme. `onChoose` only refreshes the
   * caller's own text.
   */
  const mark = (): void => {
    const now = control.current();
    for (const entry of buttons) {
      const on = entry.choice === now;
      entry.el.classList.toggle('active', on);
      entry.el.setAttribute('aria-checked', on ? 'true' : 'false');
    }
  };

  // Resolved once for the whole grid: a "System" card follows the desktop, and the desktop
  // cannot change while the grid is being built.
  const prefersDark = systemPrefersDark();
  for (const card of themeCards(control.options(), control.palettes(), prefersDark)) {
    const active = card.choice === control.current();
    const button = h(
      'button',
      {
        // .theme-card is the card the ◐ panel paints; .theme-option keeps the grid's own hook.
        class: `theme-option theme-card ${active ? 'active' : ''}`.trim(),
        type: 'button',
        role: 'radio',
        'aria-checked': active ? 'true' : 'false',
        'data-theme-choice': card.choice,
        title: card.label,
      },
      themeCardSwatch(card),
      h('span', { class: 'theme-option-label theme-card-label', text: card.label }),
    );
    button.addEventListener('click', () => {
      // Read the scheme in force now, not the one the grid was built with: otherwise picking
      // back the scheme the app started on would apply nothing.
      if (card.choice === control.current()) return;
      control.apply(card.choice);
      mark();
      onChoose?.(card.choice);
    });
    buttons.push({ choice: card.choice, el: button });
    grid.append(button);
  }
  return grid;
}

/** The scheme in force, named the way the ◐ button in the top bar names it. */
export function themeChoiceLabel(control: ThemeControl): string {
  const choice = control.current();
  return control.options().find((option) => option.choice === choice)?.label ?? choice;
}

/**
 * Settings → Appearance: the grid in a card with the scheme in force named above it. It has no
 * Save button on purpose — a scheme is applied the moment it is picked, which is the only way
 * to judge one. The name is rewritten in place rather than by rebuilding the page, so a press
 * leaves the focus where it was.
 */
export function renderAppearance(
  host: HTMLElement,
  control: ThemeControl,
  chat?: ChatVerbosityControl,
  fontScale?: FontScaleControl,
): void {
  const inForce = h('p', { class: 'sub', id: 'theme-in-force' });
  const rename = (): void => {
    inForce.textContent = `In force: ${themeChoiceLabel(control)}`;
  };
  rename();
  const card = h(
    'div',
    { class: 'card settings-head' },
    h('h4', { text: 'Colour scheme' }),
    h('p', {
      class: 'sub',
      text: 'How the whole window is painted: rail, transcript, panels and dialogs. Picking one applies it at once, and the ◐ button in the top bar opens the same list as cards.',
    }),
    inForce,
    themeChoiceGrid(control, rename),
  );
  clear(host);
  host.append(card);
  // Text size is what makes the window comfortable to read: the same slider the ◐ panel
  // carries, offered here beside the scheme it is judged against.
  if (fontScale) host.append(fontScaleCard(fontScale));
  // Chat verbosity is a display preference like the scheme itself: applied on press, no Save.
  if (chat) host.append(chatVerbosityPicker(chat));
}
