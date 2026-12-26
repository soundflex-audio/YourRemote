/**
 * Shared low-level Canvas 2D & Waves `<DrawClass>` rendering primitives.
 * Strictly zero plugin-specific assumptions or generic UI chrome — every plugin widget
 * owns its exact native geometry, parameter mapping, colors, and interaction semantics.
 */
import React from 'react';
import {
  normalizedToRealWorld,
  type GuiColor,
  type GuiController,
  type ParsedDrawClass,
} from '../parser';
import type { GuiWidgetProps } from '../widgets';

export interface CanvasPoint {
  x: number;
  y: number;
}

export function clampNum(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

export function colorToRgba(c: GuiColor | undefined, fallback: string, alphaOverride?: number): string {
  if (!c) return fallback;
  const a = alphaOverride !== undefined ? clampNum(alphaOverride, 0, 1) : clampNum(c.a / 255, 0, 1);
  if (a >= 0.999) return `rgb(${c.r}, ${c.g}, ${c.b})`;
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${a.toFixed(3)})`;
}

export function getParamDrawClass(
  props: GuiWidgetProps,
  paramName: string,
): ParsedDrawClass | undefined {
  return props.paramTable?.byName.get(paramName)?.drawClass;
}

export function readParamRealWorld(
  props: GuiWidgetProps,
  paramName: string,
  fallback: number,
): number {
  const p = props.paramTable?.byName.get(paramName);
  const hasHost = props.binding.hasParam ? props.binding.hasParam(paramName) : true;
  if (!hasHost && !p) return fallback;
  const norm = props.binding.getValue(paramName);
  if (p) {
    const rw = normalizedToRealWorld(p, norm);
    return Number.isFinite(rw) ? rw : fallback;
  }
  return Number.isFinite(norm) ? norm : fallback;
}

export function readParamBool(
  props: GuiWidgetProps,
  paramName: string,
  fallback = false,
): boolean {
  const hasHost = props.binding.hasParam ? props.binding.hasParam(paramName) : true;
  const p = props.paramTable?.byName.get(paramName);
  if (!hasHost && !p) return fallback;
  return props.binding.getValue(paramName) >= 0.5;
}

export function readParamDiscrete(
  props: GuiWidgetProps,
  paramName: string,
  fallback = 0,
): number {
  const p = props.paramTable?.byName.get(paramName);
  const norm = props.binding.getValue(paramName);
  if (p) {
    const rw = normalizedToRealWorld(p, norm);
    return Number.isFinite(rw) ? Math.round(rw) : fallback;
  }
  return Number.isFinite(norm) ? Math.round(norm) : fallback;
}

export function setupHiDpiCanvas(
  canvas: HTMLCanvasElement,
  cssW: number,
  cssH: number,
): CanvasRenderingContext2D | null {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
  const targetW = Math.max(1, Math.round(cssW * dpr));
  const targetH = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  return ctx;
}

export function logFreqToX(freqHz: number, minFreq: number, maxFreq: number, width: number): number {
  const f = clampNum(freqHz, minFreq, maxFreq);
  return (Math.log(f / minFreq) / Math.log(maxFreq / minFreq)) * width;
}

export function xToLogFreq(x: number, minFreq: number, maxFreq: number, width: number): number {
  const t = clampNum(x / Math.max(1, width), 0, 1);
  return minFreq * Math.pow(maxFreq / minFreq, t);
}

export function dbToY(db: number, minDb: number, maxDb: number, height: number): number {
  return ((maxDb - db) / Math.max(1e-6, maxDb - minDb)) * height;
}

/**
 * Draw a Waves `DrawLineStrip` anti-aliased curve.
 */
export function drawLineStrip(
  ctx: CanvasRenderingContext2D,
  points: ReadonlyArray<CanvasPoint>,
  strokeStyle: string,
  lineWidth: number,
): void {
  if (points.length < 2 || lineWidth <= 0) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(points[i].x, points[i].y);
  }
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();
}

export interface GradientPipeOptions {
  fillTop?: string;
  fillBottom?: string;
  borderTop?: string;
  borderBottom?: string;
  borderWidth?: number;
}

/**
 * Draw a Waves `DrawGradientPipe_short` filled ribbon between `topPoints` and `bottomPoints`
 * with optional vertical gradient fill and top/bottom border strokes.
 */
export function drawGradientPipe(
  ctx: CanvasRenderingContext2D,
  topPoints: ReadonlyArray<CanvasPoint>,
  bottomPoints: ReadonlyArray<CanvasPoint>,
  height: number,
  opts: GradientPipeOptions,
): void {
  const n = Math.min(topPoints.length, bottomPoints.length);
  if (n < 2) return;

  if (opts.fillTop || opts.fillBottom) {
    ctx.beginPath();
    ctx.moveTo(topPoints[0].x, topPoints[0].y);
    for (let i = 1; i < n; i++) {
      ctx.lineTo(topPoints[i].x, topPoints[i].y);
    }
    for (let i = n - 1; i >= 0; i--) {
      ctx.lineTo(bottomPoints[i].x, bottomPoints[i].y);
    }
    ctx.closePath();

    if (opts.fillTop && opts.fillBottom && opts.fillTop !== opts.fillBottom) {
      const grad = ctx.createLinearGradient(0, 0, 0, Math.max(1, height));
      grad.addColorStop(0, opts.fillTop);
      grad.addColorStop(1, opts.fillBottom);
      ctx.fillStyle = grad;
    } else {
      ctx.fillStyle = opts.fillTop ?? opts.fillBottom ?? 'transparent';
    }
    ctx.fill();
  }

  const bw = opts.borderWidth ?? 0;
  if (bw > 0) {
    if (opts.borderTop) drawLineStrip(ctx, topPoints, opts.borderTop, bw);
    if (opts.borderBottom) drawLineStrip(ctx, bottomPoints, opts.borderBottom, bw);
  }
}

export interface GraphCanvasShellProps {
  controller: GuiController;
  bgSrc?: string;
  glossSrc?: string;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  /** Optional custom DrawArea alignment inside ControlRect (defaults to controller.drawArea ?? controller.rect) */
  useDrawArea?: boolean;
}

/**
 * Native XML-aligned positioning wrapper for Waves `<Class Type="...Graph..." />` components.
 * Layers native `<BackGround>` sprite -> HiDPI `<canvas>` aligned to `<DrawArea>` -> optional `<Gloss>`.
 */
export const GraphCanvasShell: React.FC<GraphCanvasShellProps> = ({
  controller,
  bgSrc,
  glossSrc,
  canvasRef,
  useDrawArea = true,
}) => {
  const outer = controller.rect;
  const da = useDrawArea && controller.drawArea && controller.drawArea.w > 0 && controller.drawArea.h > 0
    ? controller.drawArea
    : outer;
  const canvasLeft = da.l - outer.l;
  const canvasTop = da.t - outer.t;
  const canvasW = Math.max(1, Math.round(da.w));
  const canvasH = Math.max(1, Math.round(da.h));

  return (
    <div
      style={{
        position: 'absolute',
        left: `${outer.l}px`,
        top: `${outer.t}px`,
        width: `${outer.w}px`,
        height: `${outer.h}px`,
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
          left: `${canvasLeft}px`,
          top: `${canvasTop}px`,
          width: `${canvasW}px`,
          height: `${canvasH}px`,
          display: 'block',
          pointerEvents: 'none',
        }}
      />
      {glossSrc && (
        <img
          src={glossSrc}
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
    </div>
  );
};
