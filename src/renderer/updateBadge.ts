import {
  downloadBusy,
  downloadNotice,
  formatUpdateSize,
  updateBadgeLabel,
  updateNotice,
  type UpdateDownloadState,
  type UpdateStatus,
} from '../shared/update';

/** The two lines the Settings → General row shows. Pure, so the wording is testable. */
export interface UpdateSectionText {
  note: string;
  /** Label for the download button, or undefined when there is nothing to download. */
  download?: string;
  /** True while the app is busy with the installer: the button must not fire a second time. */
  busy?: boolean;
}

const IDLE: UpdateDownloadState = { state: 'idle' };

export function updateSectionText(
  status: UpdateStatus,
  version: string,
  download: UpdateDownloadState = IDLE,
): UpdateSectionText {
  const head = `beeCode ${version}`;
  // A download the app is running itself takes the row over: it is what the person just asked
  // for, and leaving "0.1.9 is available" underneath would read as if nothing had happened.
  if (downloadBusy(download)) {
    return {
      note: `${head} · ${downloadNotice(download)}`,
      download: download.state === 'downloading' ? 'Downloading…' : 'Installing…',
      busy: true,
    };
  }
  switch (status.state) {
    case 'available': {
      const size = formatUpdateSize(status.release.asset?.size ?? 0);
      // A release that published no digest cannot be installed by the app at all: the row says
      // so and the button goes to the release page instead of fetching an unverified file.
      const blocked = download.state === 'manual' ? downloadNotice(download) : undefined;
      const failed = blocked ?? (download.state === 'error' ? downloadNotice(download) : undefined);
      return {
        note:
          failed ?? `${head} · ${status.release.version} is available${size ? ` (${size})` : ''}`,
        download:
          blocked
            ? 'Open the release page'
            : failed
              ? 'Try again'
              : `Download ${status.release.version}`,
      };
    }
    case 'current':
      return { note: `${head} · up to date (latest published: ${status.latest})` };
    case 'error':
      return { note: `${head} · ${updateNotice(status) ?? 'the check failed'}` };
    case 'checking':
      return { note: `${head} · checking…` };
    default:
      return { note: `${head} · updates have not been checked yet` };
  }
}

/**
 * The rail-foot badge. It exists only while there is something to act on — a permanent
 * "0.1.3" would be a second version number in the chrome for no reason. The element is passed
 * in structurally so the hiding rule can be read in a test.
 */
export function paintUpdateBadge(
  badge: { hidden: boolean; textContent: string | null; title: string },
  status: UpdateStatus,
  download: UpdateDownloadState = IDLE,
): void {
  // While the installer is being fetched the badge counts up instead of repeating the version:
  // it is the only place the progress shows without opening Settings.
  const progress = downloadBusy(download) ? downloadNotice(download) : undefined;
  const label = progress ?? updateBadgeLabel(status);
  badge.hidden = !label;
  badge.textContent = label ?? '';
  badge.title =
    downloadNotice(download) ?? updateNotice(status) ?? 'A newer beeCode installer has been published — click to download';
}

/**
 * Settings → General gets one row about the app itself. Apart from a manual check it offers the
 * installer the badge points at, and it is where the download's progress and failures are read:
 * the badge has room for one word.
 */
export function renderUpdateSection(
  host: HTMLElement,
  status: UpdateStatus,
  options: {
    version: string;
    onCheck: () => void;
    onDownload: () => void;
    /** Opens the changelog: this build's changes, or the notes of the release on offer. */
    onChangelog: () => void;
    /** What the app's own download is doing; `idle` for the plain "an update exists" row. */
    download?: UpdateDownloadState;
  },
): void {
  host.querySelector('#settings-updates')?.remove();
  const text = updateSectionText(status, options.version, options.download);

  const section = document.createElement('section');
  section.id = 'settings-updates';
  section.className = 'settings-section';

  const head = document.createElement('div');
  head.className = 'settings-section-head';
  const title = document.createElement('h3');
  title.textContent = 'Updates';
  head.append(title);

  const note = document.createElement('p');
  note.className = 'settings-note';
  note.id = 'update-note';
  note.textContent = text.note;

  const actions = document.createElement('div');
  actions.className = 'settings-actions';

  const check = document.createElement('button');
  check.type = 'button';
  check.className = 'btn ghost small';
  check.id = 'update-check-now';
  check.textContent = 'Check now';
  check.addEventListener('click', () => options.onCheck());

  const changelog = document.createElement('button');
  changelog.type = 'button';
  changelog.className = 'btn ghost small';
  changelog.id = 'update-changelog';
  changelog.textContent = text.download ? 'View changes' : 'Changelog';
  changelog.addEventListener('click', () => options.onChangelog());

  actions.append(check, changelog);

  if (text.download) {
    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'btn small';
    download.id = 'update-download';
    download.textContent = text.download;
    download.disabled = text.busy === true;
    download.addEventListener('click', () => options.onDownload());
    actions.append(download);
  }

  section.append(head, note, actions);
  host.append(section);
}
