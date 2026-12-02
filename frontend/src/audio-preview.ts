import type { AudioPreview, PreviewState } from '../../shared/preview-contract';
import type { Track } from '../../shared/routine';
import { getTrackBlob, MAX_DECODED_BYTES, MAX_TRACK_SECONDS } from './offline';
import { getFillerBuffer } from './filler-audio';
import { constantTempoMap, renderTempoTrack } from './tempo-stretch';
import { registerRuntimePcm, reserveRuntimePcm } from './native-audio';
import { OUTPUT_BUS_GAIN, startCueBeep } from './cue-beep';

/** Additive live-editing controls; Horton's AudioPreview contract should adopt these exact names. */
export interface LiveAudioPreview extends AudioPreview {
  /** Smoothly changes the level of the preview that is playing now (linear 0..1.5); no-op while idle. */
  setLevel(gain: number): void;
  /** Retargets the playing track's playback tempo (debounced pitch-preserved re-render); undefined = original tempo. */
  setTargetBpm(bpm: number | undefined): void;
  /** Auditions one cue beep at a linear volume 0..1 without touching any playing preview. */
  playBeep(volume: number): void;
}

const RETARGET_DEBOUNCE_MS = 250;
const SWAP_LEAD_SECONDS = 0.02;
const SWAP_CROSSFADE_SECONDS = 0.04;
const MAX_TEMPO_ADJUSTMENT = 0.2;

const idleState = (): PreviewState => ({
  kind: 'idle', trackId: null, playing: false, loading: false,
  elapsed: 0, duration: 0, error: null,
});

