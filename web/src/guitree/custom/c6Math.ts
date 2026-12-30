/**
 * Waves `C6` Multiband Compressor native graph curve math (DOM/React-free).
 *
 * Covers all 7 static parameter-driven `WCGraphData` curves (100 points each):
 * - 4 main crossover band responses (`PARAM_LOW_MID_FRQ`, `PARAM_MID_PRSNC_FRQ`,
 *   `PARAM_PRSNC_HIGH_FRQ`, `PARAM_XOVER_Q`)
 * - 2 extra floating-band bandpass responses (`PARAM_WNS_FILTER_BAND_01_FC`,
 *   `PARAM_WNS_FILTER_BAND_02_FC`)
 * - Dynamic Range/Makeup envelope (`PARAM_GRAPH_SHADE` top & bottom lines)
 * Plus the idle `PARAM_GRAPH_ATTN` baseline (unity main gain reduction plus floating-band makeup)
 * and the 6 band Marker coordinates (`Band 1..6 Marker`). Live audio gain-reduction modulation
 * requires streaming DSP meter updates.
 */

export const C6_NUM_POINTS = 100;
export const C6_MIN_FREQ = 15.625;
export const C6_MAX_FREQ = 21357.437;
export const C6_GRID_STEP = 1000 / 99;
export const C6_DEFAULT_FREQ_MULT = 4.5;

export interface C6BandInput {
  /** Gain / Makeup in dB (-18..18). */
  gainDb: number;
  /** Range in dB (-24..18). */
  rangeDb: number;
  bypass: boolean;
  solo: boolean;
  listenSc: boolean;
}

export interface C6ExtraBandInput extends C6BandInput {
  /** Center frequency in Hz (15.625..21357.437). */
  freq: number;
  /** Filter Q (0.35..60). */
  q: number;
  /** Internal frequency multiplier (default 4.5). */
  freqMult: number;
}

export interface C6Params {
  lowMidFreq: number;
  midPrsncFreq: number;
  prsncHighFreq: number;
  xoverQ: number;
  /** 4 main bands in DSP order: [Low(Band2), Mid(Band3), Prsnc(Band4), High(Band5)]. */
  mainBands: [C6BandInput, C6BandInput, C6BandInput, C6BandInput];
  /** 2 extra floating bands in DSP order: [Extra1(Band1), Extra2(Band6)]. */
  extraBands: [C6ExtraBandInput, C6ExtraBandInput];
}

export interface C6CurveOptions {
  sampleRate?: number;
  minFreq?: number;
  maxFreq?: number;
  /** Uses crossover edge frequencies directly for Low/High markers instead of 20 Hz / 20 kHz geometric mean. */
  narrowMarkerEdge?: boolean;
}

export type C6Point = [number, number];

export interface C6ComputedCurves {
  main0: C6Point[]; // PARAM_LOW_MID_FRQ
  main1: C6Point[]; // PARAM_MID_PRSNC_FRQ
  main2: C6Point[]; // PARAM_PRSNC_HIGH_FRQ
  main3: C6Point[]; // PARAM_XOVER_Q
  extra0: C6Point[]; // PARAM_WNS_FILTER_BAND_01_FC
  extra1: C6Point[]; // PARAM_WNS_FILTER_BAND_02_FC
  shadeTop: C6Point[]; // PARAM_GRAPH_SHADE top line
  shadeBottom: C6Point[]; // PARAM_GRAPH_SHADE bottom line
  attn: C6Point[]; // PARAM_GRAPH_ATTN idle baseline (no live GR)
  /** Marker points in GUI order: [Band1(Extra1), Band2(Low), Band3(Mid), Band4(Prsnc), Band5(High), Band6(Extra2)]. */
  markersGui: C6Point[];
}

interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

const LOG_RATIO = Math.log(C6_MAX_FREQ / C6_MIN_FREQ);

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/** Matches C `round()` (half away from zero). */
export function cppRound(x: number): number {
  return x >= 0 ? Math.floor(x + 0.5) : -Math.floor(-x + 0.5);
}

function dbToGain(db: number): number {
  return Math.pow(10, db * 0.05);
}

function translateFrequency(freq: number, sampleRate: number): number {
  return Math.min(freq / sampleRate, 0.49999999) * 2 * Math.PI;
}

