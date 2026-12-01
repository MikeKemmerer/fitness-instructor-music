import { describe, expect, it } from 'vitest';
import { newRoutine, recommendedBeatmatchRampSeconds, type Track } from '../shared/routine';
import { planBeatmatchTransition, plannedTrackDuration, routinePlan, routineTiming, transitionOverlap } from '../frontend/src/routine-timing';

const track = (id: string, bpm: number, targetBpm?: number, duration = 60): Track => ({
  id, title: id, duration, bpm, ...(targetBpm === undefined ? {} : { targetBpm }),
  firstBeat: 1, bodyArea: '', cues: [],
});

describe('tempo-aware routine planning', () => {
  it('keeps source duration when target tempo is empty or unavailable and scales duration by source/target ratio', () => {
    expect(plannedTrackDuration(track('native', 120))).toBe(60);
    expect(plannedTrackDuration({ ...track('unknown', 120), bpm: undefined })).toBe(60);
    expect(plannedTrackDuration(track('slower', 120, 100))).toBe(72);
    expect(plannedTrackDuration(track('faster', 120, 150))).toBe(48);
  });

  it('updates raw and faded duration estimates at target tempos while retaining fixed crossfade length', () => {
    const routine = newRoutine();
    routine.crossfadeMode = 'fixed';
    routine.crossfade = 4;
    routine.tracks = [track('out', 120, 100), track('in', 100)];
    expect(routineTiming(routine, () => undefined)).toMatchObject({
      raw: 132, withFades: 128, estimated: false,
    });
    const segments = routinePlan(routine, () => undefined).segments;
    expect(segments[0]?.duration).toBe(72);
    expect(segments[1]?.start).toBe(68);
    expect(segments[1]?.crossfade).toBe(4);
  });

  it('uses the recommendation or manual override to extend direct-song overlap and exposes midpoint inputs', () => {
    const outgoing = { ...track('out', 100, 105), after: { mode: 'none' as const, beatmatch: {} } };
    const incoming = track('in', 110);
    expect(recommendedBeatmatchRampSeconds(outgoing, incoming)).toBe(6);
    expect(planBeatmatchTransition(outgoing, incoming, 3, 60, 60)).toEqual({
      recommendedRampSeconds: 6, rampSeconds: 6, midpointBpm: 107.5,
      overlapSeconds: 6 + 60 / 107.5,
    });
    outgoing.after.beatmatch = { rampSeconds: 10 };
    expect(planBeatmatchTransition(outgoing, incoming, 3, 60, 60)?.overlapSeconds).toBe(10 + 60 / 107.5);
    expect(transitionOverlap(10, 12, 14)).toBe(6);
  });

  it('uses zero ramp for equal tempos, clamps ramp overlap to available half-track space, and ignores ramps across filler', () => {
    const equal: Track = { ...track('out', 100), after: { mode: 'none', beatmatch: {} } };
    expect(planBeatmatchTransition(equal, track('in', 100), 2, 20, 20)).toMatchObject({
      recommendedRampSeconds: 0, rampSeconds: 0, overlapSeconds: 2.6,
    });
    equal.after!.beatmatch = { rampSeconds: 12 };
    expect(planBeatmatchTransition(equal, track('tiny', 100, undefined, 8), 2, 10, 8)?.overlapSeconds).toBe(4);

    const routine = newRoutine();
    routine.crossfadeMode = 'fixed';
    routine.crossfade = 2;
    routine.tracks = [equal, track('next', 100)];
    equal.after = { mode: 'custom', filler: { ...routine.filler, mode: 'timed', seconds: 5 }, beatmatch: { rampSeconds: 12 } };
    const plan = routinePlan(routine, () => undefined);
    expect(plan.segments.filter(segment => segment.kind === 'song')[1]).not.toHaveProperty('beatmatch');
    expect(plan.segments[1]?.kind).toBe('filler');
  });

  it('returns unavailable recommendations for missing effective tempo data', () => {
    expect(recommendedBeatmatchRampSeconds({}, {})).toBeUndefined();
    expect(planBeatmatchTransition({ after: { beatmatch: {} } }, {}, 4)).toBeUndefined();
    expect(transitionOverlap(Number.NaN, 20, 20)).toBe(0);
    const invalidOverride: Track = { ...track('bad', 100), after: { mode: 'none', beatmatch: { rampSeconds: 31 } } };
    expect(planBeatmatchTransition(invalidOverride, track('next', 110), 4)).toBeUndefined();
  });
});
