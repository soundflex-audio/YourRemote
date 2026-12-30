import React, { useEffect, useRef } from 'react';
import type { GuiWidgetProps } from '../../widgets';
import {
  F6_DEFAULT_FREQS,
  F6_DEFAULT_MAX_FREQ,
  F6_DEFAULT_MIN_FREQ,
  computeF6Curves,
  type F6BandInput,
  type F6EqType,
} from '../f6Math';
import {
  GraphCanvasShell,
  clampNum,
  colorToRgba,
  drawGradientPipe,
  drawLineStrip,
  getParamDrawClass,
  readParamBool,
  readParamDiscrete,
  readParamRealWorld,
  setupHiDpiCanvas,
  type CanvasPoint,
} from '../graphPrimitives';

const F6_FALLBACK_RGB: ReadonlyArray<[number, number, number]> = [
  [232, 114, 91],  // Band 1 coral red
  [184, 227, 118], // Band 2 lime
  [103, 215, 215], // Band 3 teal
  [42, 185, 230],  // Band 4 sky blue
  [105, 118, 207], // Band 5 indigo
  [240, 84, 139],  // Band 6 magenta pink
];

function mapF6BandType(raw: number): F6EqType {
  if (raw === 0) return 0; // Low Shelf
  if (raw === 2) return 2; // High Shelf
  return 1; // Bell
}

function readF6BandRgb(props: GuiWidgetProps, idx: number): [number, number, number] {
  const dc = getParamDrawClass(props, `PARAM_BAND_${idx}_FRQ`);
  const c = dc?.fillColorTop ?? dc?.borderColorTop;
  if (c) return [c.r, c.g, c.b];
  return F6_FALLBACK_RGB[idx - 1] ?? [207, 250, 222];
}

function shortsToCanvasPoints(pts: Array<[number, number]>, cw: number, ch: number): CanvasPoint[] {
  const out: CanvasPoint[] = new Array(pts.length);
  for (let i = 0; i < pts.length; i++) {
    out[i] = {
      x: (pts[i][0] / 1000) * cw,
      y: (1 - pts[i][1] / 1000) * ch,
    };
  }
  return out;
}

/**
 * Waves `F6` / `F6-RTA` `<Class Type="CAnalyzerGraph" />` native dynamic EQ curve canvas.
 * Uses the dynamic EQ filter math from `f6Math.ts` and native `ParamXML <DrawClass>` styles.
 */