function stateToRealWorldFreq(state: number, minFreq: number, maxFreq: number): number {
  const s = clamp(state, 0, 1000);
  return minFreq * Math.pow(maxFreq / minFreq, s / 1000);
}

function realWorldFreqToState(freq: number, minFreq: number, maxFreq: number): number {
  const f = clamp(freq, minFreq, maxFreq);
  const ratio = maxFreq === C6_MAX_FREQ && minFreq === C6_MIN_FREQ
    ? LOG_RATIO
    : Math.log(maxFreq / minFreq);
  return (Math.log(f / minFreq) / ratio) * 1000;
}

/** Maps linear magnitude to native short Y without clamping to 0..1000. */
export function c6MagToNativeY(magnitude: number): number {
  const clamped = Math.max(0.001, magnitude);
  return cppRound((Math.log10(clamped) * 1111.111111111111 + 1000.0) * 0.5);
}

function biquadSqMag(
  z1r: number,
  z1i: number,
  z2r: number,
  z2i: number,
  bq: Biquad,
): number {
  const nr = bq.b0 + z1r * bq.b1 + z2r * bq.b2;
  const ni = z1i * bq.b1 + z2i * bq.b2;
  const dr = 1.0 + z1r * bq.a1 + z2r * bq.a2;
  const di = z1i * bq.a1 + z2i * bq.a2;
  const num2 = nr * nr + ni * ni;
  const den2 = dr * dr + di * di;
  return den2 > 0 ? num2 / den2 : 0;
}

function evalBiquadComplex(
  z1r: number,
  z1i: number,
  z2r: number,
  z2i: number,
  bq: Biquad,
): [number, number] {
  const nr = z1r * bq.b1 + bq.b0 + z2r * bq.b2;
  const ni = z1i * bq.b1 + z2i * bq.b2;
  const dr = z1r * bq.a1 + 1.0 + z2r * bq.a2;
  const di = z1i * bq.a1 + z2i * bq.a2;
  const invDen = 1.0 / (di * di + dr * dr);
  return [
    (di * ni + dr * nr) * invDen,
    (dr * ni - di * nr) * invDen,
  ];
}

/** Single-stage crossover low-pass biquad from cutoff frequency and Q. */
function makeCrossoverBiquad(fc: number, q: number, sampleRate: number): Biquad {
  const a = 1.0 / (q * q) - 2.0;
  const w = translateFrequency(fc, sampleRate);
  const t0 = Math.tan(w * 0.5);
  const b = (Math.sqrt(a * a + 4.0) + a) * 0.5;
  const t = Math.sqrt(b) * (t0 + t0);
  const t2 = t * t;
  const tq = t * q;
  const d = 1.0 / (2.0 / tq + 1.0 + 4.0 / t2);
  return {
    b0: d,
    b1: d + d,
    b2: d,
    a1: (2.0 - 8.0 / t2) * d,
    a2: (1.0 - 2.0 / tq + 4.0 / t2) * d,
  };
}

/** Matches Waves `O1_Allp_90deg(w)`. */
function o1Allp90deg(w: number): number {
  const s = Math.sin(w);
  const c = Math.cos(w);
  if (c === 0.0) return 0.0;
  const cand = (s - 1.0) / c;
  return Math.abs(cand) <= 1.0 ? cand : (-1.0 - s) / c;
}

/** Matches Waves `Ord1_AP(fc, fs)`. */
function makeOrd1AP(fc: number, sampleRate: number): Biquad {
  const w = translateFrequency(fc, sampleRate);
  const cosW = Math.cos(w);
  const c = cosW !== 0.0 ? (Math.sin(w) - 1.0) / cosW : 0.0;
  return { b0: c, b1: 1.0, b2: 0.0, a1: c, a2: 0.0 };
}

/** Matches Waves `Ord2_AP(fc, q, fs)`. */
function makeOrd2AP(fc: number, q: number, sampleRate: number): Biquad {
  const k = Math.tan(Math.atan(0.5) / q);
  const alpha = (1.0 - k) / (k + 1.0);
  const a = o1Allp90deg(translateFrequency(fc, sampleRate));
  const a2 = a * a;
  const d = 1.0 / (a2 * alpha + 1.0);
  const end = (a2 + alpha) * d;
  const mid = (d + d) * a * (alpha + 1.0);
  return { b0: end, b1: mid, b2: 1.0, a1: mid, a2: end };
}

