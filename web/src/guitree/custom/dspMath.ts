/**
 * Pure DSP transfer-function math shared by native custom Graph widgets
 * (EMO-Track Channel, Overview OVV* Dyn/EQ Graphs, GraphCFilters, and per-plugin 1:1 curves).
 * Zero UI / React / DOM code.
 */

export type EqBandType =
  | 'bell'
  | 'lowshelf'
  | 'highshelf'
  | 'reslowshelf'
  | 'reshighshelf'
  | 'lowpass'
  | 'highpass'
  | 'notch';

export interface EqBandSpec {
  id: number | string;
  label?: string;
  enabled: boolean;
  type: EqBandType;
  /** Center / corner frequency in Hz (20 .. 20000) */
  freq: number;
  /** Gain in dB (-18 .. +18) */
  gain: number;
  /** Quality factor Q (0.1 .. 18) */
  q: number;
  /** Optional custom accent color */
  color?: string;
}

export interface FilterSpec {
  enabled: boolean;
  /** Cutoff frequency in Hz (16 .. 21000) */
  freq: number;
  /** Filter slope in dB/oct (defaults to 12) */
  slope?: 6 | 12 | 18 | 24;
  /** Resonance / Q (defaults to 0.7071 Butterworth) */
  q?: number;
}

export interface DynGateSpec {
  enabled: boolean;
  mode?: 'gate' | 'expander';
  /** Threshold in dB (-80 .. 0) */
  threshDb: number;
  /** Maximum attenuation floor in dB (-80 .. 0, e.g. -40) */
  floorDb?: number;
  /** Expander ratio (1 .. 10) */
  ratio?: number;
}

export interface DynCompSpec {
  enabled: boolean;
  /** Threshold in dB (-60 .. 0) */
  threshDb: number;
  /** Ratio (1 .. 50, e.g. 4 means 4:1) */
  ratio: number;
  /** Soft knee width in dB (0 .. 24) */
  kneeDb?: number;
  /** Compressor makeup gain in dB (-18 .. +24) */
  makeupDb?: number;
}

export interface DynLimiterSpec {
  enabled: boolean;
  /** Limiter ceiling / threshold in dB (-30 .. 0) */
  threshDb: number;
}

export interface DynLevelerSpec {
  enabled: boolean;
  /** Leveler target threshold in dB (-50 .. 0) */
  threshDb: number;
  amount?: number;
}

export interface DynDeEsserSpec {
  enabled: boolean;
  threshDb: number;
  freqHz?: number;
}

export interface DynSpec {
  bypassed?: boolean;
  gate?: DynGateSpec;
  comp?: DynCompSpec;
  limiter?: DynLimiterSpec;
  leveler?: DynLevelerSpec;
  deEsser?: DynDeEsserSpec;
  outputGainDb?: number;
}

export interface DynMetersSpec {
  /** Input level in dB (-90 .. 0) for live operating-point dot */
  inputDb?: number;
  /** Gate GR in dB (accepts negative e.g. -12 or positive magnitude 12) */
  gateGrDb?: number;
  /** Compressor GR in dB */
  compGrDb?: number;
  /** Limiter GR in dB */
  limGrDb?: number;
  /** Combined GR in dB */
  combGrDb?: number;
  /** AutoMix / Dugan GR in dB */
  automixGrDb?: number;
}

export interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a0: number;
  a1: number;
  a2: number;
}

// 96 kHz oversampled reference avoids Nyquist cramping near 18-20 kHz
const REF_SAMPLE_RATE = 96000;


function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}


/**
 * Exact RBJ Audio EQ Cookbook biquad coefficient generator.
 */
