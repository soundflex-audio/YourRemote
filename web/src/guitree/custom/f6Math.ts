/**
 * F6 / F6-RTA dynamic EQ curve math.
 *
 * Curve model:
 * - Warped bandpass / Bell / LowShelf / HighShelf magnitude evaluation for bands 1..6
 * - 1st..4th-order Butterworth HPF/LPF biquad cascade for bands 7..8
 * - 400-point log-frequency grid (`x = floor(k * 1000 / 399)`)
 * - Short Y encoding: `y = round((log10(max(0.001, mag)) * 1111.111111111111 + 1000) * 0.5)`
 *
 * Kept DOM/React-free so both `F6GraphWidget` and the out-of-band Node curve verifier
 * (`tools/web-capture/verify-curves.mjs`) execute the exact same math.
 */

export const F6_NUM_POINTS = 400;
export const F6_DEFAULT_MIN_FREQ = 15.625;
export const F6_DEFAULT_MAX_FREQ = 21357.437;
export const F6_DEFAULT_FREQS: ReadonlyArray<number> = [45, 135, 360, 1000, 3000, 8000];

/** 0 = Low Shelf, 1 = Bell, 2 = High Shelf (matches `PARAM_BAND_i_EQUALIZER_TYPE`). */
export type F6EqType = 0 | 1 | 2;

export interface F6BandInput {
  enabled: boolean;
  type: F6EqType;
  freq: number;
  q: number;
  gainDb: number;
  rangeDb?: number;
}

export interface F6CutInput {
  enabled: boolean;
  freq: number;
  /** 0 = 6 dB/oct (1st order), 1 = 12 dB/oct (2nd), 2 = 18 dB/oct (3rd), 3 = 24 dB/oct (4th). */
  slopeIdx: number;
}

export interface F6CurveInputs {
  bands: ReadonlyArray<F6BandInput>;
  hpf: F6CutInput;
  lpf: F6CutInput;
  bypassed?: boolean;
}

export interface F6CurveOptions {
  sampleRate?: number;
  minFreq?: number;
  maxFreq?: number;
}

export interface F6PipeCurve {
  top: Array<[number, number]>;
  bottom: Array<[number, number]>;
  rangeTop?: Array<[number, number]>;
  rangeBottom?: Array<[number, number]>;
}

export interface F6CurvesOutput {
  /** Bands 1..6 (`PARAM_BAND_1_FRQ`..`PARAM_BAND_6_FRQ`) in native 0..1000 short coordinates. */
  bands: F6PipeCurve[];
  /** Band 7 HPF (`PARAM_BAND_7_FRQ`) in native 0..1000 short coordinates. */
  hpf: F6PipeCurve;
  /** Band 8 LPF (`PARAM_BAND_8_FRQ`) in native 0..1000 short coordinates. */
  lpf: F6PipeCurve;
  /** Combined total response (`PARAM_GRAPH_ATTN`) in native 0..1000 short coordinates. */
  total: Array<[number, number]>;
}

const TWO_PI = 6.283185307179586;
const PI = 3.141592653589793;
const DB_TO_SHORT_SCALE = 1111.111111111111; // 20000 / 18

export function translateFrequency(freqHz: number, sampleRate: number): number {
  return Math.min(freqHz / sampleRate, 0.49999999) * TWO_PI;
}

/** Compute warped bandpass parameters `(cos(w0), alpha)` for a center frequency and Q. */
export function calcWarpedBandpassParams(
  fc: number,
  fs: number,
  q: number,
): { w0: number; warpedQ: number } {
  const safeQ = Math.max(1e-6, q);
  const invQ = 1.0 / safeQ;
  const fs2 = fs + fs;
  const root = Math.sqrt(invQ * invQ + 4.0);
  const wLow = Math.tan(((root - invQ) * (fc * 0.5) * TWO_PI) / fs * 0.5) * fs2;
  const w0 = Math.tan((fc * TWO_PI) / fs * 0.5) * fs2;
  const denom = Math.abs((w0 * w0) / wLow - wLow);
  const warpedQ = denom > 1e-12 ? w0 / denom : safeQ;
  return { w0, warpedQ };
}

