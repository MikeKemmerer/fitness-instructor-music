export type Role = 'owner' | 'editor' | 'player';

// Routines saved before beepVolume existed play at this gain.
export const DEFAULT_BEEP_VOLUME = 0.8;
export const DEFAULT_SWEET_SKIP_FADE = 2;
export const DEFAULT_SWEET_MAX_FADE = 8;
export type FadeStyle = 'fixed' | 'sweet';

export type CueAnchor =
  | { kind: 'timestamp'; seconds: number }
  | { kind: 'count'; count: number }
  | { kind: 'interval'; seconds: number };

export interface Cue {
  id: string;
  anchor: CueAnchor;
  note: string;
  beep?: boolean;
  flash?: boolean;
  crucial?: boolean;
}

export interface Track {
  id: string;
  title: string;
  artist?: string;
  duration: number;
  bpm?: number;
  /** Playback tempo target; source `bpm` remains the measured/source tempo. */
  targetBpm?: number;
  /** Explicitly confirms an ambiguous first beat at source time zero. */
  beatGridConfirmed?: boolean;
  firstBeat: number;
  cues: Cue[];
  bodyArea: string;
  gain?: number;
  after?: TrackTransition;
}

export interface AudioAsset {
  id: string;
  sha256: string;
  bytes: number;
  contentType: string;
}

export interface FillerRecording {
  id: string;
  name: string;
  duration: number;
  asset: AudioAsset;
}

export interface Filler {
  mode: 'none' | 'timed' | 'hold';
  seconds: number;
  bpm: number;
  sound: 'soft' | 'bright' | 'drums' | 'lofi' | 'recording' | 'silence';
  gain?: number;
  recording?: FillerRecording;
}

export function recommendedBeatmatchRampSeconds(
  outgoing: Pick<Track, 'bpm' | 'targetBpm'>,
  incoming: Pick<Track, 'bpm' | 'targetBpm'>,
): number | undefined {
  const outgoingBpm = outgoing.targetBpm ?? outgoing.bpm;
  const incomingBpm = incoming.targetBpm ?? incoming.bpm;
  const validBpm = (bpm: number | undefined): bpm is number =>
    bpm !== undefined && Number.isFinite(bpm) && bpm >= 40 && bpm <= 220;
  if (!validBpm(outgoingBpm) || !validBpm(incomingBpm)) return undefined;
  const lower = Math.min(outgoingBpm, incomingBpm);
  const spread = Math.max(outgoingBpm, incomingBpm) - lower;
  if (spread === 0) return 0;
  const unrounded = 4 + (spread / lower) * 40;
  return Math.min(12, Math.max(4, Math.round(unrounded * 2) / 2));
}

export interface RoutinePlaylist {
  name: string;
  tracks: Track[];
  source?: { id: string; revision: number; published: boolean; location?: 'local' | 'household'; contentHash?: string };
}

export interface RoutineSequence {
  walkIn?: RoutinePlaylist;
  before?: Filler;
  after?: Filler;
  walkOut?: RoutinePlaylist;
  crossfade: number;
  /** Linear volume multiplier for the walk-in phase, finite 0..1.25; absent = 1. */
  walkInGain?: number;
  /** Linear volume multiplier for the walk-out phase, finite 0..1.25; absent = 1. */
  walkOutGain?: number;
}

export interface Routine {
  schemaVersion: 1 | 2 | 3;
  id: string;
  name: string;
  revision: number;
  locked: boolean;
  published: boolean;
  tracks: Track[];
  filler: Filler;
  crossfade: number;
  /** 'sweet' picks each song-to-song fade from the songs' own loudness, up to `crossfade` seconds. */
  crossfadeMode?: FadeStyle;
  /** Fade used when the instructor skips to the next song; defaults to the crossfade (fixed) or 2 s (sweet). */
  skipFade?: number;
  beepEvery: number;
  beepRemaining: number;
  beepOnceRemaining?: number;
  beepVolume?: number;
  sequence?: RoutineSequence;
  savedAt?: number;
}

export function allRoutineTracks(routine: Routine): Track[] {
  return [...(routine.sequence?.walkIn?.tracks ?? []), ...routine.tracks, ...(routine.sequence?.walkOut?.tracks ?? [])];
}

export function allRoutineFillers(routine: Routine): Filler[] {
  return [routine.filler, ...routine.tracks.flatMap(track => track.after?.mode === 'custom' ? [track.after.filler] : []),
    ...[routine.sequence?.before, routine.sequence?.after].filter((filler): filler is Filler => filler !== undefined)];
}

