// The one cue-beep voice, shared by class playback (player.ts) and the editor's audition (audio-preview.ts).
export const BEEP_HZ = 880;
export const BEEP_PEAK = 0.3;
export const BEEP_ATTACK_SECONDS = 0.005;
export const BEEP_SECONDS = 0.08;
const BEEP_STOP_SECONDS = 0.085;
/** Final output trim of the class mix; an audition at volume v is scaled by this so it sounds like class playback. */
export const OUTPUT_BUS_GAIN = 0.65;

/** Schedules one beep at `when` into `destination`; the caller owns cleanup via the returned nodes. */
export function startCueBeep(context: AudioContext, destination: AudioNode, when: number): { oscillator: OscillatorNode; gain: GainNode } {
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.frequency.value = BEEP_HZ;
  oscillator.connect(gain);
  gain.connect(destination);
  gain.gain.setValueAtTime(0, when);
  gain.gain.linearRampToValueAtTime(BEEP_PEAK, when + BEEP_ATTACK_SECONDS);
  gain.gain.linearRampToValueAtTime(0, when + BEEP_SECONDS);
  oscillator.start(when);
  oscillator.stop(when + BEEP_STOP_SECONDS);
  return { oscillator, gain };
}
