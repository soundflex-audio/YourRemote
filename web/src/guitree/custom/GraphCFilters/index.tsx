import React, { useEffect, useRef } from 'react';
import { normalizedToRealWorld } from '../../parser';
import type { GuiWidgetProps } from '../../widgets';
import { evaluateEqResponseDb, type FilterSpec } from '../EqCurveCanvas';

const DEFAULT_MIN_FREQ = 15.625;
const DEFAULT_MAX_FREQ = 21357.44;
const GRAPH_MIN_DB = -18;
const GRAPH_MAX_DB = 18;

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function readFreqHz(
  props: GuiWidgetProps,
  paramName: string,
  fallbackHz: number,
): number {
  const norm = props.binding.getValue(paramName);
  const p = props.paramTable?.byName.get(paramName);
  if (p) {
    return normalizedToRealWorld(p, norm);
  }
  if (!Number.isFinite(norm)) return fallbackHz;
  const clamped = clamp(norm, 0, 1);
  return DEFAULT_MIN_FREQ * Math.pow(DEFAULT_MAX_FREQ / DEFAULT_MIN_FREQ, clamped);
}

function readQValue(props: GuiWidgetProps, paramName: string): number {
  const p = props.paramTable?.byName.get(paramName);
  const fallbackQ = p && Number.isFinite(p.defaultValue) && p.defaultValue > 0.1 ? p.defaultValue : 1.0;
  if (props.binding.hasParam && !props.binding.hasParam(paramName)) {
    return fallbackQ;
  }
  if (!p) return fallbackQ;
  const val = normalizedToRealWorld(p, props.binding.getValue(paramName));
  return Number.isFinite(val) && val > 0.1 ? val : fallbackQ;
}

/**
 * Waves `<Class Custom="True" Type="GraphCFilters" />` component.
 * Renders the native grid background bitmap (e.g. ResID 810) and overlays real-time
 * L/R high-pass + low-pass magnitude curves aligned to the XML `<ControlRect>`.
 * Pointer interaction stays with the native `<Class Type="Marker">` controls layered above.
 */
export const GraphCFiltersWidget: React.FC<GuiWidgetProps> = (props) => {
  const {
    controller,
    binding,
    paramTable,
    resolveSprite,
    subComp,
    bypassed = false,
  } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const hasRightParams = binding.hasParam
    ? binding.hasParam('PARAM_R_HPF_FREQ') || binding.hasParam('PARAM_R_LPF_FREQ')
    : false;
  const isStereo =
    subComp !== undefined
      ? !subComp.toUpperCase().endsWith('M')
      : hasRightParams;

  const bgResId = controller.backgroundImages[0] ?? '810';
  const bgSrc = resolveSprite(bgResId);

  const hpfLOn = binding.getValue('PARAM_L_HPF_ON') >= 0.5;
  const hpfLFreq = readFreqHz(props, 'PARAM_L_HPF_FREQ', 60);
  const hpfLQ = readQValue(props, 'PARAM_L_HPF_Q');

  const lpfLOn = binding.getValue('PARAM_L_LPF_ON') >= 0.5;
  const lpfLFreq = readFreqHz(props, 'PARAM_L_LPF_FREQ', 16000);
  const lpfLQ = readQValue(props, 'PARAM_L_LPF_Q');

  const hpfROn = isStereo ? binding.getValue('PARAM_R_HPF_ON') >= 0.5 : false;
  const hpfRFreq = isStereo ? readFreqHz(props, 'PARAM_R_HPF_FREQ', 60) : hpfLFreq;
  const hpfRQ = isStereo ? readQValue(props, 'PARAM_R_HPF_Q') : hpfLQ;

  const lpfROn = isStereo ? binding.getValue('PARAM_R_LPF_ON') >= 0.5 : false;
  const lpfRFreq = isStereo ? readFreqHz(props, 'PARAM_R_LPF_FREQ', 16000) : lpfLFreq;
  const lpfRQ = isStereo ? readQValue(props, 'PARAM_R_LPF_Q') : lpfLQ;

  const freqParam = paramTable?.byName.get('PARAM_L_HPF_FREQ');
  const minFreq = freqParam && freqParam.min > 0 ? freqParam.min : DEFAULT_MIN_FREQ;
  const maxFreq = freqParam && freqParam.max > minFreq ? freqParam.max : DEFAULT_MAX_FREQ;

  const cw = Math.max(1, Math.round(controller.rect.w));
  const ch = Math.max(1, Math.round(controller.rect.h));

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
    ctx.clearRect(0, 0, cw, ch);

    const logMin = Math.log(minFreq);
    const logSpan = Math.log(maxFreq / minFreq);
    const dbSpan = GRAPH_MAX_DB - GRAPH_MIN_DB;

    const drawChannelCurve = (
      hpf: FilterSpec,
      lpf: FilterSpec,
      strokeColor: string,
      lineWidth: number,
    ) => {
      const samples = Math.max(160, Math.round(cw * 0.5));
      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const t = i / samples;
        const x = t * cw;
        const freq = Math.exp(logMin + t * logSpan);
        const db = evaluateEqResponseDb([], freq, hpf, lpf);
        const clampedDb = clamp(db, GRAPH_MIN_DB - 6, GRAPH_MAX_DB + 6);
        const y = ((GRAPH_MAX_DB - clampedDb) / dbSpan) * ch;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.lineJoin = 'round';
      ctx.stroke();
    };

    const hpfL: FilterSpec = { enabled: hpfLOn, freq: hpfLFreq, slope: 18, q: hpfLQ };
    const lpfL: FilterSpec = { enabled: lpfLOn, freq: lpfLFreq, slope: 18, q: lpfLQ };
    const hpfR: FilterSpec = { enabled: hpfROn, freq: hpfRFreq, slope: 18, q: hpfRQ };
    const lpfR: FilterSpec = { enabled: lpfROn, freq: lpfRFreq, slope: 18, q: lpfRQ };

    if (isStereo) {
      drawChannelCurve(
        hpfR,
        lpfR,
        bypassed ? '#687385' : 'rgb(15, 203, 80)',
        1.5,
      );
    }

    drawChannelCurve(
      hpfL,
      lpfL,
      bypassed ? '#8b95a5' : 'rgb(255, 144, 0)',
      2.5,
    );

    ctx.restore();
  }, [
    cw,
    ch,
    minFreq,
    maxFreq,
    isStereo,
    bypassed,
    hpfLOn,
    hpfLFreq,
    hpfLQ,
    lpfLOn,
    lpfLFreq,
    lpfLQ,
    hpfROn,
    hpfRFreq,
    hpfRQ,
    lpfROn,
    lpfRFreq,
    lpfRQ,
  ]);

  return (
    <div
      style={{
        position: 'absolute',
        left: `${controller.rect.l}px`,
        top: `${controller.rect.t}px`,
        width: `${controller.rect.w}px`,
        height: `${controller.rect.h}px`,
        zIndex: controller.zIndex,
        overflow: 'hidden',
        pointerEvents: 'none',
        userSelect: 'none',
      }}
    >
      {bgSrc && (
        <img
          src={bgSrc}
          alt=""
          draggable={false}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'fill',
            pointerEvents: 'none',
          }}
        />
      )}
      <canvas
        ref={canvasRef}
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          display: 'block',
          pointerEvents: 'none',
        }}
      />
    </div>
  );
};

export default GraphCFiltersWidget;
