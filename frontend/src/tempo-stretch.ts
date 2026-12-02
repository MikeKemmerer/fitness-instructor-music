/// <reference path="./signalsmith.d.ts" />

import createStretch, { type StretchNode } from 'signalsmith-stretch';
import moduleUrl from '../node_modules/signalsmith-stretch/SignalsmithStretch.mjs?url';

const START_DELAY = 0.1;
const SCHEDULE_LEAD = 0.05;

export const stretchWorkletUrl = moduleUrl;

export interface TempoPoint {
  outputSeconds: number;
  inputSeconds: number;
  rate: number;
}

export interface TempoRamp {
  startBpm: number;
  endBpm: number;
  waitSeconds: number;
  rampSeconds: number;
}

export interface TrackTempoMap {
  points: TempoPoint[];
  duration: number;
}

function assertTempoMap(points: readonly TempoPoint[], duration: number, sourceDuration: number): void {
  if (!Number.isFinite(duration) || duration <= 0 || !points.length) throw new Error('invalid_tempo_map');
  let output = -1;
  let input = -1;
  for (const point of points) {
    if (!Number.isFinite(point.outputSeconds) || point.outputSeconds < 0 || point.outputSeconds >= duration ||
      point.outputSeconds <= output || !Number.isFinite(point.inputSeconds) || point.inputSeconds < 0 ||
      point.inputSeconds < input || point.inputSeconds > sourceDuration || !Number.isFinite(point.rate) ||
      point.rate < 0.5 || point.rate > 2) throw new Error('invalid_tempo_map');
    output = point.outputSeconds;
    input = point.inputSeconds;
  }
  if (points[0]!.outputSeconds !== 0 || points[0]!.inputSeconds !== 0) throw new Error('invalid_tempo_map');
}

async function scheduleAt(node: StretchNode, context: OfflineAudioContext, point: TempoPoint, active: boolean): Promise<void> {
  await node.schedule({
    input: point.inputSeconds,
    output: START_DELAY + point.outputSeconds,
    outputTime: context.currentTime,
    rate: point.rate,
    active,
  });
}

export interface TempoSourceHolder {
  buffer: AudioBuffer | null;
}

export interface RenderedTempoTrack {
  buffer: AudioBuffer;
  offset: number;
}

interface TempoSource {
  channels: Float32Array<ArrayBuffer>[];
  sampleRate: number;
  duration: number;
}

// Synchronous so no async frame keeps the decoded AudioBuffer alive once its samples are copied.
function takeSource(holder: TempoSourceHolder): TempoSource {
  const source = holder.buffer;
  holder.buffer = null;
  if (!source || source.numberOfChannels < 1 || source.numberOfChannels > 2 || !Number.isInteger(source.sampleRate)) {
    throw new Error('invalid_audio');
  }
  return {
    channels: Array.from({ length: source.numberOfChannels }, (_, index) => new Float32Array(source.getChannelData(index))),
    sampleRate: source.sampleRate,
    duration: source.duration,
  };
}

// A point that continues the previous constant rate along the same line adds a render suspension without changing audio.
function significantPoints(points: readonly TempoPoint[]): TempoPoint[] {
  const kept: TempoPoint[] = [];
  for (const point of points) {
    const last = kept.at(-1);
    if (last && Math.abs(point.rate - last.rate) < 1e-9 &&
      Math.abs(last.inputSeconds + (point.outputSeconds - last.outputSeconds) * last.rate - point.inputSeconds) < 1e-6) continue;
    kept.push(point);
  }
  return kept;
}

/**
 * Renders a tempo map from a decoded source while holding at most one copy of the source samples.
 * The holder is cleared before rendering. The returned buffer starts `offset` seconds before output zero.
 */
export async function renderTempoTrack(
  holder: TempoSourceHolder,
  points: readonly TempoPoint[],
  duration: number,
): Promise<RenderedTempoTrack> {
  const source = takeSource(holder);
  assertTempoMap(points, duration, source.duration);
  if (moduleUrl) Object.assign(createStretch, { moduleUrl });
  const { sampleRate, channels } = source;
  const frames = Math.ceil((START_DELAY + duration + SCHEDULE_LEAD) * sampleRate);
  const context = new OfflineAudioContext(channels.length, frames, sampleRate);
  const stretch = await createStretch(context);
  await stretch.addBuffers(channels, channels.map(channel => channel.buffer));
  source.channels = [];
  stretch.connect(context.destination);

  const schedule = [
    ...significantPoints(points).map(point => ({ point, active: true })),
    { point: { outputSeconds: duration, inputSeconds: source.duration, rate: points.at(-1)!.rate }, active: false },
  ];
  const groups = new Map<number, typeof schedule>();
  for (const item of schedule) {
    const when = Math.max(0, START_DELAY + item.point.outputSeconds - SCHEDULE_LEAD);
    const group = groups.get(when) ?? [];
    group.push(item);
    groups.set(when, group);
  }
  const suspensions = [...groups.entries()].sort(([first], [second]) => first - second);
  const waiting = suspensions.map(([when]) => context.suspend(when));
  const rendering = context.startRendering();
  for (const [index, [, group]] of suspensions.entries()) {
    await waiting[index];
    for (const item of group) await scheduleAt(stretch, context, item.point, item.active);
    await context.resume();
  }
  return { buffer: await rendering, offset: START_DELAY };
}

