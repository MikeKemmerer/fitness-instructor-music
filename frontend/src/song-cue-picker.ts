import { Check, X } from 'lucide';
import type { Track } from '../../shared/routine';
import { applySongCueSet, type SongCueSet } from '../../shared/song-cues';
import { getTrackInfo, listLocalSongCueSets } from './offline';
import { captureCloudIdentity, getCloudContext } from './cloud-client';
import type { createCloudLibrary } from './cloud-library';
import { hostedInvalidationEvent } from './hosted-session';
import { t } from './i18n';
import { dialogActions, element, field, iconButton } from './ui';

export async function chooseSongCues(tracks: Track[], library: ReturnType<typeof createCloudLibrary>, hosted: boolean,
  signal?: AbortSignal): Promise<boolean> {
  const identity = hosted ? captureCloudIdentity() : () => {};
  const assert = () => { identity(); if (signal?.aborted) throw new Error('cloud_cancelled'); };
  assert();
  const hashes = new Map<string, string>();
  for (const track of tracks) {
    const info = await getTrackInfo(track.id); assert();
    if (info?.sha256) hashes.set(track.id, info.sha256);
  }
  const wanted = [...new Set(hashes.values())];
  if (!wanted.length) return true;
  const sets = await listLocalSongCueSets(wanted); assert();
  let incomplete = false;
  if (hosted && getCloudContext().access === 'online' && globalThis.navigator?.onLine !== false) {
    try {
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await library.songCues(wanted, { signal }, cursor); assert();
        sets.push(...page.sets); cursor = page.cursor;
        if (cursor && seen.has(cursor)) throw new Error('cloud_invalid_response');
        if (cursor) seen.add(cursor);
      } while (cursor);
    } catch { assert(); incomplete = true; }
  }
  const unique = new Map<string, SongCueSet>();
  for (const set of sets) {
    const key = `${set.routineId}:${set.trackId}:${set.sha256}`;
    if ((unique.get(key)?.revision ?? 0) < set.revision) unique.set(key, set);
  }
  const choices = tracks.map(track => ({ track, sets: [...unique.values()].filter(set => {
    if (set.sha256 !== hashes.get(track.id)) return false;
    try { applySongCueSet(structuredClone(track), set); return true; } catch { return false; }
  }).sort((a, b) => a.routineName.localeCompare(b.routineName)) })).filter(choice => choice.sets.length);
  if (!choices.length && !incomplete) return true;
  return new Promise<boolean>((resolve, reject) => {
    const dialog = element('dialog', 'library-dialog song-cue-dialog');
    dialog.setAttribute('aria-label', t('reuseSongCues'));
    dialog.append(element('h1', '', t('reuseSongCues')), element('p', 'muted', t('reuseSongCuesHint')));
    if (incomplete) dialog.append(element('p', 'muted', t('songCuesUnavailable')));
    const selected = choices.map(choice => {
      const select = element('select');
      select.append(new Option(t('noSongCues'), ''));
      choice.sets.forEach((set, index) => select.append(new Option(t('songCueSource', { name: set.routineName, count: set.cues.length }), String(index))));
      select.value = ''; dialog.append(field(choice.track.title, select));
      return { ...choice, select };
    });
    const cancel = iconButton(t('cancel'), X, () => dialog.close(), true);
    cancel.autofocus = true;
    const add = iconButton(t('addSelectedAudio'), Check, () => {
      try {
        assert();
        const updates = selected.filter(choice => choice.select.value !== '').map(choice => {
          const track = structuredClone(choice.track);
          applySongCueSet(track, choice.sets[Number(choice.select.value)]!);
          return { target: choice.track, track };
        });
        for (const { target, track } of updates) { target.cues = track.cues; target.bodyArea = track.bodyArea; }
        dialog.close('add');
      } catch (error) { reject(error); dialog.close(); }
    }, true);
    add.classList.add('primary');
    const abort = () => dialog.close();
    signal?.addEventListener('abort', abort, { once: true });
    window.addEventListener(hostedInvalidationEvent, abort, { once: true });
    dialog.addEventListener('close', () => {
      signal?.removeEventListener('abort', abort);
      window.removeEventListener(hostedInvalidationEvent, abort);
      const accepted = dialog.returnValue === 'add';
      dialog.returnValue = ''; dialog.remove(); resolve(accepted);
    }, { once: true });
    dialog.append(dialogActions(cancel, add)); document.body.append(dialog); dialog.showModal();
  });
}