export function computeBiquadCoeffs(
  type: EqBandType,
  freqHz: number,
  gainDb: number,
  q: number,
  sampleRate = REF_SAMPLE_RATE,
): BiquadCoeffs {
  const f = clamp(freqHz, 10, sampleRate * 0.45);
  const Q = clamp(q, 0.1, 20);
  const w0 = (2 * Math.PI * f) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * Q);
  const A = Math.pow(10, clamp(gainDb, -36, 36) / 40);

  switch (type) {
    case 'bell':
      return {
        b0: 1 + alpha * A,
        b1: -2 * cosW0,
        b2: 1 - alpha * A,
        a0: 1 + alpha / A,
        a1: -2 * cosW0,
        a2: 1 - alpha / A,
      };
    case 'lowshelf':
    case 'reslowshelf': {
      // Standard shelf uses gentle Butterworth slope; resonant shelf honors user Q (overshoot/undershoot)
      const shelfQ = type === 'reslowshelf' ? clamp(Q, 0.5, 6) : Math.SQRT1_2;
      const shelfAlpha = sinW0 / (2 * shelfQ);
      const twoSqrtAAlpha = 2 * Math.sqrt(A) * shelfAlpha;
      return {
        b0: A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha),
        b1: 2 * A * (A - 1 - (A + 1) * cosW0),
        b2: A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha),
        a0: A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha,
        a1: -2 * (A - 1 + (A + 1) * cosW0),
        a2: A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha,
      };
    }
    case 'highshelf':
    case 'reshighshelf': {
      const shelfQ = type === 'reshighshelf' ? clamp(Q, 0.5, 6) : Math.SQRT1_2;
      const shelfAlpha = sinW0 / (2 * shelfQ);
      const twoSqrtAAlpha = 2 * Math.sqrt(A) * shelfAlpha;
      return {
        b0: A * (A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha),
        b1: -2 * A * (A - 1 + (A + 1) * cosW0),
        b2: A * (A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha),
        a0: A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha,
        a1: 2 * (A - 1 - (A + 1) * cosW0),
        a2: A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha,
      };
    }
    case 'lowpass':
      return {
        b0: (1 - cosW0) * 0.5,
        b1: 1 - cosW0,
        b2: (1 - cosW0) * 0.5,
        a0: 1 + alpha,
        a1: -2 * cosW0,
        a2: 1 - alpha,
      };
    case 'highpass':
      return {
        b0: (1 + cosW0) * 0.5,
        b1: -(1 + cosW0),
        b2: (1 + cosW0) * 0.5,
        a0: 1 + alpha,
        a1: -2 * cosW0,
        a2: 1 - alpha,
      };
    case 'notch':
      return {
        b0: 1,
        b1: -2 * cosW0,
        b2: 1,
        a0: 1 + alpha,
        a1: -2 * cosW0,
        a2: 1 - alpha,
      };
  }
}

export function evalBiquadMagDb(c: BiquadCoeffs, freqHz: number, sampleRate = REF_SAMPLE_RATE): number {
  const w = (2 * Math.PI * freqHz) / sampleRate;
  const c1 = Math.cos(w);
  const s1 = Math.sin(w);
  const c2 = 2 * c1 * c1 - 1;
  const s2 = 2 * s1 * c1;

  const numRe = c.b0 + c.b1 * c1 + c.b2 * c2;
  const numIm = -(c.b1 * s1 + c.b2 * s2);
  const denRe = c.a0 + c.a1 * c1 + c.a2 * c2;
  const denIm = -(c.a1 * s1 + c.a2 * s2);

  const numSq = numRe * numRe + numIm * numIm;
  const denSq = Math.max(1e-24, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-12, numSq / denSq));
}

function buildFilterSections(
  kind: 'hpf' | 'lpf',
  spec: FilterSpec | undefined,
): { firstOrderFc?: number; biquads: BiquadCoeffs[] } {
  if (!spec || !spec.enabled) return { biquads: [] };
  const slope = spec.slope ?? 12;
  const type: EqBandType = kind === 'hpf' ? 'highpass' : 'lowpass';
  const q = spec.q ?? Math.SQRT1_2;

  if (slope === 6) {
    return { firstOrderFc: clamp(spec.freq, 10, 24000), biquads: [] };
  }
  if (slope === 18) {
    // 3rd-order Butterworth factorization: (s + 1)(s^2 + s + 1) => 2nd-order section Q = 1.0
    const q3 = spec.q !== undefined ? Math.max(0.5, spec.q) : 1.0;
    return {
      firstOrderFc: clamp(spec.freq, 10, 24000),
      biquads: [computeBiquadCoeffs(type, spec.freq, 0, q3)],
    };
  }
  if (slope === 24) {
    // 4th-order Butterworth cascade (Q = 0.5412, 1.3066) unless user specified high Q
    const q1 = spec.q ? spec.q : 0.5411961;
    const q2 = spec.q ? spec.q : 1.306563;
    return {
      biquads: [
        computeBiquadCoeffs(type, spec.freq, 0, q1),
        computeBiquadCoeffs(type, spec.freq, 0, q2),
      ],
    };
  }
  return { biquads: [computeBiquadCoeffs(type, spec.freq, 0, q)] };
}

