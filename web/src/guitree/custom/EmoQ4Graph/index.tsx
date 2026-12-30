import React, { useEffect, useRef } from 'react';
import type { GuiWidgetProps } from '../../widgets';
import {
  EMO_Q4_MAX_FREQ,
  EMO_Q4_MIN_FREQ,
  computeEmoQ4Curve,
  type EmoQ4BandInput,
  type EmoQ4BandType,
} from '../emoQ4Math';
import {
  GraphCanvasShell,
  colorToRgba,
  drawLineStrip,
  getParamDrawClass,
  readParamBool,
  readParamDiscrete,
  readParamRealWorld,
  setupHiDpiCanvas,
  type CanvasPoint,
} from '../graphPrimitives';

const DEFAULT_BAND_FREQS = [92, 459, 3000, 3589];

function mapQ4Type(raw: number): EmoQ4BandType {
  if (raw === 1) return 1;
  if (raw === 2) return 2;
  if (raw === 3) return 3;
  return 0;
}

function readQ4ChannelBands(props: GuiWidgetProps, ch: 'L' | 'R'): EmoQ4BandInput[] {
  return [1, 2, 3, 4].map((i) => ({
    enabled: readParamBool(props, `PARAM_BAND${i}_ON_${ch}`, true),
    type: mapQ4Type(readParamDiscrete(props, `PARAM_BAND${i}_TYPE_${ch}`, 0)),
    isLowBand: i === 1,
    freq: readParamRealWorld(props, `PARAM_BAND${i}_FREQ_${ch}`, DEFAULT_BAND_FREQS[i - 1] ?? 1000),
    q: Math.max(0.05, readParamRealWorld(props, `PARAM_BAND${i}_Q_${ch}`, 0.8)),
    gainDb: readParamRealWorld(props, `PARAM_BAND${i}_GAIN_${ch}`, 0),
  }));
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
 * Waves `EMO-Q4` `<Class Type="Graph" />` native 4-band stereo/mono EQ curve canvas.
 * Uses the 4-band EQ transfer-curve math from `emoQ4Math.ts`.
 */
export const EmoQ4GraphWidget: React.FC<GuiWidgetProps> = (props) => {
  const { controller, binding, paramTable, resolveSprite, subComp, bypassed = false } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const hasRightParams = binding.hasParam ? binding.hasParam('PARAM_BAND1_FREQ_R') : false;
  const isStereo =
    subComp !== undefined ? !subComp.toUpperCase().endsWith('M') : hasRightParams;

  const bgSrc = controller.backgroundImages[0] ? resolveSprite(controller.backgroundImages[0]) : undefined;
  const glossSrc = controller.glossImages[0] ? resolveSprite(controller.glossImages[0]) : undefined;

  const bandsL = readQ4ChannelBands(props, 'L');
  const bandsR = isStereo ? readQ4ChannelBands(props, 'R') : [];

  const freqParam = paramTable?.byName.get('PARAM_GRAPH_L') ?? paramTable?.byName.get('PARAM_BAND_FRQ');
  const minFreq = freqParam && freqParam.min > 0 ? freqParam.min : EMO_Q4_MIN_FREQ;
  const maxFreq = freqParam && freqParam.max > minFreq ? freqParam.max : EMO_Q4_MAX_FREQ;

  const leftDc = getParamDrawClass(props, 'PARAM_GRAPH_L');
  const rightDc = getParamDrawClass(props, 'PARAM_GRAPH_R');
  const leftColor = bypassed ? '#8b95a5' : colorToRgba(leftDc?.lineColor, 'rgb(255, 255, 0)');
  const leftWidth = leftDc?.lineThickness ?? 2.5;
  const rightColor = bypassed ? '#687385' : colorToRgba(rightDc?.lineColor, 'rgb(0, 165, 225)');
  const rightWidth = rightDc?.lineThickness ?? 1.5;

  const da = controller.drawArea && controller.drawArea.w > 0 ? controller.drawArea : controller.rect;
  const cw = Math.max(1, Math.round(da.w));
  const ch = Math.max(1, Math.round(da.h));

  const sampleRate = props.sampleRate && props.sampleRate > 0 ? props.sampleRate : 48000;
  const bandsSig = JSON.stringify([bandsL, bandsR]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = setupHiDpiCanvas(canvas, cw, ch);
    if (!ctx) return;

    if (isStereo && bandsR.length > 0) {
      const ptsR = shortsToCanvasPoints(computeEmoQ4Curve(bandsR, sampleRate, minFreq, maxFreq), cw, ch);
      drawLineStrip(ctx, ptsR, rightColor, rightWidth);
    }
    const ptsL = shortsToCanvasPoints(computeEmoQ4Curve(bandsL, sampleRate, minFreq, maxFreq), cw, ch);
    drawLineStrip(ctx, ptsL, leftColor, leftWidth);
  }, [cw, ch, sampleRate, minFreq, maxFreq, isStereo, leftColor, leftWidth, rightColor, rightWidth, bandsSig]);

  return (
    <GraphCanvasShell
      controller={controller}
      bgSrc={bgSrc}
      glossSrc={glossSrc}
      canvasRef={canvasRef}
    />
  );
};

export default EmoQ4GraphWidget;
