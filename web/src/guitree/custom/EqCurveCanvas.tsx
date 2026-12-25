import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type EqBandType =
  | 'bell'
  | 'lowshelf'
  | 'highshelf'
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

export interface EqCurveCanvasProps {
  bands: EqBandSpec[];
  hpf?: FilterSpec;
  lpf?: FilterSpec;
  bypassed?: boolean;
  /** Compact thumbnail mode (Overview Dyn EQ / Ch Focus) vs full interactive mode */
  compact?: boolean;
  width?: number;
  height?: number;
  minFreq?: number;
  maxFreq?: number;
  minDb?: number;
  maxDb?: number;
  selectedBandId?: number | string | null;
  onSelectBand?: (id: number | string) => void;
  onChangeBand?: (
    id: number | string,
    patch: Partial<Pick<EqBandSpec, 'freq' | 'gain' | 'q' | 'enabled'>>,
  ) => void;
  onChangeFilter?: (
    kind: 'hpf' | 'lpf',
    patch: Partial<Pick<FilterSpec, 'freq' | 'enabled'>>,
  ) => void;
  onClick?: () => void;
  className?: string;
  style?: React.CSSProperties;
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

const DEFAULT_BAND_COLORS = [
  '#38c9ff', // Band 1: LV1 cyan
  '#f5b041', // Band 2: amber
  '#4ade80', // Band 3: emerald green
  '#e879f9', // Band 4: magenta
  '#60a5fa', // Band 5: sky blue
  '#fb7185', // Band 6: rose
];

const FREQ_GRID = [50, 100, 200, 500, 1000, 2000, 5000, 10000];

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function formatFreqLabel(hz: number): string {
  if (hz >= 1000) {
    const k = hz / 1000;
    return k >= 10 ? `${k.toFixed(1)}k` : `${k.toFixed(k % 1 === 0 ? 0 : 2)}k`;
  }
  return `${Math.round(hz)}`;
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
    case 'lowshelf': {
      const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
      return {
        b0: A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha),
        b1: 2 * A * (A - 1 - (A + 1) * cosW0),
        b2: A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha),
        a0: A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha,
        a1: -2 * (A - 1 + (A + 1) * cosW0),
        a2: A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha,
      };
    }
    case 'highshelf': {
      const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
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

function evalBiquadMagDb(c: BiquadCoeffs, freqHz: number, sampleRate = REF_SAMPLE_RATE): number {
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

type DragTarget =
  | { kind: 'band'; id: number | string; startY: number; startQ: number; qMode: boolean }
  | { kind: 'hpf' | 'lpf' };

export const EqCurveCanvas: React.FC<EqCurveCanvasProps> = ({
  bands,
  hpf,
  lpf,
  bypassed = false,
  compact = false,
  width,
  height,
  minFreq = 20,
  maxFreq = 20000,
  minDb = -18,
  maxDb = 18,
  selectedBandId = null,
  onSelectBand,
  onChangeBand,
  onChangeFilter,
  onClick,
  className,
  style,
}) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [measured, setMeasured] = useState<{ w: number; h: number }>({
    w: width ?? (compact ? 84 : 520),
    h: height ?? (compact ? 50 : 220),
  });
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [dragInfo, setDragInfo] = useState<{ label: string; x: number; y: number } | null>(null);
  const dragRef = useRef<DragTarget | null>(null);

  useEffect(() => {
    if (width !== undefined && height !== undefined) {
      setMeasured({ w: width, h: height });
      return;
    }
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r && r.width > 0 && r.height > 0) {
        setMeasured({
          w: width ?? Math.round(r.width),
          h: height ?? Math.round(r.height),
        });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [width, height]);

  const cw = Math.max(24, width ?? measured.w);
  const ch = Math.max(20, height ?? measured.h);

  const pad = useMemo(
    () =>
      compact
        ? { l: 2, r: 2, t: 3, b: 3 }
        : { l: 34, r: 12, t: 12, b: 22 },
    [compact],
  );
  const plotW = Math.max(10, cw - pad.l - pad.r);
  const plotH = Math.max(10, ch - pad.t - pad.b);

  const logMin = Math.log10(Math.max(1, minFreq));
  const logMax = Math.log10(Math.max(minFreq + 1, maxFreq));

  const freqToX = useCallback(
    (f: number) => {
      const clamped = clamp(f, minFreq, maxFreq);
      return pad.l + ((Math.log10(clamped) - logMin) / (logMax - logMin)) * plotW;
    },
    [minFreq, maxFreq, logMin, logMax, pad.l, plotW],
  );

  const xToFreq = useCallback(
    (x: number) => {
      const t = clamp((x - pad.l) / plotW, 0, 1);
      return Math.pow(10, logMin + t * (logMax - logMin));
    },
    [pad.l, plotW, logMin, logMax],
  );

  const dbToY = useCallback(
    (db: number) => {
      const t = (db - minDb) / (maxDb - minDb);
      return pad.t + (1 - t) * plotH;
    },
    [minDb, maxDb, pad.t, plotH],
  );

  const yToDb = useCallback(
    (y: number) => {
      const t = 1 - (y - pad.t) / plotH;
      return clamp(minDb + t * (maxDb - minDb), minDb, maxDb);
    },
    [pad.t, plotH, minDb, maxDb],
  );

  // Precompute active biquad sections for fast canvas rendering
  const compiled = useMemo(() => {
    const bandEntries = bands.map((b, idx) => ({
      band: b,
      color: b.color ?? DEFAULT_BAND_COLORS[idx % DEFAULT_BAND_COLORS.length],
      coeffs: b.enabled ? computeBiquadCoeffs(b.type, b.freq, b.gain, b.q) : null,
    }));
    const hpfSec = buildFilterSections('hpf', hpf);
    const lpfSec = buildFilterSections('lpf', lpf);
    return { bandEntries, hpfSec, lpfSec };
  }, [bands, hpf, lpf]);

  // Paint canvas on HiDPI backing store
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    const targetW = Math.round(cw * dpr);
    const targetH = Math.round(ch * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = compact ? '#0c1016' : '#0e1319';
    ctx.fillRect(0, 0, cw, ch);

    // Grid lines
    ctx.lineWidth = 1;
    for (const f of FREQ_GRID) {
      if (f <= minFreq || f >= maxFreq) continue;
      const x = Math.round(freqToX(f)) + 0.5;
      ctx.strokeStyle = compact ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.08)';
      ctx.beginPath();
      ctx.moveTo(x, pad.t);
      ctx.lineTo(x, pad.t + plotH);
      ctx.stroke();

      if (!compact) {
        ctx.fillStyle = 'rgba(180, 194, 210, 0.58)';
        ctx.font = "500 10px 'Montserrat', sans-serif";
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(formatFreqLabel(f), x, pad.t + plotH + 5);
      }
    }

    const dbSteps = compact ? [0] : [-12, -6, 0, 6, 12];
    for (const db of dbSteps) {
      if (db < minDb || db > maxDb) continue;
      const y = Math.round(dbToY(db)) + 0.5;
      ctx.strokeStyle =
        db === 0 ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.08)';
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + plotW, y);
      ctx.stroke();

      if (!compact) {
        ctx.fillStyle = db === 0 ? 'rgba(220, 232, 245, 0.78)' : 'rgba(180, 194, 210, 0.55)';
        ctx.font = "500 10px 'Montserrat', sans-serif";
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        const txt = db > 0 ? `+${db}` : `${db}`;
        ctx.fillText(txt, pad.l - 6, y);
      }
    }

    // Plot area clipping
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.l, pad.t, plotW, plotH);
    ctx.clip();

    const samples = compact ? Math.max(48, Math.round(plotW)) : Math.max(120, Math.round(plotW * 0.75));
    const zeroY = dbToY(0);

    // Selected band individual shaded fill (full mode)
    if (!compact && selectedBandId !== null) {
      const selEntry = compiled.bandEntries.find(
        (e) => e.band.id === selectedBandId && e.coeffs !== null,
      );
      if (selEntry && selEntry.coeffs) {
        ctx.beginPath();
        ctx.moveTo(pad.l, zeroY);
        for (let i = 0; i <= samples; i++) {
          const x = pad.l + (i / samples) * plotW;
          const f = xToFreq(x);
          const db = evalBiquadMagDb(selEntry.coeffs, f);
          ctx.lineTo(x, dbToY(db));
        }
        ctx.lineTo(pad.l + plotW, zeroY);
        ctx.closePath();
        ctx.fillStyle = bypassed ? 'rgba(140,150,165,0.10)' : `${selEntry.color}28`;
        ctx.fill();
      }
    }

    // Combined response curve
    const xs = new Float32Array(samples + 1);
    const ys = new Float32Array(samples + 1);
    for (let i = 0; i <= samples; i++) {
      const x = pad.l + (i / samples) * plotW;
      const f = xToFreq(x);
      let db = 0;
      for (const e of compiled.bandEntries) {
        if (e.coeffs) db += evalBiquadMagDb(e.coeffs, f);
      }
      if (compiled.hpfSec.firstOrderFc) {
        db += evalFirstOrderFilterDb('hpf', compiled.hpfSec.firstOrderFc, f);
      }
      for (const c of compiled.hpfSec.biquads) db += evalBiquadMagDb(c, f);
      if (compiled.lpfSec.firstOrderFc) {
        db += evalFirstOrderFilterDb('lpf', compiled.lpfSec.firstOrderFc, f);
      }
      for (const c of compiled.lpfSec.biquads) db += evalBiquadMagDb(c, f);

      xs[i] = x;
      ys[i] = dbToY(clamp(db, minDb - 12, maxDb + 12));
    }

    // Fill area between combined curve and 0 dB axis
    ctx.beginPath();
    ctx.moveTo(xs[0], zeroY);
    for (let i = 0; i <= samples; i++) {
      ctx.lineTo(xs[i], ys[i]);
    }
    ctx.lineTo(xs[samples], zeroY);
    ctx.closePath();
    ctx.fillStyle = bypassed ? 'rgba(130, 142, 158, 0.14)' : 'rgba(56, 201, 255, 0.17)';
    ctx.fill();

    // Stroke combined curve
    ctx.beginPath();
    for (let i = 0; i <= samples; i++) {
      if (i === 0) ctx.moveTo(xs[i], ys[i]);
      else ctx.lineTo(xs[i], ys[i]);
    }
    ctx.strokeStyle = bypassed ? '#7b8798' : '#38c9ff';
    ctx.lineWidth = compact ? 1.5 : 2.1;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // HPF / LPF markers (full mode)
    if (!compact) {
      const drawFilterMarker = (kind: 'hpf' | 'lpf', spec: FilterSpec | undefined, color: string) => {
        if (!spec || !spec.enabled) return;
        const fx = freqToX(spec.freq);
        const fy = zeroY;
        const isHov = hoveredId === kind;
        ctx.save();
        ctx.strokeStyle = bypassed ? '#6c7788' : color;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(fx, pad.t);
        ctx.lineTo(fx, pad.t + plotH);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.beginPath();
        ctx.arc(fx, fy, isHov ? 8.5 : 7, 0, Math.PI * 2);
        ctx.fillStyle = bypassed ? '#3c4350' : color;
        ctx.fill();
        ctx.strokeStyle = '#0e1319';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.fillStyle = '#0b1016';
        ctx.font = "700 8px 'Montserrat', sans-serif";
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(kind === 'hpf' ? 'HP' : 'LP', fx, fy + 0.5);
        ctx.restore();
      };
      drawFilterMarker('hpf', hpf, '#60a5fa');
      drawFilterMarker('lpf', lpf, '#fb923c');
    }

    // Band handles
    for (let idx = 0; idx < compiled.bandEntries.length; idx++) {
      const { band, color } = compiled.bandEntries[idx];
      const bx = freqToX(band.freq);
      const isFlatType = band.type === 'highpass' || band.type === 'lowpass' || band.type === 'notch';
      const by = dbToY(isFlatType ? 0 : band.gain);

      if (compact) {
        if (!band.enabled) continue;
        ctx.beginPath();
        ctx.arc(bx, by, 2.3, 0, Math.PI * 2);
        ctx.fillStyle = bypassed ? '#7b8798' : color;
        ctx.fill();
      } else {
        const isSel = selectedBandId === band.id;
        const isHov = hoveredId === `band:${band.id}`;
        const r = isSel || isHov ? 9.5 : 8;

        ctx.beginPath();
        ctx.arc(bx, by, r, 0, Math.PI * 2);
        ctx.fillStyle = !band.enabled
          ? '#242b35'
          : bypassed
            ? '#525d6d'
            : color;
        ctx.fill();
        ctx.lineWidth = isSel ? 2.2 : 1.5;
        ctx.strokeStyle = isSel ? '#ffffff' : '#0e1319';
        ctx.stroke();

        ctx.fillStyle = band.enabled && !bypassed ? '#0a0f15' : '#cbd5e1';
        ctx.font = "700 10px 'Montserrat', sans-serif";
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(band.label ?? String(idx + 1), bx, by + 0.5);
      }
    }

    ctx.restore(); // end plot clip

    // Subtle border
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1;
    ctx.strokeRect(pad.l + 0.5, pad.t + 0.5, plotW - 1, plotH - 1);

    // Live drag readout pill
    if (!compact && dragInfo) {
      ctx.font = "600 11px 'Montserrat', sans-serif";
      const metrics = ctx.measureText(dragInfo.label);
      const boxW = Math.ceil(metrics.width) + 14;
      const boxH = 22;
      const bx = clamp(dragInfo.x - boxW / 2, pad.l + 4, pad.l + plotW - boxW - 4);
      const by = dragInfo.y - boxH - 14 >= pad.t + 4 ? dragInfo.y - boxH - 14 : dragInfo.y + 14;
      ctx.fillStyle = 'rgba(13, 18, 25, 0.92)';
      ctx.strokeStyle = 'rgba(56, 201, 255, 0.65)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(bx, by, boxW, boxH, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#edf4fc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(dragInfo.label, bx + boxW / 2, by + boxH / 2 + 0.5);
    }

    ctx.restore();
  }, [
    cw,
    ch,
    compact,
    pad,
    plotW,
    plotH,
    minFreq,
    maxFreq,
    minDb,
    maxDb,
    freqToX,
    xToFreq,
    dbToY,
    compiled,
    bypassed,
    selectedBandId,
    hoveredId,
    hpf,
    lpf,
    dragInfo,
  ]);

  const hitTest = useCallback(
    (localX: number, localY: number): { kind: 'band'; band: EqBandSpec } | { kind: 'hpf' | 'lpf' } | null => {
      const hitR = 18;
      let bestDist = hitR;
      let hit: { kind: 'band'; band: EqBandSpec } | { kind: 'hpf' | 'lpf' } | null = null;

      for (const b of bands) {
        const bx = freqToX(b.freq);
        const isFlat = b.type === 'highpass' || b.type === 'lowpass' || b.type === 'notch';
        const by = dbToY(isFlat ? 0 : b.gain);
        const d = Math.hypot(localX - bx, localY - by);
        if (d < bestDist) {
          bestDist = d;
          hit = { kind: 'band', band: b };
        }
      }

      if (hpf?.enabled && onChangeFilter) {
        const d = Math.hypot(localX - freqToX(hpf.freq), localY - dbToY(0));
        if (d < bestDist) {
          bestDist = d;
          hit = { kind: 'hpf' };
        }
      }
      if (lpf?.enabled && onChangeFilter) {
        const d = Math.hypot(localX - freqToX(lpf.freq), localY - dbToY(0));
        if (d < bestDist) {
          bestDist = d;
          hit = { kind: 'lpf' };
        }
      }

      return hit;
    },
    [bands, hpf, lpf, freqToX, dbToY, onChangeFilter],
  );

  const getLocalCoords = (e: React.PointerEvent<HTMLCanvasElement> | React.MouseEvent<HTMLCanvasElement> | React.WheelEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (compact) {
      onClick?.();
      return;
    }
    const { x, y } = getLocalCoords(e);
    const hit = hitTest(x, y);
    if (!hit) return;

    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);

    if (hit.kind === 'band') {
      onSelectBand?.(hit.band.id);
      dragRef.current = {
        kind: 'band',
        id: hit.band.id,
        startY: y,
        startQ: hit.band.q,
        qMode: e.shiftKey,
      };
      const sign = hit.band.gain >= 0 ? '+' : '';
      setDragInfo({
        label: `${formatFreqLabel(hit.band.freq)} Hz  ${sign}${hit.band.gain.toFixed(1)} dB  Q ${hit.band.q.toFixed(2)}`,
        x: freqToX(hit.band.freq),
        y: dbToY(hit.band.gain),
      });
    } else {
      dragRef.current = { kind: hit.kind };
      const freq = hit.kind === 'hpf' ? hpf?.freq ?? 80 : lpf?.freq ?? 12000;
      setDragInfo({
        label: `${hit.kind.toUpperCase()}  ${formatFreqLabel(freq)} Hz`,
        x: freqToX(freq),
        y: dbToY(0),
      });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (compact) return;
    const { x, y } = getLocalCoords(e);

    if (!dragRef.current) {
      const hit = hitTest(x, y);
      setHoveredId(
        hit ? (hit.kind === 'band' ? `band:${hit.band.id}` : hit.kind) : null,
      );
      return;
    }

    const drag = dragRef.current;
    if (drag.kind === 'band') {
      const band = bands.find((b) => b.id === drag.id);
      if (!band || !onChangeBand) return;
      if (drag.qMode || e.shiftKey) {
        const dy = drag.startY - y;
        const nextQ = clamp(drag.startQ * Math.pow(1.015, dy), 0.1, 16);
        onChangeBand(band.id, { q: Number(nextQ.toFixed(2)) });
        setDragInfo({
          label: `${formatFreqLabel(band.freq)} Hz  Q ${nextQ.toFixed(2)}`,
          x: freqToX(band.freq),
          y: dbToY(band.gain),
        });
      } else {
        const nextFreq = Math.round(clamp(xToFreq(x), minFreq, maxFreq));
        const isFlat = band.type === 'highpass' || band.type === 'lowpass' || band.type === 'notch';
        const nextGain = isFlat ? band.gain : Number(yToDb(y).toFixed(1));
        onChangeBand(band.id, isFlat ? { freq: nextFreq } : { freq: nextFreq, gain: nextGain });
        const sign = nextGain >= 0 ? '+' : '';
        setDragInfo({
          label: isFlat
            ? `${formatFreqLabel(nextFreq)} Hz  Q ${band.q.toFixed(2)}`
            : `${formatFreqLabel(nextFreq)} Hz  ${sign}${nextGain.toFixed(1)} dB`,
          x: freqToX(nextFreq),
          y: dbToY(isFlat ? 0 : nextGain),
        });
      }
    } else if (onChangeFilter) {
      const nextFreq = Math.round(clamp(xToFreq(x), minFreq, maxFreq));
      onChangeFilter(drag.kind, { freq: nextFreq });
      setDragInfo({
        label: `${drag.kind.toUpperCase()}  ${formatFreqLabel(nextFreq)} Hz`,
        x: freqToX(nextFreq),
        y: dbToY(0),
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      setDragInfo(null);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if not captured
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (compact) return;
    const { x, y } = getLocalCoords(e);
    const hit = hitTest(x, y);
    if (!hit) return;
    if (hit.kind === 'band' && onChangeBand) {
      onChangeBand(hit.band.id, { gain: 0 });
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (compact || !onChangeBand) return;
    const { x, y } = getLocalCoords(e);
    const hit = hitTest(x, y);
    const targetBand =
      (hit?.kind === 'band' ? hit.band : undefined) ??
      (selectedBandId !== null ? bands.find((b) => b.id === selectedBandId) : undefined);
    if (!targetBand) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
    const nextQ = clamp(targetBand.q * factor, 0.1, 16);
    onChangeBand(targetBand.id, { q: Number(nextQ.toFixed(2)) });
  };

  return (
    <div
      ref={wrapRef}
      className={className}
      style={{
        position: 'relative',
        width: width !== undefined ? `${width}px` : '100%',
        height: height !== undefined ? `${height}px` : '100%',
        overflow: 'hidden',
        userSelect: 'none',
        ...style,
      }}
    >
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={() => {
          if (!dragRef.current) setHoveredId(null);
        }}
        onDoubleClick={handleDoubleClick}
        onWheel={handleWheel}
        style={{
          display: 'block',
          width: `${cw}px`,
          height: `${ch}px`,
          touchAction: compact ? 'auto' : 'none',
          cursor: compact
            ? onClick
              ? 'pointer'
              : 'default'
            : hoveredId
              ? 'grab'
              : 'crosshair',
        }}
      />
    </div>
  );
};
