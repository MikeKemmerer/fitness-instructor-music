import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSongImporter } from '../frontend/src/song-import';
import { cloudHash, type createCloudLibrary } from '../frontend/src/cloud-library';
import * as cloud from '../frontend/src/cloud-client';
import { applySongCueSet, envelopeCueSets, songCueSet } from '../shared/song-cues';
import { newRoutine, type Track } from '../shared/routine';

const mocks = vi.hoisted(() => ({
  store: vi.fn(), info: vi.fn(async () => ({ duration: 30, sha256: 'a'.repeat(64) })),
  save: vi.fn(async () => {}), cache: vi.fn(async () => {}), bpm: vi.fn(), loudness: vi.fn(),
}));
vi.mock('../frontend/src/offline', () => ({
  storeTrack: mocks.store, getTrackInfo: mocks.info, saveTrackAnalysis: mocks.save,
  cacheCloudTrack: mocks.cache, MAX_TRACK_BYTES: 128 * 1024 * 1024,
}));
vi.mock('../frontend/src/bpm', () => ({ detectTrackBpm: mocks.bpm }));
vi.mock('../frontend/src/loudness', () => ({ analyzeTrackLoudness: mocks.loudness }));

const track = (): Track => ({ id: 'song', title: 'Synthetic song', duration: 30, firstBeat: 0, bodyArea: '', cues: [] });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.store.mockImplementation(async () => track());
  mocks.bpm.mockResolvedValue({ bpm: 123, firstBeat: 0.3 });
  mocks.loudness.mockResolvedValue({ integratedLufs: -14, peakDbfs: -2, recommendedGain: 0.6 });
});
afterEach(() => vi.restoreAllMocks());

describe('shared song imports', () => {
  it('scans device/Plex intake and persists analysis alongside the new track', async () => {
    const importer = createSongImporter({} as ReturnType<typeof createCloudLibrary>, false);
    const result = await importer.store(new File(['synthetic'], 'song.mp3', { type: 'audio/mpeg' }));
    expect(result).toMatchObject({ bpm: 123, firstBeat: 0.3, gain: 0.6, cues: [] });
    expect(mocks.save).toHaveBeenCalledWith('song', expect.objectContaining({ bpm: 123, gain: 0.6, loudnessLufs: -14, peakDbfs: -2 }));
    expect(mocks.bpm).toHaveBeenCalledOnce(); expect(mocks.loudness).toHaveBeenCalledOnce();
  });

  it('uses the saved library analysis instead of rescanning or overwriting manual levels', async () => {
    vi.spyOn(cloud, 'captureCloudIdentity').mockReturnValue(() => {});
    vi.spyOn(cloud, 'getCloudContext').mockReturnValue({ access: 'online', expiresAt: Date.now() + 1000,
      user: { id: 'author', username: 'author', role: 'editor', authVersion: 1 } });
    const metadata = { title: 'Saved song', artist: '', revision: 3, bpm: 130, firstBeat: 0.5, gain: 0.8, loudnessLufs: -16 };
    const library = { libraryMetadata: vi.fn(async () => metadata), saveSongAnalysis: vi.fn(async () => {}) };
    const result = track();
    await createSongImporter(library as unknown as ReturnType<typeof createCloudLibrary>, true).prepare(result, 'asset');
    expect(result).toMatchObject({ bpm: 130, firstBeat: 0.5, gain: 0.8 });
    expect(mocks.bpm).not.toHaveBeenCalled(); expect(mocks.loudness).not.toHaveBeenCalled();
    expect(library.saveSongAnalysis).toHaveBeenCalledWith('asset', expect.objectContaining({ bpm: 130, gain: 0.8 }), result, {});
  });

  it('keeps playable audio and successful loudness analysis when tempo detection fails', async () => {
    mocks.bpm.mockRejectedValue(new Error('bpm_analysis_failed'));
    const result = await createSongImporter({} as ReturnType<typeof createCloudLibrary>, false)
      .store(new File(['synthetic'], 'song.mp3', { type: 'audio/mpeg' }));
    expect(result.bpm).toBeUndefined(); expect(result.gain).toBe(0.6);
    expect(mocks.save).toHaveBeenCalledWith('song', expect.objectContaining({ loudnessLufs: -14 }));
  });

  it('finds saved analysis for a song uploaded after an earlier import in the same session', async () => {
    vi.spyOn(cloud, 'captureCloudIdentity').mockReturnValue(() => {});
    vi.spyOn(cloud, 'getCloudContext').mockReturnValue({ access: 'online', expiresAt: Date.now() + 1000,
      user: { id: 'author', role: 'editor', authVersion: 1 } });
    const file = new File(['synthetic'], 'song.mp3', { type: 'audio/mpeg' });
    const metadata = { title: 'Saved song', artist: '', revision: 1, bpm: 130, gain: 0.8, loudnessLufs: -16 };
    const item = { id: 'asset', kind: 'song', metadata,
      asset: { id: 'asset', sha256: await cloudHash(file), bytes: file.size, contentType: file.type } };
    const library = { managedPage: vi.fn().mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [item] }),
      libraryMetadata: vi.fn(async () => metadata), saveSongAnalysis: vi.fn(async () => {}) };
    const importer = createSongImporter(library as unknown as ReturnType<typeof createCloudLibrary>, true);
    await importer.store(file);
    expect(await importer.store(file)).toMatchObject({ bpm: 130, gain: 0.8 });
    expect(mocks.store).toHaveBeenCalledOnce(); expect(mocks.cache).toHaveBeenCalledOnce();
    expect(mocks.bpm).toHaveBeenCalledOnce(); expect(mocks.loudness).toHaveBeenCalledOnce();
  });
});

describe('song cue snapshots', () => {
  it('matches immutable audio rather than titles and copies count cues without changing their source time', () => {
    const routine = newRoutine();
    const source = { ...track(), bpm: 120, firstBeat: 0.5,
      cues: [{ id: 'original', note: '<literal exercise>', anchor: { kind: 'count' as const, count: 9 }, beep: true },
        { id: 'fixed', note: 'Fixed clock', anchor: { kind: 'interval' as const, seconds: 8 } }] };
    routine.tracks = [source];
    const set = songCueSet(routine, source, 'a'.repeat(64));
    const destination = { ...track(), id: 'new', bpm: 150 };
    applySongCueSet(destination, set);
    expect(destination.cues[0]).toMatchObject({ anchor: { kind: 'timestamp', seconds: 4.5 }, note: '<literal exercise>', beep: true });
    expect(destination.cues[0]!.id).not.toBe('original');
    expect(destination.cues[1]!.anchor).toEqual({ kind: 'interval', seconds: 8 });
    expect(source.cues[0]!.anchor).toEqual({ kind: 'count', count: 9 });
    const envelope = { routine, media: { song: { id: 'asset', sha256: 'a'.repeat(64), bytes: 128, contentType: 'audio/mpeg' } } };
    expect(envelopeCueSets(envelope, new Set(['b'.repeat(64)]))).toEqual([]);
    expect(() => applySongCueSet({ ...track(), duration: 3 }, set)).toThrow('invalid_song_cues');
  });
});
