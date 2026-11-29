import type { Routine } from '../../shared/routine';
import { t } from './i18n';

const STORAGE_KEY = 'fitness-transitions-reviewed';
const MAXIMUM_ENTRIES = 50;

type Reviewed = Record<string, string>;

function fingerprint(routine: Routine): string {
  const source = JSON.stringify({ filler: routine.filler, crossfade: routine.crossfade,
    crossfadeMode: routine.crossfadeMode ?? 'fixed', skipFade: routine.skipFade,
    tracks: routine.tracks.map(track => ({ id: track.id, after: track.after ?? null })) });
  let hash = 0x811c9dc5;
  for (let index = 0; index < source.length; index++) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function read(): Reviewed {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { return {}; }
}

// Review state is device-local UI state: it never marks the routine dirty, and any change to the
// routine-level filler or fade settings changes the fingerprint, which clears the review.
export function isTransitionsReviewed(routine: Routine): boolean {
  return read()[routine.id] === fingerprint(routine);
}

export function setTransitionsReviewed(routine: Routine, reviewed: boolean): void {
  const entries = read();
  delete entries[routine.id];
  if (reviewed) entries[routine.id] = fingerprint(routine);
  const kept = Object.entries(entries).slice(-MAXIMUM_ENTRIES);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept))); } catch {}
}

export function transitionSummary(routine: Routine): string {
  return t('workflowTransitionSummary', {
    fade: t(routine.crossfadeMode === 'sweet' ? 'crossfadeSweet' : 'crossfadeFixed'),
    filler: t(routine.filler.mode),
  });
}
