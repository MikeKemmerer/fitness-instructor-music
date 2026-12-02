import { ArrowUpDown, ListMusic, RefreshCw } from 'lucide';
import type { MusicPlaylist } from '../../shared/class-plan';
import { allRoutineTracks, newRoutine, type AudioAsset, type FillerRecording, type Routine, type RoutinePlaylist, type RoutineSequence } from '../../shared/routine';
import { createClassLibrary, type ClassSelection } from './class-library';
import { captureCloudIdentity, getCloudContext, getCloudRole } from './cloud-client';
import { cloudErrorMessage } from './cloud-ui';
import { createCloudLibrary } from './cloud-library';
import { createPlaylistLinks, type SavedPlaylist } from './playlist-links';
import { fillerControls } from './filler-controls';
import * as offline from './offline';
import { formatTime, t } from './i18n';
import { element, field, iconButton, numberInput, selectInput } from './ui';

type Phase = 'walkIn' | 'before' | 'after' | 'walkOut';
const phases: Phase[] = ['walkIn', 'before', 'after', 'walkOut'];
const labels = { walkIn: 'enableWalkIn', before: 'enableBefore', after: 'enableAfter', walkOut: 'enableWalkOut' } as const;
export type PlaylistReference = NonNullable<RoutinePlaylist['source']>;
export interface PhaseChoices {
  enabled: Record<Phase, boolean>;
  retained: Partial<Pick<RoutineSequence, Phase>>;
}

/** True when walk-in and walk-out were both adopted from the same saved playlist. */
export function sharesPhasePlaylist(sequence: RoutineSequence | undefined): boolean {
  const first = sequence?.walkIn?.source; const second = sequence?.walkOut?.source;
  return !!first && !!second && first.id === second.id && (first.location ?? '') === (second.location ?? '');
}