export type TrackTransition = ({ mode: 'none' | 'inherit' } | { mode: 'custom'; filler: Filler; crossfade?: number })
  & { crossfadeMode?: FadeStyle | 'inherit'; beatmatch?: { rampSeconds?: number } };

export function trackFadeChoice(after?: TrackTransition): FadeStyle | 'inherit' {
  // An authored seconds override pre-dating styles always meant a fixed fade.
  return after?.crossfadeMode ?? (after?.mode === 'custom' && after.crossfade !== undefined ? 'fixed' : 'inherit');
}

export function transitionAfter(routine: Routine, index: number): { filler: Filler; crossfade: number } {
  const after = routine.tracks[index]?.after;
  if (index >= routine.tracks.length - 1 || after?.mode === 'none') {
    return { filler: { ...routine.filler, mode: 'none' }, crossfade: routine.crossfade };
  }
  return after?.mode === 'custom'
    ? { filler: after.filler, crossfade: after.crossfade ?? routine.crossfade }
    : { filler: routine.filler, crossfade: routine.crossfade };
}

export function cueSeconds(cue: Cue, track: Track, tempoRatio = 1): number {
  if (!Number.isFinite(tempoRatio) || tempoRatio <= 0) throw new Error('Invalid tempo ratio');
  if (cue.anchor.kind === 'interval') return cue.anchor.seconds;
  if (cue.anchor.kind === 'timestamp') return cue.anchor.seconds / tempoRatio;
  if (track.bpm === undefined || !(track.bpm > 0) || cue.anchor.count < 1) throw new Error('Invalid beat grid');
  return (track.firstBeat + (cue.anchor.count - 1) * 60 / track.bpm) / tempoRatio;
}