export async function renderPitchPreserved(
  source: AudioBuffer,
  points: readonly TempoPoint[],
  duration: number,
): Promise<AudioBuffer> {
  const { buffer: rendered, offset } = await renderTempoTrack({ buffer: source }, points, duration);
  const { sampleRate, numberOfChannels } = rendered;
  const output = new AudioBuffer({ length: Math.ceil(duration * sampleRate), numberOfChannels, sampleRate });
  const start = Math.round(offset * sampleRate);
  for (let channel = 0; channel < numberOfChannels; channel++) {
    output.copyToChannel(rendered.getChannelData(channel).subarray(start, start + output.length), channel);
  }
  return output;
}

export function constantTempoMap(sourceDuration: number, rate: number): TempoPoint[] {
  if (!Number.isFinite(sourceDuration) || sourceDuration <= 0 || !Number.isFinite(rate) || rate <= 0) {
    throw new Error('invalid_tempo_map');
  }
  return [{ outputSeconds: 0, inputSeconds: 0, rate }];
}

export function trackTempoMap(
  sourceDuration: number,
  sourceBpm: number,
  targetBpm: number,
  incoming?: TempoRamp,
  outgoing?: TempoRamp & { overlapSeconds: number },
  outputLimitSeconds?: number,
): TrackTempoMap {
  if (!Number.isFinite(sourceDuration) || sourceDuration <= 0 ||
    !Number.isFinite(sourceBpm) || sourceBpm < 40 || sourceBpm > 220 ||
    !Number.isFinite(targetBpm) || targetBpm < 40 || targetBpm > 220) throw new Error('invalid_tempo_map');
  const validRamp = (ramp: TempoRamp) => Number.isFinite(ramp.startBpm) && ramp.startBpm >= 40 && ramp.startBpm <= 220 &&
    Number.isFinite(ramp.endBpm) && ramp.endBpm >= 40 && ramp.endBpm <= 220 &&
    Number.isFinite(ramp.waitSeconds) && ramp.waitSeconds >= 0 &&
    Number.isFinite(ramp.rampSeconds) && ramp.rampSeconds >= 0;
  if (incoming && !validRamp(incoming) || outgoing && (!validRamp(outgoing) ||
    !Number.isFinite(outgoing.overlapSeconds) || outgoing.overlapSeconds < 0)) throw new Error('invalid_tempo_map');

  const baseDuration = sourceDuration * sourceBpm / targetBpm;
  const rateAt = (seconds: number, duration: number) => {
    let bpm = targetBpm;
    if (incoming) {
      if (seconds < incoming.waitSeconds) bpm = incoming.startBpm;
      else if (incoming.rampSeconds > 0 && seconds < incoming.waitSeconds + incoming.rampSeconds) {
        bpm = incoming.startBpm + (incoming.endBpm - incoming.startBpm) *
          (seconds - incoming.waitSeconds) / incoming.rampSeconds;
      }
    }
    if (outgoing) {
      const start = duration - outgoing.overlapSeconds - outgoing.rampSeconds;
      if (seconds >= start + outgoing.rampSeconds) bpm = outgoing.endBpm;
      else if (outgoing.rampSeconds > 0 && seconds > start) {
        bpm = outgoing.startBpm + (outgoing.endBpm - outgoing.startBpm) * (seconds - start) / outgoing.rampSeconds;
      }
    }
    return bpm / sourceBpm;
  };
  const boundaries = (duration: number) => {
    const values = new Set<number>([0]);
    for (let seconds = 0.1; seconds < duration + 60; seconds += 0.1) values.add(Number(seconds.toFixed(8)));
    if (incoming) {
      values.add(incoming.waitSeconds);
      values.add(incoming.waitSeconds + incoming.rampSeconds);
    }
    if (outgoing) {
      const start = duration - outgoing.overlapSeconds - outgoing.rampSeconds;
      values.add(start);
      values.add(start + outgoing.rampSeconds);
    }
    return [...values].filter(seconds => seconds >= 0).sort((first, second) => first - second);
  };
  const integrate = (durationGuess: number): TrackTempoMap => {
    const tempoDuration = outputLimitSeconds ?? durationGuess;
    if (outgoing) {
      const rampStart = tempoDuration - outgoing.overlapSeconds - outgoing.rampSeconds;
      if (rampStart < 0 || incoming && incoming.waitSeconds + incoming.rampSeconds > rampStart) {
        throw new Error('beatmatch_ramp_conflict');
      }
    }
    const times = boundaries(tempoDuration);
    const points: TempoPoint[] = [{ outputSeconds: 0, inputSeconds: 0, rate: rateAt(0, tempoDuration) }];
    let inputSeconds = 0;
    if (outputLimitSeconds !== undefined) {
      if (!Number.isFinite(outputLimitSeconds) || outputLimitSeconds <= 0) throw new Error('invalid_tempo_map');
      const limitTimes = [...new Set([...times.filter(seconds => seconds < outputLimitSeconds), outputLimitSeconds])]
        .sort((first, second) => first - second);
      for (let index = 1; index < limitTimes.length; index += 1) {
        const start = limitTimes[index - 1]!;
        const end = limitTimes[index]!;
        const span = end - start;
        const firstRate = rateAt(start, outputLimitSeconds);
        const lastRate = rateAt(end, outputLimitSeconds);
        inputSeconds += firstRate * span + (lastRate - firstRate) * span / 2;
        if (inputSeconds > sourceDuration) throw new Error('invalid_tempo_map');
        if (end < outputLimitSeconds) points.push({ outputSeconds: end, inputSeconds, rate: lastRate });
      }
      return { points, duration: outputLimitSeconds };
    }
    let duration = 0;
    for (let index = 1; index < times.length; index += 1) {
      const start = times[index - 1]!;
      const end = times[index]!;
      const span = end - start;
      if (span <= 0) continue;
      const firstRate = rateAt(start, durationGuess);
      const lastRate = rateAt(end, durationGuess);
      const slope = (lastRate - firstRate) / span;
      const available = firstRate * span + slope * span * span / 2;
      if (inputSeconds + available >= sourceDuration) {
        const remaining = sourceDuration - inputSeconds;
        const offset = Math.abs(slope) < 1e-10 ? remaining / firstRate :
          (Math.sqrt(Math.max(0, firstRate * firstRate + 2 * slope * remaining)) - firstRate) / slope;
        duration = start + Math.max(0, Math.min(span, offset));
        points.push({ outputSeconds: duration, inputSeconds: sourceDuration, rate: rateAt(duration, durationGuess) });
        break;
      }
      inputSeconds += available;
      points.push({ outputSeconds: end, inputSeconds, rate: lastRate });
    }
    if (!duration) throw new Error('invalid_tempo_map');
    return { points: points.filter(point => point.outputSeconds < duration), duration };
  };

  if (outputLimitSeconds !== undefined) return integrate(outputLimitSeconds);
  let duration = baseDuration;
  let result = integrate(duration);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (Math.abs(result.duration - duration) < 0.001) break;
    duration = result.duration;
    result = integrate(duration);
  }
  return result;
}

