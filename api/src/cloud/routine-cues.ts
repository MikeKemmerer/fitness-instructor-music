import type { CloudRoutine } from '../../../shared/cloud-contract';
import { envelopeCueSets, type SongCuePage } from '../../../shared/song-cues';
import { strictRecord } from '../validation';
import { ApiError, safeId } from './config';
import { boundedContent } from './content';

export async function routineCuePage(input: unknown, discover: () => Promise<string[]>,
  read: (id: string) => Promise<CloudRoutine>): Promise<SongCuePage> {
  const value = strictRecord(input, ['hashes', ...(input && typeof input === 'object' && 'cursor' in input ? ['cursor'] : [])]);
  if (!Array.isArray(value.hashes) || !value.hashes.length || value.hashes.length > 100
    || value.hashes.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
    || (value.cursor !== undefined && !safeId(value.cursor))) throw new ApiError(400, 'invalid_input');
  const hashes = new Set<string>(value.hashes);
  const ids = (await discover()).sort().filter(id => !value.cursor || id > String(value.cursor));
  const page = ids.slice(0, 8);
  const sets: SongCuePage['sets'] = [];
  for (const id of page) {
    try { sets.push(...envelopeCueSets(await read(id), hashes)); }
    catch (error) { if (!(error instanceof ApiError && error.status === 404)) throw error; }
  }
  return boundedContent({ sets, ...(ids.length > page.length ? { cursor: page.at(-1)! } : {}) });
}