/** Compute bands 1..6 base filter coefficients (`a4[0..4]`). */
export function computeF6BandBaseCoefs(
  fc: number,
  fs: number,
  q: number,
): [number, number, number, number, number] {
  const { w0, warpedQ } = calcWarpedBandpassParams(fc, fs, q);
  const k = (w0 * 0.5) / fs;
  const k2 = k * k;
  const kOverQ = k / warpedQ;
  return [1.0, kOverQ, k2, kOverQ, k2];
}

/** Evaluate bands 1..6 Bell/Shelf linear magnitude `|H(e^{jw})|`. */
export function evalF6BandMag(
  cos1: number,
  sin1: number,
  cos2: number,
  sin2: number,
  a4: readonly [number, number, number, number, number],
  linearGain: number,
  eqType: F6EqType,
): number {
  let v9 = 1.0;
  let v10 = 1.0;
  let v11 = 1.0;
  let v12 = 1.0;
  let v13 = 1.0;
  let v14 = 1.0;

  if (eqType === 0) {
    v12 = Math.sqrt(linearGain);
    v11 = 1.0 / v12;
    v10 = Math.sqrt(v12);
    v14 = 1.0 / v10;
  } else if (eqType === 1) {
    v10 = Math.sqrt(linearGain);
    v14 = 1.0 / v10;
  } else if (eqType === 2) {
    v9 = Math.sqrt(linearGain);
    v13 = 1.0 / v9;
    v10 = Math.sqrt(v9);
    v14 = 1.0 / v10;
  }

  const v16 = v14 * a4[3];
  const v17 = v12 * a4[2];
  const v18 = v9 * a4[0];
  const v19 = v11 * a4[4];
  const v20 = v10 * a4[1];

  const v21 = v19 + v13;
  const v22 = v17 + v18;
  const invDen = 1.0 / (v21 + v16);

  const b0 = (v22 + v20) * invDen;
  const b1 = 2.0 * (v17 - v18) * invDen;
  const b2 = (v22 - v20) * invDen;
  const a1 = 2.0 * (v19 - v13) * invDen;
  const a2 = (v21 - v16) * invDen;

  const numRe = b0 + b1 * cos1 + b2 * cos2;
  const numIm = b1 * sin1 + b2 * sin2;
  const denRe = 1.0 + a1 * cos1 + a2 * cos2;
  const denIm = a1 * sin1 + a2 * sin2;

  const denSq = denRe * denRe + denIm * denIm;
  if (denSq <= 1e-30) return 1.0;
  return Math.sqrt((numRe * numRe + numIm * numIm) / denSq);
}

interface CutBiquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/** Compute bands 7..8 Butterworth 1st..4th-order HPF/LPF biquad cascade. */
export function computeF6CutBiquads(
  fc: number,
  fs: number,
  order: number,
  isLpf: boolean,
): [CutBiquad, CutBiquad] {
  const n = Math.max(1, Math.min(4, Math.round(order)));
  const clampedFc = Math.max(1, Math.min(fs * 0.495, fc));
  const c = 1.0 / Math.tan((clampedFc * PI) / fs);
  const c2 = c * c;

  const sections: CutBiquad[] = [];
  const evenPairs = Math.floor(n / 2);

  for (let k = 0; k < evenPairs; k++) {
    const cosTerm = Math.cos(((2 * k + n + 1) * PI) / (2 * n));
    const v27 = -2.0 * cosTerm * c;
    const inv = 1.0 / (c2 + 1.0 + v27);
    const a1 = 2.0 * (1.0 - c2) * inv;
    const a2 = (c2 + 1.0 - v27) * inv;
    if (isLpf) {
      sections.push({ b0: inv, b1: 2.0 * inv, b2: inv, a1, a2 });
    } else {
      sections.push({ b0: c2 * inv, b1: -2.0 * c2 * inv, b2: c2 * inv, a1, a2 });
    }
  }

  if ((n & 1) !== 0) {
    const inv = 1.0 / (c2 + 1.0 + 2.0 * c);
    const a1 = 2.0 * (1.0 - c2) * inv;
    const a2 = (c2 + 1.0 - 2.0 * c) * inv;
    if (isLpf) {
      sections.push({
        b0: (1.0 + c) * inv,
        b1: 2.0 * inv,
        b2: (1.0 - c) * inv,
        a1,
        a2,
      });
    } else {
      sections.push({
        b0: (c2 + c) * inv,
        b1: -2.0 * c2 * inv,
        b2: (c2 - c) * inv,
        a1,
        a2,
      });
    }
  }

  while (sections.length < 2) {
    sections.push({ b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 });
  }
  return [sections[0], sections[1]];
}

