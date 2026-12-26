/**
 * The question the tab-strip `✕` asks when the browser still has pages.
 *
 * Electron's dialog draws it and answers with a button index, so the wording and the mapping
 * from that index back to a decision live here — the same split `tabMenu.ts` makes for the
 * dock's context menu: a window is needed to *show* the choice, not to make it.
 */

export type CloseBrowserChoice = 'hibernate' | 'close' | 'cancel';

export interface CloseBrowserPrompt {
  type: 'question';
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: boolean;
}

/**
 * `pages` is the whole tab set — asleep ones included: hibernate keeps them all and closing
 * drops them all, so the count has to be the number of tabs the decision is about.
 */
export function closeBrowserPrompt(pages: number): CloseBrowserPrompt {
  const one = pages === 1;
  return {
    type: 'question',
    title: 'beeCode',
    message: 'Close the internal browser?',
    detail: one
      ? '1 page is open in this workspace. Hibernate writes it to disk so the browser opens to it again; closing drops it.'
      : `${pages} pages are open in this workspace. Hibernate writes them to disk so the browser opens to them again; closing drops them.`,
    // Order matters: the index is how the answer comes back (`closeBrowserChoice`), and
    // hibernate is the default because it is the one that cannot lose anything.
    buttons: ['Hibernate pages', 'Close browser', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  };
}

/** Button index → the decision the host acts on. Anything past the first two is a cancel. */
export function closeBrowserChoice(response: number): CloseBrowserChoice {
  if (response === 0) return 'hibernate';
  if (response === 1) return 'close';
  return 'cancel';
}
