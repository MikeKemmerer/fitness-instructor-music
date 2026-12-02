import type { ManagedAudioItem } from '../../shared/cloud-contract';
import type { Track } from '../../shared/routine';
import { captureCloudIdentity, getCloudContext } from './cloud-client';
import { cloudHash, type createCloudLibrary } from './cloud-library';
import { cacheCloudTrack, getTrackInfo, saveTrackAnalysis, storeTrack, MAX_TRACK_BYTES } from './offline';
import { detectTrackBpm } from './bpm';
import { analyzeTrackLoudness } from './loudness';
import { analysisFromEstimates, applyAnalysis, pickAnalysis, type LibraryAnalysis } from './library-analysis';

export async function scanImportedSong(track: Track, saved: LibraryAnalysis, assert: () => void): Promise<LibraryAnalysis> {
  const bpm = saved.bpm === undefined ? await Promise.resolve().then(() => detectTrackBpm(track.id)).catch(() => undefined) : undefined; assert();
  const loudness = saved.loudnessLufs === undefined ? await Promise.resolve().then(() => analyzeTrackLoudness(track.id)).catch(() => undefined) : undefined; assert();
  const analysis = { ...analysisFromEstimates(bpm, loudness, track.duration), ...pickAnalysis(saved) };
  applyAnalysis(track, analysis);
  await saveTrackAnalysis(track.id, analysis); assert();
  return analysis;
}

export function createSongImporter(library: ReturnType<typeof createCloudLibrary>, hosted: boolean) {
  let catalog: Promise<ManagedAudioItem[]> | undefined;
  let catalogOwner = '';
  const check = (signal?: AbortSignal) => {
    const identity = hosted ? captureCloudIdentity() : () => {};
    return () => { identity(); if (signal?.aborted) throw new Error('cloud_cancelled'); };
  };
  const online = () => hosted && getCloudContext().access === 'online' && globalThis.navigator?.onLine !== false;
  async function songs(signal: AbortSignal | undefined, assert: () => void) {
    if (!online()) return [];
    const owner = JSON.stringify(getCloudContext().user);
    if (catalogOwner !== owner) { catalog = undefined; catalogOwner = owner; }
    catalog ??= (async () => {
      const items: ManagedAudioItem[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await library.managedPage('song', cursor, { signal }); assert();
        items.push(...page.items); cursor = page.cursor;
        if (cursor && seen.has(cursor)) throw new Error('cloud_invalid_response');
        if (cursor) seen.add(cursor);
      } while (cursor);
      return items;
    })().catch(error => { catalog = undefined; throw error; });
    return catalog;
  }
  async function prepare(track: Track, id?: string, saved: LibraryAnalysis = {}, signal?: AbortSignal) {
    const assert = check(signal); assert();
    const metadata = id && online() ? await library.libraryMetadata('song', id, { signal }) : undefined; assert();
    const analysis = await scanImportedSong(track, metadata ? pickAnalysis(metadata) : saved, assert);
    if (metadata && id) await library.saveSongAnalysis(id, analysis, track, { signal });
    assert();
  }
  return {
    prepare,
    async store(file: File, signal?: AbortSignal): Promise<Track> {
      const assert = check(signal); assert();
      if (!file.size || file.size > MAX_TRACK_BYTES) throw new Error('audio_byte_limit');
      const available = await songs(signal, assert).catch(() => []);
      catalog = undefined; assert();
      const sourceHash = available.length ? await cloudHash(file) : undefined; assert();
      let match = available.find(item => item.asset.sha256 === sourceHash && item.asset.bytes === file.size);
      let track: Track;
      if (match) {
        const id = crypto.randomUUID();
        await cacheCloudTrack(id, file.slice(0, file.size, match.asset.contentType), match.asset.sha256); assert();
        const info = await getTrackInfo(id); assert();
        if (!info) throw new Error('missing_audio');
        track = { id, title: match.metadata.title || file.name, ...(match.metadata.artist ? { artist: match.metadata.artist } : {}),
          duration: info.duration, firstBeat: 0, bodyArea: '', cues: [] };
      } else {
        track = await storeTrack(file, signal); assert();
        const info = await getTrackInfo(track.id); assert();
        match = available.find(item => item.asset.sha256 === info?.sha256);
      }
      await prepare(track, match?.id, match ? pickAnalysis(match.metadata) : {}, signal); assert();
      return track;
    },
  };
}
