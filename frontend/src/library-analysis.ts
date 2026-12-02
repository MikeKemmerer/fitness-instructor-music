import { LIBRARY_ANALYSIS_KEYS, validateLibraryAnalysis, type LibraryMetadata } from '../../shared/cloud-contract';
import type { BpmEstimate, LoudnessEstimate } from '../../shared/preview-contract';
import type { Track } from '../../shared/routine';

/** The analysis snapshot saved with a library song (every field optional; REPLACE semantics on the server). */
export type LibraryAnalysis = Pick<LibraryMetadata, typeof LIBRARY_ANALYSIS_KEYS[number]>;

const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;

/** Copies only the analysis keys that are present, so editing title/artist can resend everything it must keep. */
export function pickAnalysis(metadata: Partial<LibraryAnalysis>): LibraryAnalysis {
  const picked: Record<string, unknown> = {};
  for (const key of LIBRARY_ANALYSIS_KEYS) if (metadata[key] !== undefined) picked[key] = metadata[key];
  return picked as LibraryAnalysis;
}

/** Turns detector output into a snapshot that passes validateLibraryAnalysis; invalid fields are dropped, never sent. */
export function analysisFromEstimates(bpm: BpmEstimate | undefined, loudness: LoudnessEstimate | undefined,
  duration: number | undefined, now = new Date()): LibraryAnalysis {
  const candidate: Record<string, unknown> = {};
  if (bpm) {
    candidate.bpm = round(bpm.bpm, 2);
    candidate.firstBeat = round(bpm.firstBeat, 2);
  }
  if (loudness) {
    candidate.gain = round(Math.min(1.25, loudness.recommendedGain), 2);
    candidate.loudnessLufs = round(loudness.integratedLufs, 1);
    candidate.peakDbfs = round(loudness.peakDbfs, 1);
  }
  if (bpm || loudness) candidate.analyzedAt = now.toISOString();
  const kept: Record<string, unknown> = {};
  for (const key of LIBRARY_ANALYSIS_KEYS) {
    if (candidate[key] === undefined) continue;
    if (!validateLibraryAnalysis({ [key]: candidate[key] }, duration).length) kept[key] = candidate[key];
  }
  return kept as LibraryAnalysis;
}

/** Copies the saved analysis onto a NEW track as a snapshot; later re-scans never touch existing tracks. */
export function applyAnalysis(track: Track, analysis: Partial<LibraryAnalysis> | undefined): Track {
  if (!analysis) return track;
  if (analysis.bpm !== undefined) track.bpm = analysis.bpm;
  if (analysis.firstBeat !== undefined && (!track.duration || analysis.firstBeat < track.duration)) track.firstBeat = analysis.firstBeat;
  if (analysis.gain !== undefined) track.gain = analysis.gain;
  return track;
}