export const F6GraphWidget: React.FC<GuiWidgetProps> = (props) => {
  const { controller, paramTable, resolveSprite, bypassed = false } = props;
  const sampleRate = props.sampleRate && props.sampleRate > 0 ? props.sampleRate : 48000;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const bgSrc = controller.backgroundImages[0] ? resolveSprite(controller.backgroundImages[0]) : undefined;
  const glossSrc = controller.glossImages[0] ? resolveSprite(controller.glossImages[0]) : undefined;

  const qStep = (v: number, res: number) => Math.round(v / res) * res;
  const bands: F6BandInput[] = ([1, 2, 3, 4, 5, 6] as const).map((i) => ({
    enabled: readParamBool(props, `PARAM_SELECTED_${i}_STATE`, true),
    type: mapF6BandType(readParamDiscrete(props, `PARAM_BAND_${i}_EQUALIZER_TYPE`, 1)),
    freq: qStep(readParamRealWorld(props, `PARAM_BAND_${i}_FRQ`, F6_DEFAULT_FREQS[i - 1]), 0.01),
    q: Math.max(0.35, qStep(readParamRealWorld(props, `PARAM_BAND_${i}_Q`, 1.0), 0.1)),
    gainDb: qStep(readParamRealWorld(props, `PARAM_BAND_${i}_MAKEUP`, 0), 0.1),
    rangeDb: qStep(readParamRealWorld(props, `PARAM_BAND_${i}_RANGE`, 0), 0.1),
  }));

  const bandRgbs = ([1, 2, 3, 4, 5, 6] as const).map((i) => readF6BandRgb(props, i));

  const hpfOn = readParamBool(props, 'PARAM_SELECTED_7_STATE', false);
  const hpfFreq = readParamRealWorld(props, 'PARAM_BAND_7_FRQ', 19);
  const hpfSlopeIdx = clampNum(readParamDiscrete(props, 'PARAM_BAND_7_Q', 1), 0, 3);

  const lpfOn = readParamBool(props, 'PARAM_SELECTED_8_STATE', false);
  const lpfFreq = readParamRealWorld(props, 'PARAM_BAND_8_FRQ', 17500);
  const lpfSlopeIdx = clampNum(readParamDiscrete(props, 'PARAM_BAND_8_Q', 1), 0, 3);

  const freqParam = paramTable?.byName.get('PARAM_BAND_1_FRQ');
  const minFreq = freqParam && freqParam.min > 0 ? freqParam.min : F6_DEFAULT_MIN_FREQ;
  const maxFreq = freqParam && freqParam.max > minFreq ? freqParam.max : F6_DEFAULT_MAX_FREQ;

  const attnDc = getParamDrawClass(props, 'PARAM_GRAPH_ATTN');
  const totalColor = bypassed
    ? '#8b95a5'
    : colorToRgba(attnDc?.lineColor, 'rgba(207, 250, 222, 0.941)', 0.941);
  const totalWidth = attnDc?.lineThickness && attnDc.lineThickness > 0 ? attnDc.lineThickness : 2.0;

  const da = controller.drawArea && controller.drawArea.w > 0 ? controller.drawArea : controller.rect;
  const cw = Math.max(1, Math.round(da.w));
  const ch = Math.max(1, Math.round(da.h));

  const stateSig = JSON.stringify([bands, hpfOn, hpfFreq, hpfSlopeIdx, lpfOn, lpfFreq, lpfSlopeIdx, bypassed, sampleRate]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = setupHiDpiCanvas(canvas, cw, ch);
    if (!ctx) return;

    const curves = computeF6Curves(
      {
        bands,
        hpf: { enabled: hpfOn, freq: hpfFreq, slopeIdx: hpfSlopeIdx },
        lpf: { enabled: lpfOn, freq: lpfFreq, slopeIdx: lpfSlopeIdx },
        bypassed,
      },
      { sampleRate, minFreq, maxFreq },
    );

    // 1. Native HPF (Band 7) & LPF (Band 8) translucent roll-off shadows
    //    ParamXML <DrawClass>: FillColorTop/Bottom = rgba(250, 250, 250, 25/255)
    const cutAlpha = bypassed ? 0.05 : 25 / 255;
    for (const cut of [curves.hpf, curves.lpf]) {
      drawGradientPipe(
        ctx,
        shortsToCanvasPoints(cut.top, cw, ch),
        shortsToCanvasPoints(cut.bottom, cw, ch),
        ch,
        {
          fillTop: `rgba(250, 250, 250, ${cutAlpha.toFixed(3)})`,
          fillBottom: `rgba(250, 250, 250, ${cutAlpha.toFixed(3)})`,
        },
      );
    }

    // 2. Per-band static fill & dynamic Range excursion ribbon (Bands 1..6)
    //    ParamXML <DrawClass>: FillColorTop = FillColorBottom with alpha = 50/255 (~0.196), no border stroke.
    for (let i = 0; i < 6; i++) {
      const b = bands[i];
      if (!b.enabled) continue;
      const [r, g, bl] = bypassed ? [139, 149, 165] : bandRgbs[i];
      const bandCurve = curves.bands[i];

      if (Math.abs(b.gainDb) > 0.01) {
        const fillAlpha = bypassed ? 0.1 : 50 / 255;
        drawGradientPipe(
          ctx,
          shortsToCanvasPoints(bandCurve.top, cw, ch),
          shortsToCanvasPoints(bandCurve.bottom, cw, ch),
          ch,
          {
            fillTop: `rgba(${r}, ${g}, ${bl}, ${fillAlpha.toFixed(3)})`,
            fillBottom: `rgba(${r}, ${g}, ${bl}, ${fillAlpha.toFixed(3)})`,
          },
        );
      }

      if (bandCurve.rangeTop && bandCurve.rangeBottom) {
        drawGradientPipe(
          ctx,
          shortsToCanvasPoints(bandCurve.rangeTop, cw, ch),
          shortsToCanvasPoints(bandCurve.rangeBottom, cw, ch),
          ch,
          {
            fillTop: `rgba(${r}, ${g}, ${bl}, 0.22)`,
            fillBottom: `rgba(${r}, ${g}, ${bl}, 0.14)`,
            borderBottom: `rgba(${r}, ${g}, ${bl}, 0.65)`,
            borderWidth: 1.0,
          },
        );
      }
    }

    // 3. Combined total EQ response line (`PARAM_GRAPH_ATTN`: rgba(207, 250, 222, 240/255), 2.0px)
    drawLineStrip(ctx, shortsToCanvasPoints(curves.total, cw, ch), totalColor, totalWidth);
  }, [stateSig, cw, ch, minFreq, maxFreq, totalColor, totalWidth]);

  return (
    <GraphCanvasShell
      controller={controller}
      bgSrc={bgSrc}
      glossSrc={glossSrc}
      canvasRef={canvasRef}
    />
  );
};