function evalTwoBiquadsMag(
  cos1: number,
  sin1: number,
  cos2: number,
  sin2: number,
  s0: CutBiquad,
  s1: CutBiquad,
): number {
  const n0Re = s0.b0 + s0.b1 * cos1 + s0.b2 * cos2;
  const n0Im = s0.b1 * sin1 + s0.b2 * sin2;
  const d0Re = 1.0 + s0.a1 * cos1 + s0.a2 * cos2;
  const d0Im = s0.a1 * sin1 + s0.a2 * sin2;

  const n1Re = s1.b0 + s1.b1 * cos1 + s1.b2 * cos2;
  const n1Im = s1.b1 * sin1 + s1.b2 * sin2;
  const d1Re = 1.0 + s1.a1 * cos1 + s1.a2 * cos2;
  const d1Im = s1.a1 * sin1 + s1.a2 * sin2;

  const numRe = n1Re * n0Re - n1Im * n0Im;
  const numIm = n1Re * n0Im + n1Im * n0Re;
  const denRe = d1Re * d0Re - d1Im * d0Im;
  const denIm = d1Re * d0Im + d1Im * d0Re;

  const denSq = denRe * denRe + denIm * denIm;
  if (denSq <= 1e-30) return 1.0;
  return Math.sqrt((numRe * numRe + numIm * numIm) / denSq);
}

/** Encode linear magnitude to F6 short Y coordinate (`0..1000`, `500 = 0 dB`). */
export function f6MagToShortY(mag: number): number {
  return Math.round((Math.log10(Math.max(0.001, mag)) * DB_TO_SHORT_SCALE + 1000.0) * 0.5);
}

/** Build the 400-point F6 log-frequency grid. */
function buildF6Grid(sampleRate: number, minFreq: number, maxFreq: number) {
  const xs = new Int16Array(F6_NUM_POINTS);
  const cos1 = new Float64Array(F6_NUM_POINTS);
  const sin1 = new Float64Array(F6_NUM_POINTS);
  const cos2 = new Float64Array(F6_NUM_POINTS);
  const sin2 = new Float64Array(F6_NUM_POINTS);
  const ratio = maxFreq / minFreq;
  const step = 1000.0 / (F6_NUM_POINTS - 1);

  for (let k = 0; k < F6_NUM_POINTS; k++) {
    const state = k * step;
    const xInt = Math.floor(state);
    xs[k] = xInt;
    const freq = minFreq * Math.pow(ratio, xInt / 1000.0);
    const w = translateFrequency(freq, sampleRate);
    cos1[k] = Math.cos(-w);
    sin1[k] = Math.sin(-w);
    cos2[k] = Math.cos(-2.0 * w);
    sin2[k] = Math.sin(-2.0 * w);
  }
  return { xs, cos1, sin1, cos2, sin2 };
}

const gridCache = new Map<string, ReturnType<typeof buildF6Grid>>();

function getCachedF6Grid(sampleRate: number, minFreq: number, maxFreq: number) {
  const key = `${sampleRate}:${minFreq}:${maxFreq}`;
  let g = gridCache.get(key);
  if (!g) {
    g = buildF6Grid(sampleRate, minFreq, maxFreq);
    gridCache.set(key, g);
  }
  return g;
}

/**
 * Compute all 8 native `F6` per-band curves (`PARAM_BAND_1_FRQ`..`PARAM_BAND_8_FRQ`)
 * and the combined static EQ response (`PARAM_GRAPH_ATTN`) in native `0..1000` short coordinates.
 */
