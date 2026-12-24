import { describe, expect, it } from 'vitest';
import { buildFilterGraph, distributeBeatSeconds } from '@/providers/media/video-compositor';
import type { VideoBeat } from '@/providers/media/types';

/**
 * The two pure halves of the deterministic renderer.
 *
 * ffmpeg itself is not invoked here: it is absent on most development machines
 * and a test that shells out would pass or fail for reasons unrelated to this
 * code. What is covered is everything that decides WHAT ffmpeg is asked to do,
 * which is where a mistake produces a silently wrong advert rather than a
 * visible crash.
 */
function beat(seconds: number, onScreen = 'Shop now'): VideoBeat {
  return { beat: 'hook', seconds, visual: 'product on a plain background', voiceover: 'Try it', onScreen };
}

const FPS = 24;

/** Durations must land on whole frames or the segments drift as they concatenate. */
function isWholeFrames(seconds: number): boolean {
  return Math.abs(seconds * FPS - Math.round(seconds * FPS)) < 1e-9;
}

describe('distributeBeatSeconds', () => {
  /**
   * The behaviour that matters most: the AI writes beat lengths that rarely add
   * up to the duration it was asked for, so they are proportions, not seconds.
   * Trusting them would ship a 23-second clip as a 15-second advert and the
   * platform that commissioned the length would reject it.
   */
  it('always totals the commissioned duration', () => {
    const cases: [VideoBeat[], number][] = [
      [[beat(5), beat(5), beat(5)], 15],
      [[beat(10), beat(10), beat(10)], 15],
      [[beat(2), beat(3), beat(9), beat(6)], 30],
      [[beat(1), beat(1)], 60],
      [[beat(7)], 15],
    ];

    for (const [beats, duration] of cases) {
      const segments = distributeBeatSeconds(beats, duration);
      const total = segments.reduce((sum, seconds) => sum + seconds, 0);
      expect(Math.abs(total - duration)).toBeLessThan(0.05);
    }
  });

  it('lands every segment on a whole frame', () => {
    for (const seconds of distributeBeatSeconds([beat(2), beat(3), beat(9)], 15)) {
      expect(isWholeFrames(seconds)).toBe(true);
    }
  });

  it('keeps proportions rather than flattening them', () => {
    const [short, long] = distributeBeatSeconds([beat(2), beat(8)], 30);
    expect(long).toBeGreaterThan(short!);
  });

  /**
   * A beat under about a second and a half cannot be read, so it is raised --
   * and the time has to come out of the longer beats, not out of thin air.
   */
  it('raises an unreadably short beat without overrunning', () => {
    const segments = distributeBeatSeconds([beat(0.2), beat(20)], 15);
    expect(segments[0]).toBeGreaterThanOrEqual(1.5);
    expect(segments.reduce((sum, s) => sum + s, 0)).toBeCloseTo(15, 1);
  });

  it('splits evenly when the beat sheet carries no usable lengths', () => {
    const segments = distributeBeatSeconds([beat(0), beat(Number.NaN), beat(-4)], 15);
    expect(segments).toHaveLength(3);
    for (const seconds of segments) expect(seconds).toBeCloseTo(5, 2);
  });

  it('caps the number of stills so each beat stays readable', () => {
    const many = Array.from({ length: 12 }, () => beat(3));
    expect(distributeBeatSeconds(many, 30)).toHaveLength(6);
  });

  it('falls back to an even split when the minimum cannot fit', () => {
    // Six beats cannot each hold 1.5s inside 6 seconds; clamping would produce
    // a 9-second clip billed as 6.
    const segments = distributeBeatSeconds(Array.from({ length: 6 }, () => beat(1)), 6);
    expect(segments.reduce((sum, s) => sum + s, 0)).toBeCloseTo(6, 1);
  });

  it('handles an empty beat sheet as a single still', () => {
    expect(distributeBeatSeconds([], 15)).toEqual([15]);
  });
});

describe('buildFilterGraph', () => {
  const dimensions = { width: 1080, height: 1920 };

  it('gives every still its own zoompan segment and concatenates them', () => {
    const graph = buildFilterGraph([5, 5, 5], dimensions, { silentAudio: true });

    expect(graph).toContain('[0:v]');
    expect(graph).toContain('[1:v]');
    expect(graph).toContain('[2:v]');
    expect(graph).toContain('concat=n=3:v=1:a=0[v]');
    expect(graph).toContain('[v0][v1][v2]concat');
  });

  /**
   * `d` is in OUTPUT frames. Getting it wrong is the failure that looks like
   * success: the render completes and the advert is the wrong length.
   */
  it('expresses each beat as its frame count', () => {
    const graph = buildFilterGraph([5, 2.5], dimensions, { silentAudio: true });
    expect(graph).toContain(`d=${5 * FPS}`);
    expect(graph).toContain(`d=${Math.round(2.5 * FPS)}`);
  });

  it('renders at the requested dimensions', () => {
    const graph = buildFilterGraph([5], dimensions, { silentAudio: true });
    expect(graph).toContain('s=1080x1920');
  });

  /**
   * zoompan jitters on whole pixels when it zooms a frame already at the output
   * size, so the still is scaled up first and sampled back down.
   */
  it('oversamples before zooming', () => {
    const graph = buildFilterGraph([5], dimensions, { silentAudio: true });
    expect(graph).toContain('scale=2160:3840');
  });

  it('squares the pixel aspect so players do not stretch the result', () => {
    expect(buildFilterGraph([5], dimensions, { silentAudio: true })).toContain('setsar=1');
  });

  it('adds a silent track only when there is no voice-over', () => {
    expect(buildFilterGraph([5], dimensions, { silentAudio: true })).toContain('anullsrc');
    expect(buildFilterGraph([5], dimensions, { silentAudio: false })).not.toContain('anullsrc');
  });

  it('keeps the push-in slight enough to read as a camera, not a zoom', () => {
    const graph = buildFilterGraph([5], dimensions, { silentAudio: false });
    const limit = /min\(zoom\+([\d.]+),([\d.]+)\)/.exec(graph);
    expect(limit).not.toBeNull();
    // A 10% push over a beat is movement; 50% would be a lurch.
    expect(Number(limit?.[2])).toBeLessThanOrEqual(1.15);
  });
});