export function createAudioPreview(onStart?: () => void): LiveAudioPreview {
  let state = idleState();
  // The decoded source, and the buffer that is actually playing (the source itself, or its tempo render).
  let decoded: AudioBuffer | null = null;
  let trackBpm: number | undefined;
  let desiredBpm: number | undefined;
  // Playback rate (source seconds per output second) and leading render padding of `buffer`.
  let playRate = 1;
  let renderOffset = 0;
  let session = 0;
  let renderGeneration = 0;
  let renderChain: Promise<void> = Promise.resolve();
  let retargetTimer: ReturnType<typeof setTimeout> | null = null;
  const unregisterPcm = registerRuntimePcm(() => [decoded, buffer].filter((value): value is AudioBuffer => !!value));
  let context: AudioContext | null = null;
  let buffer: AudioBuffer | null = null;
  let source: AudioBufferSourceNode | null = null;
  let gain: GainNode | null = null;
  let level: GainNode | null = null;
  let sourceGain = 1;
  let anchor = 0;
  let generation = 0;
  let disposed = false;
  let frame: number | null = null;
  let queue = Promise.resolve();
  const listeners = new Set<(value: PreviewState) => void>();
  const getState = (): PreviewState => ({
    ...state,
    elapsed: state.playing && context ?
      Math.min(state.duration, state.elapsed + Math.max(0, context.currentTime - anchor) * playRate) : state.elapsed,
  });
  const emit = () => { for (const listener of listeners) listener(getState()); };
  const clearRetarget = () => {
    if (retargetTimer !== null) clearTimeout(retargetTimer);
    retargetTimer = null;
    renderGeneration++;
  };

  function release(): void {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (source) {
      source.onended = null;
      try { source.stop(); } catch {}
      source.disconnect();
      source.buffer = null;
    }
    gain?.disconnect();
    level?.disconnect();
    source = null;
    gain = null;
    level = null;
  }

  function pause(): void {
    generation++;
    clearRetarget();
    state = { ...getState(), playing: false, loading: false };
    release();
    if (state.kind === 'filler') { buffer = null; playRate = 1; renderOffset = 0; }
    emit();
  }

  function stop(): void {
    generation++;
    session++;
    clearRetarget();
    release();
    buffer = null;
    decoded = null;
    trackBpm = desiredBpm = undefined;
    playRate = 1;
    renderOffset = 0;
    state = idleState();
    emit();
  }

  function audioContext(): AudioContext {
    if (context) return context;
    const Constructor = globalThis.AudioContext ??
      (globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Constructor) throw new Error('audio_unavailable');
    context = new Constructor({ sampleRate: 44100 });
    context.onstatechange = () => {
      if (state.playing && context?.state !== 'running') {
        pause();
        state.error = 'audio_interrupted';
        emit();
      }
    };
    return context;
  }

  function start(): void {
    if (!context || !buffer || disposed) return;
    release();
    source = context.createBufferSource();
    gain = context.createGain();
    level = context.createGain();
    level.gain.setValueAtTime(sourceGain, context.currentTime);
    source.buffer = buffer;
    source.loop = state.kind === 'filler';
    source.connect(level);
    level.connect(gain);
    gain.connect(context.destination);
    anchor = context.currentTime;
    const remaining = (state.duration - state.elapsed) / playRate;
    const fade = Math.min(0.01, remaining / 2);
    gain.gain.setValueAtTime(0, anchor);
    gain.gain.linearRampToValueAtTime(1, anchor + fade);
    gain.gain.setValueAtTime(1, anchor + remaining - fade);
    gain.gain.linearRampToValueAtTime(0, anchor + remaining);
    const active = source;
    source.onended = () => finished(active);
    source.start(anchor, state.kind === 'filler' ? state.elapsed % buffer.duration : state.elapsed / playRate + renderOffset);
    source.stop(anchor + remaining);
    state = { ...state, playing: true, loading: false, error: null };
    const tick = () => {
      if (!state.playing || disposed) return;
      emit();
      frame = requestAnimationFrame(tick);
    };
    tick();
  }

  function finished(active: AudioBufferSourceNode): void {
    if (source !== active) return;
    state = { ...state, playing: false, elapsed: state.duration };
    release();
    if (state.kind === 'filler') buffer = null;
    emit();
  }

  const desiredRate = (): number => {
    const valid = (bpm: number | undefined): bpm is number => bpm !== undefined && Number.isFinite(bpm) && bpm >= 40 && bpm <= 220;
    if (!valid(trackBpm) || !valid(desiredBpm)) return 1;
    const rate = desiredBpm / trackBpm;
    // Same adjustment limit as class playback; outside it (or when unchanged) the original tempo plays.
    return Math.abs(rate - 1) < 0.001 || Math.abs(rate - 1) > MAX_TEMPO_ADJUSTMENT ? 1 : rate;
  };
  const rateMatches = () => Math.abs(desiredRate() - playRate) < 1e-6;

  // Brings `buffer` to the desired tempo, rendering one constant-rate pitch-preserved copy at a time.
  // A newer call or a track change discards an in-flight render (it cannot be aborted mid-render).
  function applyRate(token: number): Promise<void> {
    const mine = ++renderGeneration;
    const live = () => mine === renderGeneration && token === session && !disposed;
    const run = renderChain.then(async () => {
      const original = decoded;
      if (!live() || !original) return;
      const rate = desiredRate();
      if (Math.abs(rate - playRate) < 1e-6) return;
      let next: { buffer: AudioBuffer; offset: number };
      if (rate === 1) next = { buffer: original, offset: 0 };
      else {
        const outputSeconds = original.duration / rate;
        const sampleRate = Number.isInteger(original.sampleRate) ? original.sampleRate : 44100;
        // The render copies the source samples and allocates its own output, on top of what is already resident.
        const bytes = (original.length + Math.ceil((outputSeconds + 0.2) * sampleRate)) * original.numberOfChannels * 4;
        const release = reserveRuntimePcm(bytes);
        try { next = await renderTempoTrack({ buffer: original }, constantTempoMap(original.duration, rate), outputSeconds); }
        finally { release(); }
      }
      if (!live()) return;
      adopt(next.buffer, next.offset, rate);
    });
    renderChain = run.catch(() => undefined);
    return run;
  }

  function adopt(next: AudioBuffer, offset: number, rate: number): void {
    if (state.playing) { swapVoice(next, offset, rate); return; }
    buffer = next;
    playRate = rate;
    renderOffset = offset;
  }

  // Replaces the sounding voice at the same musical position with a <=50 ms crossfade, mapping the
  // source position through the old and new playback rates.
  function swapVoice(next: AudioBuffer, offset: number, rate: number): void {
    if (!context || !source || !gain || !level) return;
    const now = context.currentTime;
    const switchAt = now + SWAP_LEAD_SECONDS;
    const at = Math.min(state.duration, state.elapsed + Math.max(0, switchAt - anchor) * playRate);
    const remaining = (state.duration - at) / rate;
    // Too close to the end to crossfade: let the current voice finish; the next start re-renders.
    if (remaining <= SWAP_CROSSFADE_SECONDS + 0.01) return;
    const outgoing = { source, gain, level };
    const incoming = context.createBufferSource();
    const envelope = context.createGain();
    const trim = context.createGain();
    trim.gain.setValueAtTime(sourceGain, now);
    incoming.buffer = next;
    incoming.connect(trim);
    trim.connect(envelope);
    envelope.connect(context.destination);
    const tail = Math.min(0.01, remaining / 2);
    envelope.gain.setValueAtTime(0, switchAt);
    envelope.gain.linearRampToValueAtTime(1, switchAt + SWAP_CROSSFADE_SECONDS);
    envelope.gain.setValueAtTime(1, switchAt + remaining - tail);
    envelope.gain.linearRampToValueAtTime(0, switchAt + remaining);
    outgoing.gain.gain.cancelScheduledValues(switchAt);
    outgoing.gain.gain.setValueAtTime(1, switchAt);
    outgoing.gain.gain.linearRampToValueAtTime(0, switchAt + SWAP_CROSSFADE_SECONDS);
    try { outgoing.source.stop(switchAt + SWAP_CROSSFADE_SECONDS); } catch {}
    outgoing.source.onended = () => {
      outgoing.source.onended = null;
      outgoing.source.disconnect();
      outgoing.level.disconnect();
      outgoing.gain.disconnect();
      outgoing.source.buffer = null;
    };
    incoming.start(switchAt, at / rate + offset);
    incoming.stop(switchAt + remaining);
    incoming.onended = () => finished(incoming);
    source = incoming;
    gain = envelope;
    level = trim;
    buffer = next;
    playRate = rate;
    renderOffset = offset;
    anchor = switchAt;
    state = { ...state, elapsed: at };
    emit();
  }

  function scheduleRetarget(): void {
    clearRetarget();
    if (!state.playing || rateMatches()) return;
    const token = session;
    retargetTimer = setTimeout(() => {
      retargetTimer = null;
      // A failed live render (for example the memory budget) leaves the current audio playing unchanged.
      void applyRate(token).catch(() => undefined);
    }, RETARGET_DEBOUNCE_MS);
  }

  async function playTrack(track: Track, startSeconds?: number): Promise<void> {
    if (disposed) return;
    const current = getState();
    const sameTrack = current.kind === 'track' && current.trackId === track.id;
    const elapsed = startSeconds ?? (sameTrack ? current.elapsed : 0);
    const token = ++generation;
    const owner = ++session;
    clearRetarget();
    release();
    if (!sameTrack) { buffer = null; decoded = null; playRate = 1; renderOffset = 0; }
    trackBpm = track.bpm;
    desiredBpm = track.targetBpm;
    state = {
      kind: 'track', trackId: track.id, playing: false, loading: true,
      elapsed: Number.isFinite(elapsed) ? Math.max(0, Math.min(track.duration, elapsed)) : 0,
      duration: track.duration, error: null,
    };
    emit();
    try {
      sourceGain = track.gain ?? 1;
      if (!Number.isFinite(sourceGain) || sourceGain < 0 || sourceGain > 1.5) throw new Error('invalid_audio_gain');
      onStart?.();
      const audio = audioContext();
      const resumed = audio.resume();
      const operation = queue.then(async () => {
        if (token !== generation || decoded) return;
        const blob = await getTrackBlob(track.id);
        if (token !== generation) return;
        if (!blob) throw new Error('missing_audio');
        const bytes = await blob.arrayBuffer();
        if (token !== generation) return;
        const fresh = await audio.decodeAudioData(bytes);
        if (token !== generation) return;
        if (!Number.isFinite(fresh.duration) || fresh.duration <= 0 || fresh.duration > MAX_TRACK_SECONDS ||
          Math.abs(fresh.duration - track.duration) > 0.1) throw new Error('audio_duration_mismatch');
        if (fresh.numberOfChannels < 1 || fresh.numberOfChannels > 2 ||
          fresh.length * fresh.numberOfChannels * 4 > MAX_DECODED_BYTES) throw new Error('audio_memory_limit');
        decoded = fresh;
        buffer = fresh;
        playRate = 1;
        renderOffset = 0;
      });
      queue = operation.catch(() => undefined);
      await Promise.all([resumed, operation]);
      if (token !== generation) return;
      if (audio.state !== 'running') throw new Error('audio_interrupted');
      // Match class playback: render the saved playback tempo before the first sample plays.
      for (let attempt = 0; attempt < 3 && !rateMatches(); attempt++) {
        await applyRate(owner);
        if (token !== generation) return;
      }
      if (state.elapsed >= state.duration) state.elapsed = 0;
      start();
    } catch (error) {
      if (token !== generation) return;
      generation++;
      release();
      buffer = null;
      decoded = null;
      playRate = 1;
      renderOffset = 0;
      state = { ...state, playing: false, loading: false, error: error instanceof Error ? error.message : 'audio_unavailable' };
      emit();
      throw error;
    }
  }

  return {
    playTrack,
    async playFiller(filler) {
      if (disposed) return;
      stop();
      const token = generation;
      state = { ...idleState(), kind: 'filler', loading: true, duration: 8 };
      emit();
      try {
        const snapshot = structuredClone(filler);
        sourceGain = snapshot.gain ?? 1;
        if (!Number.isFinite(sourceGain) || sourceGain < 0 || sourceGain > 1.5) throw new Error('invalid_audio_gain');
        onStart?.();
        const audio = audioContext();
        await Promise.all([audio.resume(), queue]);
        if (token !== generation) return;
        if (audio.state !== 'running') throw new Error('audio_interrupted');
        const prepared = await getFillerBuffer(audio, snapshot);
        if (token !== generation) return;
        if (audio.state !== 'running') throw new Error('audio_interrupted');
        buffer = prepared;
        start();
      } catch (error) {
        if (token !== generation) return;
        generation++;
        release();
        buffer = null;
        state = { ...state, loading: false, playing: false, error: error instanceof Error ? error.message : 'audio_unavailable' };
        emit();
        throw error;
      }
    },
    pause,
    stop,
    seek(seconds) {
      if (disposed || state.kind !== 'track' || !Number.isFinite(seconds)) return;
      const playing = state.playing;
      pause();
      state.elapsed = Math.max(0, Math.min(state.duration, seconds));
      if (playing && state.elapsed < state.duration) start();
      emit();
      scheduleRetarget();
    },
    setLevel(value) {
      if (disposed || state.kind === 'idle' || !Number.isFinite(value)) return;
      sourceGain = Math.min(1.5, Math.max(0, value));
      if (context && level) level.gain.setTargetAtTime(sourceGain, context.currentTime, 0.02);
    },
    setTargetBpm(bpm) {
      if (disposed) return;
      desiredBpm = bpm !== undefined && Number.isFinite(bpm) ? bpm : undefined;
      if (state.kind === 'track') scheduleRetarget();
    },
    playBeep(volume) {
      if (disposed || !Number.isFinite(volume)) return;
      const amount = Math.min(1, Math.max(0, volume));
      try {
        onStart?.();
        const audio = audioContext();
        void audio.resume().catch(() => undefined);
        // Independent of the preview voice graph so a playing preview is never touched.
        const trim = audio.createGain();
        trim.gain.setValueAtTime(amount * OUTPUT_BUS_GAIN, audio.currentTime);
        trim.connect(audio.destination);
        const { oscillator, gain: envelope } = startCueBeep(audio, trim, audio.currentTime);
        oscillator.onended = () => {
          oscillator.onended = null;
          oscillator.disconnect();
          envelope.disconnect();
          trim.disconnect();
        };
      } catch { /* audio unavailable: an audition beep has nothing to report */ }
    },
    getState,
    subscribe(listener) {
      listeners.add(listener);
      listener(getState());
      return () => { listeners.delete(listener); };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      unregisterPcm();
      listeners.clear();
      if (context) {
        context.onstatechange = null;
        void context.close().catch(() => undefined);
      }
    },
  };
}