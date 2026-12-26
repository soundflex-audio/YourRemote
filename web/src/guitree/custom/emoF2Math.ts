/**
 * EMO-F2 high-pass / low-pass filter curve math.
 *
 * Curve model:
 * - 100-point log-frequency Z-plane grid (`15.625 Hz .. 21357.44 Hz`)
 * - 1st-order + 2nd-order resonant cut sections (6/12/18 dB/oct HPF/LPF biquad pairs)
 * - 100-point short Y curve accumulator (scale `277.77777777777777`, mapping `-18..+18 dB` to `0..1000`)
 */

export const EMO_F2_NUM_POINTS = 100;
export const EMO_F2_MIN_FREQ = 15.625;
export const EMO_F2_MAX_FREQ = 21357.44;

const TWO_PI = 6.283185307179586;
/** IEEE-754 `0x40715C71C71C71C7` = `10 * (500 / 18)` (1000 units spans `-18..+18 dB`). */
const F2_LOG10_SCALE = 277.77777777777777;
const ATAN_HALF = Math.atan(0.5);

export interface WavesBiquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
  shift?: number;
}

export interface ZPlainAxesGrid {
  xs: Int16Array;
  cos1: Float64Array;
  sin1: Float64Array;
  cos2: Float64Array;
  sin2: Float64Array;
}

export interface EmoF2ChannelInput {
  hpfOn: boolean;
  hpfFreq: number;
  hpfQ: number;
  lpfOn: boolean;
  lpfFreq: number;
  lpfQ: number;
}

export function translateFrequency(freq: number, sampleRate: number): number {
  return Math.min(freq / sampleRate, 0.49999999) * TWO_PI;
}

export function ord1Ph(w: number): number {
  const c = Math.cos(w);
  if (c === 0.0) return 0.0;
  return (Math.sin(w) - 1.0) / c;
}

export function evalBiquadSqMag(
  cos1: number,
  sin1: number,
  cos2: number,
  sin2: number,
  bq: WavesBiquad,
): number {
  const scale = 1 << (bq.shift ?? 0);
  const numRe = (cos1 * bq.b1 + bq.b0 + cos2 * bq.b2) * scale;
  const numIm = (sin1 * bq.b1 + sin2 * bq.b2) * scale;
  const denRe = cos1 * bq.a1 + 1.0 + cos2 * bq.a2;
  const denIm = sin1 * bq.a1 + sin2 * bq.a2;
  return (numIm * numIm + numRe * numRe) / (denIm * denIm + denRe * denRe);
}

const zGridCache = new Map<string, ZPlainAxesGrid>();

export function buildZPlainAxesShort(
  numPoints: number,
  minFreq: number,
  maxFreq: number,
  sampleRate: number,
): ZPlainAxesGrid {
  const key = `${numPoints}:${minFreq}:${maxFreq}:${sampleRate}`;
  const cached = zGridCache.get(key);
  if (cached) return cached;

  const xs = new Int16Array(numPoints);
  const cos1 = new Float64Array(numPoints);
  const sin1 = new Float64Array(numPoints);
  const cos2 = new Float64Array(numPoints);
  const sin2 = new Float64Array(numPoints);

  const step = 1000.0 / (numPoints - 1);
  const ratio = maxFreq / minFreq;
  let state = 0.0;

  for (let k = 0; k < numPoints; k++) {
    const freq = minFreq * Math.pow(ratio, state / 1000.0);
    const w = translateFrequency(freq, sampleRate);
    cos1[k] = Math.cos(-w);
    sin1[k] = Math.sin(-w);
    cos2[k] = Math.cos(-2.0 * w);
    sin2[k] = Math.sin(-2.0 * w);
    xs[k] = Math.round(state);
    state += step;
  }

  const grid: ZPlainAxesGrid = { xs, cos1, sin1, cos2, sin2 };
  zGridCache.set(key, grid);
  return grid;
}

export function computeEmoF2CutPair(
  enabled: boolean,
  isHpf: boolean,
  freq: number,
  q: number,
  sampleRate: number,
): [WavesBiquad, WavesBiquad] {
  if (!enabled) {
    return [
      { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 },
      { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 },
    ];
  }
  const w = translateFrequency(freq, sampleRate);
  const v8 = Math.tan(ATAN_HALF / Math.max(0.05, q));
  const v9 = (1.0 - v8) / (v8 + 1.0);
  const p = ord1Ph(w);
  const inv = 1.0 / (p * p * v9 + 1.0);
  const c0 = p;
  const c1 = 2.0 * inv * p * (v9 + 1.0);
  const c2 = (p * p + v9) * inv;

  const sign = isHpf ? -1.0 : 1.0;
  const v11 = c0 * sign + c2;
  const bq0: WavesBiquad = {
    b0: 1.0,
    b1: sign,
    b2: 0.0,
    a1: c0,
    a2: 0.0,
  };
  const bq1: WavesBiquad = {
    b0: v11 * 0.5,
    b1: (c1 * c0 + 1.0 + (c2 * c0 + c1) * sign - v11) * (sign * 0.5),
    b2: v11 * 0.5,
    a1: c1,
    a2: c2,
  };
  return [bq0, bq1];
}

export function computeEmoF2Curve(
  ch: EmoF2ChannelInput,
  sampleRate = 48000,
  minFreq = EMO_F2_MIN_FREQ,
  maxFreq = EMO_F2_MAX_FREQ,
): Array<[number, number]> {
  const grid = buildZPlainAxesShort(EMO_F2_NUM_POINTS, minFreq, maxFreq, sampleRate);
  const [hpf0, hpf1] = computeEmoF2CutPair(ch.hpfOn, true, ch.hpfFreq, ch.hpfQ, sampleRate);
  const [lpf0, lpf1] = computeEmoF2CutPair(ch.lpfOn, false, ch.lpfFreq, ch.lpfQ, sampleRate);

  const pts: Array<[number, number]> = new Array(EMO_F2_NUM_POINTS);
  for (let k = 0; k < EMO_F2_NUM_POINTS; k++) {
    const c1 = grid.cos1[k];
    const s1 = grid.sin1[k];
    const c2 = grid.cos2[k];
    const s2 = grid.sin2[k];

    const hpfSq = evalBiquadSqMag(c1, s1, c2, s2, hpf0) * evalBiquadSqMag(c1, s1, c2, s2, hpf1);
    const lpfSq = evalBiquadSqMag(c1, s1, c2, s2, lpf0) * evalBiquadSqMag(c1, s1, c2, s2, lpf1);

    const dyHpf = Math.round(Math.log10(Math.max(1e-6, hpfSq)) * F2_LOG10_SCALE);
    const dyLpf = Math.round(Math.log10(Math.max(1e-6, lpfSq)) * F2_LOG10_SCALE);
    pts[k] = [grid.xs[k], 500 + dyHpf + dyLpf];
  }
  return pts;
}
