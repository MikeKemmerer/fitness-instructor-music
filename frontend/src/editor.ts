import { ArrowDown, ArrowUp, Check, GripVertical, Pause, Pencil, Play, Plus, ScanLine, Square, Trash2, ChevronsRight, Minus, Hand } from 'lucide';
import { cueSeconds, DEFAULT_BEEP_VOLUME, DEFAULT_SWEET_MAX_FADE, DEFAULT_SWEET_SKIP_FADE, recommendedBeatmatchRampSeconds, reorderTrack, trackFadeChoice, transitionAfter, validateRoutine, type Cue, type Filler, type FillerRecording, type Routine, type Track, type TrackTransition } from '../../shared/routine';
import { routineTiming, usesSweetBoundary, type ProfileLookup } from './routine-timing';
import type { FadeProfile } from './fade-profile';
import type { AudioPreview, BpmEstimate, LoudnessEstimate, PreviewState } from '../../shared/preview-contract';
import { formatCueTime, parseCueTime } from './cue-time';
import { formatNumber, formatTime, t } from './i18n';
import { createTrackReorder } from './track-reorder';
import { fillerControls, fillerSoundLabel } from './filler-controls';
import { getFillerSoundBpm } from './filler-audio';
import { cueAtSeconds, element, field, gainSlider, iconButton, makeRange, numberInput, selectInput, setButtonIcon, textInput, transientText } from './ui';
import { isTransitionsReviewed, setTransitionsReviewed, transitionSummary } from './transition-review';

interface EditorContext {
  preview: AudioPreview;
  detectBpm: (trackId: string) => Promise<BpmEstimate>;
  analyzeLoudness?: (trackId: string) => Promise<LoudnessEstimate>;
  isBusy: () => boolean;
  isCurrent: () => boolean;
  canEdit?: () => boolean;
  fillerRecordings?: () => FillerRecording[];
  previewFiller?: (filler: Filler) => Promise<void>;
  beforeTracks?: HTMLElement;
  afterTracks?: HTMLElement;
  trackActions?: HTMLElement;
  cachedProfile?(id: string): Promise<FadeProfile | undefined>;
  preparedProfile?: ProfileLookup;
  incompleteSequence?(): boolean;
  reviewChanged?(): void;
}

export interface EditorSession {
  syncAvailability(): void;
  cancelJobs(): void;
  refreshFillers(): void;
  refreshTiming(): void;
  dispose(): void;
}

const maximumCues = 1000;
const invalidTiming = new WeakMap<Routine, Map<Cue, string>>();
const reorderReports = new WeakMap<HTMLElement, HTMLElement>();

export function hasInvalidCueTimes(routine: Routine): boolean {
  const invalid = invalidTiming.get(routine);
  return routine.tracks.some(track => track.cues.some(cue => invalid?.has(cue)));
}

export function duplicateDraft(routine: Routine): Routine {
  if (hasInvalidCueTimes(routine)) throw new Error(t('invalidCueTime'));
  const copy = structuredClone(routine);
  copy.id = crypto.randomUUID();
  copy.name = t('copyName', { name: routine.name.slice(0, 153) });
  copy.revision = 1;
  copy.locked = false;
  copy.published = false;
  return copy;
}

export function contentFingerprint(routine: Routine): string {
  return JSON.stringify({ name: routine.name, tracks: routine.tracks, filler: routine.filler,
    crossfade: routine.crossfade, crossfadeMode: routine.crossfadeMode ?? 'fixed', skipFade: routine.skipFade, beepEvery: routine.beepEvery, beepRemaining: routine.beepRemaining,
    beepOnceRemaining: routine.beepOnceRemaining ?? 0, beepVolume: routine.beepVolume ?? DEFAULT_BEEP_VOLUME,
    sequence: routine.sequence });
}

