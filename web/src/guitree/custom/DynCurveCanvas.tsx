import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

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

export interface DynCurveCanvasProps {
  dyn: DynSpec;
  meters?: DynMetersSpec;
  /** Compact thumbnail mode (Overview Dyn EQ bay) vs full interactive mode (Channel / eMo D5) */
  compact?: boolean;
  width?: number;
  height?: number;
  minDb?: number;
  maxDb?: number;
  onChangeGate?: (patch: Partial<DynGateSpec>) => void;
  onChangeComp?: (patch: Partial<DynCompSpec>) => void;
  onChangeLimiter?: (patch: Partial<DynLimiterSpec>) => void;
  onChangeLeveler?: (patch: Partial<DynLevelerSpec>) => void;
  onClick?: () => void;
  className?: string;
  style?: React.CSSProperties;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/** Normalize GR reading to non-negative attenuation magnitude in dB (0 .. 30+) */
function grMagnitudeDb(v: number | undefined): number {
  if (v === undefined || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.abs(v));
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

type HandleKind = 'gate' | 'comp' | 'limiter' | 'leveler';

interface HandleDef {
  kind: HandleKind;
  label: string;
  color: string;
  threshDb: number;
}

export const DynCurveCanvas: React.FC<DynCurveCanvasProps> = ({
  dyn,
  meters,
  compact = false,
  width,
  height,
  minDb = -90,
  maxDb = 0,
  onChangeGate,
  onChangeComp,
  onChangeLimiter,
  onChangeLeveler,
  onClick,
  className,
  style,
}) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [measured, setMeasured] = useState<{ w: number; h: number }>({
    w: width ?? (compact ? 84 : 280),
    h: height ?? (compact ? 60 : 220),
  });
  const [hoveredKind, setHoveredKind] = useState<HandleKind | null>(null);
  const [dragReadout, setDragReadout] = useState<{ text: string; x: number; y: number } | null>(
    null,
  );
  const dragRef = useRef<{
    kind: HandleKind;
    startY: number;
    startSecondary: number;
    secondaryMode: boolean;
  } | null>(null);

  // Rolling combined GR history ring buffer for visual dynamics feedback
  const grHistoryRef = useRef<number[]>([]);
  const combGrNow = grMagnitudeDb(
    meters?.combGrDb ??
      Math.max(
        grMagnitudeDb(meters?.gateGrDb),
        grMagnitudeDb(meters?.compGrDb),
        grMagnitudeDb(meters?.limGrDb),
      ),
  );
  useEffect(() => {
    const hist = grHistoryRef.current;
    hist.push(combGrNow);
    if (hist.length > 48) hist.shift();
  }, [combGrNow]);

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

  const cw = Math.max(32, width ?? measured.w);
  const ch = Math.max(24, height ?? measured.h);

  // Reserve right strip for live GR bars
  const grStripW = compact ? 18 : 42;
  const pad = useMemo(
    () =>
      compact
        ? { l: 2, r: grStripW + 4, t: 3, b: 3 }
        : { l: 32, r: grStripW + 12, t: 12, b: 22 },
    [compact, grStripW],
  );

  const plotW = Math.max(16, cw - pad.l - pad.r);
  const plotH = Math.max(16, ch - pad.t - pad.b);

  const dbToX = useCallback(
    (db: number) => pad.l + ((clamp(db, minDb, maxDb) - minDb) / (maxDb - minDb)) * plotW,
    [pad.l, plotW, minDb, maxDb],
  );
  const xToDb = useCallback(
    (x: number) => clamp(minDb + ((x - pad.l) / plotW) * (maxDb - minDb), minDb, maxDb),
    [pad.l, plotW, minDb, maxDb],
  );
  const dbToY = useCallback(
    (db: number) => pad.t + (1 - (clamp(db, minDb, maxDb) - minDb) / (maxDb - minDb)) * plotH,
    [pad.t, plotH, minDb, maxDb],
  );

  const activeHandles = useMemo<HandleDef[]>(() => {
    const list: HandleDef[] = [];
    if (dyn.gate?.enabled) {
      list.push({ kind: 'gate', label: 'G', color: '#38c9ff', threshDb: dyn.gate.threshDb });
    }
    if (dyn.leveler?.enabled) {
      list.push({ kind: 'leveler', label: 'V', color: '#34d399', threshDb: dyn.leveler.threshDb });
    }
    if (dyn.comp?.enabled) {
      list.push({ kind: 'comp', label: 'C', color: '#fbbf24', threshDb: dyn.comp.threshDb });
    }
    if (dyn.limiter?.enabled) {
      list.push({ kind: 'limiter', label: 'L', color: '#f87171', threshDb: dyn.limiter.threshDb });
    }
    return list;
  }, [dyn.gate, dyn.leveler, dyn.comp, dyn.limiter]);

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
    const gridStep = compact ? 30 : 15;
    ctx.lineWidth = 1;
    for (let db = minDb + gridStep; db < maxDb; db += gridStep) {
      const gx = Math.round(dbToX(db)) + 0.5;
      const gy = Math.round(dbToY(db)) + 0.5;
      ctx.strokeStyle = 'rgba(255,255,255,0.07)';
      ctx.beginPath();
      ctx.moveTo(gx, pad.t);
      ctx.lineTo(gx, pad.t + plotH);
      ctx.moveTo(pad.l, gy);
      ctx.lineTo(pad.l + plotW, gy);
      ctx.stroke();

      if (!compact) {
        ctx.fillStyle = 'rgba(180, 194, 210, 0.52)';
        ctx.font = "500 9px 'Montserrat', sans-serif";
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${db}`, pad.l - 5, gy);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(`${db}`, gx, pad.t + plotH + 5);
      }
    }

    // Plot area clip
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.l, pad.t, plotW, plotH);
    ctx.clip();

    // 1:1 Unity reference line
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(dbToX(minDb), dbToY(minDb));
    ctx.lineTo(dbToX(maxDb), dbToY(maxDb));
    ctx.stroke();
    ctx.setLineDash([]);

    // Transfer curve + shaded delta from 1:1 unity
    const steps = compact ? 48 : 110;
    const ptsX = new Float32Array(steps + 1);
    const ptsY = new Float32Array(steps + 1);
    const uniY = new Float32Array(steps + 1);

    for (let i = 0; i <= steps; i++) {
      const inDb = minDb + (i / steps) * (maxDb - minDb);
      const outDb = evaluateDynTransferDb(dyn, inDb);
      ptsX[i] = dbToX(inDb);
      ptsY[i] = dbToY(outDb);
      uniY[i] = dbToY(inDb);
    }

    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
      if (i === 0) ctx.moveTo(ptsX[i], ptsY[i]);
      else ctx.lineTo(ptsX[i], ptsY[i]);
    }
    for (let i = steps; i >= 0; i--) {
      ctx.lineTo(ptsX[i], uniY[i]);
    }
    ctx.closePath();
    ctx.fillStyle = dyn.bypassed ? 'rgba(130,142,158,0.12)' : 'rgba(251, 191, 36, 0.14)';
    ctx.fill();

    // Stroke transfer curve
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
      if (i === 0) ctx.moveTo(ptsX[i], ptsY[i]);
      else ctx.lineTo(ptsX[i], ptsY[i]);
    }
    ctx.strokeStyle = dyn.bypassed ? '#7b8798' : '#fbbf24';
    ctx.lineWidth = compact ? 1.6 : 2.2;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Live operating-point dot on transfer curve
    if (meters?.inputDb !== undefined && Number.isFinite(meters.inputDb)) {
      const inDb = clamp(meters.inputDb, minDb, maxDb);
      const outDb = evaluateDynTransferDb(dyn, inDb);
      const ox = dbToX(inDb);
      const oy = dbToY(outDb);
      ctx.beginPath();
      ctx.arc(ox, oy, compact ? 2.5 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = '#38c9ff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Threshold handles
    for (const h of activeHandles) {
      const hx = dbToX(h.threshDb);
      const hy = dbToY(evaluateDynTransferDb(dyn, h.threshDb));
      if (compact) {
        ctx.beginPath();
        ctx.arc(hx, hy, 2.2, 0, Math.PI * 2);
        ctx.fillStyle = dyn.bypassed ? '#7b8798' : h.color;
        ctx.fill();
      } else {
        const isHov = hoveredKind === h.kind;
        // Guide crosshairs
        ctx.strokeStyle = `${h.color}44`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hx, pad.t + plotH);
        ctx.lineTo(hx, hy);
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(hx, hy, isHov ? 9.5 : 8, 0, Math.PI * 2);
        ctx.fillStyle = dyn.bypassed ? '#525d6d' : h.color;
        ctx.fill();
        ctx.strokeStyle = isHov ? '#ffffff' : '#0e1319';
        ctx.lineWidth = isHov ? 2 : 1.5;
        ctx.stroke();

        ctx.fillStyle = '#0a0f15';
        ctx.font = "700 9px 'Montserrat', sans-serif";
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(h.label, hx, hy + 0.5);
      }
    }

    ctx.restore(); // end plot clip

    // Plot border
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1;
    ctx.strokeRect(pad.l + 0.5, pad.t + 0.5, plotW - 1, plotH - 1);

    // Subtle rolling combined GR history ribbon along top of plot (full mode)
    const hist = grHistoryRef.current;
    if (!compact && hist.length > 1 && hist.some((v) => v > 0.2)) {
      const maxRibbonH = Math.min(36, plotH * 0.22);
      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.l + 1, pad.t + 1, plotW - 2, maxRibbonH);
      ctx.clip();
      ctx.beginPath();
      ctx.moveTo(pad.l, pad.t);
      for (let i = 0; i < hist.length; i++) {
        const rx = pad.l + (i / (hist.length - 1)) * plotW;
        const ry = pad.t + clamp(hist[i] / 30, 0, 1) * maxRibbonH;
        ctx.lineTo(rx, ry);
      }
      ctx.lineTo(pad.l + plotW, pad.t);
      ctx.closePath();
      ctx.fillStyle = dyn.bypassed ? 'rgba(123,135,152,0.16)' : 'rgba(248, 113, 113, 0.22)';
      ctx.fill();
      ctx.restore();
    }

    // Live GR attenuation bars (right strip: Gate / Comp / Limiter top-down)
    const stripLeft = pad.l + plotW + (compact ? 4 : 8);
    const barGap = compact ? 2 : 4;
    const grBars = [
      { label: 'G', db: grMagnitudeDb(meters?.gateGrDb), color: '#38c9ff', active: Boolean(dyn.gate?.enabled) },
      { label: 'C', db: grMagnitudeDb(meters?.compGrDb), color: '#fbbf24', active: Boolean(dyn.comp?.enabled) },
      { label: 'L', db: grMagnitudeDb(meters?.limGrDb), color: '#f87171', active: Boolean(dyn.limiter?.enabled) },
    ];
    const barW = Math.max(3, Math.floor((grStripW - barGap * (grBars.length - 1)) / grBars.length));
    const maxGrScale = 30; // 30 dB full-scale GR display

    grBars.forEach((bar, idx) => {
      const bx = stripLeft + idx * (barW + barGap);
      ctx.fillStyle = bar.active ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.03)';
      ctx.fillRect(bx, pad.t, barW, plotH);

      const frac = clamp(bar.db / maxGrScale, 0, 1);
      if (frac > 0.005) {
        ctx.fillStyle = dyn.bypassed ? '#6b7585' : bar.color;
        ctx.fillRect(bx, pad.t, barW, Math.max(2, frac * plotH));
      }

      if (!compact) {
        ctx.fillStyle = bar.active ? bar.color : 'rgba(180,194,210,0.4)';
        ctx.font = "700 9px 'Montserrat', sans-serif";
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(bar.label, bx + barW / 2, pad.t + plotH + 5);
      }
    });

    // Live drag readout pill
    if (!compact && dragReadout) {
      ctx.font = "600 11px 'Montserrat', sans-serif";
      const metrics = ctx.measureText(dragReadout.text);
      const boxW = Math.ceil(metrics.width) + 14;
      const boxH = 22;
      const bx = clamp(dragReadout.x - boxW / 2, pad.l + 4, pad.l + plotW - boxW - 4);
      const by = dragReadout.y - boxH - 14 >= pad.t + 4 ? dragReadout.y - boxH - 14 : dragReadout.y + 14;
      ctx.fillStyle = 'rgba(13, 18, 25, 0.92)';
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.65)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(bx, by, boxW, boxH, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#edf4fc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(dragReadout.text, bx + boxW / 2, by + boxH / 2 + 0.5);
    }

    ctx.restore();
  }, [
    cw,
    ch,
    compact,
    pad,
    plotW,
    plotH,
    grStripW,
    minDb,
    maxDb,
    dbToX,
    dbToY,
    dyn,
    meters,
    activeHandles,
    hoveredKind,
    dragReadout,
  ]);

  const hitTestHandle = useCallback(
    (localX: number, localY: number): HandleDef | null => {
      let best: HandleDef | null = null;
      let bestDist = 18;
      for (const h of activeHandles) {
        const hx = dbToX(h.threshDb);
        const hy = dbToY(evaluateDynTransferDb(dyn, h.threshDb));
        const d = Math.hypot(localX - hx, localY - hy);
        if (d < bestDist) {
          bestDist = d;
          best = h;
        }
      }
      return best;
    },
    [activeHandles, dbToX, dbToY, dyn],
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (compact) {
      onClick?.();
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = hitTestHandle(x, y);
    if (!hit) return;

    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const startSecondary =
      hit.kind === 'comp'
        ? dyn.comp?.ratio ?? 4
        : hit.kind === 'gate'
          ? dyn.gate?.floorDb ?? -40
          : 0;
    dragRef.current = {
      kind: hit.kind,
      startY: y,
      startSecondary,
      secondaryMode: e.shiftKey,
    };
    setDragReadout({
      text: `${hit.kind.toUpperCase()} ${hit.threshDb.toFixed(1)} dB`,
      x: dbToX(hit.threshDb),
      y: dbToY(evaluateDynTransferDb(dyn, hit.threshDb)),
    });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (compact) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (!dragRef.current) {
      const hit = hitTestHandle(x, y);
      setHoveredKind(hit ? hit.kind : null);
      return;
    }

    const drag = dragRef.current;
    const nextThresh = Number(xToDb(x).toFixed(1));
    if (drag.kind === 'gate' && onChangeGate) {
      if (drag.secondaryMode || e.shiftKey) {
        const nextFloor = Number(clamp(drag.startSecondary + (drag.startY - y) * 0.4, -80, 0).toFixed(1));
        onChangeGate({ floorDb: nextFloor });
        setDragReadout({ text: `GATE FLOOR ${nextFloor.toFixed(1)} dB`, x, y });
      } else {
        const clamped = clamp(nextThresh, -80, 0);
        onChangeGate({ threshDb: clamped });
        setDragReadout({
          text: `GATE ${clamped.toFixed(1)} dB`,
          x: dbToX(clamped),
          y: dbToY(evaluateDynTransferDb(dyn, clamped)),
        });
      }
    } else if (drag.kind === 'comp' && onChangeComp) {
      if (drag.secondaryMode || e.shiftKey) {
        const nextRatio = Number(
          clamp(drag.startSecondary * Math.pow(1.015, drag.startY - y), 1, 50).toFixed(1),
        );
        onChangeComp({ ratio: nextRatio });
        setDragReadout({ text: `COMP ${nextRatio.toFixed(1)}:1`, x, y });
      } else {
        const clamped = clamp(nextThresh, -60, 0);
        onChangeComp({ threshDb: clamped });
        setDragReadout({
          text: `COMP ${clamped.toFixed(1)} dB`,
          x: dbToX(clamped),
          y: dbToY(evaluateDynTransferDb(dyn, clamped)),
        });
      }
    } else if (drag.kind === 'limiter' && onChangeLimiter) {
      const clamped = clamp(nextThresh, -30, 0);
      onChangeLimiter({ threshDb: clamped });
      setDragReadout({
        text: `LIM ${clamped.toFixed(1)} dB`,
        x: dbToX(clamped),
        y: dbToY(evaluateDynTransferDb(dyn, clamped)),
      });
    } else if (drag.kind === 'leveler' && onChangeLeveler) {
      const clamped = clamp(nextThresh, -50, 0);
      onChangeLeveler({ threshDb: clamped });
      setDragReadout({
        text: `LVL ${clamped.toFixed(1)} dB`,
        x: dbToX(clamped),
        y: dbToY(evaluateDynTransferDb(dyn, clamped)),
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      setDragReadout(null);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    }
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
          if (!dragRef.current) setHoveredKind(null);
        }}
        style={{
          display: 'block',
          width: `${cw}px`,
          height: `${ch}px`,
          touchAction: compact ? 'auto' : 'none',
          cursor: compact
            ? onClick
              ? 'pointer'
              : 'default'
            : hoveredKind
              ? 'grab'
              : 'default',
        }}
      />
    </div>
  );
};
