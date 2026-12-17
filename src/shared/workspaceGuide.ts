/**
 * How workspaces are managed, in the words both the setup wizard and Settings → Workspace use.
 *
 * Kept as data so the two surfaces cannot drift apart: the wizard shows it while the folder is
 * being chosen — where "which folder? why one?" is the live question — and Settings shows it
 * next to the folder itself, where the same question comes back every time the box is switched
 * off. Every line describes a control that exists; none of it is advice.
 */
export interface WorkspaceGuideEntry {
  /** What the row is about, in a handful of words. */
  title: string;
  /** The fact behind it: what the app does, and what it refuses to do. */
  text: string;
}

export const WORKSPACE_GUIDE: readonly WorkspaceGuideEntry[] = [
  {
    title: 'One folder at a time',
    text: 'The workspace is the only place beeCode reads, writes and runs commands in. With no folder chosen, the file, search and shell tools are refused rather than pointed at a guess.',
  },
  {
    title: 'Switch from the folder under the session title',
    text: 'It opens a menu: Other workspaces lists the folders you worked in before, one click each, Open another folder as workspace… picks a new one, and Use another folder for this session… re-points the session you are in without moving the workspace.',
  },
  {
    title: 'Switch from Settings',
    text: 'Settings → Workspace shows the folder in force with Change… and Forget, and the same list of recent folders underneath.',
  },
  {
    title: 'Sessions keep their folder',
    text: 'A session is created in one folder and stays there. Switching the workspace points the file explorer and the next session at the new folder; work already in progress is not moved.',
  },
  {
    title: 'Forget is not delete',
    text: 'Forgetting a folder only drops it from the list of recent folders. Nothing on disk is removed, and the folder can be chosen again at any time.',
  },
];
