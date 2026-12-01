import { cueSeconds, recommendedBeatmatchRampSeconds, trackFadeChoice, transitionAfter, type Filler, type Routine, type Track } from '../../shared/routine';
import { sweetTransition, type FadeProfile } from './fade-profile';

export function transitionOverlap(requested: number, outgoing: number, incoming: number): number {
  if (Number.isNaN(requested) || Number.isNaN(outgoing) || Number.isNaN(incoming) || outgoing <= 0 || incoming <= 0) return 0;
  return Math.max(0, Math.min(requested, outgoing / 2, incoming / 2));
}

export interface RoutineSegment {
  kind: 'song' | 'filler';
  trackIndex: number;
  start: number;
  duration: number;
  filler?: Filler;
  crossfade?: number;
  fadeOut?: number;
  /** Present on the incoming song segment when its preceding transition opts in. */
  beatmatch?: BeatmatchTransitionPlan;
}

export interface BeatmatchTransitionPlan {
  recommendedRampSeconds: number;
  rampSeconds: number;
  midpointBpm: number;
  /** Planned direct-song overlap, including enough room for the incoming ramp when possible. */
  overlapSeconds: number;
}

/** Duration estimate at the saved target tempo; without a usable source BPM it stays unchanged. */
export function plannedTrackDuration(track: Pick<Track, 'duration' | 'bpm' | 'targetBpm'>): number {
  const { bpm, targetBpm, duration } = track;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(bpm) || !bpm || !Number.isFinite(targetBpm) || !targetBpm) {
    return duration;
  }
  return duration * bpm / targetBpm;
}

/**
 * Produce the timing inputs the playback DSP must honor for an opted-in direct overlap.
 * The optional saved override wins; equal effective tempos have a recommended zero-second ramp.
 */
export function planBeatmatchTransition(
  outgoing: Pick<Track, 'bpm' | 'targetBpm'> & { after?: { beatmatch?: { rampSeconds?: number } } },
  incoming: Pick<Track, 'bpm' | 'targetBpm'>,
  requestedOverlap: number,
  outgoingDuration = 1,
  incomingDuration = 1,
): BeatmatchTransitionPlan | undefined {
  if (!outgoing.after?.beatmatch) return undefined;
  const recommendedRampSeconds = recommendedBeatmatchRampSeconds(outgoing, incoming);
  if (recommendedRampSeconds === undefined) return undefined;
  const override = outgoing.after.beatmatch.rampSeconds;
  if (override !== undefined && (!Number.isFinite(override) || override < 1 || override > 30)) return undefined;
  const outgoingBpm = outgoing.targetBpm ?? outgoing.bpm!;
  const incomingBpm = incoming.targetBpm ?? incoming.bpm!;
  const rampSeconds = override ?? recommendedRampSeconds;
  const overlapSeconds = transitionOverlap(Math.max(requestedOverlap, rampSeconds) + 60 / ((outgoingBpm + incomingBpm) / 2),
    outgoingDuration, incomingDuration);
  return {
    recommendedRampSeconds,
    rampSeconds,
    midpointBpm: (outgoingBpm + incomingBpm) / 2,
    overlapSeconds,
  };
}

export function usesSweetBoundary(routine: Routine, index: number): boolean {
  const { filler } = transitionAfter(routine, index);
  const style = trackFadeChoice(routine.tracks[index].after);
  return index < routine.tracks.length - 1 && (filler.mode === 'none' || filler.mode === 'timed' && !filler.seconds)
    && (style === 'inherit' ? routine.crossfadeMode : style) === 'sweet';
}

export type ProfileLookup = (id: string) => FadeProfile | undefined;

export interface RoutinePlan {
  segments: RoutineSegment[];
  estimated: boolean;
  openEnded: boolean;
}

