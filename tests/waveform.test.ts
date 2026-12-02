import { describe, expect, it } from 'vitest';
import { sampleWaveform, waveformPath } from '../frontend/src/waveform';

function audio(channels: Float32Array[], sampleRate = 1024): AudioBuffer {
  return { length: channels[0].length, duration: channels[0].length / sampleRate, sampleRate,
    numberOfChannels: channels.length, getChannelData: (channel: number) => channels[channel] } as AudioBuffer;
}

describe('song waveform approximation', () => {
  it('preserves quiet/loud passages and stereo energy without phase cancellation or PCM copies', () => {
    const left = new Float32Array(4096);
    left.fill(0.25, 1024, 2048); left.fill(1, 2048, 3072); left.fill(0.5, 3072);
    const right = left.map(value => -value);
    const levels = sampleWaveform(audio([left, right]))!;
    expect([levels[0], levels[32], levels[64], levels[96]]).toEqual([0, 0.25, 1, 0.5]);
    expect(left[1024]).toBe(0.25);
    expect(right[2048]).toBe(-1);
    const path = waveformPath(levels);
    expect(new Set(path.match(/v[\d.]+/g)).size).toBe(4);
    expect(path).not.toMatch(/NaN|Infinity/);
  });

  it('uses the rendered playback range, excluding tempo-render padding and trimmed tails', () => {
    const samples = new Float32Array(4096).fill(1);
    samples.fill(0.125, 1024, 2048); samples.fill(0.5, 2048, 3072);
    const levels = sampleWaveform(audio([samples]), 1, 2)!;
    expect(levels[0]).toBe(0.25);
    expect(levels.at(-1)).toBe(1);
    expect(levels.slice(0, 64).every(value => value === 0.25)).toBe(true);
    expect(levels.slice(64).every(value => value === 1)).toBe(true);
  });

  it('handles silent and very short audio without invented peaks, and rejects unavailable ranges', () => {
    expect(sampleWaveform(audio([new Float32Array(3)]))!.every(value => value === 0)).toBe(true);
    const buffer = audio([new Float32Array([1, 0])]);
    expect(sampleWaveform(buffer)!.every(Number.isFinite)).toBe(true);
    expect(sampleWaveform(buffer, 1)).toBeUndefined();
    expect(sampleWaveform(buffer, 0, Infinity)).toBeUndefined();
    expect(sampleWaveform(audio([new Float32Array(0)]))).toBeUndefined();
  });
});
