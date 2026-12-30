import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { GuiWidgetProps } from '../../widgets';
import {
  C6_DEFAULT_FREQ_MULT,
  C6_MAX_FREQ,
  C6_MIN_FREQ,
  computeC6Curves,
  computeC6MarkerPoint,
  type C6BandInput,
  type C6ExtraBandInput,
  type C6Point,
} from '../c6Math';
import {
  GraphCanvasShell,
  clampNum,
  colorToRgba,
  drawGradientPipe,
  drawLineStrip,
  getParamDrawClass,
  readParamBool,
  readParamRealWorld,
  setupHiDpiCanvas,
  type CanvasPoint,
} from '../graphPrimitives';

function shortsToCanvasPoints(pts: C6Point[], cw: number, ch: number): CanvasPoint[] {
  const out: CanvasPoint[] = new Array(pts.length);
  for (let i = 0; i < pts.length; i++) {
    out[i] = {
      x: (pts[i][0] / 1000) * cw,
      y: (1 - pts[i][1] / 1000) * ch,
    };
  }
  return out;
}

function quantize(val: number, res: number): number {
  return Math.round(val / res) * res;
}

function isNarrowMarkerEdge(subComp?: string): boolean {
  return Boolean(subComp && /S$/i.test(subComp) && !/QS$/i.test(subComp));
}

function readC6ParamsFromProps(props: GuiWidgetProps) {
  const readMain = (suffix: 'LOW' | 'MID' | 'PRSNC' | 'HIGH'): C6BandInput => ({
    gainDb: quantize(readParamRealWorld(props, `PARAM_MAKEUP_${suffix}`, 0), 0.1),
    rangeDb: quantize(readParamRealWorld(props, `PARAM_RANGE_${suffix}`, 0), 0.1),
    bypass: readParamBool(props, `PARAM_BYPASS_${suffix}`, false),
    solo: readParamBool(props, `PARAM_SOLO_${suffix}`, false),
    listenSc: readParamBool(props, `PARAM_LISTEN_SC_${suffix}`, false),
  });

  const readExtra = (
    idx: 1 | 2,
    fallbackFreq: number,
  ): C6ExtraBandInput => ({
    gainDb: quantize(readParamRealWorld(props, `PARAM_MAKEUP_EXTRABAND_${idx}`, 0), 0.1),
    rangeDb: quantize(readParamRealWorld(props, `PARAM_RANGE_EXTRABAND_${idx}`, 0), 0.1),
    bypass: readParamBool(props, `PARAM_BYPASS_EXTRABAND_${idx}`, false),
    solo: readParamBool(props, `PARAM_SOLO_EXTRABAND_${idx}`, false),
    listenSc: readParamBool(props, `PARAM_LISTEN_SC_EXTRABAND_${idx}`, false),
    freq: quantize(readParamRealWorld(props, `PARAM_WNS_FILTER_BAND_0${idx}_FC`, fallbackFreq), 1),
    q: quantize(readParamRealWorld(props, `PARAM_WNS_FILTER_BAND_0${idx}_Q`, 1.65), 0.05),
    freqMult: readParamRealWorld(
      props,
      `PARAM_WNS_FILTER_BAND_0${idx}_FREQ_MULT`,
      C6_DEFAULT_FREQ_MULT,
    ),
  });

  return {
    lowMidFreq: quantize(readParamRealWorld(props, 'PARAM_LOW_MID_FRQ', 92), 1),
    midPrsncFreq: quantize(readParamRealWorld(props, 'PARAM_MID_PRSNC_FRQ', 4000), 1),
    prsncHighFreq: quantize(readParamRealWorld(props, 'PARAM_PRSNC_HIGH_FRQ', 11071), 1),
    xoverQ: quantize(readParamRealWorld(props, 'PARAM_XOVER_Q', 0.6), 0.01),
    mainBands: [readMain('LOW'), readMain('MID'), readMain('PRSNC'), readMain('HIGH')] as [
      C6BandInput,
      C6BandInput,
      C6BandInput,
      C6BandInput,
    ],
    extraBands: [readExtra(1, 200), readExtra(2, 5003)] as [C6ExtraBandInput, C6ExtraBandInput],
  };
}