export function routinePlan(routine: Routine, profile: ProfileLookup, firstIndex = 0, start = 0): RoutinePlan {
  const segments: RoutineSegment[] = [];
  let estimated = false;
  const append = (kind: RoutineSegment['kind'], trackIndex: number, duration: number, filler?: Filler) => {
    const previous = segments.at(-1);
    const outgoing = previous?.trackIndex ?? trackIndex;
    const { crossfade } = transitionAfter(routine, outgoing);
    const outgoingTrack = routine.tracks[outgoing];
    const incomingTrack = routine.tracks[trackIndex];
    const beatmatch = kind === 'song' && previous?.kind === 'song' && outgoingTrack && incomingTrack
      ? planBeatmatchTransition(outgoingTrack, incomingTrack, crossfade, previous.duration, duration)
      : undefined;
    if (kind === 'song' && previous?.kind === 'song' && usesSweetBoundary(routine, outgoing)) {
      const track = outgoingTrack!;
      const first = profile(track.id);
      const second = profile(incomingTrack!.id);
      if (first && second) {
        const outgoingRatio = track.targetBpm && track.bpm ? track.targetBpm / track.bpm : 1;
        const incomingRatio = incomingTrack!.targetBpm && incomingTrack!.bpm ? incomingTrack!.targetBpm / incomingTrack!.bpm : 1;
        const scaledProfile = (value: FadeProfile, ratio: number): FadeProfile => ratio === 1 ? value : {
          ...value, step: value.step / ratio,
        };
        const cues = track.cues.flatMap(cue => {
          try { return [cueSeconds(cue, track, outgoingRatio)]; } catch { return []; }
        }).filter(Number.isFinite);
        const sweet = sweetTransition({ duration: previous.duration, profile: scaledProfile(first, outgoingRatio),
          ...(cues.length ? { lastCue: Math.max(...cues) } : {}) },
        { duration, profile: scaledProfile(second, incomingRatio) }, crossfade);
        previous.duration = sweet.cut;
        previous.fadeOut = sweet.fade;
        const overlap = beatmatch ? transitionOverlap(
          Math.max(sweet.fade, beatmatch.rampSeconds) + 60 / beatmatch.midpointBpm, previous.duration, duration) : sweet.fade;
        const plan = beatmatch ? { ...beatmatch, overlapSeconds: overlap } : undefined;
        segments.push({ kind, trackIndex, duration, crossfade: sweet.fade,
          ...(plan ? { beatmatch: plan } : {}),
          start: previous.start + sweet.cut - overlap - (beatmatch ? 0 : sweet.lead) });
        return;
      }
      estimated = true;
    }
    const requested = kind === 'filler' || previous?.kind === 'filler' ? Math.max(0.01, crossfade) : crossfade;
    const overlap = beatmatch ? beatmatch.overlapSeconds : transitionOverlap(requested, previous?.duration ?? duration, duration);
    const plan = beatmatch ? { ...beatmatch, overlapSeconds: overlap } : undefined;
    segments.push({ kind, trackIndex, duration, filler, crossfade: beatmatch ? overlap : crossfade,
      ...(plan ? { beatmatch: plan } : {}), start: previous
        ? previous.start + previous.duration - overlap : start });
  };
  for (let index = firstIndex; index < routine.tracks.length; index++) {
    append('song', index, plannedTrackDuration(routine.tracks[index]));
    const { filler } = transitionAfter(routine, index);
    if (filler.mode === 'hold') { append('filler', index, Infinity, filler); break; }
    if (filler.mode === 'timed' && filler.seconds > 0) append('filler', index, filler.seconds, filler);
  }
  const openEnded = segments.some(segment => segment.kind === 'filler' && segment.duration === Infinity);
  return { segments, estimated, openEnded };
}

export function routineTiming(routine: Routine, profile: ProfileLookup) {
  const { segments, estimated, openEnded } = routinePlan(routine, profile);
  const last = segments.at(-1);
  const raw = openEnded ? Infinity : routine.tracks.reduce((sum, track, index) => {
    const { filler } = transitionAfter(routine, index);
    return sum + plannedTrackDuration(track) + (filler.mode === 'timed' ? filler.seconds : 0);
  }, 0);
  const withFades = last ? last.start + last.duration : 0;
  const sequence = routine.sequence;
  const entry = sequence?.walkIn?.tracks ?? [];
  const exit = sequence?.walkOut?.tracks ?? [];
  let classRaw = raw + entry.reduce((sum, track) => sum + plannedTrackDuration(track), 0);
  let classWithFades = withFades;
  let previous = last?.duration;
  for (const track of exit) {
    const duration = plannedTrackDuration(track);
    classRaw += duration;
    classWithFades += duration - (previous === undefined ? 0 : transitionOverlap(sequence!.crossfade, previous, duration));
    previous = duration;
  }
  const openClass = !!(sequence?.walkIn || sequence?.before || sequence?.after || openEnded);
  return { raw, withFades, estimated, classRaw, classWithFades: openClass ? Infinity : classWithFades };
}
