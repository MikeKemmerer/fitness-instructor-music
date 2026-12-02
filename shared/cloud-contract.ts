import type { AudioAsset, Role, Routine } from './routine';

export const CLOUD_SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
export const CLOUD_SESSION_RENEWAL_WINDOW_MS = CLOUD_SESSION_DURATION_MS / 2;

export interface CloudUser {
  id: string;
  username: string;
  role: Role;
  authVersion: number;
}

export interface CloudSession {
  user: CloudUser;
  expiresAt: number;
  csrfToken: string;
}

export type CloudAsset = AudioAsset;

export interface CloudRoutine {
  routine: Routine;
  media: Record<string, CloudAsset>;
}

export interface CloudRoutineSummary {
  id: string;
  name: string;
  revision: number;
  locked: boolean;
  published: boolean;
  savedAt?: number;
}

export interface CloudAudioItem {
  asset: CloudAsset;
  title: string;
  duration?: number;
  bpm?: number;
}

export interface CloudAudioPage {
  items: CloudAudioItem[];
  cursor?: string;
}

export interface LibraryMetadata {
  revision: number;
  title: string;
  artist: string;
  bpm?: number;
  filename?: string;
  duration?: number;
  /** Analysis snapshot saved with the song (all optional; see validateLibraryAnalysis). */
  firstBeat?: number;
  gain?: number;
  loudnessLufs?: number;
  peakDbfs?: number;
  analyzedAt?: string;
}

/** Optional analysis fields a client may write with library metadata. Absent = valid. */
export const LIBRARY_ANALYSIS_KEYS = ['bpm', 'firstBeat', 'gain', 'loudnessLufs', 'peakDbfs', 'analyzedAt'] as const;

/**
 * Validates the optional analysis fields. bpm 40..220 and firstBeat >= 0 (and < duration when known) mirror Track;
 * gain is linear 0..1.5 like Track.gain; loudnessLufs -70..0; peakDbfs -150..20; analyzedAt a round-trippable ISO string.
 */
export function validateLibraryAnalysis(value: Partial<Record<typeof LIBRARY_ANALYSIS_KEYS[number], unknown>>, duration?: number): string[] {
  const errors: string[] = [];
  const num = (v: unknown, min: number, max: number): boolean => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
  if (value.bpm !== undefined && !num(value.bpm, 40, 220)) errors.push('Invalid BPM');
  if (value.firstBeat !== undefined && (!num(value.firstBeat, 0, 1200) || (duration !== undefined && (value.firstBeat as number) >= duration))) errors.push('Invalid first beat');
  if (value.gain !== undefined && !num(value.gain, 0, 1.5)) errors.push('Invalid gain');
  if (value.loudnessLufs !== undefined && !num(value.loudnessLufs, -70, 0)) errors.push('Invalid loudness');
  if (value.peakDbfs !== undefined && !num(value.peakDbfs, -150, 20)) errors.push('Invalid peak');
  if (value.analyzedAt !== undefined && (typeof value.analyzedAt !== 'string' || value.analyzedAt.length > 40
    || Number.isNaN(Date.parse(value.analyzedAt)) || new Date(value.analyzedAt).toISOString() !== value.analyzedAt)) errors.push('Invalid analysis time');
  return errors;
}

export interface ManagedAudioItem {
  id: string;
  kind: 'song' | 'filler';
  asset: CloudAsset;
  metadata: LibraryMetadata;
  recording?: import('./routine').FillerRecording;
}

export interface ManagedAudioPage {
  items: ManagedAudioItem[];
  cursor?: string;
}

export interface LibraryUsagePage {
  references: Array<{ kind: 'routine' | 'playlist' | 'class' | 'filler'; id: string; name: string; revision?: number }>;
  complete: boolean;
  cursor?: string;
}

export type LibraryDeleteResult = { deleted: true; bytesRetained: true }
  | { pending: true };

export interface FillerAnalysis {
  bpm: number;
  confidence?: number;
  analyzer: string;
  sha256: string;
}

export type CloudAccess = 'online' | 'offline' | 'signin-required' | 'forbidden';

export function cloudAccessAfterFailure(status?: number): CloudAccess {
  if (status === 401) return 'signin-required';
  if (status === 403) return 'forbidden';
  return 'offline';
}