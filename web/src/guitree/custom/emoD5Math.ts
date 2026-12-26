/**
 * EMO-D5 dynamics transfer and sidechain/DeEsser filter curve math.
 *
 * Curve model:
 * - 100-point dynamics transfer X grid and 100-point log-frequency Z-plane EQ grid (scale = 833.3333333333334)
 * - Combined compressor/gate transfer curve (`PARAM_COMP_GATE_GRAPH`), limiter (`PARAM_LIM_GRAPH`),
 *   and leveller target (`PARAM_LEVELLER_TARGET`)
 * - Compressor/gate sidechain EQ (`PARAM_COMP_EQ_GRAPH`, `PARAM_GATE_EQ_GRAPH`) and
 *   DeEsser filter/range curves (`PARAM_DEESSER_GRAPH`, `PARAM_DEESSER_RANGE_GRAPH`)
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


export const EMO_D5_NUM_POINTS = 100;
export const EMO_D5_EQ_MIN_FREQ = 15.625;
export const EMO_D5_EQ_MAX_FREQ = 21357.44;

const PI = 3.141592653589793;
const INV_PI = 0.3183098861837907;
/** IEEE-754 `0x408A0AAAAAAAAAAB` = `10 * 1000 / 12` (`0 dB = 1000`, `-12 dB = 0`). */
const D5_EQ_LOG10_SCALE = 833.3333333333334;
const SQRT_HALF = Math.SQRT1_2;
const SQRT_TWO = Math.SQRT2;

export interface EmoD5TransferInputs {
  gateOn: boolean;
  /** 0 = Gate, 1 = Expander */
  gateExp: number;
  gateThreshDb: number;
  gateFloorDb: number;
  gateRatio: number;
  gateKnee: number;

  compOn: boolean;
  compThreshDb: number;
  compRatio: number;
  /** 0 = Soft (2.0), 1 = Normal (5.0), 2 = Hard (10.0) */
  compKneeIdx: number;
  /** 0..100 (%) */
  compMixPct: number;

  limOn: boolean;
  limThreshDb: number;
  limAutoMakeup?: boolean;
  limMakeupDb?: number;

  lvlOn: boolean;
  lvlTargetDb: number;
  lvlRangeDb: number;
}

export interface EmoD5TransferOutput {
  compGate: Array<[number, number]>;
  limTop: Array<[number, number]>;
  limBottom: Array<[number, number]>;
  levellerTarget: Array<[number, number]>;
}

export interface EmoD5EqInputs {
  compHpfOn: boolean;
  compHpfFreq: number;
  compLpfOn: boolean;
  compLpfFreq: number;

  gateHpfOn: boolean;
  gateHpfFreq: number;
  gateLpfOn: boolean;
  gateLpfFreq: number;

  deesserOn: boolean;
  /** 0 = Shelf, 1 = Wide/Bell, 2 = Notch */
  deesserMode: number;
  deesserFreq: number;
  deesserQ: number;
  deesserRangeDb: number;
}

export interface EmoD5EqOutput {
  compEq: Array<[number, number]>;
  gateEq: Array<[number, number]>;
  deesserRangeTop: Array<[number, number]>;
  deesserRangeBottom: Array<[number, number]>;
}

function dbToGain(db: number): number {
  return Math.pow(10.0, db * 0.05);
}

/** Exact port of `WCParam_Base::RealWorldToState` for linear `-100..0` -> `0..1000`. */
function dynDbToState(db: number): number {
  return Math.max(0.0, Math.min(1000.0, ((db - -100.0) / 100.0) * 1000.0));
}

function clampIdx(i: number, maxIdx: number): number {
  if (i < 0) return 0;
  if (i > maxIdx) return maxIdx;
  return i;
}