function evalFirstOrderFilterDb(kind: 'hpf' | 'lpf', fc: number, freqHz: number): number {
  const r = freqHz / fc;
  const magSq = kind === 'hpf' ? (r * r) / (1 + r * r) : 1 / (1 + r * r);
  return 10 * Math.log10(Math.max(1e-12, magSq));
}

/**
 * Evaluate combined magnitude response in dB at `freqHz` for all enabled EQ bands and HPF/LPF filters.
 */
export function evaluateEqResponseDb(
  bands: EqBandSpec[],
  freqHz: number,
  hpf?: FilterSpec,
  lpf?: FilterSpec,
): number {
  let db = 0;
  for (const b of bands) {
    if (!b.enabled) continue;
    const coeffs = computeBiquadCoeffs(b.type, b.freq, b.gain, b.q);
    db += evalBiquadMagDb(coeffs, freqHz);
  }
  const hpfSec = buildFilterSections('hpf', hpf);
  if (hpfSec.firstOrderFc) db += evalFirstOrderFilterDb('hpf', hpfSec.firstOrderFc, freqHz);
  for (const c of hpfSec.biquads) db += evalBiquadMagDb(c, freqHz);

  const lpfSec = buildFilterSections('lpf', lpf);
  if (lpfSec.firstOrderFc) db += evalFirstOrderFilterDb('lpf', lpfSec.firstOrderFc, freqHz);
  for (const c of lpfSec.biquads) db += evalBiquadMagDb(c, freqHz);

  return db;
}

/**
 * Evaluate the static dynamics transfer curve output (in dB) for a given input level (in dB).
 */
export function evaluateDynTransferDb(dyn: DynSpec, inputDb: number): number {
  if (dyn.bypassed) return inputDb;
  let out = inputDb;

  // 1. Gate / Expander
  if (dyn.gate?.enabled) {
    const T = dyn.gate.threshDb;
    const floor = Math.abs(dyn.gate.floorDb ?? 40);
    if (out < T) {
      const isExp = dyn.gate.mode === 'expander';
      const ratio = isExp ? Math.max(1.1, dyn.gate.ratio ?? 3) : 10;
      const atten = Math.min(floor, (T - out) * (ratio - 1));
      out -= atten;
    }
  }

  // 2. Leveler (gentle downward compression above target)
  if (dyn.leveler?.enabled) {
    const T = dyn.leveler.threshDb;
    const amt = clamp(dyn.leveler.amount ?? 0.6, 0, 1);
    const ratio = 1 + amt * 2.5;
    if (out > T) {
      out = T + (out - T) / ratio;
    }
  }

  // 3. Compressor (soft-knee JAES transfer equation)
  if (dyn.comp?.enabled) {
    const T = dyn.comp.threshDb;
    const R = Math.max(1, dyn.comp.ratio);
    const W = Math.max(0, dyn.comp.kneeDb ?? 0);
    const over = out - T;
    if (W > 0 && 2 * Math.abs(over) <= W) {
      out = out + ((1 / R - 1) * Math.pow(over + W / 2, 2)) / (2 * W);
    } else if (over > 0) {
      out = T + over / R;
    }
    if (dyn.comp.makeupDb) {
      out += dyn.comp.makeupDb;
    }
  }

  // 4. Limiter ceiling
  if (dyn.limiter?.enabled && out > dyn.limiter.threshDb) {
    out = dyn.limiter.threshDb;
  }

  // 5. Global output gain
  if (dyn.outputGainDb) {
    out += dyn.outputGainDb;
  }

  return out;
}