export function tempoInputAt(points: readonly TempoPoint[], outputSeconds: number): number {
  const nextIndex = points.findIndex(point => point.outputSeconds > outputSeconds);
  if (nextIndex < 0) {
    const last = points.at(-1);
    return last ? last.inputSeconds + (outputSeconds - last.outputSeconds) * last.rate : 0;
  }
  if (nextIndex === 0) return points[0]?.inputSeconds ?? 0;
  const previous = points[nextIndex - 1]!;
  const next = points[nextIndex]!;
  const fraction = (outputSeconds - previous.outputSeconds) / (next.outputSeconds - previous.outputSeconds);
  return previous.inputSeconds + (next.inputSeconds - previous.inputSeconds) * fraction;
}

export function tempoOutputAt(points: readonly TempoPoint[], inputSeconds: number): number {
  const nextIndex = points.findIndex(point => point.inputSeconds > inputSeconds);
  if (nextIndex < 0) {
    const last = points.at(-1);
    return last ? last.outputSeconds + (inputSeconds - last.inputSeconds) / last.rate : 0;
  }
  if (nextIndex === 0) return points[0]?.outputSeconds ?? 0;
  const previous = points[nextIndex - 1]!;
  const next = points[nextIndex]!;
  const fraction = (inputSeconds - previous.inputSeconds) / (next.inputSeconds - previous.inputSeconds);
  return previous.outputSeconds + (next.outputSeconds - previous.outputSeconds) * fraction;
}