/** Compute EMO-D5 combined compressor/gate, limiter, and leveller transfer curves. */
export function computeEmoD5Transfer(inputs: EmoD5TransferInputs): EmoD5TransferOutput {
  const n = EMO_D5_NUM_POINTS;
  const step = 1000.0 / n;

  const cKnee = inputs.compKneeIdx === 0 ? 2.0 : inputs.compKneeIdx === 2 ? 10.0 : 5.0;
  const cThreshPow = Math.fround(dbToGain(cKnee * inputs.compThreshDb));
  const cMixPow = Math.fround(
    inputs.compOn ? Math.pow(Math.max(0, 1.0 - inputs.compMixPct * 0.01), cKnee) : 1.0,
  );
  const cSlope = Math.fround(
    inputs.compOn ? (1.0 - 1.0 / Math.max(1.0, inputs.compRatio)) / cKnee : 0.0,
  );
  const cKneeF = Math.fround(cKnee);

  const gKnee = inputs.gateKnee > 0 ? inputs.gateKnee : 5.0;
  const gKneeF = Math.fround(gKnee);
  const gThreshPow = Math.fround(dbToGain(gKnee * inputs.gateThreshDb));
  const gRatioMinus1 = Math.max(0, inputs.gateRatio - 1.0);
  const gExpSlope = Math.fround(gRatioMinus1 / gKnee);
  const gExpFloor = Math.fround(
    inputs.gateOn && gRatioMinus1 > 0
      ? dbToGain((gKnee / gRatioMinus1) * inputs.gateFloorDb)
      : 1.0,
  );
  const gThreshLin = Math.fround(dbToGain(inputs.gateThreshDb));
  const gFloorLin = Math.fround(inputs.gateOn ? dbToGain(inputs.gateFloorDb) : 1.0);

  let makeupDb = 0.0;
  if (inputs.limOn) {
    makeupDb = inputs.limMakeupDb ?? 0.0;
    if (inputs.limAutoMakeup) {
      makeupDb -= inputs.limThreshDb;
    }
  }
  const makeupF = Math.fround(makeupDb);

  const compGate: Array<[number, number]> = new Array(n);
  for (let i = 0; i < n; i++) {
    const x = Math.trunc(i * step + 0.5);
    const inDb = -100.0 + (x / 1000.0) * 100.0;
    const inLin = Math.fround(dbToGain(inDb));

    const uComp = Math.fround(Math.pow(inLin, cKneeF));
    const rComp = Math.fround(cThreshPow / Math.fround(cThreshPow + uComp));
    const gComp = Math.fround(
      Math.pow(Math.fround(Math.fround(cMixPow - Math.fround(cMixPow * rComp)) + rComp), cSlope),
    );

    let gGate: number;
    if (inputs.gateExp !== 0) {
      const uGate = Math.fround(Math.pow(inLin, gKneeF));
      const rGate = Math.fround(uGate / Math.fround(gThreshPow + uGate));
      gGate = Math.fround(
        Math.pow(
          Math.fround(Math.fround(gExpFloor - Math.fround(gExpFloor * rGate)) + rGate),
          gExpSlope,
        ),
      );
    } else if (inLin < gThreshLin) {
      gGate = gFloorLin;
    } else {
      gGate = 1.0;
    }

    const outLin = Math.fround(Math.fround(gGate * gComp) * inLin);
    const outDb = outLin > 0 ? Math.fround(Math.fround(Math.log10(outLin) * 20.0) + makeupF) : -100.0;
    const y = Math.trunc(dynDbToState(outDb));
    compGate[i] = [x, y];
  }

  const limBotY = Math.trunc(dynDbToState(inputs.limThreshDb));
  const limTopY = inputs.limOn ? 1000 : limBotY;
  const limTop: Array<[number, number]> = [
    [0, limTopY],
    [1000, limTopY],
  ];
  const limBottom: Array<[number, number]> = [
    [0, limBotY],
    [1000, limBotY],
  ];

  const rangeEff = inputs.lvlOn ? inputs.lvlRangeDb : 0.0;
  const idxScale = (n - 1) / 1000.0;
  const idx0 = clampIdx(Math.trunc(dynDbToState(inputs.lvlTargetDb) * idxScale + 0.5), n - 1);
  const idx1 = clampIdx(
    Math.trunc(dynDbToState(inputs.lvlTargetDb + rangeEff) * idxScale + 0.5),
    n - 1,
  );
  const levellerTarget: Array<[number, number]> = compGate.map((pt) => [pt[0], pt[1]]);
  for (let i = 0; i < idx0; i++) {
    levellerTarget[i] = [compGate[idx0][0], compGate[idx0][1]];
  }
  for (let i = idx1; i < n; i++) {
    levellerTarget[i] = [compGate[idx1][0], compGate[idx1][1]];
  }

  return { compGate, limTop, limBottom, levellerTarget };
}

interface D5EqBiquad extends WavesBiquad {
  w0: number;
  stateX: number;
}

