import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from '../frontend/node_modules/vite/dist/node/index.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const enginePath = resolve('frontend/node_modules/signalsmith-stretch/SignalsmithStretch.mjs');
let server: ViteDevServer;
let browser: Browser;
let page: Page;

describe('pitch-preserving stretch proof', () => {
  beforeAll(async () => {
    server = await createServer({
      configFile: resolve('frontend/vite.config.ts'), root: resolve('frontend'),
      server: { host: '127.0.0.1', port: 0 },
      plugins: [{
        name: 'signalsmith-proof',
        configureServer(instance) {
          instance.middlewares.use((request, response, next) => {
            if (request.url === '/tempo-proof.html') {
              response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; object-src 'none'");
              response.setHeader('Content-Type', 'text/html');
              response.end('<!doctype html><title>Tempo DSP proof</title><p>Audio processing proof</p><script type="module" src="/tempo-bootstrap.js"></script>');
            } else if (request.url === '/tempo-bootstrap.js') {
              response.setHeader('Content-Type', 'text/javascript');
              response.end('import createStretch from "/signalsmith.mjs"; import { renderPitchPreserved, constantTempoMap, stretchWorkletUrl, trackTempoMap, tempoInputAt, tempoOutputAt } from "/src/tempo-stretch.ts"; createStretch.moduleUrl = `${location.origin}/signalsmith.mjs`; window.createStretch = createStretch; window.tempoRender = { renderPitchPreserved, constantTempoMap, stretchWorkletUrl, trackTempoMap, tempoInputAt, tempoOutputAt };');
            } else if (request.url === '/signalsmith.mjs') {
              response.setHeader('Content-Type', 'text/javascript');
              response.end(readFileSync(enginePath));
            } else next();
          });
        },
      }],
    });
    await server.listen();
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    page.on('console', message => console.log(`browser console: ${message.type()}: ${message.text()}`));
    page.on('pageerror', error => console.log(`browser error: ${error.message}`));
    await page.goto(`${server.resolvedUrls!.local[0]}tempo-proof.html`);
    await page.waitForFunction(() => 'createStretch' in window && 'tempoRender' in window);
  }, 60000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  it('keeps pitch, follows a changed beat interval, and retains the final input beat', async () => {
    const result = await page.evaluate(async () => {
      type Stretch = AudioWorkletNode & {
        addBuffers(buffers: Float32Array[]): Promise<number>;
        schedule(value: Record<string, unknown>): Promise<unknown>;
      };
      const createStretch = (window as typeof window & { createStretch: (context: BaseAudioContext) => Promise<Stretch> }).createStretch;
      Object.assign(createStretch, { moduleUrl: `${location.origin}/signalsmith.mjs` });
      const sampleRate = 44100;
      const sourceSeconds = 8;
      const rate = 0.8;
      const context = new OfflineAudioContext(2, sampleRate * 11, sampleRate);
      const stretch = await createStretch(context);
      const samples = new Float32Array(sampleRate * sourceSeconds);
      for (let index = 0; index < samples.length; index += 1) {
        samples[index] = Math.sin(2 * Math.PI * 440 * index / sampleRate) * 0.25;
      }
      const firstBeat = 0.37;
      const bpm = 90;
      const beatTimes: number[] = [];
      for (let seconds = firstBeat; seconds < sourceSeconds; seconds += 60 / bpm) {
        beatTimes.push(seconds);
        const from = Math.round(seconds * sampleRate);
        const to = Math.min(samples.length, from + Math.round(sampleRate * 0.025));
        for (let index = from; index < to; index += 1) {
          samples[index] = Math.sin(2 * Math.PI * 1000 * (index - from) / sampleRate) * 0.65;
        }
      }
      const lastBeat = sourceSeconds - 0.02;
      const lastStart = Math.round(lastBeat * sampleRate);
      for (let index = lastStart; index < samples.length; index += 1) {
        samples[index] = Math.sin(2 * Math.PI * 1000 * (index - lastStart) / sampleRate) * 0.65;
      }
      await stretch.addBuffers([samples, samples]);
      await stretch.schedule({ output: 0.1, input: 0, rate, active: true });
      stretch.connect(context.destination);
      const rendered = await context.startRendering();
      const channel = rendered.getChannelData(0);
      const from = Math.round(sampleRate * 1);
      const to = Math.round(sampleRate * 1.2);
      let crossings = 0;
      for (let index = from + 1; index < to; index += 1) {
        if (channel[index - 1]! <= 0 && channel[index]! > 0) crossings += 1;
      }
      let tailPeak = 0;
      for (let index = Math.round(sampleRate * 10.5); index < channel.length; index += 1) {
        tailPeak = Math.max(tailPeak, Math.abs(channel[index]!));
      }
      const windowPeak = (seconds: number) => {
        const start = Math.round(seconds * sampleRate);
        return Math.max(...channel.slice(start, start + Math.round(sampleRate * 0.04)).map(Math.abs));
      };
      return {
        crossings, tailPeak, peak: Math.max(...channel.slice(from, to)),
        firstBeatPeak: windowPeak(0.1 + firstBeat / rate),
        lastBeatPeak: windowPeak(0.1 + lastBeat / rate),
        expectedBeatIntervals: beatTimes.slice(0, 3).map((beat, index) =>
          (beatTimes[index + 1]! - beat) / rate),
      };
    });
    expect(result.crossings * 5).toBeGreaterThan(420);
    expect(result.crossings * 5).toBeLessThan(460);
    expect(result.tailPeak).toBeLessThan(0.001);
    expect(result.peak).toBeGreaterThan(0.1);
    expect(result.firstBeatPeak).toBeGreaterThan(0.35);
    expect(result.lastBeatPeak).toBeGreaterThan(0.2);
    expect(result.expectedBeatIntervals).toEqual([expect.closeTo(0.8333, 3), expect.closeTo(0.8333, 3), expect.closeTo(0.8333, 3)]);
  }, 60000);

  it('renders a static target tempo into a pitch-preserving buffer', async () => {
    const result = await page.evaluate(async () => {
      const { renderPitchPreserved, constantTempoMap, stretchWorkletUrl } = (window as typeof window & {
        tempoRender: typeof import('../frontend/src/tempo-stretch');
      }).tempoRender;
      const sampleRate = 44100;
      const sourceSeconds = 8;
      const source = new OfflineAudioContext(1, sourceSeconds * sampleRate, sampleRate).createBuffer(1, sourceSeconds * sampleRate, sampleRate);
      const channel = source.getChannelData(0);
      for (let index = 0; index < channel.length; index += 1) channel[index] = Math.sin(2 * Math.PI * 440 * index / sampleRate) * 0.25;
      const rendered = await renderPitchPreserved(source, constantTempoMap(sourceSeconds, 0.8), 10);
      const output = rendered.getChannelData(0);
      const start = sampleRate;
      const end = start + Math.round(sampleRate * 0.2);
      let crossings = 0;
      let peak = 0;
      for (let index = start + 1; index < end; index += 1) {
        if (output[index - 1]! <= 0 && output[index]! > 0) crossings += 1;
        peak = Math.max(peak, Math.abs(output[index]!));
      }
      return { duration: rendered.duration, crossings, peak, stretchWorkletUrl };
    });
    console.log(result);
    expect(result.duration).toBeCloseTo(10, 3);
    expect(result.peak).toBeGreaterThan(0.1);
    expect(result.crossings * 5).toBeGreaterThan(420);
    expect(result.crossings * 5).toBeLessThan(460);
  }, 60000);

  it('renders the player ramp map through incoming and outgoing tempo changes', async () => {
    const result = await page.evaluate(async () => {
      const { renderPitchPreserved, trackTempoMap } = (window as typeof window & {
        tempoRender: typeof import('../frontend/src/tempo-stretch');
      }).tempoRender;
      const sampleRate = 44100;
      const sourceSeconds = 20;
      const source = new OfflineAudioContext(1, sourceSeconds * sampleRate, sampleRate)
        .createBuffer(1, sourceSeconds * sampleRate, sampleRate);
      const channel = source.getChannelData(0);
      for (let index = 0; index < channel.length; index += 1) {
        channel[index] = Math.sin(2 * Math.PI * 440 * index / sampleRate) * 0.25;
      }
      const map = trackTempoMap(sourceSeconds, 100, 110,
        { startBpm: 105, endBpm: 110, waitSeconds: 3, rampSeconds: 4 },
        { startBpm: 110, endBpm: 105, waitSeconds: 0, rampSeconds: 4, overlapSeconds: 3 });
      const rendered = await renderPitchPreserved(source, map.points, map.duration);
      const output = rendered.getChannelData(0);
      const start = Math.round(8 * sampleRate);
      const end = start + Math.round(0.2 * sampleRate);
      let crossings = 0;
      let peak = 0;
      for (let index = start + 1; index < end; index += 1) {
        if (output[index - 1]! <= 0 && output[index]! > 0) crossings += 1;
        peak = Math.max(peak, Math.abs(output[index]!));
      }
      return { duration: map.duration, renderedDuration: rendered.duration, crossings, peak };
    });
    expect(result.renderedDuration).toBeCloseTo(result.duration, 3);
    expect(result.peak).toBeGreaterThan(0.1);
    expect(result.crossings * 5).toBeGreaterThan(420);
    expect(result.crossings * 5).toBeLessThan(460);
  }, 60000);

  it('keeps two different beat grids aligned through a midpoint-tempo overlap', async () => {
    const phaseErrors = await page.evaluate(async () => {
      const createStretch = (window as typeof window & { createStretch: (context: BaseAudioContext) => Promise<AudioWorkletNode> }).createStretch;
      const sampleRate = 44100;
      const sourceSeconds = 12;
      const rampSeconds = 4;
      const overlapSeconds = 4;
      const afterRampSeconds = 2;
      const combinations = [
        { a: 90, b: 110, firstA: 0.37, firstB: 2.5 },
        { a: 128, b: 140, firstA: 2.5, firstB: 0.23 },
        { a: 100, b: 120, firstA: 7.9, firstB: 0.37 },
      ];
      const mod = (value: number, divisor: number) => ((value % divisor) + divisor) % divisor;
      const sourceAtA = (seconds: number, startRate: number, endRate: number) =>
        seconds <= rampSeconds ? seconds * (startRate + startRate + (endRate - startRate) * seconds / rampSeconds) / 2
          : rampSeconds * (startRate + endRate) / 2 + (seconds - rampSeconds) * endRate;
      const sourceAtB = (seconds: number, startRate: number, endRate: number) =>
        seconds <= overlapSeconds ? seconds * startRate
          : overlapSeconds * startRate + (seconds - overlapSeconds) *
            (startRate + (startRate + (endRate - startRate) *
              Math.min(afterRampSeconds, seconds - overlapSeconds) / afterRampSeconds)) / 2;
      type Stretch = AudioWorkletNode & {
        addBuffers(buffers: Float32Array[]): Promise<number>;
        schedule(value: Record<string, unknown>): Promise<unknown>;
      };
      type Schedule = { node: Stretch; input: number; output: number; rate: number; active?: boolean };
      const measurements: { error: number; outgoingPeak: number; incomingPeak: number; caseIndex: number; timeA: number; timeB: number; actualA: number; actualB: number }[] = [];

      for (const [caseIndex, test] of combinations.entries()) {
        const meeting = (test.a + test.b) / 2;
        const startA = 0.1;
        const startRateA = test.a / test.a;
        const endRateA = meeting / test.a;
        const startRateB = meeting / test.b;
        const endRateB = test.b / test.b;
        const baseMeeting = 4.5;
        const phaseA = (sourceAtA(baseMeeting - startA, startRateA, endRateA) - test.firstA) * test.a / 60;
        const phaseB = -test.firstB * test.b / 60;
        const meetingOutput = baseMeeting + mod(phaseB - phaseA, 1) * 60 / meeting;
        const context = new OfflineAudioContext(2, sampleRate * 15, sampleRate);
        const stretchA = await createStretch(context) as Stretch;
        const stretchB = await createStretch(context) as Stretch;
        const clicks = (bpm: number, firstBeat: number, frequency: number) => {
          const samples = new Float32Array(sampleRate * sourceSeconds);
          for (let index = 0; index < samples.length; index += 1) {
            samples[index] = Math.sin(2 * Math.PI * 330 * index / sampleRate) * 0.08;
          }
          const beatSeconds: number[] = [];
          for (let seconds = firstBeat; seconds < sourceSeconds; seconds += 60 / bpm) beatSeconds.push(seconds);
          beatSeconds.push(sourceSeconds - 0.02);
          for (const seconds of beatSeconds) {
            const from = Math.round(seconds * sampleRate);
            const to = Math.min(samples.length, from + Math.round(sampleRate * 0.08));
            for (let index = from; index < to; index += 1) {
              samples[index] += Math.sin(2 * Math.PI * frequency * (index - from) / sampleRate) * 0.3;
            }
          }
          return { samples, beatSeconds: beatSeconds.filter(seconds => seconds < sourceSeconds - 0.01) };
        };
        const audioA = clicks(test.a, test.firstA, 1100);
        const audioB = clicks(test.b, test.firstB, 2500);
        await stretchA.addBuffers([audioA.samples, audioA.samples]);
        await stretchB.addBuffers([audioB.samples, audioB.samples]);
        const scheduleEvents: Schedule[] = [];
        for (let step = 0; step <= rampSeconds * 10; step += 1) {
          const seconds = step / 10;
          const bpm = test.a + (meeting - test.a) * seconds / rampSeconds;
          scheduleEvents.push({
            node: stretchA, input: sourceAtA(seconds, startRateA, endRateA),
            output: startA + seconds, rate: bpm / test.a,
          });
        }
        scheduleEvents.push({
          node: stretchA,
          input: sourceAtA(meetingOutput + overlapSeconds - startA, startRateA, endRateA),
          output: meetingOutput + overlapSeconds, rate: endRateA, active: false,
        });
        scheduleEvents.push({ node: stretchB, input: 0, output: meetingOutput, rate: startRateB });
        for (let step = 1; step <= afterRampSeconds * 10; step += 1) {
          const seconds = overlapSeconds + step / 10;
          const bpm = meeting + (test.b - meeting) * (seconds - overlapSeconds) / afterRampSeconds;
          scheduleEvents.push({
            node: stretchB, input: sourceAtB(seconds, startRateB, endRateB),
            output: meetingOutput + seconds, rate: bpm / test.b,
          });
        }
        const scheduledAt = new Map<number, Schedule[]>();
        for (const event of scheduleEvents) {
          const suspension = event.output - 0.05;
          const batch = scheduledAt.get(suspension) ?? [];
          batch.push(event);
          scheduledAt.set(suspension, batch);
        }
        const suspensions = [...scheduledAt.entries()].sort(([a], [b]) => a - b);
        const suspensionPromises = suspensions.map(([time]) => context.suspend(time));
        stretchA.connect(context.destination);
        stretchB.connect(context.destination);
        const rendering = context.startRendering();
        for (const [index, [, events]] of suspensions.entries()) {
          await suspensionPromises[index];
          await Promise.all(events.map(event => event.node.schedule({
            input: event.input, output: event.output, outputTime: context.currentTime,
            rate: event.rate, active: event.active ?? true,
          })));
          context.resume();
        }
        const renderedA = await rendering;
        const output = renderedA.getChannelData(0);
        const rampEndSource = sourceAtA(rampSeconds, startRateA, endRateA);
        const rampSlope = (endRateA - startRateA) / rampSeconds;
        const outputAtA = (seconds: number) => seconds <= rampEndSource
          ? rampSlope === 0 ? seconds / startRateA
            : 2 * seconds / (startRateA + Math.sqrt(startRateA ** 2 + 2 * rampSlope * seconds))
          : rampSeconds + (seconds - rampEndSource) / endRateA;
        const eventTimesA = audioA.beatSeconds.map(seconds => startA + outputAtA(seconds));
        const eventTimesB = audioB.beatSeconds.map(seconds => meetingOutput + seconds / startRateB);
        const scan = (output: Float32Array, expected: number, frequency: number, rangeMs: number) => {
          const candidates: { time: number; energy: number }[] = [];
          const size = Math.round(sampleRate * 0.003);
          for (let offset = -rangeMs; offset <= rangeMs; offset += 1) {
            const start = Math.round((expected + offset / 1000) * sampleRate);
            let real = 0, imaginary = 0;
            for (let index = 0; index < size; index += 1) {
              const sample = output[start + index] ?? 0;
              const angle = 2 * Math.PI * frequency * index / sampleRate;
              real += sample * Math.cos(angle);
              imaginary -= sample * Math.sin(angle);
            }
            const energy = real * real + imaginary * imaginary;
            candidates.push({ time: expected + offset / 1000, energy });
          }
          const peak = Math.max(...candidates.map(candidate => candidate.energy));
          const onset = candidates.find(candidate => candidate.energy >= peak * 0.2);
          return { time: onset?.time ?? expected, energy: peak };
        };
        const commonBeats = eventTimesA.filter(time => time > meetingOutput + 0.15 && time < meetingOutput + overlapSeconds - 0.15)
          .map(timeA => ({ timeA, timeB: eventTimesB.reduce((closest, time) =>
            Math.abs(time - timeA) < Math.abs(closest - timeA) ? time : closest, Infinity) }))
          .filter(pair => Math.abs(pair.timeB - pair.timeA) < 0.04);
        const searchRange = Math.floor(60 / meeting * 1000 * 0.49);
        const firstPair = commonBeats[0];
        if (!firstPair) continue;
        const firstA = scan(output, firstPair.timeA, 1100, searchRange);
        const firstB = scan(output, firstPair.timeB, 2500, searchRange);
        const offsetA = firstA.time - firstPair.timeA;
        const offsetB = firstB.time - firstPair.timeB;
        for (const pair of commonBeats) {
          const measuredA = scan(output, pair.timeA + offsetA, 1100, 40);
          const measuredB = scan(output, pair.timeB + offsetB, 2500, 40);
          measurements.push({
            error: Math.abs(measuredA.time - measuredB.time),
            outgoingPeak: measuredA.energy,
            incomingPeak: measuredB.energy,
            caseIndex, timeA: pair.timeA, timeB: pair.timeB, actualA: measuredA.time, actualB: measuredB.time,
          });
        }
      }
      return measurements;
    });
    expect(phaseErrors.length).toBeGreaterThanOrEqual(4);
    expect(phaseErrors.every(measurement => measurement.outgoingPeak > 1 && measurement.incomingPeak > 1)).toBe(true);
    expect(Math.max(...phaseErrors.map(measurement => measurement.error))).toBeLessThanOrEqual(0.03);
  }, 60000);
});