/**
 * Waves `C6` `<cCONTROLLER Name="Graph">` native multiband crossover + dynamic range shade canvas.
 * Renders `PARAM_GRAPH_ATTN` using its idle baseline (unity main gain reduction plus floating-band makeup);
 * live audio gain-reduction modulation requires streaming DSP meter updates.
 */
export const C6GraphWidget: React.FC<GuiWidgetProps> = (props) => {
  const { controller, resolveSprite, subComp } = props;
  const sampleRate = props.sampleRate && props.sampleRate > 0 ? props.sampleRate : 48000;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const bgSrc = controller.backgroundImages[0]
    ? resolveSprite(controller.backgroundImages[0])
    : undefined;
  // Omit gloss sprite 10002: its PositionRect (-21,-11,21,11) extends onto the outer
  // axis bezel, so stretching it inside GraphCanvasShell duplicates the axis ticks.

  const c6Params = readC6ParamsFromProps(props);
  const narrowMarkerEdge = isNarrowMarkerEdge(subComp);

  const main0Dc = getParamDrawClass(props, 'PARAM_LOW_MID_FRQ');
  const main1Dc = getParamDrawClass(props, 'PARAM_MID_PRSNC_FRQ');
  const main2Dc = getParamDrawClass(props, 'PARAM_PRSNC_HIGH_FRQ');
  const main3Dc = getParamDrawClass(props, 'PARAM_XOVER_Q');
  const extra0Dc = getParamDrawClass(props, 'PARAM_WNS_FILTER_BAND_01_FC');
  const extra1Dc = getParamDrawClass(props, 'PARAM_WNS_FILTER_BAND_02_FC');
  const shadeDc = getParamDrawClass(props, 'PARAM_GRAPH_SHADE');
  const attnDc = getParamDrawClass(props, 'PARAM_GRAPH_ATTN');

  const da =
    controller.drawArea && controller.drawArea.w > 0 && controller.drawArea.h > 0
      ? controller.drawArea
      : controller.rect;
  const cw = Math.max(1, Math.round(da.w));
  const ch = Math.max(1, Math.round(da.h));
  const stateSig = JSON.stringify([c6Params, narrowMarkerEdge, sampleRate]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = setupHiDpiCanvas(canvas, cw, ch);
    if (!ctx) return;

    const curves = computeC6Curves(c6Params, {
      sampleRate,
      minFreq: C6_MIN_FREQ,
      maxFreq: C6_MAX_FREQ,
      narrowMarkerEdge,
    });

    // 1. Four main crossover band curves
    const mainDefs: Array<[C6Point[], typeof main0Dc]> = [
      [curves.main0, main0Dc],
      [curves.main1, main1Dc],
      [curves.main2, main2Dc],
      [curves.main3, main3Dc],
    ];
    for (const [pts, dc] of mainDefs) {
      drawLineStrip(
        ctx,
        shortsToCanvasPoints(pts, cw, ch),
        colorToRgba(dc?.lineColor, 'rgba(65, 66, 71, 0.863)'),
        dc?.lineThickness ?? 2,
      );
    }

    // 2. Two extra floating-band curves
    drawLineStrip(
      ctx,
      shortsToCanvasPoints(curves.extra0, cw, ch),
      colorToRgba(extra0Dc?.lineColor, 'rgba(23, 252, 255, 0.980)'),
      extra0Dc?.lineThickness ?? 1,
    );
    drawLineStrip(
      ctx,
      shortsToCanvasPoints(curves.extra1, cw, ch),
      colorToRgba(extra1Dc?.lineColor, 'rgba(23, 127, 255, 0.980)'),
      extra1Dc?.lineThickness ?? 1,
    );

    // 3. Dynamic Range / Makeup envelope (`PARAM_GRAPH_SHADE`)
    drawGradientPipe(
      ctx,
      shortsToCanvasPoints(curves.shadeTop, cw, ch),
      shortsToCanvasPoints(curves.shadeBottom, cw, ch),
      ch,
      {
        borderTop: colorToRgba(shadeDc?.borderColorTop, 'rgba(160, 0, 160, 0.627)'),
        borderBottom: colorToRgba(shadeDc?.borderColorBottom, 'rgba(160, 0, 160, 0.627)'),
        borderWidth: shadeDc?.borderThickness ?? 2,
        fillTop: colorToRgba(shadeDc?.fillColorTop, 'rgba(80, 0, 80, 0.627)'),
        fillBottom: colorToRgba(shadeDc?.fillColorBottom, 'rgba(230, 0, 230, 0.373)'),
      },
    );

    // 4. Attenuation curve idle baseline (`PARAM_GRAPH_ATTN`)
    drawLineStrip(
      ctx,
      shortsToCanvasPoints(curves.attn, cw, ch),
      colorToRgba(attnDc?.lineColor, 'rgba(255, 156, 0, 1)'),
      attnDc?.lineThickness ?? 2,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stateSig, cw, ch, main0Dc, main1Dc, main2Dc, main3Dc, extra0Dc, extra1Dc, shadeDc, attnDc]);

  return (
    <GraphCanvasShell
      controller={controller}
      bgSrc={bgSrc}
      canvasRef={canvasRef}
    />
  );
};