function computeD5SidechainFilter(
  enabled: boolean,
  isHpf: boolean,
  freq: number,
  q: number,
  sampleRate: number,
): D5EqBiquad {
  const refFreq = isHpf ? EMO_D5_EQ_MIN_FREQ : EMO_D5_EQ_MAX_FREQ;
  const bq: D5EqBiquad = {
    b0: 1,
    b1: 0,
    b2: 0,
    a1: 0,
    a2: 0,
    w0: translateFrequency(refFreq, sampleRate),
    stateX: isHpf ? 0 : 1000,
  };
  if (!enabled) return bq;

  const v12 = isHpf ? 0.0 : 1.0;
  const v13 = isHpf ? 1.0 : 0.0;
  const v15 = Math.tan((freq / sampleRate) * PI);
  const v16 = 1.0 / (2.0 * v15 * INV_PI * PI);
  const v18 = v13 * 4.0 * v16 * v16;
  const v19 = (2.0 * v16 + 1.0 / q) * (2.0 * v16) + 1.0;
  const inv = 1.0 / v19;

  bq.b0 = (v12 + v18) * inv;
  bq.b1 = 2.0 * (v12 - v18) * inv;
  bq.b2 = (v12 + v18) * inv;
  bq.a1 = (2.0 - 8.0 * v16 * v16) * inv;
  bq.a2 = (1.0 - (2.0 / q) * v16 + 4.0 * v16 * v16) * inv;
  return bq;
}

function computeD5DeEsserStage(freq: number, q: number, sampleRate: number): [number, number, number, number, number] {
  const v8 = Math.min(0.499, Math.tan((freq / sampleRate) * PI) * INV_PI) * PI;
  const invV8 = 1.0 / v8;
  const v9 = Math.fround(invV8 * invV8);
  const v10 = Math.fround(invV8 / q);
  return [
    Math.fround(Math.fround(v9 + 1.0) + v10),
    Math.fround(Math.fround(1.0 - v9) + Math.fround(1.0 - v9)),
    Math.fround(Math.fround(v9 + 1.0) - v10),
    v9,
    v10,
  ];
}

function computeD5DeEsserBiquads(
  freq: number,
  qIn: number,
  mode: number,
  rangeDb: number,
  sampleRate: number,
): [D5EqBiquad, D5EqBiquad] {
  let v9 = SQRT_TWO;
  let q = qIn;
  if (mode === 2) {
    v9 = Math.sqrt(SQRT_TWO);
    q = q * SQRT_TWO;
  }
  const f1 = freq / v9;
  const f2 = Math.min(v9 * freq, sampleRate * 0.499);

  const s1 = computeD5DeEsserStage(f1, q, sampleRate);
  const f2Norm = f2 / sampleRate;
  const warpFactor = Math.max(f2Norm / (Math.tan(f2Norm * PI) * INV_PI), 0.55);
  const s2 = computeD5DeEsserStage(f2, warpFactor * q, sampleRate);

  const halfGain = dbToGain(rangeDb * 0.5);
  const v13 = (sampleRate * 0.5) / freq;
  const v14 = v13 / q;
  const v15 = 1.0 - v13 * v13;
  const v17 = v13 * halfGain;
  const v18 = v17 * v17;
  const v19 = v17 / q;
  const dRe = 1.0 - v18;
  const denom = 1.0 / (v19 * v19 + dRe * dRe);
  const v21 = halfGain * halfGain;
  const re = (dRe * v15 + v19 * v14) * denom;
  const im = (dRe * v14 - v19 * v15) * denom;
  const v24 = v21 !== 1.0 ? (Math.sqrt(im * im + re * re) * v21 - 1.0) / (v21 - 1.0) : 1.0;

  const a2 = Math.fround(halfGain);
  const invA2 = Math.fround(1.0 / a2);
  const v11 = Math.fround(mode <= 0 ? 1.0 : v24);

  const wMax = translateFrequency(EMO_D5_EQ_MAX_FREQ, sampleRate);

  const sq1 = Math.fround(invA2 * invA2);
  const t14 = Math.fround(invA2 * s1[4]);
  const t15 = Math.fround(sq1 * s1[3]);
  const inv1 = Math.fround(1.0 / Math.fround(Math.fround(t15 + 1.0) + t14));
  const bq1: D5EqBiquad = {
    b0: Math.fround(inv1 * s1[0]),
    b1: Math.fround(s1[1] * inv1),
    b2: Math.fround(s1[2] * inv1),
    a1: Math.fround(Math.fround(Math.fround(1.0 - t15) + Math.fround(1.0 - t15)) * inv1),
    a2: Math.fround(Math.fround(Math.fround(t15 + 1.0) - t14) * inv1),
    w0: wMax,
    stateX: 1000,
  };

  const g2 = Math.fround(Math.fround(Math.fround(1.0 - v11) * a2) + v11);
  const sq2 = Math.fround(g2 * g2);
  const t23 = Math.fround(g2 * s2[4]);
  const t24 = Math.fround(sq2 * s2[3]);
  const inv2 = Math.fround(1.0 / Math.fround(Math.fround(t24 + 1.0) + t23));
  const bq2: D5EqBiquad = {
    b0: Math.fround(inv2 * s2[0]),
    b1: Math.fround(s2[1] * inv2),
    b2: Math.fround(s2[2] * inv2),
    a1: Math.fround(Math.fround(Math.fround(1.0 - t24) + Math.fround(1.0 - t24)) * inv2),
    a2: Math.fround(Math.fround(Math.fround(t24 + 1.0) - t23) * inv2),
    w0: wMax,
    stateX: 1000,
  };

  return [bq1, bq2];
}

