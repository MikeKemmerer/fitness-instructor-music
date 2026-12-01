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