interface C6MarkerBindingSpec {
  guiIdx: number;
  horizParam: string;
  vertParam: string;
  altVertParam: string;
  bypassParam: string;
}

const C6_MARKER_SPECS: C6MarkerBindingSpec[] = [
  {
    guiIdx: 0,
    horizParam: 'PARAM_WNS_FILTER_BAND_01_FC',
    vertParam: 'PARAM_MAKEUP_EXTRABAND_1',
    altVertParam: 'PARAM_RANGE_EXTRABAND_1',
    bypassParam: 'PARAM_BYPASS_EXTRABAND_1',
  },
  {
    guiIdx: 1,
    horizParam: 'PARAM_LOW_MID_FRQ',
    vertParam: 'PARAM_MAKEUP_LOW',
    altVertParam: 'PARAM_RANGE_LOW',
    bypassParam: 'PARAM_BYPASS_LOW',
  },
  {
    guiIdx: 2,
    horizParam: 'PARAM_MID_PRSNC_FRQ',
    vertParam: 'PARAM_MAKEUP_MID',
    altVertParam: 'PARAM_RANGE_MID',
    bypassParam: 'PARAM_BYPASS_MID',
  },
  {
    guiIdx: 3,
    horizParam: 'PARAM_MID_PRSNC_FRQ',
    vertParam: 'PARAM_MAKEUP_PRSNC',
    altVertParam: 'PARAM_RANGE_PRSNC',
    bypassParam: 'PARAM_BYPASS_PRSNC',
  },
  {
    guiIdx: 4,
    horizParam: 'PARAM_PRSNC_HIGH_FRQ',
    vertParam: 'PARAM_MAKEUP_HIGH',
    altVertParam: 'PARAM_RANGE_HIGH',
    bypassParam: 'PARAM_BYPASS_HIGH',
  },
  {
    guiIdx: 5,
    horizParam: 'PARAM_WNS_FILTER_BAND_02_FC',
    vertParam: 'PARAM_MAKEUP_EXTRABAND_2',
    altVertParam: 'PARAM_RANGE_EXTRABAND_2',
    bypassParam: 'PARAM_BYPASS_EXTRABAND_2',
  },
];

