const BINS = 128;
const SAMPLES_PER_BIN = 512;

/** A bounded RMS approximation; channel views are read without copying PCM. */
export function sampleWaveform(audio: AudioBuffer, offset = 0, duration = audio.duration): readonly number[] | undefined {
  if (!Number.isFinite(audio.sampleRate) || audio.sampleRate <= 0 ||
    !Number.isSafeInteger(audio.length) || audio.length <= 0 ||
    !Number.isInteger(audio.numberOfChannels) || audio.numberOfChannels < 1 || audio.numberOfChannels > 2 ||
    !Number.isFinite(offset) || offset < 0 || !Number.isFinite(duration) || duration <= 0) return undefined;
  const start = Math.min(audio.length, Math.floor(offset * audio.sampleRate));
  const end = Math.min(audio.length, Math.floor((offset + duration) * audio.sampleRate));
  if (end <= start) return undefined;
  const channels = Array.from({ length: audio.numberOfChannels }, (_, channel) => audio.getChannelData(channel));
  const levels = Array.from({ length: BINS }, (_, bin) => {
    const first = start + Math.floor(bin * (end - start) / BINS);
    const last = Math.min(end, Math.max(first + 1, start + Math.floor((bin + 1) * (end - start) / BINS)));
    const count = Math.min(SAMPLES_PER_BIN, last - first);
    let energy = 0;
    for (let sample = 0; sample < count; sample++) {
      const index = first + Math.floor((sample + 0.5) * (last - first) / count);
      for (const channel of channels) {
        const value = channel[index];
        if (Number.isFinite(value)) energy += value * value;
      }
    }
    return Math.sqrt(energy / (count * channels.length));
  });
  const maximum = Math.max(...levels);
  return Object.freeze(levels.map(level => maximum > 0 ? level / maximum : 0));
}

export function waveformPath(levels: readonly number[]): string {
  return levels.map((level, index) => {
    const height = 4 + 44 * Math.sqrt(Math.min(1, Math.max(0, level)));
    return `M${index * 8 + 2},${((64 - height) / 2).toFixed(2)}h4v${height.toFixed(2)}h-4Z`;
  }).join('');
}