/** Matches Waves `DoubleOrd1(p, q)` multiplying two 1st-order sections into a biquad. */
function doubleOrd1(p: Biquad, q: Biquad): Biquad {
  return {
    b0: p.b0 * q.b0,
    b1: p.b0 * q.b1 + p.b1 * q.b0,
    b2: p.b1 * q.b1,
    a1: p.a1 + q.a1,
    a2: p.a1 * q.a1,
  };
}

/** Evaluates magnitude of a gain-blended allpass bell stage. */
function evalAllpassGainMag(
  z1r: number,
  z1i: number,
  z2r: number,
  z2i: number,
  bq: Biquad,
  gain: number,
): number {
  const [ar, ai] = evalBiquadComplex(z1r, z1i, z2r, z2i, bq);
  const re = (1.0 - ar) * gain + (ar + 1.0);
  const im = -ai * gain + ai;
  const x = re * 0.5;
  const y = im * 0.5;
  return Math.sqrt(x * x + y * y);
}

/** Evaluates magnitude of the phase-aligned bandpass split for a floating band. */
function evalExtraBandpassMag(
  z1r: number,
  z1i: number,
  z2r: number,
  z2i: number,
  ap1Pair: Biquad,
  ap2Lo: Biquad,
  ap2Hi: Biquad,
): number {
  const [loR, loI] = evalBiquadComplex(z1r, z1i, z2r, z2i, ap2Lo);
  const [hiR, hiI] = evalBiquadComplex(z1r, z1i, z2r, z2i, ap2Hi);
  const prodR = hiR * loR - hiI * loI;
  const prodI = hiR * loI + hiI * loR;
  const [pR, pI] = evalBiquadComplex(z1r, z1i, z2r, z2i, ap1Pair);
  const diffR = (prodR - pR) * 0.5;
  const diffI = (prodI - pI) * 0.5;
  return Math.sqrt(diffR * diffR + diffI * diffI);
}

interface ExtraBandCoeffs {
  fcLimited: number;
  segs: [Biquad, Biquad, Biquad];
  ap1Pair: Biquad;
  ap2Lo: Biquad;
  ap2Hi: Biquad;
}

/** Computes the 3 cascaded bell allpass stages and bandpass crossover sections for a floating band. */
function buildExtraBandCoeffs(
  band: C6ExtraBandInput,
  sampleRate: number,
  minFreq: number,
  maxFreq: number,
): ExtraBandCoeffs {
  const fc = band.freq;
  const qEff = fc > 4000.0 ? Math.max(0.55, band.q) : band.q;
  const ratio = Math.pow(2.0, band.freqMult / (qEff * 12.0));
  const f0 = clamp(fc / ratio, minFreq, maxFreq);
  const f1 = clamp((fc / ratio) * ratio, minFreq, maxFreq);
  const f2 = clamp(((fc / ratio) * ratio) * ratio, minFreq, maxFreq);
  const segFreqs = [f0, f1, f2] as const;

  const nyq = sampleRate * 0.5;
  const segs = segFreqs.map((sf): Biquad => {
    const r = sf / nyq;
    const qWarped = (r * r + 1.0) * qEff;
    const w = translateFrequency(sf, sampleRate);
    const u = w / (qWarped + qWarped);
    const t = Math.tan(u);
    const c = (1.0 - t) / (t + 1.0);
    const negCos = -Math.cos(w) * (c + 1.0);
    return { b0: c, b1: negCos, b2: 1.0, a1: negCos, a2: c };
  }) as [Biquad, Biquad, Biquad];

  const rc = fc / nyq;
  const qCenter = (rc * rc + 1.0) * qEff;
  const invQ2 = 1.0 / (qCenter * qCenter);
  const factor = (Math.pow(invQ2 + 4.0, 0.5) + qCenter * invQ2) * 0.5 * 1.5;
  const fLo = clamp(fc / factor, minFreq, maxFreq);
  const fHi = clamp(fc * factor, minFreq, maxFreq);

  const ap1Lo = makeOrd1AP(fLo, sampleRate);
  const ap1Hi = makeOrd1AP(fHi, sampleRate);
  return {
    fcLimited: f1,
    segs,
    ap1Pair: doubleOrd1(ap1Lo, ap1Hi),
    ap2Lo: makeOrd2AP(fLo, 1.0, sampleRate),
    ap2Hi: makeOrd2AP(fHi, 1.0, sampleRate),
  };
}