export function renderEditor(host: HTMLElement, routine: Routine, changed: (structural?: boolean) => void,
  context: EditorContext): EditorSession {
  const existing = host.querySelectorAll<HTMLDetailsElement>('details[data-track-id]');
  const expanded = new Set(Array.from(existing).filter(details => details.open).map(details => details.dataset.trackId));
  const transitionsWereOpen = host.querySelector<HTMLDetailsElement>('.transition-details')?.open;
  const transitionsWereReviewed = host.querySelector<HTMLSpanElement>('.reviewed-badge')?.hidden === false;
  const beepsWereOpen = host.querySelector<HTMLDetailsElement>('.beep-details')?.open;
  const reorderReport = reorderReports.get(host) ?? element('p', 'visually-hidden');
  reorderReport.setAttribute('role', 'status');
  reorderReport.setAttribute('aria-live', 'polite');
  reorderReport.setAttribute('aria-atomic', 'true');
  reorderReports.set(host, reorderReport);
  for (const child of Array.from(host.children)) if (child !== reorderReport) child.remove();
  if (!host.contains(reorderReport)) host.append(reorderReport);
  const form = element('div', 'editor-fields');
  const { preview } = context;
  let disposed = false;
  let auditionGeneration = 0;
  const current = () => !disposed && context.isCurrent();
  const available = () => current() && !context.isBusy();
  const editable = () => available() && !routine.locked && !routine.published && (context.canEdit?.() ?? true);
  const invalid = invalidTiming.get(routine) ?? new Map<Cue, string>();
  invalidTiming.set(routine, invalid);
  const refreshers: ((state: PreviewState) => void)[] = [];
  const cancelers: (() => void)[] = [];
  const errorDisplays = new Map<HTMLElement, ReturnType<typeof transientText>>();
  const errors = (node: HTMLElement) => { let display = errorDisplays.get(node); if (!display) { display = transientText(node); errorDisplays.set(node, display); } return display; };
  const contentFields: HTMLFieldSetElement[] = [];
  const content = (label: string) => {
    const fields = element('fieldset', 'editor-fields');
    fields.dataset.editorContent = '';
    fields.setAttribute('aria-label', label);
    fields.disabled = !editable();
    contentFields.push(fields);
    return fields;
  };
  const auditionError = element('p', 'preview-status');
  auditionError.setAttribute('role', 'status');
  auditionError.hidden = true;
  const audition = async (action: () => Promise<void>) => {
    if (!available()) return;
    const generation = ++auditionGeneration;
    auditionError.hidden = true;
    try { await action(); }
    catch {
      if (current() && generation === auditionGeneration) {
        errors(auditionError).show(t('previewFailed'));
      }
    }
  };
  const mutate = (action: () => void, structural = false) => {
    if (!editable()) return;
    trackReorder.cancel();
    action();
    changed(structural);
  };
  const gainControl = (label: string, read: () => number, write: (gain: number) => void) => {
    const control = gainSlider(label, read, value => mutate(() => write(value)), editable);
    refreshers.push(control.sync); return control;
  };
  const nameFields = content(t('routineName'));
  nameFields.id = 'routine-name-fields';
  nameFields.tabIndex = -1;
  const nameInput = textInput(routine.name, 160, value => mutate(() => { routine.name = value; }));
  const nameField = element('div', 'routine-name-field');
  nameField.append(field(t('routineName'), nameInput),
    iconButton(t('routineName'), Pencil, () => { if (editable()) { nameInput.focus(); nameInput.select(); } }));
  nameFields.append(nameField);
  form.append(nameFields);
  const tracks = element('section', 'editor-section');
  tracks.id = 'routine-track-section';
  tracks.tabIndex = -1;
  const durationSummary = element('div', 'routine-duration');
  durationSummary.setAttribute('role', 'status');
  durationSummary.setAttribute('aria-live', 'polite');
  durationSummary.setAttribute('aria-atomic', 'true');
  const setTime = element('p');
  const classTime = element('p');
  const timingHint = element('p', 'muted');
  durationSummary.append(setTime, classTime, timingHint);
  const cached = new Map<string, FadeProfile>();
  const checked = new Set<string>();
  let reading = false;
  const profile: ProfileLookup = id => context.preparedProfile?.(id) ?? cached.get(id);
  const displayTiming = () => {
    const { raw, withFades, estimated, classRaw, classWithFades } = routineTiming(routine, profile);
    const time = (seconds: number) => seconds === Infinity ? t('timingOpen') : Number.isFinite(seconds)
      ? formatTime(Math.round(seconds)) : t('timingUnavailable');
    const text = (node: HTMLElement, value: string) => { if (node.textContent !== value) node.textContent = value; };
    const summary = (label: string, faded: number, plain: number) => t('timingComparison', { label,
      faded: estimated && Number.isFinite(faded) ? t('estimatedTime', { time: time(faded) }) : time(faded), plain: time(plain) });
    text(setTime, summary(t('routineDuration'), withFades, raw));
    const sequence = routine.sequence;
    const incomplete = context.incompleteSequence?.();
    classTime.hidden = !incomplete && !(sequence?.walkIn || sequence?.before || sequence?.after || sequence?.walkOut);
    if (!classTime.hidden) text(classTime, incomplete ? t('timingIncomplete') : classWithFades === Infinity
      ? t('timingClassOpen') : summary(t('classDuration'), classWithFades, classRaw));
    timingHint.hidden = !estimated || !Number.isFinite(withFades);
    if (!timingHint.hidden) text(timingHint, t('timingEstimateHint'));
  };
  const refreshTiming = () => {
    displayTiming();
    if (reading || !context.cachedProfile) return;
    const ids = routine.tracks.filter((track, i) => !checked.has(track.id) && !profile(track.id) &&
      (usesSweetBoundary(routine, i) || i > 0 && usesSweetBoundary(routine, i - 1))).map(track => track.id);
    if (!ids.length) return;
    reading = true;
    void (async () => {
      for (const id of ids) {
        checked.add(id);
        const value = await context.cachedProfile!(id).catch(() => undefined);
        if (disposed) return;
        if (value) cached.set(id, value);
      }
      reading = false;
      refreshTiming();
    })();
  };
  const trackHeading = element('div', 'track-section-heading');
  trackHeading.append(element('h2', '', t('playlist')));
  if (context.trackActions) trackHeading.append(context.trackActions);
  tracks.append(trackHeading, durationSummary);
  refreshTiming();
  if (!routine.tracks.length) tracks.append(element('p', 'muted', t('emptyTracks')));
  const trackList = element('div', 'track-list');
  tracks.append(trackList);
  const moveTrack = (trackId: string, destination: number) => {
    if (!editable()) return;
    trackReorder.cancel();
    const track = routine.tracks.find(entry => entry.id === trackId);
    if (!track || !reorderTrack(routine, trackId, destination)) return;
    const fingerprint = contentFingerprint(routine);
    const announcement = t('trackReordered', { name: track.title, position: destination + 1, count: routine.tracks.length });
    reorderReport.textContent = '';
    changed(true);
    queueMicrotask(() => {
      if (!host.isConnected || !context.isCurrent() || fingerprint !== contentFingerprint(routine)) return;
      const grip = Array.from(host.querySelectorAll<HTMLButtonElement>('.track-reorder-grip'))
        .find(button => button.dataset.trackId === trackId);
      grip?.focus({ preventScroll: true });
      reorderReport.textContent = announcement;
    });
  };
  const trackReorder = createTrackReorder(trackList, {
    editable, tracks: () => routine.tracks,
    fingerprint: () => `${routine.id}:${routine.revision}:${contentFingerprint(routine)}`, commit: moveTrack,
  });
  cancelers.push(trackReorder.cancel);
  refreshers.push(trackReorder.sync);
  routine.tracks.forEach((track, index) => {
    const trackCard = element('div', 'track-card');
    trackCard.dataset.trackId = track.id;
    const details = element('details', 'track-editor');
    details.dataset.trackId = track.id;
    details.open = existing.length ? expanded.has(track.id) : index === 0;
    const summary = element('summary');
    const summaryTitle = element('span', 'track-title', track.title);
    const grip = iconButton(t('reorderTrack', { name: track.title }), GripVertical, () => {});
    grip.classList.add('track-reorder-grip');
    grip.dataset.trackId = track.id;
    grip.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown');
    grip.setAttribute('aria-pressed', 'false');
    trackReorder.bind(track, trackCard, grip);
    summary.append(grip, element('span', 'track-number', String(index + 1).padStart(2, '0')), summaryTitle,
      element('span', 'track-duration mono muted', formatTime(track.duration)));
    details.append(summary);
    const body = element('div', 'track-editor-body');
    const trackCurrent = () => current() && routine.tracks.includes(track);
    const trackEditable = () => editable() && trackCurrent();
    let refreshBeatmatchStatus = () => {};
    let syncGridConfirmation = () => {};
    const auditionControls = element('div', 'track-preview');
    auditionControls.setAttribute('role', 'group');
    auditionControls.setAttribute('aria-label', t('trackPreview', { name: track.title }));
    const play = iconButton(t('playPreview'), Play, () => {
      if (!available() || !trackCurrent()) return;
      const state = preview.getState();
      if (state.kind === 'track' && state.trackId === track.id && state.playing) preview.pause();
      else void audition(() => preview.playTrack(track));
    });
    const seek = element('input');
    seek.type = 'range';
    seek.min = '0';
    seek.max = String(track.duration);
    seek.step = '0.01';
    seek.value = '0';
    seek.setAttribute('aria-label', t('seekPreview'));
    seek.addEventListener('input', () => {
      const state = preview.getState();
      if (available() && trackCurrent() && state.kind === 'track' && state.trackId === track.id && !state.loading) {
        preview.seek(seek.valueAsNumber);
      }
    });
    const clock = element('span', 'preview-clock mono');
    const previewStatus = element('p', 'preview-status');
    previewStatus.setAttribute('role', 'status');
    let previousStatus = '';
    const previewTimeline = element('div', 'preview-timeline');
    const previewMarkers = element('div', 'preview-markers');
    previewMarkers.setAttribute('role', 'group');
    previewMarkers.setAttribute('aria-label', t('cueTiming'));
    previewTimeline.append(seek, previewMarkers);
    let markerDrag: { pointerId: number; cueId: string; startX: number; startSeconds: number; seconds: number; moved: boolean } | null = null;
    let suppressMarkerClick = false;
    const cancelMarkerDrag = () => { markerDrag = null; };
    const syncMarkers = () => {
      const focusedId = (document.activeElement as HTMLElement | null)?.dataset?.previewCueId;
      previewMarkers.replaceChildren();
      for (const { cue, seconds } of sortedCues(track)) {
        if (invalid.has(cue)) continue;
        const marker = iconButton(t('cuePreview', { time: formatCueTime(seconds), note: cue.note }), Play, () => {
          if (suppressMarkerClick) { suppressMarkerClick = false; return; }
          const state = preview.getState();
          if (available() && trackCurrent() && state.kind === 'track' && state.trackId === track.id && !state.loading) preview.seek(seconds);
        });
        marker.classList.add('preview-cue-marker');
        marker.dataset.previewCueId = cue.id;
        const position = (value: number) => { marker.style.insetInlineStart = `${Math.max(0, Math.min(100, value / track.duration * 100))}%`; };
        position(seconds);
        marker.addEventListener('click', event => event.stopPropagation());
        marker.addEventListener('pointerdown', event => {
          if (!trackEditable() || markerDrag || event.button !== 0 || !event.isPrimary) return;
          const current = track.cues.find(item => item.id === cue.id);
          if (!current) return;
          event.preventDefault();
          event.stopPropagation();
          const startSeconds = cueSeconds(current, track);
          markerDrag = { pointerId: event.pointerId, cueId: cue.id, startX: event.clientX, startSeconds, seconds: startSeconds, moved: false };
          try { marker.setPointerCapture(event.pointerId); } catch { cancelMarkerDrag(); return; }
          marker.classList.add('dragging');
        });
        marker.addEventListener('pointermove', event => {
          const drag = markerDrag;
          if (!drag || drag.pointerId !== event.pointerId || drag.cueId !== cue.id) return;
          const width = previewMarkers.getBoundingClientRect().width;
          if (width <= 0) { cancelMarkerDrag(); return; }
          drag.moved ||= Math.abs(event.clientX - drag.startX) > 2;
          if (!drag.moved) return;
          const current = track.cues.find(item => item.id === cue.id);
          const target = Math.round((drag.startSeconds + (event.clientX - drag.startX) / width * track.duration) * 100) / 100;
          const updated = current && cueAtSeconds(track, current, target, track.duration);
          if (!updated) return;
          drag.seconds = cueSeconds(updated, track);
          position(drag.seconds);
        });
        const endDrag = (event: PointerEvent, commitChange: boolean) => {
          const drag = markerDrag;
          if (!drag || drag.pointerId !== event.pointerId || drag.cueId !== cue.id) return;
          markerDrag = null;
          marker.classList.remove('dragging');
          if (marker.hasPointerCapture(event.pointerId)) marker.releasePointerCapture(event.pointerId);
          if (!drag.moved) return;
          suppressMarkerClick = true;
          if (!commitChange || !trackEditable()) { position(seconds); return; }
          const current = track.cues.find(item => item.id === cue.id);
          const updated = current && cueAtSeconds(track, current, drag.seconds, track.duration);
          if (!updated) { position(seconds); return; }
          mutate(() => { current.anchor = updated.anchor; });
          commitTiming();
          rows.get(cue.id)?.update();
          syncMarkers();
        };
        marker.addEventListener('pointerup', event => { event.preventDefault(); event.stopPropagation(); endDrag(event, true); });
        for (const name of ['pointercancel', 'lostpointercapture'] as const) marker.addEventListener(name, event => endDrag(event, false));
        previewMarkers.append(marker);
        if (focusedId === cue.id) marker.focus({ preventScroll: true });
      }
    };
    auditionControls.append(play, previewTimeline, clock, previewStatus);
    refreshers.push(state => {
      const active = state.kind === 'track' && state.trackId === track.id;
      const playing = active && state.playing;
      const label = t(playing ? 'pausePreview' : 'playPreview');
      if (play.title !== label) {
        play.title = label;
        play.setAttribute('aria-label', label);
        setButtonIcon(play, playing ? Pause : Play);
      }
      play.disabled = !available() || !trackCurrent() || state.loading;
      play.setAttribute('aria-busy', String(active && state.loading));
      seek.disabled = !available() || !active || state.loading;
      for (const marker of previewMarkers.querySelectorAll<HTMLButtonElement>('button')) marker.disabled = seek.disabled;
      const elapsed = active ? state.elapsed : 0;
      const duration = active ? state.duration : track.duration;
      seek.max = String(duration);
      seek.value = String(elapsed);
      const time = t('progressTime', { elapsed: formatTime(elapsed), duration: formatTime(duration) });
      seek.setAttribute('aria-valuetext', time);
      if (clock.textContent !== time) clock.textContent = time;
      const status = active ? state.error ? t('previewFailed') : state.loading ? t('previewLoading')
        : t(playing ? 'playing' : 'paused') : '';
      if (previousStatus !== status) { previousStatus = status; errors(previewStatus).show(status, !!state.error); }
    });
    const trackFields = content(track.title);
    const tools = element('div', 'track-tools');
    const up = iconButton(t('moveUp'), ArrowUp, () => {
      if (trackEditable()) moveTrack(track.id, routine.tracks.findIndex(entry => entry.id === track.id) - 1);
    });
    const down = iconButton(t('moveDown'), ArrowDown, () => {
      if (trackEditable()) moveTrack(track.id, routine.tracks.findIndex(entry => entry.id === track.id) + 1);
    });
    refreshers.push(() => {
      const position = routine.tracks.findIndex(entry => entry.id === track.id);
      up.disabled = !trackEditable() || position <= 0;
      down.disabled = !trackEditable() || position < 0 || position >= routine.tracks.length - 1;
      grip.title = t('reorderTrack', { name: track.title });
      grip.setAttribute('aria-label', grip.title);
    });
    const remove = iconButton(t('deleteTrack'), Trash2, () => {
      if (trackEditable() && confirm(t('confirmDelete', { name: track.title }))) mutate(() => {
        if (preview.getState().trackId === track.id) preview.stop();
        routine.tracks.splice(index, 1);
      }, true);
    });
    remove.classList.add('danger');
    tools.append(up, down, remove);
    const afterStatus = element('div', 'after-track-status');
    afterStatus.id = `after-track-${track.id}`;
    afterStatus.dataset.afterTrackId = track.id;
    const afterLabel = element('strong');
    const afterDescription = element('span', 'muted');
    afterStatus.append(afterLabel, afterDescription);
    const afterPanel = element('fieldset', 'after-track-panel');
    afterPanel.id = `after-panel-${track.id}`;
    afterPanel.hidden = true;
    const closeAfterPanel = (restoreFocus = false) => {
      if (afterPanel.hidden) return;
      afterPanel.hidden = true;
      afterPanel.replaceChildren();
      afterButton.setAttribute('aria-expanded', 'false');
      syncAfterStatus();
      if (restoreFocus) afterButton.focus({ preventScroll: true });
    };
    const openAfterPanel = () => {
      let mode = track.after?.mode ?? 'inherit';
      let style = trackFadeChoice(track.after);
      const customFiller = structuredClone(track.after?.mode === 'custom' ? track.after.filler : routine.filler);
      // Choosing custom filler means "play filler here", even when the routine default is off.
      if (track.after?.mode !== 'custom' && customFiller.mode === 'none') customFiller.mode = 'timed';
      let fade = track.after?.mode === 'custom' ? track.after.crossfade ?? routine.crossfade : routine.crossfade;
      let beatmatchEnabled = track.after?.beatmatch !== undefined;
      let rampSeconds = track.after?.beatmatch?.rampSeconds;
      const rule = element('div', 'after-track-rule');
      const afterError = element('p', 'field-error');
      afterError.id = `after-error-${track.id}`;
      afterError.setAttribute('role', 'alert');
      afterError.hidden = true;
      let commit = () => {};
      const beatmatchToggle = element('input');
      beatmatchToggle.type = 'checkbox';
      beatmatchToggle.checked = beatmatchEnabled;
      const beatmatchLabel = element('label', 'switch-label');
      beatmatchLabel.append(beatmatchToggle, element('span', '', t('beatmatchTransition')));
      beatmatchToggle.addEventListener('change', () => {
        if (!trackEditable()) return;
        beatmatchEnabled = beatmatchToggle.checked;
        syncBeatmatch();
        commit();
      });
      const beatmatchDetails = element('div', 'after-track-rule');
      const rampHint = element('p', 'muted');
      rampHint.setAttribute('role', 'status');
      const beatmatchBlockers = element('p', 'field-error');
      beatmatchBlockers.setAttribute('role', 'alert');
      const beatmatchNotice = element('p', 'muted', t('beatmatchPlanningOnly'));
      beatmatchNotice.setAttribute('role', 'status');
      const rampInput = numberInput(rampSeconds ?? 1, 1, 30, value => {
        if (!trackEditable()) return;
        rampSeconds = rampInput.value.trim() ? value : undefined;
        commit();
      });
      rampInput.required = false;
      rampInput.value = rampSeconds === undefined ? '' : String(rampSeconds);
      rampInput.addEventListener('change', commit);
      rampInput.addEventListener('blur', commit);
      const fillerActive = () => {
        const selected = mode === 'custom' ? customFiller : mode === 'inherit'
          ? transitionAfter(routine, routine.tracks.indexOf(track)).filler : { ...customFiller, mode: 'none' as const };
        return selected.mode === 'hold' || selected.mode === 'timed' && selected.seconds > 0;
      };
      const syncBeatmatch = () => {
        const nextTrack = routine.tracks[routine.tracks.indexOf(track) + 1];
        const recommendation = nextTrack ? recommendedBeatmatchRampSeconds(track, nextTrack) : undefined;
        const outgoingTempo = track.targetBpm ?? track.bpm;
        const incomingTempo = nextTrack?.targetBpm ?? nextTrack?.bpm;
        const difference = Number.isFinite(outgoingTempo) && Number.isFinite(incomingTempo)
          ? Math.abs(outgoingTempo! - incomingTempo!) : undefined;
        rampHint.textContent = recommendation === undefined || difference === undefined
          ? t('beatmatchRecommendationUnavailable')
          : t('beatmatchRecommendation', { seconds: recommendation, difference: formatNumber(difference) });
        const blockers: string[] = [];
        if (!nextTrack) blockers.push(t('beatmatchMissingNext'));
        if (nextTrack) {
          const validGrid = (candidate: Track) => Number.isFinite(candidate.bpm) && candidate.bpm! >= 40 && candidate.bpm! <= 220
            && Number.isFinite(candidate.firstBeat) && candidate.firstBeat >= 0 && candidate.firstBeat < candidate.duration;
          if (!validGrid(track) || !validGrid(nextTrack)) blockers.push(t('beatmatchMissingGrid'));
          if ([track, nextTrack].some(candidate => candidate.firstBeat === 0 && candidate.beatGridConfirmed !== true)) {
            blockers.push(t('beatmatchConfirmZero'));
          }
          const effective = (candidate: Track) => candidate.targetBpm ?? candidate.bpm;
          const midpoint = (effective(track)! + effective(nextTrack)!) / 2;
          const overLimit = [track, nextTrack].some(candidate => {
            if (!Number.isFinite(candidate.bpm) || !candidate.bpm) return true;
            const target = effective(candidate);
            return target === undefined || Math.abs(target - candidate.bpm) / candidate.bpm > 0.2
              || Math.abs(midpoint - candidate.bpm) / candidate.bpm > 0.2;
          });
          if (overLimit) blockers.push(t('beatmatchTempoLimit'));
        }
        if (fillerActive()) blockers.push(t('beatmatchFillerGap'));
        beatmatchBlockers.textContent = blockers.join(' ');
        beatmatchBlockers.hidden = !beatmatchEnabled || blockers.length === 0;
        rampHint.hidden = !beatmatchEnabled;
        rampInput.disabled = !beatmatchEnabled || !trackEditable();
        beatmatchNotice.hidden = !beatmatchEnabled;
        beatmatchDetails.hidden = !beatmatchEnabled;
      };
      refreshBeatmatchStatus = syncBeatmatch;
      commit = () => {
        if (!trackEditable()) return;
        for (const node of afterPanel.querySelectorAll('[aria-invalid="true"]')) {
          node.removeAttribute('aria-invalid');
          node.removeAttribute('aria-describedby');
        }
        const badRamp = beatmatchEnabled && rampInput.value.trim() !== ''
          && (!Number.isFinite(Number(rampInput.value)) || Number(rampInput.value) < 1 || Number(rampInput.value) > 30);
        if (badRamp) {
          rampInput.setAttribute('aria-invalid', 'true');
          rampInput.setAttribute('aria-describedby', afterError.id);
          if (afterError.textContent !== t('beatmatchRampInvalid')) afterError.textContent = t('beatmatchRampInvalid');
          afterError.hidden = false;
          return;
        }
        if (mode === 'custom' && validateRoutine({ ...routine, tracks: [], filler: customFiller, crossfade: fade }).length) {
          for (const input of rule.querySelectorAll<HTMLInputElement>('input')) {
            if (input.validity && !input.validity.valid) {
              input.setAttribute('aria-invalid', 'true');
              input.setAttribute('aria-describedby', afterError.id);
            }
          }
          if (afterError.textContent !== t('gapInvalid')) afterError.textContent = t('gapInvalid');
          afterError.hidden = false;
          return;
        }
        afterError.hidden = true;
        afterError.textContent = '';
        // `inherit` without a style override is not accepted by the shared v3 transition validator.
        // Persist its current filler snapshot (or explicit no-gap) when adding the opt-in flag.
        const storedMode = beatmatchEnabled && mode === 'inherit'
          ? fillerActive() ? 'custom' : 'none' : mode;
        const beatmatch = beatmatchEnabled ? { ...(rampSeconds === undefined ? {} : { rampSeconds }) } : undefined;
        const next: TrackTransition | undefined = storedMode === 'inherit' && style === 'inherit' && !beatmatch ? undefined
          : storedMode === 'custom' ? { mode: storedMode, filler: structuredClone(customFiller), crossfade: fade,
            crossfadeMode: style, ...(beatmatch ? { beatmatch } : {}) }
            : style === 'inherit' && !beatmatch ? { mode: storedMode }
              : { mode: storedMode, ...(style === 'inherit' ? {} : { crossfadeMode: style }), ...(beatmatch ? { beatmatch } : {}) };
        if (JSON.stringify(next) !== JSON.stringify(track.after)) mutate(() => {
          if (next) track.after = next;
          else delete track.after;
          if (beatmatch) routine.schemaVersion = 3;
        });
        syncAfterStatus();
        syncBeatmatch();
      };
      const syncRule = () => {
        rule.replaceChildren();
        if (mode === 'custom') rule.append(fillerControls(customFiller, context.fillerRecordings ?? (() => []), commit, trackEditable),
          field(t('gapFadeSeconds'), numberInput(fade, 0, 12, value => { if (trackEditable()) { fade = value; commit(); } })));
        beatmatchDetails.replaceChildren(field(t('beatmatchRamp'), rampInput), rampHint, beatmatchNotice);
        syncBeatmatch();
      };
      const choice = selectInput(mode,
        (['inherit', 'none', 'custom'] as const).map(value => ({ value, label: t(value) })), value => {
          if (!trackEditable()) return;
          mode = value;
          syncRule();
          syncBeatmatch();
          commit();
        });
      const styleField = element('fieldset', 'fade-style-options');
      styleField.append(element('legend', 'field-label', t('outgoingFadeStyle')));
      for (const [value, labelText] of [['inherit', t('useRoutineStyle')], ['fixed', t('crossfadeFixed')],
        ['sweet', t('crossfadeSweet')]] as const) {
        const label = element('label', 'switch-label');
        const input = element('input');
        input.type = 'radio';
        input.name = `fade-style-${track.id}`;
        input.value = value;
        input.checked = value === style;
        input.addEventListener('change', () => { if (input.checked && trackEditable()) { style = value; commit(); } });
        label.append(input, element('span', '', labelText));
        styleField.append(label);
      }
      const styleHint = element('p', 'muted', t('gapFadeHint'));
      styleHint.id = `fade-hint-${track.id}`;
      styleField.setAttribute('aria-describedby', styleHint.id);
      afterPanel.replaceChildren(element('legend', 'field-label', t('afterTrack', { name: track.title })),
        field(t('exportAfter'), choice), rule,
        ...(index < routine.tracks.length - 1 ? [beatmatchLabel, beatmatchDetails, beatmatchBlockers] : []),
        styleField, styleHint, afterError);
      if (index === routine.tracks.length - 1) afterPanel.append(element('p', 'muted', t('dormantGap')));
      afterPanel.append(element('p', 'muted', t('afterPanelHint')));
      syncRule();
      afterPanel.hidden = false;
      afterButton.setAttribute('aria-expanded', 'true');
      choice.focus({ preventScroll: true });
    };
    const afterButton = iconButton(t('afterTrack', { name: track.title }), ChevronsRight, () => {
      if (!afterPanel.hidden) closeAfterPanel();
      else if (trackEditable()) openAfterPanel();
    });
    afterButton.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); });
    afterButton.append(element('span', '', t('fillerAndFade')));
    afterButton.classList.toggle('icon-button', false);
    afterButton.classList.add('after-track-button');
    afterButton.setAttribute('aria-expanded', 'false');
    afterButton.setAttribute('aria-controls', afterPanel.id);
    afterPanel.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeAfterPanel(true);
    });
    cancelers.push(() => closeAfterPanel());
    refreshers.push(() => {
      const locked = !trackEditable();
      if (afterPanel.disabled !== locked) afterPanel.disabled = locked;
    });
    const syncAfterStatus = () => {
      const position = routine.tracks.indexOf(track);
      const custom = track.after?.mode === 'custom';
      const { filler, crossfade } = transitionAfter(routine, position);
      const active = custom && position >= 0 && filler.mode !== 'none' && (filler.mode === 'hold' || filler.seconds > 0);
      afterStatus.hidden = track.after === undefined || position < 0;
      afterStatus.classList.toggle('active', active);
      afterButton.classList.toggle('custom-filler-active', active);
      afterButton.disabled = !trackEditable() && afterPanel.hidden === true;
      if (afterStatus.hidden) { afterButton.removeAttribute('aria-describedby'); return; }
      afterButton.setAttribute('aria-describedby', afterStatus.id);
      const label = t(track.after?.mode === 'inherit' ? 'gapInherited' : active ? 'customGapActive' : custom && position === routine.tracks.length - 1 ? 'customGapInactive' : 'customGapDisabled', { name: track.title });
      if (afterLabel.textContent !== label) afterLabel.textContent = label;
      const style = track.after?.crossfadeMode;
      const beatmatch = track.after?.beatmatch;
      const nextTrack = routine.tracks[position + 1];
      const recommendation = nextTrack ? recommendedBeatmatchRampSeconds(track, nextTrack) : undefined;
      afterDescription.hidden = !active && (!style || style === 'inherit') && !beatmatch;
      if (!afterDescription.hidden) {
        const description = [active ? t('customGapDetails', {
          sound: filler.sound === 'recording' ? filler.recording?.name ?? t('customFillers') : t(filler.sound),
          mode: filler.mode === 'hold' ? t('openHold') : t('exportSeconds', { seconds: formatNumber(filler.seconds) }),
          gain: formatNumber((filler.gain ?? 1) * 100), fade: formatNumber(crossfade),
        }) : '', style && style !== 'inherit' ? t(style === 'sweet' ? 'crossfadeSweet' : 'crossfadeFixed') : '',
        beatmatch ? t('beatmatchActiveSummary', { seconds: beatmatch.rampSeconds ?? recommendation ?? 0 }) : ''].filter(Boolean).join(' / ');
        if (afterDescription.textContent !== description) afterDescription.textContent = description;
      }
    };
    refreshers.push(syncAfterStatus);
    const afterControls = element('div', 'after-track-controls');
    afterControls.append(afterButton, afterStatus, afterPanel);
    const grid = element('div', 'field-grid');
    const rows = new Map<string, { row: HTMLDivElement; note: HTMLTextAreaElement; update: () => void }>();
    const cueRows = element('div', 'cue-rows');
    let reordering = false;
    const orderRows = (commit = false) => {
      if (reordering) return;
      reordering = true;
      const ordered = sortedCues(track, true).sort((first, second) => Number(invalid.has(first.cue)) - Number(invalid.has(second.cue)));
      if (commit) track.cues = ordered.map(item => item.cue);
      const focused = document.activeElement;
      const selection = focused instanceof HTMLTextAreaElement ? [focused.selectionStart, focused.selectionEnd] as const : null;
      try {
        ordered.forEach(({ cue }, position) => {
          const row = rows.get(cue.id)!.row;
          const next = cueRows.children[position] ?? null;
          if (row === next) return;
          const movable = cueRows as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };
          if (movable.moveBefore && row.parentNode === cueRows) movable.moveBefore(row, next);
          else cueRows.insertBefore(row, next);
        });
        if (focused instanceof HTMLElement && cueRows.contains(focused) && document.activeElement !== focused) {
          focused.focus({ preventScroll: true });
          if (selection && focused instanceof HTMLTextAreaElement) focused.setSelectionRange(...selection);
        }
      } finally { reordering = false; }
    };
    const commitTiming = () => {
      if (!reordering) mutate(() => orderRows(true));
    };
    const updatePreviews = () => { for (const row of rows.values()) row.update(); syncMarkers(); };
    const stopTrackPreview = () => {
      if (preview.getState().trackId === track.id) { auditionGeneration += 1; preview.stop(); }
    };
    let loudnessGeneration = 0;
    let analyzing = false;
    let loudness: LoudnessEstimate | null = null;
    let analyzedGain = track.gain;
    const loudnessStatus = element('p', 'preview-status');
    loudnessStatus.setAttribute('role', 'status');
    const clippingWarning = element('p', 'preview-status clipping-warning');
    clippingWarning.setAttribute('role', 'status');
    clippingWarning.hidden = true;
    const loudnessCurrent = () => trackEditable() && Object.is(track.gain, analyzedGain);
    const syncLoudness = () => {
      analyze.disabled = !trackEditable() || analyzing || !context.analyzeLoudness;
      analyze.setAttribute('aria-busy', String(analyzing));
      applyGain.hidden = !loudness;
      applyGain.disabled = !loudness || !loudnessCurrent() || analyzing;
    };
    const invalidateLoudness = () => {
      clippingWarning.hidden = true; clippingWarning.textContent = '';
      loudnessGeneration += 1; analyzing = false; loudness = null; errors(loudnessStatus).dismiss(); syncLoudness();
    };
    const gain = gainControl(t('trackGain'), () => track.gain ?? 1, value => {
      stopTrackPreview(); track.gain = value; invalidateLoudness();
    });
    const analyze = iconButton(t('analyzeLoudness'), ScanLine, () => { void (async () => {
      if (!trackEditable() || analyzing || !context.analyzeLoudness) return;
      invalidateLoudness();
      const generation = loudnessGeneration;
      analyzedGain = track.gain;
      analyzing = true;
      errors(loudnessStatus).show(t('analyzingLoudness'), false); syncLoudness();
      const fresh = () => generation === loudnessGeneration && loudnessCurrent();
      try {
        const estimate = await context.analyzeLoudness(track.id);
        if (!fresh()) return;
        if (![estimate.integratedLufs, estimate.peakDbfs, estimate.targetLufs, estimate.recommendedGain].every(Number.isFinite)
          || estimate.recommendedGain < 0 || estimate.recommendedGain > 1.5 || typeof estimate.limited !== 'boolean') throw new Error('invalid_estimate');
        const suggestedGain = Math.min(1.25, estimate.recommendedGain);
        loudness = { ...estimate, recommendedGain: suggestedGain, limited: estimate.limited || estimate.recommendedGain > 1.25 };
        errors(loudnessStatus).show(t('loudnessSuggestion', { lufs: formatNumber(estimate.integratedLufs),
          peak: formatNumber(estimate.peakDbfs), target: formatNumber(estimate.targetLufs),
          db: suggestedGain === 0 ? '-inf' : formatNumber(20 * Math.log10(suggestedGain)),
          percent: formatNumber(suggestedGain * 100), limit: loudness.limited ? t('gainLimited') : '' }), false);
        clippingWarning.hidden = !estimate.clippingRisk;
        clippingWarning.textContent = estimate.clippingRisk ? t('clippingWarning') : '';
      } catch { if (fresh()) errors(loudnessStatus).show(t('loudnessFailed')); }
      finally { if (generation === loudnessGeneration) { analyzing = false; syncLoudness(); } }
    })(); }, true);
    const applyGain = iconButton(t('applyGain'), Check, () => {
      if (!loudness || !loudnessCurrent() || analyzing) return;
      const value = Math.min(1.25, loudness.recommendedGain);
      mutate(() => { stopTrackPreview(); track.gain = value; gain.sync(); invalidateLoudness(); });
    }, true);
    const loudnessControls = element('div', 'loudness-analysis');
    loudnessControls.append(analyze, applyGain, loudnessStatus, clippingWarning);
    cancelers.push(invalidateLoudness);
    refreshers.push(() => {
      if (!loudnessCurrent() && (analyzing || loudness)) invalidateLoudness();
      syncLoudness();
    });
    let detectionGeneration = 0;
    let detecting = false;
    let suggestion: BpmEstimate | null = null;
    let suggestedGrid: readonly [number | undefined, number] | null = null;
    const detection = element('div', 'bpm-detection');
    const detectedValues = element('p', 'preview-status');
    detectedValues.setAttribute('role', 'status');
    const showSuggestion = () => {
      if (!suggestion) return;
      errors(detectedValues).show(t('bpmSuggestion', { bpm: formatNumber(suggestion.bpm), seconds: formatNumber(suggestion.firstBeat) }), false);
      if (Number.isFinite(suggestion.confidence)) detectedValues.append(element('span', '', t('bpmConfidence', {
        percent: formatNumber(Math.max(0, Math.min(1, suggestion.confidence!)) * 100),
      })));
    };
    const suggestionCurrent = () => suggestion !== null && suggestedGrid !== null && trackEditable()
      && Object.is(track.bpm, suggestedGrid[0]) && Object.is(track.firstBeat, suggestedGrid[1]);
    const syncDetection = () => {
      detect.disabled = !trackEditable() || detecting;
      detect.setAttribute('aria-busy', String(detecting));
      apply.disabled = !suggestionCurrent() || detecting;
      apply.hidden = suggestion === null;
      alternatives.hidden = suggestion === null;
    };
    const invalidateDetection = () => {
      detectionGeneration += 1;
      detecting = false;
      suggestion = null;
      suggestedGrid = null;
      errors(detectedValues).dismiss();
      syncDetection();
    };
    cancelers.push(invalidateDetection);
    const detect = iconButton(t('detectBpm'), ScanLine, () => { void (async () => {
      if (!trackEditable() || detecting) return;
      invalidateDetection();
      const generation = detectionGeneration;
      const originalGrid = [track.bpm, track.firstBeat] as const;
      const fresh = () => generation === detectionGeneration && trackEditable()
        && Object.is(track.bpm, originalGrid[0]) && Object.is(track.firstBeat, originalGrid[1]);
      detecting = true;
      errors(detectedValues).show(t('detectingBpm'), false);
      syncDetection();
      try {
        const estimate = await context.detectBpm(track.id);
        if (!fresh()) return;
        if (!Number.isFinite(estimate.bpm) || estimate.bpm < 40 || estimate.bpm > 220
          || !Number.isFinite(estimate.firstBeat) || estimate.firstBeat < 0 || estimate.firstBeat >= track.duration) {
          throw new Error('invalid_estimate');
        }
        suggestion = { ...estimate };
        suggestedGrid = originalGrid;
        showSuggestion();
        alternatives.replaceChildren();
        for (const value of [...new Set([estimate.bpm, ...(estimate.alternatives ?? [])])].filter(value => Number.isFinite(value) && value >= 40 && value <= 220)) {
          const option = element('option', '', formatNumber(value)); option.value = String(value); alternatives.append(option);
        }
        alternatives.value = String(estimate.bpm);
      } catch {
        if (fresh()) errors(detectedValues).show(t('bpmDetectionFailed'));
      } finally {
        if (generation === detectionGeneration) { detecting = false; syncDetection(); }
      }
    })(); }, true);
    const bpmInput = numberInput(track.bpm ?? Number.NaN, 40, 220, value => {
      mutate(() => {
        if (bpmInput.value.trim() === '') delete track.bpm; else track.bpm = value;
        invalidateDetection(); updatePreviews(); refreshTiming();
      });
      refreshBeatmatchStatus();
    });
    bpmInput.required = false; bpmInput.value = track.bpm === undefined ? '' : String(track.bpm);
    const targetBpmInput = numberInput(track.targetBpm ?? Number.NaN, 40, 220, value => {
      mutate(() => {
        if (targetBpmInput.value.trim() === '') delete track.targetBpm;
        else {
          track.targetBpm = value;
          // Playback tempo fields exist only in schema 3; older routines upgrade on first use (never downgrade).
          routine.schemaVersion = 3;
        }
        refreshTiming();
      });
      refreshBeatmatchStatus();
    });
    targetBpmInput.required = false;
    targetBpmInput.value = track.targetBpm === undefined ? '' : String(track.targetBpm);
    const targetBpmNotice = element('p', 'muted');
    targetBpmNotice.setAttribute('role', 'status');
    const syncTargetBpmNotice = () => {
      const target = track.targetBpm;
      const source = track.bpm;
      targetBpmNotice.hidden = target === undefined || !Number.isFinite(source) || source === 0 || target === source;
      if (!targetBpmNotice.hidden) targetBpmNotice.textContent =
        Math.abs(target! - source!) / source! > 0.2 ? t('targetBpmTempoLimit') : t('targetBpmPlanningOnly');
    };
    targetBpmInput.addEventListener('input', syncTargetBpmNotice);
    bpmInput.addEventListener('input', syncTargetBpmNotice);
    syncTargetBpmNotice();
    refreshers.push(syncTargetBpmNotice);
    const firstBeatInput = numberInput(track.firstBeat, 0, track.duration, value => {
      mutate(() => {
        track.firstBeat = Math.round(value * 100) / 100; invalidateDetection(); updatePreviews(); refreshTiming();
      });
      syncGridConfirmation();
      refreshBeatmatchStatus();
    });
    for (const input of [bpmInput, firstBeatInput]) {
      input.addEventListener('change', commitTiming);
      input.addEventListener('blur', commitTiming);
    }
    const apply = iconButton(t('applyBpm'), Check, () => {
      if (!suggestionCurrent() || detecting) return;
      const estimate = suggestion!;
      mutate(() => {
        track.bpm = estimate.bpm;
        track.firstBeat = Math.round(estimate.firstBeat * 100) / 100;
        bpmInput.value = String(track.bpm);
        firstBeatInput.value = String(track.firstBeat);
        invalidateDetection();
        updatePreviews();
        orderRows(true);
      });
      syncGridConfirmation();
      syncTargetBpmNotice();
      refreshBeatmatchStatus();
    }, true);
    const alternatives = element('select');
    alternatives.setAttribute('aria-label', t('bpmAlternative'));
    alternatives.addEventListener('change', () => {
      const value = Number(alternatives.value);
      if (suggestionCurrent() && Number.isFinite(value) && value >= 40 && value <= 220
        && [suggestion!.bpm, ...(suggestion!.alternatives ?? [])].includes(value)) {
        suggestion!.bpm = value; showSuggestion();
      }
    });
    let taps: number[] = [];
    const setBpm = (value: number) => {
      if (!Number.isFinite(value) || value < 40 || value > 220) return;
      mutate(() => { track.bpm = Math.round(value * 10) / 10; bpmInput.value = String(track.bpm); invalidateDetection(); updatePreviews(); orderRows(true); });
      syncTargetBpmNotice();
      refreshBeatmatchStatus();
    };
    const tempoTools = element('div', 'action-row');
    tempoTools.append(iconButton(t('halfBpm'), Minus, () => { if (track.bpm !== undefined) setBpm(track.bpm / 2); }, true),
      iconButton(t('doubleBpm'), Plus, () => { if (track.bpm !== undefined) setBpm(track.bpm * 2); }, true),
      iconButton(t('tapTempo'), Hand, () => {
        if (!trackEditable()) return;
        const now = performance.now();
        if (now - (taps.at(-1) ?? 0) > 2000) taps = [];
        taps.push(now); taps = taps.slice(-9);
        if (taps.length >= 3) setBpm(60000 * (taps.length - 1) / (now - taps[0]!));
      }, true));
    detection.append(detect, alternatives, apply, detectedValues, tempoTools);
    refreshers.push(() => {
      if (!trackEditable() && (detecting || suggestion)) invalidateDetection();
      syncDetection();
    });
    grid.append(
      field(t('title'), textInput(track.title, 300, value => mutate(() => {
        track.title = value;
        summaryTitle.textContent = value;
        trackFields.setAttribute('aria-label', value);
        auditionControls.setAttribute('aria-label', t('trackPreview', { name: value }));
        facts.setAttribute('aria-label', t('trackFacts', { name: value }));
        const editLabel = t(editingDetails ? 'doneEditing' : 'editDetails', { name: value });
        editButton.title = editLabel;
        editButton.setAttribute('aria-label', editLabel);
      }))),
      field(t('artist'), textInput(track.artist ?? '', 300, value => mutate(() => {
        if (value.trim()) track.artist = value; else delete track.artist;
      }))),
      field(t('bodyArea'), textInput(track.bodyArea, 160, value => mutate(() => { track.bodyArea = value; }))),
    );
    grid.id = `track-details-${track.id}`;
    grid.hidden = true;
    const facts = element('dl', 'track-facts');
    facts.setAttribute('aria-label', t('trackFacts', { name: track.title }));
    const factValues = (['artist', 'bodyArea', 'bpm', 'targetBpm', 'firstBeatShort', 'levelShort'] as const).map(key => {
      const value = element('dd');
      const group = element('div');
      group.append(element('dt', '', t(key)), value);
      facts.append(group);
      return value;
    });
    let factSignature = '';
    const syncFacts = () => {
      const values = [track.artist?.trim() || '', track.bodyArea.trim(),
        track.bpm === undefined ? '' : formatNumber(track.bpm), track.targetBpm === undefined ? '' : formatNumber(track.targetBpm),
        t('secondsValue', { seconds: formatNumber(track.firstBeat) }),
        t('percent', { count: formatNumber((track.gain ?? 1) * 100) })];
      const signature = JSON.stringify(values);
      if (signature === factSignature) return;
      factSignature = signature;
      values.forEach((value, position) => {
        const node = factValues[position]!;
        node.textContent = value || t('notSet');
        node.classList.toggle('muted', !value);
      });
    };
    syncFacts();
    refreshers.push(syncFacts);
    let editingDetails = false;
    const editButton = iconButton(t('editDetails', { name: track.title }), Pencil, () => setEditing(!editingDetails));
    editButton.className = 'button labeled track-edit-toggle';
    editButton.setAttribute('aria-controls', grid.id);
    editButton.setAttribute('aria-expanded', 'false');
    const editText = element('span', '', t('editDetailsLabel'));
    editButton.append(editText);
    const setEditing = (open: boolean) => {
      editingDetails = open;
      grid.hidden = !open;
      facts.hidden = open;
      editButton.setAttribute('aria-expanded', String(open));
      setButtonIcon(editButton, open ? Check : Pencil);
      const label = t(open ? 'doneEditing' : 'editDetails', { name: track.title });
      editButton.title = label;
      editButton.setAttribute('aria-label', label);
      editText.textContent = t(open ? 'doneEditingLabel' : 'editDetailsLabel');
      if (open) grid.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true });
    };
    grid.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !editingDetails) return;
      event.preventDefault();
      event.stopPropagation();
      setEditing(false);
      editButton.focus({ preventScroll: true });
    });
    tools.prepend(editButton);
    refreshers.push(() => {
      if (editingDetails && (routine.locked || routine.published || !(context.canEdit?.() ?? true))) setEditing(false);
    });
    const gridConfirmed = element('input');
    gridConfirmed.type = 'checkbox';
    gridConfirmed.checked = track.beatGridConfirmed === true;
    const gridConfirmation = element('label', 'switch-label');
    gridConfirmation.append(gridConfirmed, element('span', '', t('confirmZeroFirstBeat')));
    syncGridConfirmation = () => { gridConfirmation.hidden = track.firstBeat !== 0 && !gridConfirmed.checked; };
    syncGridConfirmation();
    gridConfirmed.addEventListener('change', () => mutate(() => {
      if (gridConfirmed.checked) track.beatGridConfirmed = true;
      else delete track.beatGridConfirmed;
    }));
    gridConfirmed.addEventListener('change', () => refreshBeatmatchStatus());
    const stepTargetBpm = (delta: number) => {
      if (!trackEditable()) return;
      const base = Number.isFinite(targetBpmInput.valueAsNumber) ? targetBpmInput.valueAsNumber : track.bpm;
      if (base === undefined || !Number.isFinite(base)) return;
      const next = Math.min(220, Math.max(40, Math.round((base + delta) * 100) / 100));
      targetBpmInput.value = String(next);
      targetBpmInput.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const targetBpmDown = iconButton(t('decreaseTargetBpm'), Minus, () => stepTargetBpm(-1));
    const targetBpmUp = iconButton(t('increaseTargetBpm'), Plus, () => stepTargetBpm(1));
    targetBpmInput.id = `target-bpm-${track.id}`;
    const targetBpmLabel = element('label', 'field-label', t('targetBpmField'));
    targetBpmLabel.htmlFor = targetBpmInput.id;
    const targetBpmStepper = element('div', 'stepper');
    targetBpmStepper.append(targetBpmDown, targetBpmInput, targetBpmUp);
    const targetBpmField = element('div', 'field');
    targetBpmField.append(targetBpmLabel, targetBpmStepper);
    const tempoFields = element('div', 'field-grid');
    tempoFields.append(field(t('bpm'), bpmInput), targetBpmField, targetBpmNotice,
      field(t('firstBeat'), firstBeatInput), gridConfirmation);
    refreshers.push(syncGridConfirmation);
    const cueList = element('div', 'cue-editor');
    cueList.append(element('h3', '', t('cues')));
    const makeCueRow = (cue: Cue) => {
      const row = element('div', 'cue-row');
      row.dataset.cueId = cue.id;
      const timePreview = element('output', 'cue-preview');
      const timingFeedback = element('p', 'preview-status');
      const timingHelp = element('span', 'visually-hidden', t('invalidCueTime'));
      timingHelp.id = `cue-timing-${crypto.randomUUID()}`;
      timingFeedback.setAttribute('role', 'status');
      timingFeedback.hidden = true;
      const updatePreview = () => {
        const count = cue.anchor.kind === 'count';
        try {
          const seconds = cueSeconds(cue, track);
          const valid = !invalid.has(cue) && Number.isFinite(seconds) && seconds >= 0 && seconds < track.duration;
          errors(timePreview).refresh(count ? valid ? formatCueTime(seconds) : t('invalidPreview') : '', !valid);
        } catch { errors(timePreview).refresh(count ? t('invalidPreview') : ''); }
      };
      const value = element('input');
      value.setAttribute('aria-label', t('value'));
      value.setAttribute('aria-describedby', timingHelp.id);
      const configureValue = () => {
        value.type = cue.anchor.kind === 'count' ? 'number' : 'text';
        value.inputMode = cue.anchor.kind === 'count' ? 'numeric' : 'text';
        value.step = '1'; value.min = '1'; value.max = '100000';
        value.value = invalid.get(cue) ?? (cue.anchor.kind === 'count' ? String(cue.anchor.count) : formatCueTime(cue.anchor.seconds));
        value.setAttribute('aria-invalid', String(invalid.has(cue)));
      };
      configureValue();
      // Reformat a normalized value (e.g. "0:60" -> "1:00.0") once the field isn't being typed into.
      refreshers.push(() => { if (document.activeElement !== value && !invalid.has(cue)) configureValue(); });
      value.addEventListener('input', () => mutate(() => {
        const nextValue = cue.anchor.kind === 'count' ? /^\d+$/.test(value.value) ? Number(value.value) : null : parseCueTime(value.value);
        const valid = nextValue !== null && Number.isFinite(nextValue) && (cue.anchor.kind === 'count'
          ? Number.isInteger(nextValue) && nextValue >= 1 && nextValue <= 100000 : nextValue < track.duration);
        if (!valid) invalid.set(cue, value.value);
        else {
          invalid.delete(cue);
          if (cue.anchor.kind === 'count') cue.anchor.count = nextValue;
          else cue.anchor.seconds = nextValue;
        }
        value.setAttribute('aria-invalid', String(!valid));
        errors(timingFeedback).show(valid ? '' : t('invalidCueTime'));
        updatePreview(); syncMarkers();
      }));
      value.addEventListener('change', commitTiming);
      value.addEventListener('blur', commitTiming);
      const kind = selectInput(cue.anchor.kind, (['timestamp', 'count', 'interval'] as const).map(source => ({ value: source, label: t(source) })),
        source => mutate(() => {
          if (source === 'count' && (track.bpm === undefined || !Number.isFinite(track.bpm) || track.bpm < 40 || track.bpm > 220)) { kind.value = cue.anchor.kind; return; }
          const seconds = cueSeconds(cue, track);
          const converted = source === 'count'
            ? cueAtSeconds(track, { ...cue, anchor: { kind: 'count', count: 1 } }, seconds, track.duration)
            : { ...cue, anchor: { kind: source, seconds } };
          if (invalid.has(cue) || !Number.isFinite(seconds) || seconds < 0 || seconds >= track.duration || !converted) {
            kind.value = cue.anchor.kind;
            errors(timingFeedback).show(t('invalidCueTime'));
            value.focus({ preventScroll: true });
            return;
          }
          if (converted.anchor.kind === 'count') converted.anchor.count = Math.min(100000, converted.anchor.count);
          cue.anchor = converted.anchor;
          const snapped = cueSeconds(cue, track);
          errors(timingFeedback).show(snapped === seconds ? '' : t('cueCountSnapped', { time: formatCueTime(snapped) }), false);
          configureValue();
          updatePreview();
          syncMarkers();
          orderRows(true);
        }));
      refreshers.push(() => { const option = Array.from(kind.options ?? []).find(option => option.value === 'count'); if (option) option.disabled = track.bpm === undefined || !Number.isFinite(track.bpm); });
      const note = element('textarea');
      note.rows = 2;
      note.value = cue.note;
      note.maxLength = 500;
      note.addEventListener('input', () => mutate(() => { cue.note = note.value; syncMarkers(); }));
      const beepLabel = element('label', 'switch-label cue-beep');
      const beep = element('input');
      beep.type = 'checkbox';
      beep.checked = cue.beep === true;
      beep.addEventListener('change', () => mutate(() => { cue.beep = beep.checked; }));
      beepLabel.append(beep, element('span', '', t('cueBeep')));
      const flashLabel = element('label', 'switch-label cue-flash');
      const flash = element('input');
      flash.type = 'checkbox';
      flash.checked = cue.flash === true;
      flash.addEventListener('change', () => mutate(() => { cue.flash = flash.checked; }));
      flashLabel.append(flash, element('span', '', t('cueFlash')));
      const crucialLabel = element('label', 'switch-label cue-crucial');
      const crucial = element('input');
      crucial.type = 'checkbox';
      crucial.checked = cue.crucial === true;
      crucial.addEventListener('change', () => mutate(() => { cue.crucial = crucial.checked; }));
      crucialLabel.append(crucial, element('span', '', t('cueCrucial')));
      const cueToggles = element('div', 'cue-toggles');
      cueToggles.append(beepLabel, flashLabel, crucialLabel);
      const removeCue = iconButton(t('deleteCue'), Trash2, () => {
        if (!trackEditable() || !confirm(t('confirmDeleteCue', { track: track.title, cue: cue.note }))) return;
        if (!trackEditable() || !track.cues.includes(cue)) return;
        mutate(() => {
          track.cues = track.cues.filter(item => item.id !== cue.id);
          invalid.delete(cue); rows.delete(cue.id); row.remove(); syncMarkers();
          addCue.disabled = track.cues.length >= maximumCues;
          progressAdd.disabled = addCue.disabled;
          addCue.focus({ preventScroll: true });
        });
      });
      removeCue.classList.add('danger');
      refreshers.push(() => { removeCue.hidden = !(context.canEdit?.() ?? true); });
      const valueField = field(t('value'), value);
      valueField.append(timePreview, timingHelp);
      row.append(field(t('source'), kind), valueField, field(t('note'), note), removeCue, cueToggles, timingFeedback);
      updatePreview();
      rows.set(cue.id, { row, note, update: updatePreview });
      return row;
    };
    for (const cue of track.cues) cueRows.append(makeCueRow(cue));
    orderRows();
    const insertCue = () => {
      if (!trackEditable() || track.cues.length >= maximumCues) return;
      const state = preview.getState();
      const seconds = state.kind === 'track' && state.trackId === track.id ? state.elapsed : 0;
      if (!Number.isFinite(seconds) || seconds < 0 || seconds >= track.duration) return;
      const cue: Cue = { id: crypto.randomUUID(), anchor: { kind: 'timestamp', seconds }, note: t('newCue') };
      mutate(() => {
        track.cues.push(cue);
        cueRows.append(makeCueRow(cue));
        orderRows(true);
        addCue.disabled = track.cues.length >= maximumCues;
        progressAdd.disabled = addCue.disabled;
        syncMarkers();
      });
      rows.get(cue.id)!.note.focus({ preventScroll: true });
      rows.get(cue.id)!.note.select();
    };
    const addCue = iconButton(t('addCue'), Plus, insertCue, true);
    const progressAdd = iconButton(t('addCue'), Plus, insertCue);
    progressAdd.classList.add('preview-add-cue');
    auditionControls.append(progressAdd);
    syncMarkers();
    refreshers.push(() => {
      addCue.disabled = !trackEditable() || track.cues.length >= maximumCues;
      progressAdd.disabled = addCue.disabled;
      const author = context.canEdit?.() ?? true;
      tools.hidden = !author; addCue.hidden = !author; progressAdd.hidden = !author;
      detection.hidden = !author; loudnessControls.hidden = !author;
    });
    cueList.append(cueRows, addCue);
    const analysis = element('details', 'analysis-details');
    const tempoGroup = element('fieldset', 'analysis-group');
    tempoGroup.append(element('legend', '', t('tempo')), tempoFields, detection);
    const levelsGroup = element('fieldset', 'analysis-group');
    levelsGroup.append(element('legend', '', t('levels')), gain.element, loudnessControls);
    for (const group of [tempoGroup, levelsGroup]) { group.disabled = !editable(); contentFields.push(group); }
    analysis.append(element('summary', '', t('analysis')), tempoGroup, levelsGroup);
    trackFields.append(tools, facts, grid, analysis, afterControls, cueList);
    body.append(auditionControls, trackFields);
    details.append(body);
    trackCard.append(details);
    trackList.append(trackCard);
  });
  const transitions = element('section', 'editor-section');
  transitions.id = 'routine-transition-section';
  transitions.tabIndex = -1;
  transitions.append(element('h2', '', t('transitions')));
  const transitionFields = content(t('transitions'));
  const stopFiller = () => {
    if (preview.getState().kind === 'filler') { auditionGeneration += 1; preview.stop(); }
  };
  const fillerFields = element('div', 'field-grid');
  const duration = numberInput(routine.filler.seconds, 0, 600, value => { if (routine.filler.mode === 'timed') mutate(() => { stopFiller(); routine.filler.seconds = value; }); });
  const bpm = numberInput(routine.filler.bpm, 40, 220, value => {
    if (!['lofi', 'recording', 'silence'].includes(routine.filler.sound)) mutate(() => { stopFiller(); routine.filler.bpm = value; });
  });
  const originalTempo = element('output', 'muted', t('originalTempo'));
  const bpmField = field(t('fillerBpm'), bpm);
  bpmField.append(originalTempo);
  const sound = element('select');
  const refreshFillers = () => {
    sound.replaceChildren();
    const builtins = element('optgroup');
    builtins.label = t('builtInFillers');
    for (const value of ['lofi', 'soft', 'bright', 'drums', 'silence'] as const) {
      const option = element('option', '', fillerSoundLabel({ ...routine.filler, sound: value, recording: undefined }));
      option.value = value; builtins.append(option);
    }
    sound.append(builtins);
    const recordings = context.fillerRecordings?.() ?? [];
    const custom = element('optgroup');
    custom.label = t('customFillers');
    for (const recording of recordings) {
      const option = element('option', '', fillerSoundLabel({ ...routine.filler, sound: 'recording', recording }));
      option.value = `recording:${recording.id}`; custom.append(option);
    }
    if (recordings.length) sound.append(custom);
    const selected = routine.filler.recording;
    if (routine.filler.sound === 'recording' && selected && !recordings.some(recording => recording.id === selected.id)) {
      const retained = element('optgroup');
      retained.label = t('retainedFillers');
      const option = element('option', '', fillerSoundLabel(routine.filler));
      option.value = `recording:${selected.id}`; retained.append(option); sound.append(retained);
    }
    sound.value = routine.filler.sound === 'recording' ? `recording:${selected?.id ?? ''}` : routine.filler.sound;
  };
  sound.addEventListener('change', () => mutate(() => {
    const recording = context.fillerRecordings?.().find(item => `recording:${item.id}` === sound.value);
    if (recording) {
      stopFiller(); routine.filler.sound = 'recording'; routine.filler.recording = structuredClone(recording);
    } else if (['lofi', 'soft', 'bright', 'drums', 'silence'].includes(sound.value)) {
      stopFiller(); routine.filler.sound = sound.value as 'lofi' | 'soft' | 'bright' | 'drums' | 'silence';
      delete routine.filler.recording;
    }
    refreshFillers(); syncFiller();
  }));
  const syncFiller = () => {
    duration.readOnly = routine.filler.mode === 'hold';
    duration.disabled = routine.filler.mode === 'none';
    duration.value = routine.filler.mode === 'hold' ? '' : String(routine.filler.seconds);
    duration.required = routine.filler.mode === 'timed';
    sound.disabled = routine.filler.mode === 'none';
    bpm.disabled = sound.disabled || ['lofi', 'recording', 'silence'].includes(routine.filler.sound);
    try { const known = getFillerSoundBpm(routine.filler); bpm.value = known === undefined ? '' : String(known); } catch { bpm.value = String(routine.filler.bpm); }
    originalTempo.hidden = !['lofi', 'recording'].includes(routine.filler.sound);
  };
  refreshFillers();
  const skipDefault = () => routine.crossfadeMode === 'sweet' ? DEFAULT_SWEET_SKIP_FADE : routine.crossfade;
  const skipSeconds = numberInput(routine.skipFade ?? skipDefault(), 0, 12, value => mutate(() => { routine.skipFade = value; }));
  const syncSkipDefault = () => { if (routine.skipFade === undefined) skipSeconds.value = String(skipDefault()); };
  const fadeSeconds = numberInput(routine.crossfade, 0, 12, value => mutate(() => { routine.crossfade = value; syncSkipDefault(); }));
  const fadeField = field(t(routine.crossfadeMode === 'sweet' ? 'crossfadeLongest' : 'crossfade'), fadeSeconds);
  const fadeMode = selectInput(routine.crossfadeMode ?? 'fixed', [
    { value: 'fixed', label: t('crossfadeFixed') }, { value: 'sweet', label: t('crossfadeSweet') },
  ] as const, value => mutate(() => {
    if (value === 'sweet') {
      routine.crossfadeMode = 'sweet';
      // Sweet fades need room to adapt; a short manual fade would cap every transition.
      if (routine.crossfade < 4) { routine.crossfade = DEFAULT_SWEET_MAX_FADE; fadeSeconds.value = String(routine.crossfade); }
    } else delete routine.crossfadeMode;
    syncSkipDefault();
    const label = fadeField.querySelector('.field-label');
    if (label) label.textContent = t(value === 'sweet' ? 'crossfadeLongest' : 'crossfade');
  }));
  fillerFields.append(
    field(t('fillerMode'), selectInput(routine.filler.mode, (['none', 'timed', 'hold'] as const).map(value => ({ value, label: t(value) })),
      value => mutate(() => { stopFiller(); routine.filler.mode = value; syncFiller(); }))),
    field(t('fillerDuration'), duration), bpmField, field(t('fillerSound'), sound),
    field(t('crossfadeMode'), fadeMode), fadeField, field(t('skipFade'), skipSeconds),
    gainControl(t('fillerGain'), () => routine.filler.gain ?? 1, value => { stopFiller(); routine.filler.gain = value; }).element,
  );
  syncFiller();
  transitionFields.append(fillerFields);
  const fillerPreview = element('div', 'filler-preview');
  fillerPreview.setAttribute('role', 'group');
  fillerPreview.setAttribute('aria-label', t('previewFiller'));
  const fillerAvailable = () => available() && routine.filler.mode !== 'none'
    && (['lofi', 'recording'].includes(routine.filler.sound) || (Number.isFinite(routine.filler.bpm) && routine.filler.bpm >= 40 && routine.filler.bpm <= 220));
  const playFiller = iconButton(t('previewFiller'), Play, () => {
    if (fillerAvailable()) void audition(() => (context.previewFiller ?? preview.playFiller)(structuredClone(routine.filler)));
  }, true);
  const stopFillerButton = iconButton(t('stopFillerPreview'), Square, stopFiller);
  const fillerStatus = element('p', 'preview-status');
  fillerStatus.setAttribute('role', 'status');
  let previousFillerStatus = '';
  fillerPreview.append(playFiller, stopFillerButton, fillerStatus);
  refreshers.push(state => {
    const active = state.kind === 'filler';
    playFiller.disabled = !fillerAvailable() || state.loading || (active && state.playing);
    playFiller.setAttribute('aria-busy', String(active && state.loading));
    stopFillerButton.disabled = !active || !(state.loading || state.playing);
    const status = active ? state.error ? t('previewFailed') : state.loading ? t('previewLoading')
      : state.playing ? t('playing') : '' : '';
    if (previousFillerStatus !== status) { previousFillerStatus = status; errors(fillerStatus).show(status, !!state.error); }
  });
  const transitionDetails = element('details', 'transition-details');
  const transitionSummaryRow = element('summary');
  const transitionSummaryText = element('span', 'transition-summary-text');
  const reviewedBadge = element('span', 'reviewed-badge', t('reviewed'));
  setButtonIcon(reviewedBadge, Check);
  transitionSummaryRow.append(transitionSummaryText, reviewedBadge);
  const reviewActions = element('div', 'transition-review-actions');
  let reviewState = isTransitionsReviewed(routine);
  const markReviewed = iconButton(t('markReviewed'), Check, () => {
    if (!available()) return;
    setTransitionsReviewed(routine, true);
    syncReview();
    transitionDetails.open = false;
    transitionSummaryRow.focus();
    context.reviewChanged?.();
  }, true);
  reviewActions.append(markReviewed);
  const syncReview = () => {
    const reviewed = isTransitionsReviewed(routine);
    if (reviewState && !reviewed) transitionDetails.open = true;
    reviewState = reviewed;
    transitionSummaryText.textContent = transitionSummary(routine);
    reviewedBadge.hidden = !reviewed;
    reviewActions.hidden = reviewed || !(context.canEdit?.() ?? true);
  };
  refreshers.push(() => { markReviewed.disabled = !available(); syncReview(); });
  syncReview();
  const reviewedBeforeRender = isTransitionsReviewed(routine);
  transitionDetails.open = reviewedBeforeRender
    ? transitionsWereOpen ?? false : transitionsWereReviewed || (transitionsWereOpen ?? true);
  transitionDetails.append(transitionSummaryRow, transitionFields, fillerPreview, reviewActions);
  transitions.append(transitionDetails);
  const beeps = element('section', 'editor-section');
  beeps.id = 'routine-alert-section';
  beeps.tabIndex = -1;
  beeps.append(element('h2', '', t('alerts')));
  const beepDetails = element('details', 'settings-disclosure beep-details');
  beepDetails.open = beepsWereOpen ?? false;
  const beepSummary = element('summary');
  const syncBeeps = () => {
    beepSummary.textContent = [
      routine.beepEvery > 0 ? t('beepRepeatSummary', { time: formatTime(routine.beepEvery) }) : '',
      routine.beepRemaining > 0 ? t('beepCountdownSummary', { time: formatTime(routine.beepRemaining) }) : '',
      (routine.beepOnceRemaining ?? 0) > 0 ? t('beepWarningSummary', { time: formatTime(routine.beepOnceRemaining!) }) : '',
    ].filter(Boolean).join(' / ') || t('beepTimersOff');
  };
  refreshers.push(syncBeeps);
  syncBeeps();
  const beepFields = element('div', 'field-grid');
  beepFields.append(
    field(t('beepEvery'), numberInput(routine.beepEvery, 0, 7200, value => mutate(() => { routine.beepEvery = value; }))),
    field(t('beepRemaining'), numberInput(routine.beepRemaining, 0, 1200, value => mutate(() => { routine.beepRemaining = value; }))),
    field(t('beepOnceRemaining'), numberInput(routine.beepOnceRemaining ?? 0, 0, 1200,
      value => mutate(() => { routine.beepOnceRemaining = value; }))),
    makeRange(t('beepVolume'), 0, 100, Math.round((routine.beepVolume ?? DEFAULT_BEEP_VOLUME) * 100),
      value => mutate(() => { routine.beepVolume = value / 100; })),
  );
  const alertFields = content(t('alerts'));
  alertFields.append(beepFields);
  beepDetails.append(beepSummary, alertFields);
  beeps.append(beepDetails);
  if (context.beforeTracks) form.append(context.beforeTracks);
  form.append(tracks);
  if (context.afterTracks) form.append(context.afterTracks);
  form.append(transitions, beeps, auditionError);
  host.insertBefore(form, reorderReport);
  const sync = (state: PreviewState) => {
    if (disposed) return;
    for (const fields of contentFields) fields.disabled = !editable();
    for (const refresh of refreshers) refresh(state);
  };
  const unsubscribe = preview.subscribe(sync);
  const cancelJobs = () => {
    auditionGeneration += 1;
    auditionError.hidden = true;
    for (const cancel of cancelers) cancel();
  };
  return {
    syncAvailability: () => sync(preview.getState()),
    cancelJobs,
    refreshFillers,
    refreshTiming: () => { refreshTiming(); syncReview(); syncBeeps(); },
    dispose: () => { disposed = true; cancelJobs(); for (const display of errorDisplays.values()) display.dispose(); unsubscribe(); },
  };
}

export function sortedCues(track: Track, includeInvalid = false): { cue: Cue; seconds: number }[] {
  return track.cues.map(cue => {
    try {
      const seconds = cueSeconds(cue, track);
      return { cue, seconds: Number.isFinite(seconds) && seconds >= 0 && seconds < track.duration
        ? seconds : Number.NaN };
    }
    catch { return { cue, seconds: Number.NaN }; }
  }).filter(item => includeInvalid || Number.isFinite(item.seconds))
    .sort((first, second) => {
      if (!Number.isFinite(first.seconds)) return Number.isFinite(second.seconds) ? 1 : 0;
      if (!Number.isFinite(second.seconds)) return -1;
      return first.seconds - second.seconds;
    });
}