export function validateRoutine(routine: Routine): string[] {
  const errors: string[] = [];
  const nonnegative = (value: number) => Number.isFinite(value) && value >= 0;
  if (!routine || typeof routine !== 'object' || Array.isArray(routine)) return ['Invalid routine'];
  if (routine.schemaVersion !== 1 && routine.schemaVersion !== 2 && routine.schemaVersion !== 3) errors.push('Unsupported schema');
  if (routine.savedAt !== undefined && (!Number.isSafeInteger(routine.savedAt) || routine.savedAt < 0)) errors.push('Invalid saved time');
  if (routine.sequence !== undefined && routine.schemaVersion === 1) errors.push('Unsupported sequence schema');
  if (typeof routine.id !== 'string' || !routine.id || typeof routine.name !== 'string' || !routine.name.trim() || routine.name.length > 160) errors.push('Invalid routine name or ID');
  if (!Number.isInteger(routine.revision) || routine.revision < 1) errors.push('Invalid revision');
  if (typeof routine.locked !== 'boolean' || typeof routine.published !== 'boolean') errors.push('Invalid routine state');
  if (!nonnegative(routine.crossfade) || routine.crossfade > 12) errors.push('Crossfade must be 0-12 seconds');
  if (routine.crossfadeMode !== undefined && routine.crossfadeMode !== 'fixed' && routine.crossfadeMode !== 'sweet') errors.push('Invalid crossfade mode');
  if (routine.skipFade !== undefined && (!nonnegative(routine.skipFade) || routine.skipFade > 12)) errors.push('Invalid skip fade');
  if (!nonnegative(routine.beepEvery) || !nonnegative(routine.beepRemaining)) errors.push('Invalid beep timing');
  if (routine.beepOnceRemaining !== undefined && (!nonnegative(routine.beepOnceRemaining) || routine.beepOnceRemaining > 1200)) errors.push('Invalid beep timing');
  if (routine.beepVolume !== undefined && (!nonnegative(routine.beepVolume) || routine.beepVolume > 1)) errors.push('Invalid beep volume');
  if (!routine.filler || typeof routine.filler !== 'object' || Array.isArray(routine.filler)) return [...errors, 'Invalid filler'];
  if (!['none', 'timed', 'hold'].includes(routine.filler.mode) || !['soft', 'bright', 'drums', 'lofi', 'recording', 'silence'].includes(routine.filler.sound)) errors.push('Invalid filler');
  if (routine.filler.sound === 'recording') {
    if (!validFillerRecording(routine.filler.recording)) errors.push('Invalid filler recording');
  } else if (routine.filler.recording !== undefined) errors.push('Invalid filler recording');
  if (!nonnegative(routine.filler.seconds) || routine.filler.seconds > 600 || !Number.isFinite(routine.filler.bpm) || routine.filler.bpm < 40 || routine.filler.bpm > 220) errors.push('Invalid filler timing');
  if (routine.filler.gain !== undefined && (!nonnegative(routine.filler.gain) || routine.filler.gain > 1.5)) errors.push('Invalid filler gain');
  if (!Array.isArray(routine.tracks)) return [...errors, 'Invalid tracks'];
  if (routine.tracks.length > 100) errors.push('Too many tracks');
  const ids = new Set<string>();
  for (const track of routine.tracks) {
    if (!track || typeof track !== 'object' || Array.isArray(track)) { errors.push('Invalid track'); continue; }
    if (typeof track.id !== 'string' || !track.id || ids.has(track.id)) errors.push('Track entry IDs must be unique');
    ids.add(track.id);
    if (typeof track.title !== 'string' || !track.title.trim() || track.title.length > 300 || typeof track.bodyArea !== 'string' || track.bodyArea.length > 160
      || (track.artist !== undefined && (typeof track.artist !== 'string' || track.artist.length > 300))) errors.push('Invalid track text');
    if (track.gain !== undefined && (!nonnegative(track.gain) || track.gain > 1.5)) errors.push('Invalid track gain');
    if ((routine.schemaVersion === 1 || routine.schemaVersion === 2)
      && (track.targetBpm !== undefined || track.beatGridConfirmed !== undefined || track.after?.beatmatch !== undefined)) {
      errors.push('Beatmatching fields require routine schema 3');
    }
    if (track.targetBpm !== undefined && (!Number.isFinite(track.targetBpm) || track.targetBpm < 40 || track.targetBpm > 220)) errors.push('Invalid target BPM');
    if (track.beatGridConfirmed !== undefined && typeof track.beatGridConfirmed !== 'boolean') errors.push('Invalid beat grid confirmation');
    if (track.after !== undefined) {
      const after = track.after;
      if (!after || typeof after !== 'object' || !['none', 'inherit', 'custom'].includes(after.mode)
        || after.mode === 'inherit' && (after.crossfadeMode === undefined || after.crossfadeMode === 'inherit')
        || after.crossfadeMode !== undefined && !['inherit', 'fixed', 'sweet'].includes(after.crossfadeMode)) errors.push('Invalid transition');
      else if (after.mode === 'custom') {
        if (!after.filler || typeof after.filler !== 'object') errors.push('Invalid transition');
        else if (validateRoutine({ ...routine, sequence: undefined, tracks: [], filler: after.filler, crossfade: after.crossfade ?? routine.crossfade }).length) errors.push('Invalid transition');
      }
      if (after && typeof after === 'object' && !Array.isArray(after) && after.beatmatch !== undefined) {
        const beatmatch = after.beatmatch;
        if (!beatmatch || typeof beatmatch !== 'object' || Array.isArray(beatmatch)
          || Object.keys(beatmatch).some(key => key !== 'rampSeconds')
          || beatmatch.rampSeconds !== undefined && (!Number.isFinite(beatmatch.rampSeconds) || beatmatch.rampSeconds < 1 || beatmatch.rampSeconds > 30)) {
          errors.push('Invalid beatmatch settings');
        }
      }
    }
    if (!Number.isFinite(track.duration) || track.duration <= 0 || track.duration > 1200) errors.push('Track duration must be 0-1200 seconds');
    if ((track.bpm !== undefined && (!Number.isFinite(track.bpm) || track.bpm < 40 || track.bpm > 220))
      || !nonnegative(track.firstBeat) || track.firstBeat >= track.duration) errors.push('Invalid track beat grid');
    const cueIds = new Set<string>();
    if (!Array.isArray(track.cues)) { errors.push('Invalid cues'); continue; }
    for (const cue of track.cues) {
      if (!cue || typeof cue !== 'object' || Array.isArray(cue)) { errors.push('Invalid cue'); continue; }
      if (typeof cue.id !== 'string' || !cue.id || cueIds.has(cue.id)) errors.push('Cue IDs must be unique');
      cueIds.add(cue.id);
      if (typeof cue.note !== 'string' || !cue.note.trim() || cue.note.length > 500) errors.push('Invalid cue note');
      if (cue.beep !== undefined && typeof cue.beep !== 'boolean') errors.push('Invalid cue beep');
      if (cue.flash !== undefined && typeof cue.flash !== 'boolean') errors.push('Invalid cue flash');
      if (cue.crucial !== undefined && typeof cue.crucial !== 'boolean') errors.push('Invalid cue crucial flag');
      if (!cue.anchor || typeof cue.anchor !== 'object' || !['timestamp', 'count', 'interval'].includes(cue.anchor.kind)) {
        errors.push('Invalid cue kind');
        continue;
      }
      try {
        const position = cueSeconds(cue, track);
        if (!nonnegative(position) || position >= track.duration) errors.push('Cue outside track');
      } catch { errors.push('Invalid cue position'); }
    }
  }
  if (routine.sequence !== undefined) {
    const sequence = routine.sequence;
    if (!sequence || typeof sequence !== 'object' || Array.isArray(sequence)
      || Object.keys(sequence).some(key => !['walkIn', 'before', 'after',       'walkOut', 'crossfade', 'walkInGain', 'walkOutGain'].includes(key))) errors.push('Invalid routine sequence');
    else {
            for (const phaseGain of [sequence.walkInGain, sequence.walkOutGain]) {
              if (phaseGain !== undefined && (typeof phaseGain !== 'number' || !nonnegative(phaseGain) || phaseGain > 1.25)) errors.push('Invalid phase gain');
            }
      if (!nonnegative(sequence.crossfade) || sequence.crossfade > 12) errors.push('Invalid class fade');
      for (const filler of [sequence.before, sequence.after]) {
        if (filler !== undefined && (!filler || filler.mode !== 'hold'
          || validateRoutine({ ...routine, sequence: undefined, tracks: [], filler }).length)) errors.push('Invalid announcement filler');
      }
      let total = routine.tracks.length;
      for (const playlist of [sequence.walkIn, sequence.walkOut]) {
        if (playlist === undefined) continue;
        if (!playlist || typeof playlist !== 'object' || Array.isArray(playlist)
          || Object.keys(playlist).some(key => !['name', 'tracks', 'source'].includes(key))
          || typeof playlist.name !== 'string' || !playlist.name.trim() || playlist.name.length > 160
          || !Array.isArray(playlist.tracks) || !playlist.tracks.length) { errors.push('Invalid phase playlist'); continue; }
        const source = playlist.source;
        if (source !== undefined && (!source || typeof source !== 'object'
          || Object.keys(source).some(key => !['id', 'revision', 'published', 'location', 'contentHash'].includes(key))
          || typeof source.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(source.id)
          || source.location !== undefined && !['local', 'household'].includes(source.location)
          || source.contentHash !== undefined && (typeof source.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(source.contentHash))
          || !Number.isSafeInteger(source.revision) || source.revision < 1 || typeof source.published !== 'boolean')) errors.push('Invalid playlist source');
        if (validateRoutine({ ...routine, sequence: undefined, tracks: playlist.tracks }).length
          || playlist.tracks.some(track => !track || track.cues?.length !== 0 || track.after !== undefined)) errors.push('Invalid phase playlist');
        total += playlist.tracks.length;
        for (const track of playlist.tracks) {
          if (!track) continue;
          if (ids.has(track.id)) errors.push('Track entry IDs must be unique');
          ids.add(track.id);
        }
      }
      if (total > 100) errors.push('Too many tracks');
    }
  }
  return errors;
}

