import { cueSeconds, newRoutine, validateRoutine, type Cue, type Routine, type Track } from './routine';
import type { CloudRoutine } from './cloud-contract';

export interface SongCueSet {
  sha256: string;
  routineId: string;
  routineName: string;
  revision: number;
  trackId: string;
  duration: number;
  bodyArea: string;
  cues: Cue[];
}

export interface SongCuePage { sets: SongCueSet[]; cursor?: string }

export function songCueSet(routine: Routine, track: Track, sha256: string): SongCueSet {
  return {
    sha256, routineId: routine.id, routineName: routine.name, revision: routine.revision,
    trackId: track.id, duration: track.duration, bodyArea: track.bodyArea,
    cues: track.cues.map(cue => ({ ...structuredClone(cue),
      // Count anchors refer to the source routine's beat grid, not a later re-scan.
      anchor: cue.anchor.kind === 'count' ? { kind: 'timestamp', seconds: cueSeconds(cue, track) } : { ...cue.anchor },
    })),
  };
}

export function envelopeCueSets(envelope: CloudRoutine, hashes: ReadonlySet<string>): SongCueSet[] {
  return envelope.routine.tracks.flatMap(track => {
    const hash = envelope.media[track.id]?.sha256;
    return hash && hashes.has(hash) && track.cues.length ? [songCueSet(envelope.routine, track, hash)] : [];
  });
}

export function validSongCueSet(value: unknown): value is SongCueSet {
  if (!value || typeof value !== 'object') return false;
  const set = value as SongCueSet;
  if (!/^[a-f0-9]{64}$/.test(set.sha256) || typeof set.routineId !== 'string' || !set.routineId
    || set.routineId.length > 160 || typeof set.routineName !== 'string' || !set.routineName.trim() || set.routineName.length > 160
    || !Number.isSafeInteger(set.revision) || set.revision < 1 || typeof set.trackId !== 'string' || !set.trackId || set.trackId.length > 160
    || !Array.isArray(set.cues) || !set.cues.length || set.cues.some(cue => cue?.anchor?.kind === 'count')) return false;
  const routine = newRoutine();
  routine.tracks = [{ id: set.trackId, title: 'Saved cues', duration: set.duration, bodyArea: set.bodyArea, firstBeat: 0, cues: set.cues }];
  return !validateRoutine(routine).length;
}

export function applySongCueSet(track: Track, set: SongCueSet): void {
  if (!validSongCueSet(set) || Math.abs(track.duration - set.duration) > 0.1
    || set.cues.some(cue => cueSeconds(cue, track) >= track.duration)) throw new Error('invalid_song_cues');
  track.cues = set.cues.map(cue => ({ ...structuredClone(cue), id: crypto.randomUUID() }));
  track.bodyArea = set.bodyArea;
}
