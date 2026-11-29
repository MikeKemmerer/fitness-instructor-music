import { cueSeconds, trackFadeChoice, transitionAfter, type Filler, type Routine } from '../../shared/routine';
import { sweetTransition, type FadeProfile } from './fade-profile';

export function transitionOverlap(requested: number, outgoing: number, incoming: number): number {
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
}

export function usesSweetBoundary(routine: Routine, index: number): boolean {
  const { filler } = transitionAfter(routine, index);
  const style = trackFadeChoice(routine.tracks[index].after);
  return index < routine.tracks.length - 1 && (filler.mode === 'none' || filler.mode === 'timed' && !filler.seconds)
    && (style === 'inherit' ? routine.crossfadeMode : style) === 'sweet';
}

export type ProfileLookup = (id: string) => FadeProfile | undefined;

export function routinePlan(routine: Routine, profile: ProfileLookup, firstIndex = 0, start = 0) {
  const segments: RoutineSegment[] = [];
  let estimated = false;
  const append = (kind: RoutineSegment['kind'], trackIndex: number, duration: number, filler?: Filler) => {
    const previous = segments.at(-1);
    const outgoing = previous?.trackIndex ?? trackIndex;
    const { crossfade } = transitionAfter(routine, outgoing);
    if (kind === 'song' && previous?.kind === 'song' && usesSweetBoundary(routine, outgoing)) {
      const track = routine.tracks[outgoing];
      const first = profile(track.id);
      const second = profile(routine.tracks[trackIndex].id);
      if (first && second) {
        const cues = track.cues.flatMap(cue => { try { return [cueSeconds(cue, track)]; } catch { return []; } }).filter(Number.isFinite);
        const sweet = sweetTransition({ duration: track.duration, profile: first, ...(cues.length ? { lastCue: Math.max(...cues) } : {}) },
          { duration, profile: second }, crossfade);
        previous.duration = sweet.cut;
        previous.fadeOut = sweet.fade;
        segments.push({ kind, trackIndex, duration, crossfade: sweet.fade, start: previous.start + sweet.cut - sweet.fade - sweet.lead });
        return;
      }
      estimated = true;
    }
    const requested = kind === 'filler' || previous?.kind === 'filler' ? Math.max(0.01, crossfade) : crossfade;
    segments.push({ kind, trackIndex, duration, filler, crossfade, start: previous
      ? previous.start + previous.duration - transitionOverlap(requested, previous.duration, duration) : start });
  };
  for (let index = firstIndex; index < routine.tracks.length; index++) {
    append('song', index, routine.tracks[index].duration);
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
    return sum + track.duration + (filler.mode === 'timed' ? filler.seconds : 0);
  }, 0);
  const withFades = last ? last.start + last.duration : 0;
  const sequence = routine.sequence;
  const entry = sequence?.walkIn?.tracks ?? [];
  const exit = sequence?.walkOut?.tracks ?? [];
  let classRaw = raw + entry.reduce((sum, track) => sum + track.duration, 0);
  let classWithFades = withFades;
  let previous = last?.duration;
  for (const track of exit) {
    classRaw += track.duration;
    classWithFades += track.duration - (previous === undefined ? 0 : transitionOverlap(sequence!.crossfade, previous, track.duration));
    previous = track.duration;
  }
  const openClass = !!(sequence?.walkIn || sequence?.before || sequence?.after || openEnded);
  return { raw, withFades, estimated, classRaw, classWithFades: openClass ? Infinity : classWithFades };
}