function computeWavesEqCurveShort(
  biquads: ReadonlyArray<D5EqBiquad>,
  sampleRate: number,
  log10Scale: number,
  initialY: number,
): Array<[number, number]> {
  const grid = buildZPlainAxesShort(
    EMO_D5_NUM_POINTS,
    EMO_D5_EQ_MIN_FREQ,
    EMO_D5_EQ_MAX_FREQ,
    sampleRate,
  );
  const ys = new Int32Array(EMO_D5_NUM_POINTS);
  ys.fill(initialY);

  const n = EMO_D5_NUM_POINTS;
  for (const bq of biquads) {
    const pivot = clampIdx(Math.trunc(bq.stateX * (n - 1) * 0.001 + 0.5), n - 1);
    const pCos1 = Math.cos(-bq.w0);
    const pSin1 = Math.sin(-bq.w0);
    const pCos2 = Math.cos(-2.0 * bq.w0);
    const pSin2 = Math.sin(-2.0 * bq.w0);
    const pSq = evalBiquadSqMag(pCos1, pSin1, pCos2, pSin2, bq);
    const pDelta = Math.trunc(Math.log10(Math.max(pSq, 1e-5)) * log10Scale);
    ys[pivot] += pDelta;

    let prev = pDelta;
    for (let k = pivot - 1; k >= 0; k--) {
      if (prev === 0) break;
      const sq = evalBiquadSqMag(grid.cos1[k], grid.sin1[k], grid.cos2[k], grid.sin2[k], bq);
      const d = Math.trunc(Math.log10(Math.max(sq, 1e-5)) * log10Scale);
      prev = d;
      ys[k] += d;
    }

    prev = pDelta;
    for (let k = pivot + 1; k < n; k++) {
      if (prev === 0) break;
      const sq = evalBiquadSqMag(grid.cos1[k], grid.sin1[k], grid.cos2[k], grid.sin2[k], bq);
      const d = Math.trunc(Math.log10(Math.max(sq, 1e-5)) * log10Scale);
      prev = d;
      ys[k] += d;
    }
  }

  const out: Array<[number, number]> = new Array(n);
  for (let k = 0; k < n; k++) {
    out[k] = [grid.xs[k], ys[k]];
  }
  return out;
}

export function computeEmoD5Eq(inputs: EmoD5EqInputs, sampleRate = 48000): EmoD5EqOutput {
  const compEq = computeWavesEqCurveShort(
    [
      computeD5SidechainFilter(inputs.compHpfOn, true, inputs.compHpfFreq, SQRT_HALF, sampleRate),
      computeD5SidechainFilter(inputs.compLpfOn, false, inputs.compLpfFreq, SQRT_HALF, sampleRate),
    ],
    sampleRate,
    D5_EQ_LOG10_SCALE,
    1000,
  );

  const gateEq = computeWavesEqCurveShort(
    [
      computeD5SidechainFilter(inputs.gateHpfOn, true, inputs.gateHpfFreq, SQRT_HALF, sampleRate),
      computeD5SidechainFilter(inputs.gateLpfOn, false, inputs.gateLpfFreq, SQRT_HALF, sampleRate),
    ],
    sampleRate,
    D5_EQ_LOG10_SCALE,
    1000,
  );

  const deesserBqs = computeD5DeEsserBiquads(
    inputs.deesserFreq,
    inputs.deesserQ > 0 ? inputs.deesserQ : SQRT_HALF,
    inputs.deesserMode,
    inputs.deesserRangeDb,
    sampleRate,
  );
  const deesserRangeBottom = computeWavesEqCurveShort(
    deesserBqs,
    sampleRate,
    D5_EQ_LOG10_SCALE,
    1000,
  );

  const deesserRangeTop: Array<[number, number]> = inputs.deesserOn
    ? deesserRangeBottom.map(([x]) => [x, 1000])
    : deesserRangeBottom.map(([x, y]) => [x, y]);

  return { compEq, gateEq, deesserRangeTop, deesserRangeBottom };
}
