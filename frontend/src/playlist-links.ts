import type { CloudMusicPlaylist } from '../../shared/class-plan';
import { allRoutineTracks, type AudioAsset, type Routine, type RoutinePlaylist } from '../../shared/routine';
import { createClassLibrary } from './class-library';
import { CloudRequestError, getCloudContext } from './cloud-client';
import { cloudHash, createCloudLibrary, type CloudTransfer } from './cloud-library';
import { playlistContentHash } from './playlist-save';
import * as offline from './offline';

export interface SavedPlaylist {
  envelope: CloudMusicPlaylist;
  source: 'local' | 'household';
  pendingCloud?: boolean;
}
const householdCopy = (copy: offline.PlaylistWorkingCopy) => copy.pendingCloud || copy.cloudBaseRevision !== null;

export function createPlaylistLinks(hosted: boolean, library = createClassLibrary(), media = createCloudLibrary()) {
  const online = () => hosted && getCloudContext().access === 'online' && navigator.onLine !== false;

  async function adopt(saved: SavedPlaylist, transfer: CloudTransfer, assert: () => void) {
    const { playlist, media: assets } = saved.envelope;
    if (!playlist.tracks.length) throw new Error('playlist_unavailable');
    if (saved.source === 'household') {
      await media.downloadTracks(playlist.tracks, assets, transfer,
        playlist.published ? { playlistId: playlist.id, revision: playlist.revision } : undefined);
      assert();
    }
    const tracks = structuredClone(playlist.tracks);
    const adoptedMedia: Record<string, AudioAsset> = {};
    for (const track of tracks) {
      const original = track.id;
      const blob = await offline.getTrackBlob(original); assert();
      if (!blob) throw new Error('missing_audio');
      const hash = await cloudHash(blob); assert();
      track.id = crypto.randomUUID(); track.cues = []; delete track.after;
      await offline.cacheCloudTrack(track.id, blob, hash); assert();
      const asset = assets[original];
      if (asset) {
        adoptedMedia[track.id] = { ...asset,
          id: asset.id === original && (saved.source === 'local' || saved.pendingCloud) ? track.id : asset.id };
      }
    }
    const contentHash = await playlistContentHash(saved.envelope); assert();
    const value: RoutinePlaylist = { name: playlist.name, tracks, source: {
      id: playlist.id, revision: playlist.revision, published: playlist.published, location: saved.source, contentHash,
    } };
    return { value, media: adoptedMedia };
  }

  async function latest(reference: NonNullable<RoutinePlaylist['source']>, transfer: CloudTransfer, assert: () => void): Promise<SavedPlaylist> {
    const copy = await offline.getPlaylistWorkingCopy(reference.id); assert();
    const local = await offline.getMusicPlaylist(reference.id); assert();
    const source = reference.location ?? (copy ? householdCopy(copy) ? 'household' : 'local' : local ? 'local' : hosted ? 'household' : 'local');
    if (source === 'local') {
      if (!local || local.published) throw new Error('playlist_unavailable');
      return { source, envelope: copy && !householdCopy(copy) ? { ...copy.envelope, playlist: { ...copy.envelope.playlist,
        revision: local.revision, locked: local.locked } } : { playlist: local, media: {} } };
    }
    if (online()) {
      let head: CloudMusicPlaylist | null = null;
      try { head = await library.readPlaylistHead(reference.id, transfer); assert(); }
      catch (error) {
        assert();
        if (!(copy?.pendingCloud && copy.cloudBaseRevision === null && error instanceof CloudRequestError && error.status === 404)) throw error;
      }
      if (head) { await offline.cacheMusicPlaylist(head); assert(); }
      if (copy?.pendingCloud) {
        if ((head?.playlist.revision ?? null) !== copy.cloudBaseRevision || head?.playlist.locked) throw new Error('playlist_conflict');
        return { source, envelope: copy.envelope, pendingCloud: true };
      }
      if (head) return { source, envelope: head };
    } else {
      if (copy?.pendingCloud) return { source, envelope: copy.envelope, pendingCloud: true };
      const cached = (await offline.listCachedMusicPlaylists()).filter(value => value.playlist.id === reference.id && !value.playlist.published);
      assert();
      if (copy && householdCopy(copy)) cached.push(copy.envelope);
      const value = cached.sort((a, b) => b.playlist.revision - a.playlist.revision)[0];
      if (value) return { source, envelope: value };
    }
    throw new Error('playlist_unavailable');
  }

  async function legacyMatches(value: RoutinePlaylist, saved: SavedPlaylist, known: Record<string, AudioAsset>, assert: () => void) {
    const playlist = saved.envelope.playlist;
    if (value.source?.revision !== playlist.revision || value.name !== playlist.name || value.tracks.length !== playlist.tracks.length) return false;
    for (const [index, track] of value.tracks.entries()) {
      const original = playlist.tracks[index]!;
      const metadata = ({ id, gain, cues, after, ...rest }: typeof track) => JSON.stringify(rest);
      if (metadata(track) !== metadata(original)) return false;
      const oldBlob = known[track.id] ? null : await offline.getTrackBlob(track.id); assert();
      const newBlob = saved.envelope.media[original.id] ? null : await offline.getTrackBlob(original.id); assert();
      const oldHash = known[track.id]?.sha256 ?? (oldBlob ? await cloudHash(oldBlob) : null); assert();
      const newHash = saved.envelope.media[original.id]?.sha256 ?? (newBlob ? await cloudHash(newBlob) : null); assert();
      if (!oldHash || oldHash !== newHash) return false;
    }
    return true;
  }

  async function refresh(routine: Routine, known: Record<string, AudioAsset>, transfer: CloudTransfer, assert: () => void) {
    const value = structuredClone(routine);
    const addedMedia: Record<string, AudioAsset> = {};
    const warnings: Array<{ name: string; error: unknown }> = [];
    const updated: string[] = [];
    let changed = false;
    if (routine.locked || routine.published) return { routine: value, media: addedMedia, changed, updated, warnings };
    for (const phase of ['walkIn', 'walkOut'] as const) {
      const previous = value.sequence?.[phase];
      if (!previous?.source || previous.source.published) continue;
      try {
        assert();
        const saved = await latest(previous.source, transfer, assert);
        const hash = await playlistContentHash(saved.envelope); assert();
        const unchanged = previous.source.contentHash === hash
          || !previous.source.contentHash && await legacyMatches(previous, saved, known, assert);
        assert();
        if (!unchanged) {
          if (allRoutineTracks(value).length - previous.tracks.length + saved.envelope.playlist.tracks.length > 100) throw new Error('playlist_track_limit');
          const adopted = await adopt(saved, transfer, assert); assert();
          value.sequence![phase] = adopted.value; Object.assign(addedMedia, adopted.media); updated.push(saved.envelope.playlist.name); changed = true;
        } else if (previous.source.contentHash !== hash || previous.source.location !== saved.source || previous.source.revision !== saved.envelope.playlist.revision) {
          previous.source = { ...previous.source, contentHash: hash, location: saved.source, revision: saved.envelope.playlist.revision }; changed = true;
        }
        if (saved.source === 'household' && !online()) warnings.push({ name: previous.name, error: new Error('playlist_updates_offline') });
      } catch (error) { assert(); warnings.push({ name: previous.name, error }); }
    }
    return { routine: value, media: addedMedia, changed, updated, warnings };
  }
  return { adopt, refresh };
}
