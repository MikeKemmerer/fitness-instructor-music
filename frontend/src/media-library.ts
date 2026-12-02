import { Check, ChevronLeft, ChevronRight, CloudUpload, Pause, Pencil, Play, RefreshCw, ScanLine, Trash2, X } from 'lucide';
import type { CloudRoutine, LibraryUsagePage, ManagedAudioItem } from '../../shared/cloud-contract';
import type { CloudMusicPlaylist, MusicPlaylist } from '../../shared/class-plan';
import type { AudioPreview } from '../../shared/preview-contract';
import { allRoutineFillers, allRoutineTracks, type Routine, type Track, type FillerRecording } from '../../shared/routine';
import * as offline from './offline';
import { captureCloudIdentity, CloudRequestError, getCloudContext, getCloudRole, refreshCloudSession, subscribeCloudSession } from './cloud-client';
import { cloudHash, validateLibraryIntakeDuration, validateLibraryIntakeFilename, type createCloudLibrary, type CloudTransfer } from './cloud-library';
import { cloudErrorMessage } from './cloud-ui';
import { audioDuration, createAudioLibraryPicker } from './audio-library-picker';
import { createAddTrackMenu } from './add-track-menu';
import { createPlexPicker } from './plex-picker';
import { pickAnalysis, type LibraryAnalysis } from './library-analysis';
import { formatNumber, formatTime, t } from './i18n';
import { dialogActions, element, field, iconButton, sectionDisclosure } from './ui';

export type KnownAudioEnvelope = CloudRoutine | CloudMusicPlaylist;
export type LocalAudioUsage = Pick<LibraryUsagePage, 'references' | 'complete'>;
const audioExtensions: Record<string, string> = {
  'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg',
  'audio/flac': 'flac', 'audio/aac': 'aac', 'audio/webm': 'webm',
};

export async function checkLocalAudioUsage(item: ManagedAudioItem, known: KnownAudioEnvelope[], assert: () => void): Promise<LocalAudioUsage> {
  const stored = await offline.inspectLocalAudioReferences(item.asset, item.kind === 'filler' ? item.id : undefined);
  assert();
  const references: LibraryUsagePage['references'] = [...stored.references];
  const seen = new Set(references.map(value => JSON.stringify([value.kind, value.id, value.revision])));
  let complete = stored.complete;
  let inspected = 0;
  let hashedBytes = 0;
  const add = (kind: 'routine' | 'playlist' | 'class', value: { id: string; name: string; revision: number }) => {
    const key = JSON.stringify([kind, value.id, value.revision]);
    if (!seen.has(key)) { seen.add(key); references.push({ kind, id: value.id, name: value.name, revision: value.revision }); }
  };
  const matchesRecording = (recording?: FillerRecording) => !!recording && (recording.asset.id === item.asset.id
    || recording.asset.sha256 === item.asset.sha256 || (item.kind === 'filler' && recording.id === item.id));
  const inspect = async (value: Routine | MusicPlaylist, media: CloudRoutine['media'] = {}) => {
    assert();
    const routine = 'filler' in value;
    if (routine && allRoutineFillers(value).some(filler => matchesRecording(filler.recording))) add('routine', value);
    for (const track of routine ? allRoutineTracks(value) : value.tracks) {
      if (++inspected > 2000) { complete = false; return; }
      const asset = media[track.id];
      if (asset?.id === item.asset.id || asset?.sha256 === item.asset.sha256 || track.id === item.asset.id) {
        add(routine ? 'routine' : 'playlist', value); break;
      }
      if (!asset) {
        const blob = await offline.getTrackBlob(track.id); assert();
        if (!blob) { complete = false; continue; }
        if (blob.size === item.asset.bytes && (hashedBytes += blob.size) > 128 * 1024 * 1024) { complete = false; continue; }
        if (blob?.size === item.asset.bytes && await cloudHash(blob) === item.asset.sha256) { add(routine ? 'routine' : 'playlist', value); break; }
        assert();
      }
    }
  };
  const inspectEnvelope = (envelope: KnownAudioEnvelope) => inspect('routine' in envelope ? envelope.routine : envelope.playlist, envelope.media);
  for (const envelope of known) await inspectEnvelope(envelope);
  assert();
  return { references, complete };
}

export interface MediaLibraryContext {
  /** Fixed for the life of the component: Songs and Fillers are two instances with identical behaviour. */
  kind: ManagedAudioItem['kind'];
  hosted: boolean;
  cloud: ReturnType<typeof createCloudLibrary>;
  preview: AudioPreview;
  known(): KnownAudioEnvelope[];
  busy(): boolean;
  working(value: boolean): void;
  visible(): boolean;
  beforePreview(): void;
  changed(): void;
  catalog?(items: ManagedAudioItem[]): void;
  localUsage?(item: ManagedAudioItem, assert: () => void): Promise<LocalAudioUsage>;
  /** Scans BPM + loudness of audio that is already cached under `trackId`; must resolve to a valid (possibly empty) snapshot. */
  scan?(trackId: string, duration: number | undefined): Promise<LibraryAnalysis>;
}

