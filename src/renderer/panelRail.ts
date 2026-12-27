/**
 * The rail a collapsed side panel leaves behind.
 *
 * A collapsed panel keeps its grid column, narrowed to a strip of icons: one per panel tab, in
 * the order the strip lists them. The rail is built from the strip itself, so a seventh panel tab
 * shows up in both places without anyone remembering to update the rail.
 *
 * Kept out of `main.ts` — a 5000-line module — so the rule "the rail mirrors the strip" can be
 * read and tested on its own. `main.ts` owns the two halves only it can wire: which tab is
 * selected, and the callback that shows the panel again (see `columns.ts`).
 */

/** One panel tab, as the rail needs it: what it opens, what it is called, and its icon. */
export interface RailTabSource {
  /** The panel the tab opens; becomes the button's `data-panel`. */
  name: string;
  /** The tab's visible name — the icon-only button's tooltip and accessible name. */
  label: string;
  /** The tab's own icon, cloned into the rail so the two cannot drift apart. */
  icon?: { cloneNode(deep: boolean): unknown } | null;
  /** Whether this tab is the one the panel is showing. */
  active?: boolean;
}

/** What `fillPanelRail` needs from a document: enough to build a button, and nothing more. */
export interface RailDocument {
  createElement(tagName: 'button'): HTMLButtonElement;
}

/** What the rail reads off a tab strip button: its panel, its label, its icon, its state. */
export interface RailTabElement {
  dataset: { panel?: string | undefined };
  textContent: string | null;
  classList: { contains(name: string): boolean };
  querySelector(selector: string): unknown;
}

/**
 * Turn the panel's tab strip into rail sources.
 *
 * A tab with neither a `data-panel` nor a label is skipped rather than turned into a button that
 * opens nothing: the rail is a way back to a panel, not a decoration.
 */
export function railTabsFrom(tabs: Iterable<RailTabElement>): RailTabSource[] {
  const sources: RailTabSource[] = [];
  for (const tab of tabs) {
    const name = tab.dataset.panel;
    const label = (tab.textContent ?? '').trim();
    if (!name || !label) continue;
    sources.push({
      name,
      label,
      icon: (tab.querySelector('svg') as RailTabSource['icon']) ?? null,
      active: tab.classList.contains('active'),
    });
  }
  return sources;
}

/**
 * Build the rail: one icon button per source, inside `host`, each reporting the panel it opens.
 *
 * `onSelect` only says *which* panel — showing the panel is the rail click's other half, bound by
 * `columns.ts` on the host, so an icon click reopens the panel on the tab it names.
 *
 * Returns the buttons it made, so a caller (or a test) can mark or count them.
 */
export function fillPanelRail(
  host: { append(node: HTMLButtonElement): void } | null | undefined,
  sources: readonly RailTabSource[],
  onSelect: (name: string) => void,
  doc?: RailDocument,
): HTMLButtonElement[] {
  if (!host) return [];
  // Read the document lazily: a window is the usual caller, but this runs under Node in the
  // tests, where `document` is not even a name.
  const make = doc ?? (globalThis as { document?: RailDocument }).document;
  if (!make) return [];
  const buttons: HTMLButtonElement[] = [];
  for (const source of sources) {
    const button = make.createElement('button');
    button.type = 'button';
    button.className = 'panel-rail-tab';
    button.setAttribute('role', 'tab');
    // An icon-only button has no text to be read out: the label has to come from here.
    button.title = source.label;
    button.setAttribute('aria-label', source.label);
    button.dataset.panel = source.name;
    if (source.active) button.classList.add('active');
    if (source.icon) button.append(source.icon.cloneNode(true) as Node);
    button.addEventListener('click', () => onSelect(source.name));
    host.append(button);
    buttons.push(button);
  }
  return buttons;
}