/** Evaluates total 3-stage floating-band gain in dB at the band center frequency. */
function evalExtraCascadeDbAtFc(
  coeffs: ExtraBandCoeffs,
  gainDb: number,
  sampleRate: number,
): number {
  const w = translateFrequency(coeffs.fcLimited, sampleRate);
  const z1r = Math.cos(-w);
  const z1i = Math.sin(-w);
  const z2r = Math.cos(-2.0 * w);
  const z2i = Math.sin(-2.0 * w);
  const g = dbToGain(gainDb);
  const m0 = evalAllpassGainMag(z1r, z1i, z2r, z2i, coeffs.segs[0], g);
  const m1 = evalAllpassGainMag(z1r, z1i, z2r, z2i, coeffs.segs[1], g);
  const m2 = evalAllpassGainMag(z1r, z1i, z2r, z2i, coeffs.segs[2], g);
  return Math.log10(m1) * 20.0 + Math.log10(m0) * 20.0 + Math.log10(m2) * 20.0;
}

/** Bisects per-stage internal dB gain so the 3-stage cascade matches `targetDb` at center frequency. */
function solveExtraInternalDb(
  coeffs: ExtraBandCoeffs,
  targetDb: number,
  sampleRate: number,
): number {
  if (Math.abs(targetDb) < 1e-12) return 0;
  let lo = Math.min(targetDb * 0.1, targetDb);
  let hi = Math.max(targetDb, targetDb * 0.1);
  let bestErr = 1000.0;
  let bestMid = 0;
  for (let iter = 0; iter <= 50; iter++) {
    const mid = (hi + lo) * 0.5;
    const val = evalExtraCascadeDbAtFc(coeffs, mid, sampleRate);
    const err = Math.abs(val - targetDb);
    if (bestErr > err) {
      bestErr = err;
      bestMid = mid;
    }
    if (err <= 0.01) return mid;
    if (val <= targetDb) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return bestMid;
}

export function computeC6Curves(
  params: C6Params,
  options: C6CurveOptions = {},
): C6ComputedCurves {
  const sampleRate = options.sampleRate ?? 48000;
  const minFreq = options.minFreq ?? C6_MIN_FREQ;
  const maxFreq = options.maxFreq ?? C6_MAX_FREQ;

  // 1. Build 100-point log-frequency grid with truncated state and 0.1 Hz quantization.
  const xs = new Int32Array(C6_NUM_POINTS);
  const z1r = new Float64Array(C6_NUM_POINTS);
  const z1i = new Float64Array(C6_NUM_POINTS);
  const z2r = new Float64Array(C6_NUM_POINTS);
  const z2i = new Float64Array(C6_NUM_POINTS);

  let state = 0.0;
  for (let k = 0; k < C6_NUM_POINTS; k++) {
    const xInt = Math.trunc(state);
    const rawFreq = stateToRealWorldFreq(xInt, minFreq, maxFreq);
    const qFreq = Math.round(rawFreq / 0.1) * 0.1;
    const w = translateFrequency(qFreq, sampleRate);
    xs[k] = xInt;
    z1r[k] = Math.cos(-w);
    z1i[k] = Math.sin(-w);
    z2r[k] = Math.cos(-2.0 * w);
    z2i[k] = Math.sin(-2.0 * w);
    state += C6_GRID_STEP;
  }

  // 2. Crossover biquads and 4 main band magnitude-squared responses (stored as float32).
  const xo0 = makeCrossoverBiquad(params.lowMidFreq, params.xoverQ, sampleRate);
  const xo1 = makeCrossoverBiquad(params.midPrsncFreq, params.xoverQ, sampleRate);
  const xo2 = makeCrossoverBiquad(params.prsncHighFreq, params.xoverQ, sampleRate);

  const main0F = new Float32Array(C6_NUM_POINTS);
  const main1F = new Float32Array(C6_NUM_POINTS);
  const main2F = new Float32Array(C6_NUM_POINTS);
  const main3F = new Float32Array(C6_NUM_POINTS);

  for (let k = 0; k < C6_NUM_POINTS; k++) {
    const f0 = Math.fround(biquadSqMag(z1r[k], z1i[k], z2r[k], z2i[k], xo0));
    const f1 = Math.fround(biquadSqMag(z1r[k], z1i[k], z2r[k], z2i[k], xo1));
    const f2 = Math.fround(biquadSqMag(z1r[k], z1i[k], z2r[k], z2i[k], xo2));
    main0F[k] = Math.fround(f0 * f1);
    main1F[k] = Math.fround(Math.fround(1.0 - f0) * f1);
    main2F[k] = Math.fround(Math.fround(1.0 - f1) * f2);
    main3F[k] = Math.fround(Math.fround(1.0 - f1) * Math.fround(1.0 - f2));
  }

  // 3. Floating-band coefficients and bandpass crossover curves.
  const extraCoeffs = [
    buildExtraBandCoeffs(params.extraBands[0], sampleRate, minFreq, maxFreq),
    buildExtraBandCoeffs(params.extraBands[1], sampleRate, minFreq, maxFreq),
  ] as const;

  const extraBpF = [new Float32Array(C6_NUM_POINTS), new Float32Array(C6_NUM_POINTS)];
  for (let b = 0; b < 2; b++) {
    const c = extraCoeffs[b];
    for (let k = 0; k < C6_NUM_POINTS; k++) {
      extraBpF[b][k] = Math.fround(
        evalExtraBandpassMag(z1r[k], z1i[k], z2r[k], z2i[k], c.ap1Pair, c.ap2Lo, c.ap2Hi),
      );
    }
  }

  // 4. Effective band gains across Solo, Listen-SC, and Bypass states.
  const allBands: C6BandInput[] = [...params.mainBands, ...params.extraBands];
  const anyMainSolo = params.mainBands.some((b) => b.solo);
  const anyExtraSolo = params.extraBands.some((b) => b.solo);
  const anySolo = anyMainSolo || anyExtraSolo;
  const anyMainListenSc = params.mainBands.some((b) => b.listenSc);
  const anyListenSc = allBands.some((b) => b.listenSc);

  const isBandBypassed = (idx: number): boolean => {
    const band = allBands[idx];
    if (anyListenSc) return true;
    if (band.bypass) return true;
    if (idx >= 4 && anySolo && !band.solo) return true;
    return false;
  };

  const topG = [0, 0, 0, 0];
  const botG = [0, 0, 0, 0];
  const mainMakeupEff = [1, 1, 1, 1];
  for (let b = 0; b < 4; b++) {
    const band = params.mainBands[b];
    const byp = isBandBypassed(b);
    let makeupLin = byp ? 1.0 : dbToGain(band.gainDb);
    if (anyMainSolo && !band.solo) makeupLin = 0.0;
    mainMakeupEff[b] = makeupLin;

    const rangeLin = byp ? 1.0 : dbToGain(band.rangeDb);
    const m = Math.fround(makeupLin);
    if (band.rangeDb >= 0.0) {
      botG[b] = m;
      topG[b] = m * rangeLin;
    } else {
      topG[b] = m;
      botG[b] = m * rangeLin;
    }
  }

  // Floating-band 3-stage top/bottom envelope responses with exact center-frequency override.
  const extraTopF = [new Float32Array(C6_NUM_POINTS), new Float32Array(C6_NUM_POINTS)];
  const extraBotF = [new Float32Array(C6_NUM_POINTS), new Float32Array(C6_NUM_POINTS)];
  const extraMakeupEffDb = [0, 0];

  for (let b = 0; b < 2; b++) {
    const band = params.extraBands[b];
    const c = extraCoeffs[b];
    const byp = isBandBypassed(4 + b);
    const mkInt = solveExtraInternalDb(c, band.gainDb, sampleRate);
    const mkRangeInt = solveExtraInternalDb(c, band.gainDb + band.rangeDb, sampleRate);
    extraMakeupEffDb[b] = byp ? 0.0 : mkInt;

    const topDb = byp ? 0.0 : (band.rangeDb >= 0.0 ? mkRangeInt : mkInt);
    const botDb = byp ? 0.0 : (band.rangeDb >= 0.0 ? mkInt : mkRangeInt);
    const gTop = dbToGain(topDb);
    const gBot = dbToGain(botDb);

    for (let k = 0; k < C6_NUM_POINTS; k++) {
      let mTop = 1.0;
      let mBot = 1.0;
      for (let s = 0; s < 3; s++) {
        mTop *= evalAllpassGainMag(z1r[k], z1i[k], z2r[k], z2i[k], c.segs[s], gTop);
        mBot *= evalAllpassGainMag(z1r[k], z1i[k], z2r[k], z2i[k], c.segs[s], gBot);
      }
      extraTopF[b][k] = Math.fround(mTop);
      extraBotF[b][k] = Math.fround(mBot);
    }

    // Override the nearest grid point with the exact response at fcLimited.
    const wc = translateFrequency(c.fcLimited, sampleRate);
    const cz1r = Math.cos(-wc);
    const cz1i = Math.sin(-wc);
    const cz2r = Math.cos(-2.0 * wc);
    const cz2i = Math.sin(-2.0 * wc);
    let cmTop = 1.0;
    let cmBot = 1.0;
    for (let s = 0; s < 3; s++) {
      cmTop *= evalAllpassGainMag(cz1r, cz1i, cz2r, cz2i, c.segs[s], gTop);
      cmBot *= evalAllpassGainMag(cz1r, cz1i, cz2r, cz2i, c.segs[s], gBot);
    }
    const idx = Math.floor(realWorldFreqToState(c.fcLimited, minFreq, maxFreq) * 0.099 + 0.5);
    if (idx >= 0 && idx < C6_NUM_POINTS) {
      extraTopF[b][idx] = Math.fround(cmTop);
      extraBotF[b][idx] = Math.fround(cmBot);
    }
  }

  // 5. Assemble output arrays.
  const main0: C6Point[] = new Array(C6_NUM_POINTS);
  const main1: C6Point[] = new Array(C6_NUM_POINTS);
  const main2: C6Point[] = new Array(C6_NUM_POINTS);
  const main3: C6Point[] = new Array(C6_NUM_POINTS);
  const extra0: C6Point[] = new Array(C6_NUM_POINTS);
  const extra1: C6Point[] = new Array(C6_NUM_POINTS);
  const shadeTop: C6Point[] = new Array(C6_NUM_POINTS);
  const shadeBottom: C6Point[] = new Array(C6_NUM_POINTS);
  const attn: C6Point[] = new Array(C6_NUM_POINTS);

  const extraOnlySolo = anyExtraSolo && !anyMainSolo && !anyMainListenSc;
  const soloExtraIdx = !params.extraBands[0].solo && params.extraBands[1].solo ? 1 : 0;

  for (let k = 0; k < C6_NUM_POINTS; k++) {
    const x = xs[k];
    main0[k] = [x, c6MagToNativeY(main0F[k])];
    main1[k] = [x, c6MagToNativeY(main1F[k])];
    main2[k] = [x, c6MagToNativeY(main2F[k])];
    main3[k] = [x, c6MagToNativeY(main3F[k])];
    extra0[k] = [x, c6MagToNativeY(extraBpF[0][k])];
    extra1[k] = [x, c6MagToNativeY(extraBpF[1][k])];

    let topMag: number;
    let botMag: number;
    let attnMag: number;
    if (anyListenSc) {
      topMag = 1.0;
      botMag = 1.0;
      attnMag = 1.0;
    } else if (extraOnlySolo) {
      const e = extraBpF[soloExtraIdx][k];
      topMag = Math.abs(extraTopF[0][k] * extraTopF[1][k] * e);
      botMag = Math.abs(extraBotF[0][k] * extraBotF[1][k] * e);
      attnMag = topMag;
    } else {
      const exTopProd = extraTopF[0][k] * extraTopF[1][k];
      topMag =
        Math.abs(
          topG[0] * main0F[k] +
          topG[1] * main1F[k] +
          topG[2] * main2F[k] +
          topG[3] * main3F[k],
        ) *
        exTopProd;
      botMag =
        Math.abs(
          botG[0] * main0F[k] +
          botG[1] * main1F[k] +
          botG[2] * main2F[k] +
          botG[3] * main3F[k],
        ) *
        extraBotF[0][k] *
        extraBotF[1][k];
      const mainSum = Math.abs(main0F[k] + main1F[k] + main2F[k] + main3F[k]);
      attnMag = Math.abs(exTopProd * mainSum);
    }

    shadeTop[k] = [x, c6MagToNativeY(topMag)];
    shadeBottom[k] = [x, c6MagToNativeY(botMag)];
    attn[k] = [x, c6MagToNativeY(attnMag)];
  }

  // 6. Compute the 6 band Marker coordinates in GUI order.
  const narrow = Boolean(options.narrowMarkerEdge);
  const centerFreqsDsp = [
    Math.sqrt(narrow ? params.lowMidFreq * params.lowMidFreq : params.lowMidFreq * 20.0),
    Math.sqrt(params.lowMidFreq * params.midPrsncFreq),
    Math.sqrt(params.midPrsncFreq * params.prsncHighFreq),
    Math.sqrt(narrow ? params.prsncHighFreq * params.prsncHighFreq : params.prsncHighFreq * 20000.0),
    params.extraBands[0].freq,
    params.extraBands[1].freq,
  ];

  const makeMarker = (dspIdx: number): C6Point => {
    const mx = Math.trunc(realWorldFreqToState(centerFreqsDsp[dspIdx], minFreq, maxFreq));
    let mag: number;
    if (anyListenSc) {
      mag = 1.0;
    } else if (dspIdx < 4) {
      mag = mainMakeupEff[dspIdx];
    } else {
      const eb = dspIdx - 4;
      const effDb = extraMakeupEffDb[eb];
      const extraAtFcDb = evalExtraCascadeDbAtFc(extraCoeffs[eb], effDb, sampleRate);
      mag = dbToGain(extraAtFcDb);
    }
    return [mx, c6MagToNativeY(mag)];
  };

  // GUI order: Band1(Extra1=4), Band2(Low=0), Band3(Mid=1), Band4(Prsnc=2), Band5(High=3), Band6(Extra2=5)
  const markersGui: C6Point[] = [
    makeMarker(4),
    makeMarker(0),
    makeMarker(1),
    makeMarker(2),
    makeMarker(3),
    makeMarker(5),
  ];

  return {
    main0,
    main1,
    main2,
    main3,
    extra0,
    extra1,
    shadeTop,
    shadeBottom,
    attn,
    markersGui,
  };
}

/** Computes a single band Marker coordinate in GUI order (0..5) without evaluating the 100-point curves. */
export function computeC6MarkerPoint(
  params: C6Params,
  guiIdx: number,
  options: C6CurveOptions = {},
): C6Point {
  const sampleRate = options.sampleRate ?? 48000;
  const minFreq = options.minFreq ?? C6_MIN_FREQ;
  const maxFreq = options.maxFreq ?? C6_MAX_FREQ;
  const narrow = Boolean(options.narrowMarkerEdge);
  const dspIdx = guiIdx === 0 ? 4 : guiIdx === 5 ? 5 : guiIdx - 1;

  let centerFreq: number;
  if (dspIdx === 0) {
    centerFreq = Math.sqrt(narrow ? params.lowMidFreq * params.lowMidFreq : params.lowMidFreq * 20.0);
  } else if (dspIdx === 1) {
    centerFreq = Math.sqrt(params.lowMidFreq * params.midPrsncFreq);
  } else if (dspIdx === 2) {
    centerFreq = Math.sqrt(params.midPrsncFreq * params.prsncHighFreq);
  } else if (dspIdx === 3) {
    centerFreq = Math.sqrt(narrow ? params.prsncHighFreq * params.prsncHighFreq : params.prsncHighFreq * 20000.0);
  } else {
    centerFreq = params.extraBands[dspIdx - 4].freq;
  }

  const mx = Math.trunc(realWorldFreqToState(centerFreq, minFreq, maxFreq));
  const allBands: C6BandInput[] = [...params.mainBands, ...params.extraBands];
  const anyMainSolo = params.mainBands.some((b) => b.solo);
  const anySolo = anyMainSolo || params.extraBands.some((b) => b.solo);
  const anyListenSc = allBands.some((b) => b.listenSc);

  let mag: number;
  if (anyListenSc) {
    mag = 1.0;
  } else if (dspIdx < 4) {
    const band = params.mainBands[dspIdx];
    if (anyMainSolo && !band.solo) {
      mag = 0.0;
    } else {
      mag = band.bypass ? 1.0 : dbToGain(band.gainDb);
    }
  } else {
    const eb = dspIdx - 4;
    const band = params.extraBands[eb];
    const byp = band.bypass || (anySolo && !band.solo);
    if (byp) {
      mag = 1.0;
    } else {
      const coeffs = buildExtraBandCoeffs(band, sampleRate, minFreq, maxFreq);
      const effDb = solveExtraInternalDb(coeffs, band.gainDb, sampleRate);
      mag = dbToGain(evalExtraCascadeDbAtFc(coeffs, effDb, sampleRate));
    }
  }
  return [mx, c6MagToNativeY(mag)];
}