export function createMediaLibrary(context: MediaLibraryContext) {
  const kind = context.kind;
  const section = sectionDisclosure(t(kind === 'song' ? 'managedSongs' : 'managedFillers'), 'media-library', '');
  const root = section.element;
  root.dataset.kind = kind;
  const search = element('input'); search.type = 'search'; search.setAttribute('aria-label', t('searchAudio'));
  const status = element('p', 'media-status'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  const rows = element('div', 'media-table'); rows.setAttribute('role', 'list'); rows.setAttribute('aria-label', t(kind === 'song' ? 'managedSongs' : 'managedFillers'));
  rows.tabIndex = -1;
  const panel = element('div', 'media-panel'); panel.id = `managed-audio-${kind}`;
  const progress = element('progress'); progress.max = 100; progress.hidden = true; progress.setAttribute('aria-label', t('cloudWorking'));
  const scanNotice = element('div', 'media-progress-popover'); scanNotice.setAttribute('popover', 'manual'); scanNotice.hidden = true;
  const scanStatus = element('p', 'media-scan-status'); scanStatus.setAttribute('role', 'status');
  const scanProgress = element('progress'); scanProgress.max = 100; scanProgress.setAttribute('aria-label', t('rescanAudio'));
  let scanning = false;
  const hideScan = () => {
    scanning = false;
    try { scanNotice.hidePopover?.(); } catch {}
    scanNotice.hidden = true; scanStatus.textContent = '';
  };
  const dismissScan = iconButton(t('closeAudioProgress'), X, () => {
    if (scanning) { controller?.abort(); status.textContent = scanStatus.textContent = t('audioScanCancelled'); }
    else hideScan();
  });
  scanNotice.append(scanStatus, scanProgress, dismissScan);
  const files = element('input'); files.type = 'file'; files.multiple = true; files.accept = 'audio/*,.opus,.mp3,.m4a,.aac,.wav,.ogg,.flac,.webm';
  files.setAttribute('aria-label', t('audioChooseFiles')); files.hidden = true;
  let items: ManagedAudioItem[] = [];
  const pageSizeKey = 'fitness-library-page-size';
  const pageSizes = [15, 25, 50];
  const savedPageSize = () => {
    try { const value = Number(localStorage.getItem(pageSizeKey)); if (pageSizes.includes(value)) return value; } catch {}
    return 15;
  };
  let pageSize = savedPageSize();
  let pageIndex = 0;
  let pageCount = 1;
  let loaded = false;
  let loadRequested = false;
  let disposed = false;
  let controller: AbortController | null = null;
  let previewId: string | null = null;
  let previewLoading = false;
  let previewState = '';
  let closeDialog: (() => void) | null = null;
  let dialogFeedback: HTMLElement | null = null;
  let owner = '';
  let catalogChanged = false;
  type UploadPhase = 'asset' | 'intake' | 'metadata' | 'done';
  type PendingUpload = {
    file?: File;
    filename: string;
    kind: ManagedAudioItem['kind'];
    phase: UploadPhase;
    track?: Track;
    recording?: FillerRecording;
    committed?: ManagedAudioItem;
    intakeRevision?: number;
    intakeAttempted?: boolean;
    metadataAttempted?: boolean;
    analysis?: LibraryAnalysis;
  };
  let batch: PendingUpload[] = [];
  let importFailures: string[] = [];
  const plexFilenames = new Map<string, string>();
  const author = () => context.hosted && ['owner', 'editor'].includes(getCloudRole() ?? '');
  const online = () => getCloudContext().access === 'online' && globalThis.navigator?.onLine !== false;
  const active = () => !disposed && context.visible() && root.open && author();
  const blocked = () => !active() || !!controller || context.busy();
  const showError = (error: unknown) => {
    status.textContent = cloudErrorMessage(error);
    if (dialogFeedback) dialogFeedback.textContent = status.textContent;
  };
  const stopPreview = (pause = false) => {
    const id = previewId;
    if (id && context.preview.getState().trackId === id) {
      if (pause) context.preview.pause(); else context.preview.stop();
    }
    if (!pause) previewId = null;
    if (!pause) previewLoading = false;
  };
  const run = async (action: (transfer: CloudTransfer, assert: () => void) => Promise<void>, reconnect = false) => {
    if (blocked() || (!online() && !reconnect)) return;
    let identity: () => void;
    try { identity = captureCloudIdentity(); } catch (error) { showError(error); return; }
    const current = new AbortController(); controller = current;
    const assert = () => { identity(); if (!active() || current.signal.aborted) throw new CloudRequestError('cancelled'); };
    context.working(true); render();
    try {
      assert();
      if (reconnect && !online()) { await refreshCloudSession(); assert(); }
      await action({ signal: current.signal, progress: (completed, total) => {
        assert(); progress.hidden = false; progress.value = total ? Math.min(100, 100 * completed / total) : 0;
        if (scanning) { if (total) scanProgress.value = progress.value; else scanProgress.removeAttribute('value'); }
      } }, assert);
      assert();
    } catch (error) {
      if (!disposed) { try { identity(); if (!current.signal.aborted) showError(error); } catch {} }
    } finally {
      if (controller === current) controller = null;
      if (scanning) {
        scanning = false; scanProgress.hidden = true; scanStatus.textContent = status.textContent;
        dismissScan.title = t('closeAudioProgress'); dismissScan.setAttribute('aria-label', dismissScan.title);
      }
      progress.hidden = true; context.working(false);
      if (!disposed) {
        render();
        if (catalogChanged) { catalogChanged = false; try { identity(); context.changed(); } catch {} }
      }
    }
  };
  const load = async (transfer: CloudTransfer, assert: () => void) => {
    status.textContent = t('audioLoading');
    const next = new Map<string, ManagedAudioItem>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let truncated = false;
    do {
      if (seen.size >= 128) throw new Error('cloud_invalid_response');
      const page = await context.cloud.managedPage(kind, cursor, transfer); assert();
      for (const item of page.items) {
        if (next.size < 2048 || next.has(item.id)) next.set(item.id, item);
        else truncated = true;
      }
      cursor = page.cursor;
      if (cursor && seen.has(cursor)) throw new Error('cloud_invalid_response');
      if (cursor) seen.add(cursor);
      if (next.size >= 2048) { truncated ||= !!cursor; break; }
    } while (cursor);
    // Replace the catalog only after a successful refresh; a partial/error response keeps the old list.
    items = [...next.values()]; loaded = true;
    context.catalog?.(items);
    status.textContent = truncated ? t('audioPageLimit') : items.length ? '' : t('audioNoUploads');
  };
  const refresh = () => {
    if (blocked() || globalThis.navigator?.onLine === false) return Promise.resolve();
    loadRequested = true;
    return run(async (transfer, assert) => { stopPreview(); await load(transfer, assert); }, true);
  };
  const refreshButton = iconButton(t('refreshAudio'), RefreshCw, () => { void refresh(); });
  const pagination = element('nav', 'media-pagination');
  pagination.setAttribute('aria-label', t('audioPagination', { kind: t(kind === 'song' ? 'managedSongs' : 'managedFillers') }));
  const pageRange = element('span', 'media-page-range'); pageRange.setAttribute('role', 'status');
  const turnPage = (delta: number) => {
    if (blocked() || pageIndex + delta < 0 || pageIndex + delta >= pageCount) return;
    pageIndex += delta; render(); rows.focus();
  };
  const previous = iconButton(t('previousPage'), ChevronLeft, () => turnPage(-1));
  const next = iconButton(t('nextPage'), ChevronRight, () => turnPage(1));
  const pageSizeSelect = element('select'); pageSizeSelect.id = `audio-page-size-${kind}`;
  pageSizeSelect.setAttribute('aria-label', t('tracksPerPage'));
  for (const size of pageSizes) { const option = element('option', '', String(size)); option.value = String(size); pageSizeSelect.append(option); }
  pageSizeSelect.value = String(pageSize);
  const pageSizeField = field(t('tracksPerPage'), pageSizeSelect); pageSizeField.setAttribute('for', pageSizeSelect.id);
  const changePageSize = (value: number) => {
    if (!pageSizes.includes(value) || pageSize === value) return;
    pageSize = value; pageSizeSelect.value = String(value); pageIndex = 0; render();
  };
  const syncPageSize = () => changePageSize(savedPageSize());
  pageSizeSelect.addEventListener('change', () => {
    if (blocked()) { pageSizeSelect.value = String(pageSize); return; }
    changePageSize(Number(pageSizeSelect.value));
    try { localStorage.setItem(pageSizeKey, String(pageSize)); window.dispatchEvent(new Event('library-page-size-change')); } catch {}
  });
  window.addEventListener('storage', syncPageSize);
  window.addEventListener('library-page-size-change', syncPageSize);
  pagination.append(previous, pageRange, next, pageSizeField);
  const pendingBatch = () => batch.some(entry => entry.phase !== 'done');
  const cancel = iconButton(t('cancel'), X, () => { controller?.abort(); stopPreview(); status.textContent = t(pendingBatch() ? 'audioBatchCancelled' : 'audioCheckIncomplete'); }, true);
  const openDialog = (label: string) => {
    closeDialog?.(); stopPreview();
    const dialog = element('dialog', 'library-dialog media-dialog'); dialog.setAttribute('aria-label', label);
    const feedback = element('p'); feedback.setAttribute('role', 'status');
    dialogFeedback = feedback;
    const dismiss = () => { controller?.abort(); dialog.close(); dialog.remove(); closeDialog = null; dialogFeedback = null; if (!disposed) refreshButton.focus(); };
    closeDialog = dismiss;
    dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
    dialog.append(element('h2', '', label), feedback);
    section.body.append(dialog); dialog.showModal();
    return { dialog, feedback, dismiss, current: () => closeDialog === dismiss };
  };
  const edit = (item: ManagedAudioItem) => {
    if (blocked() || !online()) return;
    const { dialog, feedback, dismiss, current } = openDialog(t('editAudio'));
    const title = element('input'); title.maxLength = 300; title.value = item.metadata.title;
    const artist = element('input'); artist.maxLength = 300; artist.value = item.metadata.artist;
    const bpm = element('input'); bpm.type = 'number'; bpm.min = '40'; bpm.max = '220'; bpm.step = 'any'; bpm.value = item.metadata.bpm?.toString() ?? '';
    let revision = item.metadata.revision;
    let conflict = false;
    const save = iconButton(t('saveChanges'), Check, () => {
      if (!current() || blocked() || conflict) return;
      const value = { title: title.value, artist: artist.value, ...pickAnalysis(item.metadata), ...(bpm.value.trim() ? { bpm: Number(bpm.value) } : {}) };
      // The server REPLACES analysis: clearing the field really removes bpm, everything else is resent unchanged.
      if (!bpm.value.trim()) delete (value as { bpm?: number }).bpm;
      if (value.title.length > 300 || value.artist.length > 300 || (value.bpm !== undefined && (!Number.isFinite(value.bpm) || value.bpm < 40 || value.bpm > 220))) {
        feedback.textContent = t('audioMetadataInvalid'); return;
      }
      void run(async (transfer, assert) => {
        save.disabled = true;
        try {
          const metadata = await context.cloud.putLibraryMetadata(item.kind, item.id, revision, value, transfer); assert();
          if (!current()) return;
          item.metadata = metadata; context.catalog?.(items); status.textContent = t('audioMetadataSaved'); catalogChanged = true; dismiss();
        } catch (error) {
          if (current()) {
            conflict = error instanceof CloudRequestError && (error.status === 409 || error.status === 412);
            feedback.textContent = conflict ? t('audioMetadataConflict') : cloudErrorMessage(error);
            reload.hidden = !conflict;
          }
        } finally { save.disabled = conflict; }
      });
    }, true);
    const reload = iconButton(t('audioReloadRevision'), RefreshCw, () => {
      if (!current() || blocked()) return;
      void run(async (transfer, assert) => {
        const metadata = await context.cloud.libraryMetadata(item.kind, item.id, transfer); assert();
        if (!current()) return;
        item.metadata = metadata; revision = metadata.revision; conflict = false;
        title.value = metadata.title; artist.value = metadata.artist; bpm.value = metadata.bpm?.toString() ?? '';
        context.catalog?.(items);
        save.disabled = false; reload.hidden = true;
        feedback.textContent = `${metadata.title} / ${metadata.artist} / ${metadata.bpm ?? t('unknownValue')}`;
      });
    }, true); reload.hidden = true;
    dialog.append(element('p', 'muted', t('audioMetadataScope')),
      element('p', '', `${t('audioFilename')}: ${item.metadata.filename ?? t('unknownValue')} / ${t('playlistDuration')}: ${item.metadata.duration === undefined ? t('unknownValue') : formatTime(item.metadata.duration)}`),
      field(t('audioTitle'), title), field(t('audioArtist'), artist), field(t('audioBpm'), bpm), dialogActions(save, reload, iconButton(t('cancel'), X, dismiss, true)));
    title.focus();
  };
  const remove = (item: ManagedAudioItem) => {
    if (blocked() || !online()) return;
    const { dialog, feedback, dismiss, current } = openDialog(t('deleteAudio'));
    const references = element('ul'); references.setAttribute('aria-label', t('audioReferences'));
    let local: LocalAudioUsage = { references: [], complete: false };
    let complete = false;
    let usageCursor: string | undefined;
    let hasReferences = false;
    let pending = false;
    let checked = false;
    let usagePages = 0;
    const appendReferences = (values: LibraryUsagePage['references']) => {
      hasReferences ||= values.length > 0;
      for (const value of values) references.append(element('li', '', `${value.name} / ${value.kind} / ${value.id}${value.revision === undefined ? '' : ` / ${value.revision}`}`));
    };
    const check = async (transfer: CloudTransfer, assert: () => void) => {
      feedback.textContent = t('audioChecking');
      if (usagePages >= 8) { feedback.textContent = t('audioCheckIncomplete'); continueCheck.hidden = true; confirmDelete.disabled = true; return; }
      if (!checked) {
        local = await (context.localUsage ? context.localUsage(item, assert) : checkLocalAudioUsage(item, context.known(), assert)); assert();
        if (!current()) return; appendReferences(local.references); checked = true;
      }
      const page = await context.cloud.libraryUsage(item.kind, item.id, usageCursor, transfer); assert();
      usagePages++;
      if (!current()) return;
      if (page.cursor && page.cursor === usageCursor) throw new Error('cloud_invalid_response');
      appendReferences(page.references); usageCursor = page.cursor; complete = page.complete && !page.cursor;
      feedback.textContent = t(hasReferences ? 'audioInUse' : !local.complete ? 'audioLocalUncertain' : complete ? 'audioDeleteScope' : 'audioCheckIncomplete');
      confirmDelete.disabled = hasReferences || !local.complete || !complete;
      continueCheck.hidden = complete || !usageCursor;
    };
    const confirmDelete = iconButton(t('deleteAudio'), Trash2, () => {
      if (!current() || blocked() || hasReferences || !local.complete || !complete) return;
      void run(async (transfer, assert) => {
        confirmDelete.disabled = true;
        const rechecked = await (context.localUsage ? context.localUsage(item, assert) : checkLocalAudioUsage(item, context.known(), assert)); assert();
        if (!current()) return;
        if (!rechecked.complete || rechecked.references.length) {
          local = rechecked; appendReferences(rechecked.references); feedback.textContent = t(hasReferences ? 'audioInUse' : 'audioLocalUncertain'); return;
        }
        feedback.textContent = t('audioChecking');
        try {
          const result = await context.cloud.deleteLibraryItem(item.kind, item.id, item.metadata.revision, transfer); assert();
          if (!current()) return;
          if ('pending' in result) {
            pending = true; feedback.textContent = t('audioDeletePending'); continueCheck.hidden = false;
          } else {
            items = items.filter(value => value.id !== item.id); status.textContent = t('audioDeleted'); catalogChanged = true; dismiss();
          }
        } catch (error) {
          if (!current()) return;
          pending = false; complete = false; confirmDelete.disabled = true;
          feedback.textContent = cloudErrorMessage(error);
          if (error instanceof CloudRequestError && error.status === 409) {
            feedback.textContent = t(error.serverCode === 'media_in_use' ? 'audioInUse' : 'audioCheckIncomplete');
            usageCursor = undefined; continueCheck.hidden = false;
            const page = await context.cloud.libraryUsage(item.kind, item.id, undefined, transfer); assert();
            if (current()) { appendReferences(page.references); usageCursor = page.cursor; }
          }
        }
      });
    }, true); confirmDelete.classList.add('danger'); confirmDelete.disabled = true;
    const continueCheck = iconButton(t('audioContinueCheck'), RefreshCw, () => {
      if (!current() || blocked()) return;
      if (pending) { confirmDelete.disabled = false; confirmDelete.click(); }
      else void run(check);
    }, true); continueCheck.hidden = true;
    dialog.append(element('p', '', item.metadata.title || item.metadata.filename || item.id), element('p', 'muted', t('audioDeleteScope')), references,
      dialogActions(iconButton(t('cancel'), X, dismiss, true), continueCheck, confirmDelete));
    void run(check);
  };
  const scanItem = async (trackId: string, duration: number | undefined, assert: () => void): Promise<LibraryAnalysis> => {
    if (!context.scan) return {};
    const analysis = await context.scan(trackId, duration); assert();
    return pickAnalysis(analysis);
  };
  // Re-scan replaces the saved analysis of this library item only; tracks already copied into routines/playlists keep their snapshot.
  const rescan = (item: ManagedAudioItem) => {
    if (blocked() || !online() || !context.scan) return;
    void run(async (transfer, assert) => {
      stopPreview();
      const label = item.metadata.title || item.metadata.filename || item.id;
      status.textContent = t('audioScanning', { name: label });
      scanning = true; scanStatus.textContent = status.textContent; scanProgress.hidden = false; scanProgress.removeAttribute('value');
      dismissScan.title = t('cancel'); dismissScan.setAttribute('aria-label', dismissScan.title);
      scanNotice.hidden = false;
      try { scanNotice.showPopover?.(); } catch {}
      const id = item.recording ? `filler-${item.asset.id}` : `library-${item.asset.id}`;
      const track: Track = { id, title: label, duration: item.metadata.duration ?? item.recording?.duration ?? 0, firstBeat: 0, cues: [], bodyArea: '' };
      if (item.recording) await context.cloud.ensureFiller(item.recording, transfer);
      else await context.cloud.downloadTracks([track], { [id]: item.asset }, transfer);
      assert();
      scanProgress.removeAttribute('value');
      const analysis = await scanItem(id, track.duration || undefined, assert);
      if (!Object.keys(analysis).length) { status.textContent = t('audioScanFailed'); return; }
      item.metadata = await context.cloud.putLibraryMetadata(item.kind, item.id, item.metadata.revision,
        { title: item.metadata.title, artist: item.metadata.artist, ...analysis }, transfer); assert();
      context.catalog?.(items); status.textContent = t('audioScanned', { name: label });
    });
  };
  const preview = (item: ManagedAudioItem) => {
    if (blocked() || !online()) return;
    const id = item.recording ? `filler-${item.asset.id}` : `library-${item.asset.id}`;
    const state = context.preview.getState();
    const offset = state.trackId === id && state.elapsed < state.duration ? state.elapsed : 0;
    stopPreview(); context.beforePreview();
    previewId = id; previewLoading = true;
    void run(async (transfer, assert) => {
      try {
        const track: Track = { id, title: item.metadata.title || item.id, duration: item.metadata.duration ?? item.recording?.duration ?? 0, firstBeat: 0, cues: [], bodyArea: '' };
        if (item.recording) await context.cloud.ensureFiller(item.recording, transfer);
        else await context.cloud.downloadTracks([track], { [id]: item.asset }, transfer);
        assert();
        const blob = await offline.getTrackBlob(id); assert();
        if (!blob || blob.size !== item.asset.bytes || await cloudHash(blob) !== item.asset.sha256) throw new Error('track_integrity_failed');
        assert();
        if (!track.duration) track.duration = await audioDuration(blob, transfer.signal!);
        assert();
        await context.preview.playTrack(track, offset); assert(); previewLoading = false; status.textContent = '';
      } catch (error) { stopPreview(); throw error; }
    });
  };
  const uploadBatch = () => run(async (transfer, assert) => {
    stopPreview();
    for (const [index, entry] of batch.entries()) {
      if (entry.phase === 'done') continue;
      assert(); status.textContent = t('audioBatchProgress', { current: index + 1, total: batch.length, name: entry.filename });
      const filename = entry.filename;
      const duration = () => entry.kind === 'song' ? entry.track!.duration : entry.recording!.duration;
      const desired = () => entry.track
        ? { title: entry.track.title === filename ? filename.replace(/\.[^.]+$/, '') : entry.track.title, artist: entry.track.artist ?? '' }
        : { title: filename.replace(/\.[^.]+$/, ''), artist: '' };
      const intakeMatches = (metadata: ManagedAudioItem['metadata']) => metadata.revision >= 1
        && metadata.filename === filename && metadata.duration === duration();
      const desiredMatches = (metadata: ManagedAudioItem['metadata']) => metadata.title === desired().title
        && metadata.artist === desired().artist && metadata.bpm === entry.analysis?.bpm;
      if (entry.phase === 'asset') {
        if (entry.kind === 'song') {
          if (!entry.track) {
            try { if (!entry.file) throw new Error('missing_audio'); entry.track = await offline.storeTrack(entry.file, transfer.signal); }
            catch (error) { batch = []; files.value = ''; throw error; }
          }
          assert();
          try {
            validateLibraryIntakeDuration(entry.kind, entry.track.duration);
          }
          catch (error) {
            if (entry.track) try { await offline.removeTrack(entry.track.id); } catch {}
            batch = []; files.value = ''; throw error;
          }
          const blob = await offline.getTrackBlob(entry.track.id); assert(); if (!blob) throw new Error('missing_audio');
          const asset = await context.cloud.uploadAsset(blob, transfer); assert();
          entry.committed = { id: asset.id, kind: 'song', asset, metadata: { revision: 0, title: '', artist: '' } };
        } else {
          if (!entry.recording) {
            try {
              let file = entry.file;
              if (!file && entry.track) {
                validateLibraryIntakeDuration('filler', entry.track.duration);
                const blob = await offline.getTrackBlob(entry.track.id); assert(); if (!blob) throw new Error('missing_audio');
                const extension = audioExtensions[blob.type];
                if (!extension) throw new Error('unsupported_audio');
                file = new File([blob], `cached.${extension}`, { type: blob.type });
              }
              if (!file) throw new Error('missing_audio');
              entry.recording = await offline.addFillerRecording(file, (entry.track?.title ?? filename.replace(/\.[^.]+$/, '')).slice(0, 160), transfer.signal);
            }
            catch (error) { batch = []; files.value = ''; throw error; }
          }
          assert();
          try {
            validateLibraryIntakeDuration(entry.kind, entry.recording.duration);
          }
          catch (error) {
            if (entry.recording) try { await offline.removeFillerRecording(entry.recording.id); } catch {}
            batch = []; files.value = ''; throw error;
          }
          const blob = await offline.getFillerRecordingBlob(entry.recording); assert(); if (!blob) throw new Error('missing_audio');
          const recording = await context.cloud.addFiller(entry.recording, blob, transfer); assert();
          entry.committed = { id: recording.id, kind: 'filler', asset: recording.asset, recording, metadata: { revision: 0, title: '', artist: '' } };
        }
        entry.phase = 'intake';
      }
      const item = entry.committed!;
      try {
        if (entry.phase === 'intake') {
          if (entry.intakeAttempted) {
            const authoritative = await context.cloud.libraryMetadata(item.kind, item.id, transfer); assert();
            if (intakeMatches(authoritative)) {
              item.metadata = authoritative;
              if (authoritative.revision === 1) {
                entry.intakeRevision = 1; entry.phase = 'metadata';
              } else if (desiredMatches(authoritative)) {
                entry.phase = 'done';
              } else {
                throw new CloudRequestError('cloud_http_error', 409, 'metadata_conflict');
              }
            } else if (authoritative.revision !== 0 || authoritative.filename !== undefined || authoritative.duration !== undefined) {
              throw new CloudRequestError('cloud_http_error', 409, 'metadata_conflict');
            }
          }
          if (entry.phase === 'intake') {
            entry.intakeAttempted = true;
            const metadata = await context.cloud.recordLibraryIntake(item.kind, item.id, filename, duration(), transfer); assert();
            item.metadata = metadata; entry.intakeRevision = metadata.revision; entry.phase = 'metadata';
          }
        }
        if (entry.phase === 'metadata') {
          if (entry.metadataAttempted) {
            const authoritative = await context.cloud.libraryMetadata(item.kind, item.id, transfer); assert();
            if (authoritative.revision !== entry.intakeRevision && intakeMatches(authoritative) && desiredMatches(authoritative)) {
              item.metadata = authoritative; entry.phase = 'done';
            } else if (authoritative.revision !== entry.intakeRevision) {
              throw new CloudRequestError('cloud_http_error', 409, 'metadata_conflict');
            } else {
              item.metadata = authoritative;
            }
          }
          if (entry.phase === 'metadata') {
            // Scan once per upload, before the single metadata PUT, so BPM + loudness are saved with the item.
            if (!entry.analysis) {
              status.textContent = t('audioScanning', { name: filename });
              try { entry.analysis = await scanItem(entry.track ? entry.track.id : `filler-${item.asset.id}`, duration(), assert); }
              catch (error) { if (transfer.signal?.aborted) throw error; entry.analysis = {}; }
              assert();
            }
            entry.metadataAttempted = true;
            item.metadata = await context.cloud.putLibraryMetadata(item.kind, item.id, entry.intakeRevision!, { ...desired(), ...entry.analysis }, transfer); assert();
            entry.phase = 'done';
          }
        }
      } catch (error) {
        files.value = '';
        if (!transfer.signal?.aborted) {
          status.textContent = t('audioUploadMetadataFailed');
          try { await load(transfer, assert); status.textContent = t('audioUploadMetadataFailed'); } catch { status.textContent = t('audioUploadMetadataFailed'); }
        }
        catalogChanged = true; return;
      }
      catalogChanged = true;
    }
    await load(transfer, assert); status.textContent = [t('audioBatchDone'), ...importFailures].join('\n'); files.value = '';
  });
  const uploadFiles = () => {
    if (blocked() || !online() || !files.files?.length || pendingBatch()) return;
    const selected = Array.from(files.files);
    if (selected.length > 100 || selected.some(file => !file.size || file.size > 32 * 1024 * 1024)) { status.textContent = t('audioByteLimit'); return; }
    try { for (const file of selected) validateLibraryIntakeFilename(file.name); }
    catch (error) { batch = []; files.value = ''; showError(error); render(); return; }
    importFailures = [];
    batch = selected.map(file => ({ file, filename: file.name, kind, phase: 'asset' })); void uploadBatch();
  };
  const sourceAvailable = () => !blocked() && online() && !pendingBatch();
  const importDevice = iconButton(t('import'), CloudUpload, () => { if (sourceAvailable()) files.click(); }, true);
  const plex = createPlexPicker({
    owner: () => getCloudContext().user?.id ?? 'local',
    identity: () => owner, author, available: sourceAvailable, remaining: () => 100,
    importError: cloudErrorMessage, beforePreview: context.beforePreview,
    restoreFocus: () => sourceMenu.trigger.focus({ preventScroll: true }),
    store: async (file, signal) => {
      const identity = captureCloudIdentity();
      validateLibraryIntakeFilename(file.name);
      const track = await offline.storeTrack(file, signal); identity();
      if (!active() || signal.aborted) throw new Error('cloud_cancelled');
      try { validateLibraryIntakeDuration(kind, track.duration); }
      catch (error) { try { await offline.removeTrack(track.id); } catch {} throw error; }
      plexFilenames.set(track.id, file.name); return track;
    },
    keepFadeProfile: async (trackId, profile) => {
      const identity = captureCloudIdentity();
      const blob = await offline.getTrackBlob(trackId);
      identity();
      if (blob && active() && plexFilenames.has(trackId)) await offline.saveTrackFadeProfile(trackId, blob, profile);
    },
    added: (tracks, failures, _playlist, signal) => {
      if (signal.aborted || !sourceAvailable()) return;
      importFailures = failures;
      batch = tracks.map(track => ({ track, filename: plexFilenames.get(track.id)!, kind, phase: 'asset' }));
      if (batch.length) void uploadBatch();
      else { status.textContent = failures.join('\n'); render(); }
    },
    closed: () => plexFilenames.clear(),
  });
  const libraryPicker = kind === 'filler' ? createAudioLibraryPicker({
    library: context.cloud, hosted: context.hosted, preview: context.preview,
    known: () => context.known().filter((value): value is CloudRoutine => 'routine' in value),
    identity: () => owner, available: sourceAvailable, remaining: () => 100,
    beforePreview: context.beforePreview,
    restoreFocus: () => sourceMenu.trigger.focus({ preventScroll: true }),
    added: (tracks, media) => {
      if (!sourceAvailable()) return;
      importFailures = [];
      batch = tracks.map(track => {
        const asset = media[track.id];
        const extension = asset && audioExtensions[asset.contentType];
        if (!extension) throw new Error('unsupported_audio');
        return { track, filename: `${track.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 150) || 'Library audio'}.${extension}`, kind, phase: 'asset' };
      });
      if (batch.length) void uploadBatch();
    },
  }) : null;
  const sourceMenu = createAddTrackMenu({ label: t(kind === 'song' ? 'libraryAddSong' : 'libraryAddFiller'),
    audioLibrary: libraryPicker?.element, plex: plex.element, device: importDevice });
  const resume = iconButton(t('resumeAudioUpload'), CloudUpload, () => { if (pendingBatch()) void uploadBatch(); }, true);
  function sync() {
    if (disposed) return;
    const user = getCloudContext().user;
    const identity = JSON.stringify(user ? [user.id, user.authVersion, user.role] : null);
    if (owner !== identity) {
      owner = identity; controller?.abort(); stopPreview(); closeDialog?.(); items = []; pageIndex = 0; loaded = false; loadRequested = false; batch = []; files.value = '';
      hideScan(); plexFilenames.clear(); importFailures = []; plex.leave(); libraryPicker?.leave();
      rows.replaceChildren();
    }
    root.hidden = !author();
    const unavailable = blocked() || !online();
    previous.disabled = blocked() || pageIndex === 0;
    next.disabled = blocked() || pageIndex + 1 >= pageCount;
    pageSizeSelect.disabled = blocked();
    refreshButton.disabled = blocked() || globalThis.navigator?.onLine === false;
    files.disabled = unavailable || pendingBatch();
    importDevice.disabled = !sourceAvailable();
    sourceMenu.trigger.setAttribute('aria-disabled', String(!sourceAvailable()));
    if (!sourceAvailable()) sourceMenu.close();
    plex.sync(); libraryPicker?.sync();
    resume.hidden = !pendingBatch(); resume.disabled = unavailable;
    cancel.hidden = !controller; cancel.disabled = controller?.signal.aborted ?? false;
    root.setAttribute('aria-busy', String(!!controller));
    section.setStatus(items.length ? t('libraryItemCount', { count: items.length }) : '');
    if (!online()) {
      const access = getCloudContext().access;
      status.textContent = access === 'forbidden' ? cloudErrorMessage(new CloudRequestError('forbidden'))
        : access === 'signin-required' ? cloudErrorMessage(new CloudRequestError('signin_required')) : t('audioOffline');
    }
    if (active() && !loaded && !loadRequested && !unavailable) queueMicrotask(() => {
      if (active() && !loadRequested && !blocked()) void refresh();
    });
  }
  function render() {
    rows.replaceChildren();
    const query = search.value.trim().toLocaleLowerCase('en-US');
    const matches = items.filter(({ metadata }) => !query
      || [metadata.title, metadata.artist, metadata.filename ?? ''].some(value => value.toLocaleLowerCase('en-US').includes(query)));
    pageCount = Math.max(1, Math.ceil(matches.length / pageSize));
    pageIndex = Math.min(pageIndex, pageCount - 1);
    const start = pageIndex * pageSize;
    pageRange.textContent = t('audioPageRange', { start: matches.length ? start + 1 : 0, end: Math.min(start + pageSize, matches.length), total: matches.length });
    for (const item of matches.slice(start, start + pageSize)) {
      const metadata = item.metadata;
      const row = element('div', 'media-row'); row.setAttribute('role', 'listitem');
      const main = element('div', 'media-main');
      main.append(element('strong', 'media-title', metadata.title || metadata.filename || t('untitledAudio')));
      const facts = element('span', 'media-facts');
      const duration = element('span', 'media-fact', metadata.duration === undefined ? t('unknownDuration') : formatTime(metadata.duration));
      const parts: HTMLElement[] = [duration];
      if (metadata.artist) parts.unshift(element('span', 'media-fact', metadata.artist));
      if (metadata.bpm !== undefined) parts.push(element('span', 'media-fact', t('libraryRowBpm', { bpm: formatNumber(metadata.bpm) })));
      if (metadata.gain !== undefined) parts.push(element('span', 'media-fact', t('libraryRowLevel', { percent: formatNumber(Math.round(metadata.gain * 100)) })));
      else if (context.scan) parts.push(element('span', 'media-fact muted', t('libraryNotScanned')));
      facts.append(...parts); main.append(facts); row.append(main);
      if (metadata.duration === undefined) {
        // The stored metadata never recorded a duration; if the audio is already cached on this
        // device (no network fetch), decode it once to show the real duration instead of "Unknown".
        const assetId = item.recording ? `filler-${item.asset.id}` : `library-${item.asset.id}`;
        void offline.getTrackBlob(assetId).then(blob => blob && audioDuration(blob, new AbortController().signal)).then(seconds => {
          if (disposed || !duration.isConnected || !seconds) return;
          duration.textContent = formatTime(seconds);
        }).catch(() => {});
      }
      const controls = element('div', 'media-actions');
      const id = item.recording ? `filler-${item.asset.id}` : `library-${item.asset.id}`;
      const owned = previewId === id;
      const playing = owned && (previewLoading || context.preview.getState().playing || context.preview.getState().loading);
      const play = iconButton(t(playing ? 'pausePreview' : 'playPreview'), playing ? Pause : Play, () => {
        if (playing) { if (previewLoading) controller?.abort(); stopPreview(true); render(); } else preview(item);
      });
      play.disabled = !playing && (blocked() || !online());
      const scan = iconButton(t('rescanAudio'), ScanLine, () => rescan(item));
      scan.hidden = !context.scan;
      const editButton = iconButton(t('editAudio'), Pencil, () => edit(item));
      const deleteButton = iconButton(t('deleteAudio'), Trash2, () => remove(item));
      scan.disabled = editButton.disabled = deleteButton.disabled = blocked() || !online();
      controls.append(play, scan, editButton, deleteButton); row.append(controls); rows.append(row);
    }
    if (!matches.length) rows.append(element('p', 'muted', t(loaded && !items.length ? 'audioNoUploads' : 'noAudioMatches')));
    sync();
  }
  search.addEventListener('input', () => { pageIndex = 0; render(); }); files.addEventListener('change', uploadFiles);
  const tools = element('search', 'media-tools'); tools.append(field(t('searchAudio'), search), refreshButton);
  const intake = element('div', 'media-intake'); intake.append(sourceMenu.element, files, resume, cancel);
  panel.append(intake, tools, progress, status, rows, pagination, scanNotice); section.body.append(panel);
  root.addEventListener('toggle', () => {
    if (!root.open) leave(); else { render(); if (!loaded) void refresh(); }
  });
  const unsubscribe = context.preview.subscribe(state => {
    if (!previewId) return;
    const key = `${state.trackId}:${state.playing}:${state.loading}:${state.error}`;
    if (key === previewState) return; previewState = key;
    if ((state.trackId && state.trackId !== previewId) || (!state.trackId && !previewLoading)) { controller?.abort(); previewId = null; }
    if (state.error) status.textContent = cloudErrorMessage(new Error(state.error));
    render();
  }) ?? (() => {});
  const unsubscribeIdentity = subscribeCloudSession(() => { sync(); if (!disposed) render(); });
  function leave() { controller?.abort(); stopPreview(); closeDialog?.(); hideScan(); sourceMenu.close(); plex.leave(); libraryPicker?.leave(); }
  sync();
  return { element: root, body: section.body, refresh, sync, leave, dispose() {
    disposed = true; leave(); unsubscribe(); unsubscribeIdentity(); sourceMenu.dispose(); plex.dispose(); libraryPicker?.dispose();
    window.removeEventListener('storage', syncPageSize); window.removeEventListener('library-page-size-change', syncPageSize);
    items = []; batch = [];
  } };
}