function createC6MarkerWidget(spec: C6MarkerBindingSpec): React.FC<GuiWidgetProps> {
  const C6MarkerWidget: React.FC<GuiWidgetProps> = (props) => {
    const { controller, binding, resolveSprite, disabled = false, subComp } = props;
    const sampleRate = props.sampleRate && props.sampleRate > 0 ? props.sampleRate : 48000;
    const [hovered, setHovered] = useState(false);
    const [dragging, setDragging] = useState(false);
    const dragRef = useRef<{
      pointerId: number;
      startX: number;
      startY: number;
      startH: number;
      startV: number;
      lastH: number;
      lastV: number;
      alt: boolean;
    } | null>(null);

    const c6Params = readC6ParamsFromProps(props);
    const narrowMarkerEdge = isNarrowMarkerEdge(subComp);
    const markerSig = JSON.stringify([c6Params, narrowMarkerEdge, sampleRate]);
    const [mx, my] = useMemo(
      () =>
        computeC6MarkerPoint(c6Params, spec.guiIdx, {
          sampleRate,
          minFreq: C6_MIN_FREQ,
          maxFreq: C6_MAX_FREQ,
          narrowMarkerEdge,
        }),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [markerSig],
    );
    const rect = controller.rect;
    const leftPx = clampNum((mx / 1000) * rect.w, 0, rect.w);
    const topPx = clampNum((1 - my / 1000) * rect.h, 0, rect.h);

    const isBypassed = readParamBool(props, spec.bypassParam, false);
    const coreResId =
      controller.classImages.find((i) => i.type === 'On')?.resId ??
      controller.classImages.find((i) => i.type === 'Off')?.resId;
    const coreSrc = coreResId ? resolveSprite(coreResId) : undefined;

    const sel = controller.selectionImages;
    const resId =
      (disabled && sel.Disabled) ||
      (dragging && !disabled && (sel.Active || sel.Selected)) ||
      (hovered && !disabled && sel.Selected) ||
      sel.Idle ||
      sel.Active ||
      sel.Selected ||
      sel.Disabled;
    const src = resId ? resolveSprite(resId) : undefined;
    if (!src && !coreSrc) return null;

    const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (disabled || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const vKey = e.altKey ? spec.altVertParam : spec.vertParam;
      const startH = clampNum(binding.getValue(spec.horizParam), 0, 1);
      const startV = clampNum(binding.getValue(vKey), 0, 1);
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startH,
        startV,
        lastH: startH,
        lastV: startV,
        alt: e.altKey,
      };
      setDragging(true);
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const st = dragRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      const dx = e.clientX - st.startX;
      const dy = e.clientY - st.startY;
      const scaleX = rect.w > 0 ? 1 / rect.w : 1 / 557;
      const baseScaleY = rect.h > 0 ? 1 / rect.h : 1 / 160;
      // Graph Y spans -18..18 dB (36 dB), while Range parameters span -24..18 dB (42 dB).
      const scaleY = st.alt ? baseScaleY * (36 / 42) : baseScaleY;
      const nextH = clampNum(st.startH + dx * scaleX, 0, 1);
      const nextV = clampNum(st.startV - dy * scaleY, 0, 1);
      if (nextH !== st.lastH) {
        st.lastH = nextH;
        binding.setValue(spec.horizParam, nextH);
      }
      if (nextV !== st.lastV) {
        st.lastV = nextV;
        binding.setValue(st.alt ? spec.altVertParam : spec.vertParam, nextV);
      }
    };

    const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
      const st = dragRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      dragRef.current = null;
      setDragging(false);
    };

    const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
      binding.setValue(spec.vertParam, 0.5);
    };

    return (
      <div
        style={{
          position: 'absolute',
          left: `${rect.l + leftPx}px`,
          top: `${rect.t + topPx}px`,
          transform: 'translate(-50%, -50%)',
          zIndex: Math.max(controller.zIndex, 40) + spec.guiIdx,
          cursor: disabled ? 'default' : dragging ? 'grabbing' : 'grab',
          opacity: isBypassed ? 0.45 : 1,
          touchAction: 'none',
          userSelect: 'none',
        }}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={handleDoubleClick}
      >
        {coreSrc && (
          <img
            src={coreSrc}
            alt=""
            draggable={false}
            style={{
              position: src ? 'absolute' : 'static',
              left: src ? '50%' : undefined,
              top: src ? '50%' : undefined,
              transform: src ? 'translate(-50%, -50%)' : undefined,
              display: 'block',
              pointerEvents: 'none',
              userSelect: 'none',
            }}
          />
        )}
        {src && (
          <img
            src={src}
            alt=""
            draggable={false}
            style={{ position: 'relative', display: 'block', pointerEvents: 'none', userSelect: 'none' }}
          />
        )}
      </div>
    );
  };
  return C6MarkerWidget;
}

export const C6Band1MarkerWidget = createC6MarkerWidget(C6_MARKER_SPECS[0]);
export const C6Band2MarkerWidget = createC6MarkerWidget(C6_MARKER_SPECS[1]);
export const C6Band3MarkerWidget = createC6MarkerWidget(C6_MARKER_SPECS[2]);
export const C6Band4MarkerWidget = createC6MarkerWidget(C6_MARKER_SPECS[3]);
export const C6Band5MarkerWidget = createC6MarkerWidget(C6_MARKER_SPECS[4]);
export const C6Band6MarkerWidget = createC6MarkerWidget(C6_MARKER_SPECS[5]);
