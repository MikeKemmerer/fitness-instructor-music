import { ChevronDown, Plus, type IconNode } from 'lucide';
import { t } from './i18n';
import { actionMenu, element, setButtonIcon } from './ui';

export interface AddTrackMenuOptions {
  /** Trigger icon; the Routine editor and the playlist editor each keep their own. */
  icon?: IconNode;
  label?: string;
  /** "From audio library" command (audio library picker element). */
  audioLibrary?: HTMLElement;
  /** "From Plex" command (single-song Plex picker element). */
  plex: HTMLElement;
  /** "From this device" command button. */
  device: HTMLElement;
}

/**
 * The one "Add track" menu used by the Routine editor and the playlist editor, so both offer the
 * same three sources in the same order with the same trigger, chevron and keyboard behavior.
 */
export function createAddTrackMenu(options: AddTrackMenuOptions) {
  const menu = actionMenu(options.label ?? t('addTrack'), options.icon ?? Plus, true);
  const chevron = element('span', 'menu-chevron');
  setButtonIcon(chevron, ChevronDown);
  menu.trigger.append(chevron);
  if (options.audioLibrary) menu.commands.append(options.audioLibrary);
  menu.commands.append(options.plex, options.device);
  return menu;
}