export function computeF6Curves(
  inputs: F6CurveInputs,
  options?: F6CurveOptions,
): F6CurvesOutput {
  const fs = options?.sampleRate ?? 48000;
  const minFreq = options?.minFreq ?? F6_DEFAULT_MIN_FREQ;
  const maxFreq = options?.maxFreq ?? F6_DEFAULT_MAX_FREQ;
  const grid = getCachedF6Grid(fs, minFreq, maxFreq);

  const totalMag = new Float64Array(F6_NUM_POINTS);
  totalMag.fill(1.0);

  // Bands 1..6
  const bands: F6PipeCurve[] = [];
  for (let i = 0; i < 6; i++) {
    const b = inputs.bands[i];
    const linearGain = Math.pow(10, b.gainDb / 20);
    const a4 = computeF6BandBaseCoefs(b.freq, fs, b.q);
    const top: Array<[number, number]> = new Array(F6_NUM_POINTS);
    const bottom: Array<[number, number]> = new Array(F6_NUM_POINTS);

    const hasRange = b.enabled && b.rangeDb !== undefined && Math.abs(b.rangeDb) > 0.05;
    const rangeLinearGain = hasRange ? Math.pow(10, (b.gainDb + b.rangeDb!) / 20) : 1.0;
    const rangeTop: Array<[number, number]> | undefined = hasRange ? new Array(F6_NUM_POINTS) : undefined;
    const rangeBottom: Array<[number, number]> | undefined = hasRange ? new Array(F6_NUM_POINTS) : undefined;

    for (let k = 0; k < F6_NUM_POINTS; k++) {
      const x = grid.xs[k];
      const mag = evalF6BandMag(
        grid.cos1[k],
        grid.sin1[k],
        grid.cos2[k],
        grid.sin2[k],
        a4,
        linearGain,
        b.type,
      );
      const y = f6MagToShortY(mag);
      if (linearGain < 1.0) {
        top[k] = [x, 500];
        bottom[k] = [x, y];
      } else {
        top[k] = [x, y];
        bottom[k] = [x, 500];
      }
      if (b.enabled && !inputs.bypassed) {
        totalMag[k] *= mag;
      }
      if (hasRange && rangeTop && rangeBottom) {
        const rMag = evalF6BandMag(
          grid.cos1[k],
          grid.sin1[k],
          grid.cos2[k],
          grid.sin2[k],
          a4,
          rangeLinearGain,
          b.type,
        );
        const ry = f6MagToShortY(rMag);
        rangeTop[k] = [x, Math.max(y, ry)];
        rangeBottom[k] = [x, Math.min(y, ry)];
      }
    }
    bands.push({ top, bottom, rangeTop, rangeBottom });
  }

  // Band 7 (HPF) & Band 8 (LPF)
  const buildCut = (cut: F6CutInput, isLpf: boolean): F6PipeCurve => {
    const [s0, s1] = computeF6CutBiquads(cut.freq, fs, cut.slopeIdx + 1, isLpf);
    const top: Array<[number, number]> = new Array(F6_NUM_POINTS);
    const bottom: Array<[number, number]> = new Array(F6_NUM_POINTS);
    for (let k = 0; k < F6_NUM_POINTS; k++) {
      const x = grid.xs[k];
      const mag = evalTwoBiquadsMag(grid.cos1[k], grid.sin1[k], grid.cos2[k], grid.sin2[k], s0, s1);
      const y = f6MagToShortY(mag);
      top[k] = [x, 500];
      bottom[k] = [x, y];
      if (cut.enabled && !inputs.bypassed) {
        totalMag[k] *= mag;
      }
    }
    return { top, bottom };
  };

  const hpf = buildCut(inputs.hpf, false);
  const lpf = buildCut(inputs.lpf, true);

  const total: Array<[number, number]> = new Array(F6_NUM_POINTS);
  for (let k = 0; k < F6_NUM_POINTS; k++) {
    total[k] = [grid.xs[k], f6MagToShortY(totalMag[k])];
  }

  return { bands, hpf, lpf, total };
}