export function validFillerRecording(value: unknown): value is FillerRecording {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const recording = value as FillerRecording;
  const safeId = (id: unknown) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(id);
  const asset = recording.asset;
  return safeId(recording.id) && typeof recording.name === 'string' && !!recording.name.trim() && recording.name.length <= 160
    && Number.isFinite(recording.duration) && recording.duration > 0 && recording.duration <= 360
    && !!asset && typeof asset === 'object' && !Array.isArray(asset) && safeId(asset.id)
    && typeof asset.sha256 === 'string' && /^[a-f0-9]{64}$/.test(asset.sha256)
    && Number.isSafeInteger(asset.bytes) && asset.bytes >= 44 && asset.bytes <= 128 * 1024 * 1024
    && ['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/flac', 'audio/aac', 'audio/webm'].includes(asset.contentType);
}

export function reorderTrack(routine: Routine, trackId: string, destination: number): boolean {
  if (routine.locked || routine.published || !Number.isInteger(destination)
    || destination < 0 || destination >= routine.tracks.length) return false;
  const source = routine.tracks.findIndex(track => track.id === trackId);
  if (source < 0 || source === destination) return false;
  const [track] = routine.tracks.splice(source, 1);
  routine.tracks.splice(destination, 0, track!);
  return true;
}

export function newRoutine(): Routine {
  return {
    schemaVersion: 3, id: crypto.randomUUID(), name: 'My barre class', revision: 1,
    locked: false, published: false, tracks: [],
    filler: { mode: 'none', seconds: 15, bpm: 100, sound: 'soft' },
    crossfade: DEFAULT_SWEET_MAX_FADE, crossfadeMode: 'sweet', beepEvery: 0, beepRemaining: 0, beepOnceRemaining: 0, beepVolume: DEFAULT_BEEP_VOLUME,
  };
}