/**
 * EMO-Q4 4-band stereo/mono EQ curve math.
 *
 * Curve model:
 * - Per-band filter topologies: Bell (proportional-Q for `MQ4S`/`MQ4M`), Low/High Shelf,
 *   2nd-order Butterworth HP/LP, and Resonant Low/High Shelf
 * - 100-point Z-plane grid with per-band rounded dB-to-state accumulation
 */


const TWO_PI = 6.283185307179586;

export interface WavesBiquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
  shift?: number;
}

interface ZPlainAxesGrid {
  xs: Int16Array;
  cos1: Float64Array;
  sin1: Float64Array;
  cos2: Float64Array;
  sin2: Float64Array;
}

function translateFrequency(freq: number, sampleRate: number): number {
  return Math.min(freq / sampleRate, 0.49999999) * TWO_PI;
}

function evalBiquadSqMag(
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

function buildZPlainAxesShort(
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


export const EMO_Q4_NUM_POINTS = 100;
export const EMO_Q4_MIN_FREQ = 15.625;
export const EMO_Q4_MAX_FREQ = 21357.44;

const PI_SQ = 9.869604401089358;
const SQRT2 = Math.SQRT2;
const Q4_DB_TO_STATE_SCALE = 1000.0 / 36.0;

/** 0 = Bell, 1 = Shelf, 2 = Cut (HP/LP), 3 = Resonant Shelf (matches `PARAM_BANDi_TYPE`). */
export type EmoQ4BandType = 0 | 1 | 2 | 3;

export interface EmoQ4BandInput {
  enabled: boolean;
  type: EmoQ4BandType;
  isLowBand: boolean;
  freq: number;
  q: number;
  gainDb: number;
}

function dbToGain(db: number): number {
  return Math.pow(10.0, db * 0.05);
}

function o1Allp90deg(w: number): number {
  const c = Math.cos(w);
  if (c === 0.0) return 0.0;
  const s = Math.sin(w);
  const v = (s - 1.0) / c;
  return Math.abs(v) <= 1.0 ? v : (-1.0 - s) / c;
}

function biquadBilinear(proto: WavesBiquad, freq: number, sampleRate: number): WavesBiquad {
  const w = translateFrequency(freq, sampleRate);
  const v9 = o1Allp90deg(w);
  const v12 = v9 * v9;
  const v11 = proto.a1 * v9;
  const v13 = proto.b1 * v9;
  const inv = 1.0 / (v11 + 1.0 + proto.a2 * v12);
  const v18 = v12 + 1.0;

  return {
    b0: (v13 + proto.b0 + proto.b2 * v12) * inv,
    b1: (2.0 * proto.b0 * v9 + v18 * proto.b1 + 2.0 * proto.b2 * v9) * inv,
    b2: (proto.b0 * v12 + v13 + proto.b2) * inv,
    a1: (2.0 * v9 + v18 * proto.a1 + 2.0 * proto.a2 * v9) * inv,
    a2: (v11 + v12 + proto.a2) * inv,
  };
}

function computeO2Butterworth(isHighPass: boolean, freq: number, sampleRate: number): WavesBiquad {
  const proto: WavesBiquad = isHighPass
    ? {
        b0: 0.292893218813453,
        b1: -0.585786437626906,
        b2: 0.292893218813453,
        a1: 0.0,
        a2: 0.17157287525381,
      }
    : {
        b0: 0.292893218813452,
        b1: 0.585786437626904,
        b2: 0.292893218813452,
        a1: 0.0,
        a2: 0.17157287525381,
      };
  return biquadBilinear(proto, freq, sampleRate);
}

function computeResShelv(
  isLowShelf: boolean,
  freq: number,
  gainDb: number,
  q: number,
  sampleRate: number,
): WavesBiquad {
  if (gainDb === 0.0) {
    return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  }
  let gDb = gainDb;
  let overallScale = 1.0;
  if (isLowShelf) {
    gDb = -gainDb;
    overallScale = Math.pow(10.0, gainDb * 0.05);
  }
  const v15 = Math.pow(10.0, gDb * 0.5 * 0.05);
  const w = translateFrequency(freq, sampleRate);
  const t = Math.tan(w * 0.5);
  const t2 = t * t;
  const sq = Math.sqrt(v15);
  const v20 = t / (sq * q);
  const v21 = (sq * t) / q;
  const inv = 1.0 / (v20 + t2 + 1.0 / v15);
  const invScaled = inv * overallScale;

  return {
    b0: (v21 + t2 + v15) * invScaled,
    b1: 2.0 * invScaled * (t2 - v15),
    b2: (t2 - v21 + v15) * invScaled,
    a1: 2.0 * inv * (t2 - 1.0 / v15),
    a2: (t2 - v20 + 1.0 / v15) * inv,
  };
}

function computeQ4Shelf(
  isHigh: boolean,
  freq: number,
  gainDb: number,
  q: number,
  sampleRate: number,
): WavesBiquad {
  if (gainDb === 0.0) {
    return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  }
  const v14 = dbToGain(gainDb * 0.5);
  const v15 = dbToGain(Math.abs(v14 * 0.5));
  const w = translateFrequency(freq, sampleRate);
  const s = (SQRT2 * w) / q;
  const v19 = (s * s) / v15;
  const v21 = Math.sqrt(4.0 * w * w * w * w + v19 * v19);

  let v24: number;
  let v25: number;
  let v26: number;
  let v27: number;
  let v28: number;
  if (isHigh) {
    const v23 = Math.sqrt((v21 - v19) * 0.5);
    v24 = Math.tan(v23 * 0.5);
    v25 = v24 * v24;
    v26 = 1.0 / v14;
    v27 = v25;
    v28 = v14;
  } else {
    const v30 = Math.sqrt((v21 + v19) * 0.5);
    v24 = Math.tan(Math.min(3.14, v30) * 0.5);
    v26 = 1.0;
    v28 = 1.0;
    v27 = v24 * v24 * v14;
    v25 = (v24 * v24) / v14;
  }

  const v33 = v24 / (Math.sqrt(v15) * q);
  const inv = 1.0 / (v33 + v25 + v26);
  return {
    b0: (v33 + v27 + v28) * inv,
    b1: (v27 - v28) * (2.0 * inv),
    b2: (v27 - v33 + v28) * inv,
    a1: (v25 - v26) * (2.0 * inv),
    a2: (v25 - v33 + v26) * inv,
  };
}

function computeQ4Bell(
  freq: number,
  gainDb: number,
  q: number,
  propQ: boolean,
  sampleRate: number,
): WavesBiquad {
  if (Math.abs(gainDb) <= 0.099) {
    return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  }
  const g = dbToGain(gainDb);
  const v12 = Math.min(
    Math.pow((sampleRate * 0.5) / freq, 0.9),
    (Math.sqrt(q * q * 4.0 + 1.0) + 1.0) / (2.0 * q),
  );
  const v15 = (1.0 - v12 * v12) * (1.0 - v12 * v12);
  let v16: number;
  if (propQ && g < 1.0) {
    const num = (v12 / q) * (v12 / q) + v15;
    const den = (v12 / (g * q)) * (v12 / (g * q)) + v15;
    v16 = num / den;
  } else {
    const den = (v12 / q) * (v12 / q) + v15;
    const num = ((v12 * g) / q) * ((v12 * g) / q) + v15;
    v16 = g >= 1.0 || !propQ ? num / den : den / num;
  }

  const g2 = g * g;
  const w = translateFrequency(freq, sampleRate);
  const v20 = v16 - 1.0;
  const v21 = (v12 - 1.0 / v12) * w;
  const w2MinusPi2Sq = (w * w - PI_SQ) * (w * w - PI_SQ);
  const term = PI_SQ * (v21 * v21) * (v20 / (g2 - v16));
  const v22 = (g2 * term + w2MinusPi2Sq) / (term + w2MinusPi2Sq);
  const v23 = Math.sqrt(Math.max(0, v22));
  const t = Math.tan(w * 0.5);
  const t2 = t * t;
  const v55 = g2 - v22;
  const v53 = Math.sqrt(Math.max(0, v55 / (g2 - 1.0)));
  const v27 = v16 - v22;
  const v29 = Math.sqrt(Math.max(0, v20 / v27));
  const v30 = v29 * v53 * t2 + 1.0;
  const v31 = Math.tan(v21 * 0.5);
  const v32 = t2 * v53;
  const v54 = 2.0 * v32;
  const v34 = Math.abs(v27) * (v30 * v31 * (v30 * v31));
  const v35 = Math.abs(v16 - v23);
  const v36 = Math.sqrt(Math.max(0, v20 * v27));
  const v37 = (g2 - 1.0) * v55;
  const v38 = v34 - (v35 - v36) * v54;
  const v40 = (Math.abs(g2 - v23) - Math.sqrt(Math.max(0, v37))) * v54;
  const v42 = Math.abs(g2 - v16);
  const v44 = Math.sqrt(Math.max(0, (v40 + v38) / v42));
  const v45 = Math.sqrt(Math.max(0, (v38 * g2 + v40 * v16) / v42));

  const v46 = v32 + 1.0 + v44;
  return {
    b0: (v32 + v23 + v45) / v46,
    b1: ((v23 - v32) * -2.0) / v46,
    b2: (v32 + v23 - v45) / v46,
    a1: ((1.0 - v32) * -2.0) / v46,
    a2: (v32 + 1.0 - v44) / v46,
  };
}

export function computeEmoQ4BandBiquad(band: EmoQ4BandInput, sampleRate: number): WavesBiquad {
  if (!band.enabled) {
    return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  }
  const freq = Math.min(band.freq, sampleRate * 0.4999);
  switch (band.type) {
    case 0:
      return computeQ4Bell(freq, band.gainDb, band.q, true, sampleRate);
    case 1:
      return computeQ4Shelf(!band.isLowBand, freq, band.gainDb, band.q, sampleRate);
    case 2:
      return computeO2Butterworth(band.isLowBand, freq, sampleRate);
    case 3:
      return computeResShelv(band.isLowBand, freq, band.gainDb, band.q, sampleRate);
  }
}

export function computeEmoQ4Curve(
  bands: ReadonlyArray<EmoQ4BandInput>,
  sampleRate = 48000,
  minFreq = EMO_Q4_MIN_FREQ,
  maxFreq = EMO_Q4_MAX_FREQ,
): Array<[number, number]> {
  const grid = buildZPlainAxesShort(EMO_Q4_NUM_POINTS, minFreq, maxFreq, sampleRate);
  const biquads = bands.map((b) => computeEmoQ4BandBiquad(b, sampleRate));

  const sumY = new Float32Array(EMO_Q4_NUM_POINTS);
  sumY.fill(500);

  for (const bq of biquads) {
    for (let k = 0; k < EMO_Q4_NUM_POINTS; k++) {
      const sq = evalBiquadSqMag(grid.cos1[k], grid.sin1[k], grid.cos2[k], grid.sin2[k], bq);
      const db = 10.0 * Math.log10(Math.max(sq, 1e-10));
      const delta = Math.round(db * Q4_DB_TO_STATE_SCALE);
      sumY[k] = Math.fround(sumY[k] + delta);
    }
  }

  const pts: Array<[number, number]> = new Array(EMO_Q4_NUM_POINTS);
  for (let k = 0; k < EMO_Q4_NUM_POINTS; k++) {
    pts[k] = [grid.xs[k], Math.trunc(sumY[k])];
  }
  return pts;
}