export function createClassComposition(context: {
  hosted: boolean;
  routine(): Routine;
  routineSaved?(): boolean;
  source(): ClassSelection['source'];
  selection?(): ClassSelection | null;
  select?(value: ClassSelection): void;
  busy(): boolean;
  editable?(): boolean;
  recordings(): FillerRecording[];
  adoptMedia?(media: Record<string, AudioAsset>): void;
  /** Media already known for the current routine; lets Refresh compare linked playlist content. */
  knownMedia?(): Record<string, AudioAsset>;
  managePlaylists(): void;
  /** Opens the Playlists page with this saved playlist expanded for editing. */
  editPlaylist?(reference: PlaylistReference): void;
  changed(): void;
  status?(): void;
  message(message: string, error?: boolean): void;
}) {
  const controls = element('section', 'class-composition');
  controls.setAttribute('aria-label', t('classSequence'));
  const toggles = element('div', 'phase-toggles');
  const settings = element('div', 'phase-setup');
  controls.append(element('h2', '', t('classSequence')), toggles, settings);
  const beforeTracks = element('div', 'before-routine-phases');
  const afterTracks = element('div', 'after-routine-phases');
  const mediaLibrary = createCloudLibrary();
  const library = createClassLibrary(undefined, mediaLibrary);
  const links = createPlaylistLinks(context.hosted, library, mediaLibrary);
  let choices: PhaseChoices = { enabled: { walkIn: false, before: false, after: false, walkOut: false }, retained: {} };
  let routineId = '';
  let fingerprint = '';
  let busy = false;
  let disposed = false;
  let generation = 0;
  let controller: AbortController | null = null;
  let playlists: Array<{ playlist: MusicPlaylist; source: 'local' | 'household'; copy?: offline.PlaylistWorkingCopy }> = [];
  let catalogLoaded = false;
  const inputs = new Map<Phase, HTMLInputElement>();
  const fields: HTMLFieldSetElement[] = [];
  const notices: HTMLElement[] = [];
  const editLinks: HTMLButtonElement[] = [];
  const author = () => !context.hosted || ['owner', 'editor'].includes(getCloudRole() ?? '');
  const available = () => !disposed && !busy && !context.busy();
  const editable = () => available() && author() && !context.routine().locked && !context.routine().published && (context.editable?.() ?? true);
  // Same as editable() minus the in-flight check, for use inside run().
  const writable = () => !disposed && author() && !context.routine().locked && !context.routine().published && (context.editable?.() ?? true);
  const incomplete = () => phases.some(phase => choices.enabled[phase] && !context.routine().sequence?.[phase]);
  const sequence = () => { const routine = context.routine(); routine.schemaVersion = Math.max(routine.schemaVersion, 2) as 2 | 3; return routine.sequence ??= { crossfade: 2 }; };
  const changed = () => { fingerprint = JSON.stringify(context.routine().sequence); context.changed(); syncControls(); };
  async function run(work: (signal: AbortSignal, assert: () => void) => Promise<void>) {
    if (!available()) return;
    const epoch = ++generation;
    const currentRoutine = context.routine();
    busy = true; controller = new AbortController(); const active = controller;
    syncControls(); context.status?.();
    try {
      const identity = context.hosted ? captureCloudIdentity() : () => {};
      const assert = () => { identity(); if (disposed || epoch !== generation || active.signal.aborted || context.routine() !== currentRoutine) throw new Error('cloud_cancelled'); };
      assert(); await work(active.signal, assert);
    } catch (error) { if (!disposed) context.message(cloudErrorMessage(error), true); }
    finally { if (epoch === generation) { busy = false; controller = null; render(); context.status?.(); } }
  }
  const refresh = (latest = false) => run(async (signal, assert) => {
    const local = await offline.listMusicPlaylists(); assert();
    const working = await offline.listPlaylistWorkingCopies(); assert();
    const cached = context.hosted ? await offline.listCachedMusicPlaylists() : []; assert();
    const cloud = context.hosted && getCloudContext().access === 'online'
      ? [...await library.listPlaylists(false, { signal }), ...await library.listPlaylists(true, { signal })] : cached.map(value => value.playlist);
    assert();
    const values = new Map<string, typeof playlists[number]>();
    const add = (entry: typeof playlists[number]) => values.set(`${entry.source}:${entry.playlist.id}:${entry.playlist.published}`, entry);
    for (const playlist of local) add({ playlist, source: 'local' });
    for (const playlist of cloud) add({ playlist, source: 'household' });
    for (const copy of working) {
      const source = copy.pendingCloud || copy.cloudBaseRevision !== null ? 'household' : 'local';
      const playlist = copy.envelope.playlist;
      if (source === 'household') values.delete(`local:${playlist.id}:false`);
      const current = values.get(`${source}:${playlist.id}:false`);
      if (copy.pendingCloud || !current || current.playlist.revision <= playlist.revision) add({ playlist, source, copy });
    }
    playlists = [...values.values()]; catalogLoaded = true;
    // Walk-in/out are owned snapshots (contracts: never silently adopted), so the explicit
    // Refresh is also where a linked draft playlist's newer saved order is brought in.
    if (!latest || !writable()) return;
    const result = await links.refresh(context.routine(), context.knownMedia?.() ?? {}, { signal }, assert); assert();
    if (result.changed && writable()) {
      const value = sequence();
      for (const phase of ['walkIn', 'walkOut'] as const) { const next = result.routine.sequence?.[phase]; if (next && value[phase]) value[phase] = next; }
      context.adoptMedia?.(result.media); changed();
    }
    if (result.updated.length || result.warnings.length) {
      context.message([...(result.updated.length ? [t('playlistLinksUpdated', { names: result.updated.join(', ') })] : []),
        ...result.warnings.map(value => t('playlistLinkUnavailable', { name: value.name, reason: cloudErrorMessage(value.error) }))].join('\n'),
      !!result.warnings.length);
    }
  });
  for (const phase of phases) {
    const input = element('input'); input.type = 'checkbox'; inputs.set(phase, input);
    input.addEventListener('change', () => {
      if (!editable()) { syncControls(); return; }
      const value = sequence(); choices.enabled[phase] = input.checked;
      if (!input.checked) {
        if (value[phase]) Object.assign(choices.retained, { [phase]: structuredClone(value[phase]) });
        delete value[phase];
      } else if (phase === 'before' || phase === 'after') {
        value[phase] = structuredClone(choices.retained[phase] ?? { ...newRoutine().filler, mode: 'hold', sound: 'lofi' });
      } else if (choices.retained[phase]) value[phase] = structuredClone(choices.retained[phase]);
      changed(); render();
      if (input.checked && (phase === 'walkIn' || phase === 'walkOut') && !catalogLoaded) void refresh();
    });
    toggles.append(field(t(labels[phase]), input));
  }
  async function adopt(phase: 'walkIn' | 'walkOut', selected: typeof playlists[number], signal: AbortSignal, assert: () => void) {
    const reference = selected.playlist;
    const cloud = selected.copy?.envelope ?? (selected.source === 'household' ? await library.readPlaylist(reference, { signal }) : null);
    assert();
    const playlist = cloud?.playlist ?? await offline.getMusicPlaylist(reference.id, reference.revision);
    assert();
    if (!playlist || playlist.id !== reference.id || playlist.revision !== reference.revision || playlist.published !== reference.published || !playlist.tracks.length) throw new Error('class_cache_unavailable');
    await adoptSaved(phase, { envelope: cloud ?? { playlist, media: {} }, source: selected.source, pendingCloud: selected.copy?.pendingCloud }, signal, assert);
  }
  async function adoptSaved(phase: 'walkIn' | 'walkOut', saved: SavedPlaylist, signal: AbortSignal, assert: () => void) {
    if (allRoutineTracks(context.routine()).length - (context.routine().sequence?.[phase]?.tracks.length ?? 0) + saved.envelope.playlist.tracks.length > 100) throw new Error('playlist_track_limit');
    const adopted = await links.adopt(saved, { signal }, assert); assert();
    if (context.routine().locked || context.routine().published) throw new Error('routine_locked');
    sequence()[phase] = adopted.value;
    context.adoptMedia?.(adopted.media); changed();
  }
  function render() {
    if (disposed) return;
    fields.length = 0; notices.length = 0; editLinks.length = 0; beforeTracks.replaceChildren(); afterTracks.replaceChildren(); settings.replaceChildren();
    const fade = element('fieldset', 'phase-identity'); fields.push(fade);
    fade.append(field(t('crossfade'), numberInput(context.routine().sequence?.crossfade ?? 2, 0, 12, value => { if (editable()) { sequence().crossfade = value; changed(); } })));
    settings.append(fade);
    for (const phase of phases) {
      if (!choices.enabled[phase]) continue;
      const section = element('section', 'editor-section class-phase-config'); section.dataset.classPhase = phase;
      section.setAttribute('aria-label', t(labels[phase]));
      const body = element('fieldset'); fields.push(body);
      // The phase content is now compact (picker + read-only song list), so no fold is needed.
      section.append(element('h2', '', t(labels[phase])), body);
      if (phase === 'walkIn' || phase === 'walkOut') {
        const selected = context.routine().sequence?.[phase];
        const choice = selectInput('', [{ value: '', label: selected?.name ?? t('choosePhasePlaylist') },
          ...playlists.map((entry, index) => ({ value: String(index), label: `${entry.playlist.name} / ${t(entry.source === 'local' ? 'localFilter' : 'householdFilter')} / ${t(entry.playlist.published ? 'exportPublished' : 'draft')}` }))], value => {
          if (!editable() || value === '') return;
          const item = playlists[Number(value)]; if (item) void run((signal, assert) => adopt(phase, item, signal, assert));
        });
        choice.required = !selected; choice.setAttribute('aria-invalid', String(!selected));
        // Routines only chooses and shows the playlist; order and levels are edited on the Playlists page.
        const reference = selected?.source;
        const edit = iconButton(t(reference ? 'editPlaylistOrder' : 'manageMusicPlaylists'), reference ? ArrowUpDown : ListMusic, () => {
          if (!available()) return;
          if (reference && context.editPlaylist) context.editPlaylist(structuredClone(reference)); else context.managePlaylists();
        });
        editLinks.push(edit);
        const row = element('div', 'phase-playlist-row');
        row.append(field(t('selectMusicPlaylist'), choice), iconButton(t('refreshPlaylists'), RefreshCw, () => { void refresh(true); }), edit);
        const notice = element('p', 'phase-shared-notice', t('sharedPhasePlaylist'));
        notice.hidden = !sharesPhasePlaylist(context.routine().sequence); notices.push(notice);
        body.append(row, notice);
        if (selected) {
          const list = element('ol', 'phase-track-list');
          list.setAttribute('role', 'list'); list.setAttribute('aria-label', t('playlist'));
          for (const track of selected.tracks) {
            const item = element('li'); item.append(element('span', 'phase-track-title', track.title));
            if (track.artist) item.append(element('span', 'muted phase-track-artist', track.artist));
            item.append(element('span', 'muted phase-track-duration', formatTime(track.duration)));
            list.append(item);
          }
          body.append(list);
        }
        else body.append(element('p', 'muted', t('choosePhasePlaylist')));
      } else {
        const filler = context.routine().sequence?.[phase];
        if (filler) body.append(fillerControls(filler, context.recordings, changed, editable, true));
      }
      (phase === 'walkIn' || phase === 'before' ? beforeTracks : afterTracks).append(section);
    }
    syncControls();
  }
  function syncControls() {
    controls.hidden = !author() && !context.routine().sequence;
    for (const [phase, input] of inputs) { input.checked = choices.enabled[phase]; input.disabled = !editable(); }
    for (const fieldset of fields) fieldset.disabled = !editable();
    const shared = sharesPhasePlaylist(context.routine().sequence);
    for (const notice of notices) notice.hidden = !shared;
    for (const link of editLinks) link.disabled = !available();
  }
  return { controls, beforeTracks, afterTracks,
    pending: incomplete, working: () => busy, hasUnsaved: incomplete,
    snapshot: () => structuredClone(choices),
    restore(value: unknown) { if (value && typeof value === 'object' && 'enabled' in value && 'retained' in value) choices = structuredClone(value as PhaseChoices); fingerprint = JSON.stringify(context.routine().sequence); render(); },
    sync() {
      const routine = context.routine();
      const next = JSON.stringify(routine.sequence);
      if (routine.id !== routineId || next !== fingerprint) {
        if (routine.id !== routineId) { choices.retained = {}; catalogLoaded = false; generation++; controller?.abort(); busy = false; }
        routineId = routine.id; fingerprint = next;
        for (const phase of phases) choices.enabled[phase] = !!routine.sequence?.[phase];
        render();
      } else syncControls();
    },
    discard() { return true; },
    dispose() { disposed = true; generation++; controller?.abort(); },
  };
}