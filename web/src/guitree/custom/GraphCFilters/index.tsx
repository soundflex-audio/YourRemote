import React, { useEffect, useRef } from 'react';
import type { GuiWidgetProps } from '../../widgets';
import {
  EMO_F2_MAX_FREQ,
  EMO_F2_MIN_FREQ,
  computeEmoF2Curve,
} from '../emoF2Math';
import {
  GraphCanvasShell,
  colorToRgba,
  drawLineStrip,
  getParamDrawClass,
  readParamBool,
  readParamRealWorld,
  setupHiDpiCanvas,
  type CanvasPoint,
} from '../graphPrimitives';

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
 * Waves `EMO-F2` `<Class Custom="True" Type="GraphCFilters" />` component.
 * Uses the HP/LP filter curve math from `emoF2Math.ts`.
 */
export const GraphCFiltersWidget: React.FC<GuiWidgetProps> = (props) => {
  const { controller, binding, paramTable, resolveSprite, subComp, bypassed = false } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const hasRightParams = binding.hasParam
    ? binding.hasParam('PARAM_R_HPF_FREQ') || binding.hasParam('PARAM_R_LPF_FREQ')
    : false;
  const isStereo =
    subComp !== undefined ? !subComp.toUpperCase().endsWith('M') : hasRightParams;

  const bgResId = controller.backgroundImages[0] ?? '810';
  const bgSrc = resolveSprite(bgResId);

  const hpfLOn = readParamBool(props, 'PARAM_L_HPF_ON', false);
  const hpfLFreq = readParamRealWorld(props, 'PARAM_L_HPF_FREQ', 60);
  const hpfLQ = Math.max(0.1, readParamRealWorld(props, 'PARAM_L_HPF_Q', 1.0));

  const lpfLOn = readParamBool(props, 'PARAM_L_LPF_ON', false);
  const lpfLFreq = readParamRealWorld(props, 'PARAM_L_LPF_FREQ', 16000);
  const lpfLQ = Math.max(0.1, readParamRealWorld(props, 'PARAM_L_LPF_Q', 1.0));

  const hpfROn = isStereo ? readParamBool(props, 'PARAM_R_HPF_ON', false) : false;
  const hpfRFreq = isStereo ? readParamRealWorld(props, 'PARAM_R_HPF_FREQ', 60) : hpfLFreq;
  const hpfRQ = isStereo ? Math.max(0.1, readParamRealWorld(props, 'PARAM_R_HPF_Q', 1.0)) : hpfLQ;

  const lpfROn = isStereo ? readParamBool(props, 'PARAM_R_LPF_ON', false) : false;
  const lpfRFreq = isStereo ? readParamRealWorld(props, 'PARAM_R_LPF_FREQ', 16000) : lpfLFreq;
  const lpfRQ = isStereo ? Math.max(0.1, readParamRealWorld(props, 'PARAM_R_LPF_Q', 1.0)) : lpfLQ;

  const freqParam = paramTable?.byName.get('PARAM_L_GRAPH') ?? paramTable?.byName.get('PARAM_L_HPF_FREQ');
  const minFreq = freqParam && freqParam.min > 0 ? freqParam.min : EMO_F2_MIN_FREQ;
  const maxFreq = freqParam && freqParam.max > minFreq ? freqParam.max : EMO_F2_MAX_FREQ;

  const leftDc = getParamDrawClass(props, 'PARAM_L_GRAPH');
  const rightDc = getParamDrawClass(props, 'PARAM_R_GRAPH');
  const leftColor = bypassed ? '#8b95a5' : colorToRgba(leftDc?.lineColor, 'rgb(255, 144, 0)');
  const leftWidth = leftDc?.lineThickness ?? 2.5;
  const rightColor = bypassed ? '#687385' : colorToRgba(rightDc?.lineColor, 'rgb(15, 203, 80)');
  const rightWidth = rightDc?.lineThickness ?? 1.5;

  const da = controller.drawArea && controller.drawArea.w > 0 ? controller.drawArea : controller.rect;
  const sampleRate = props.sampleRate && props.sampleRate > 0 ? props.sampleRate : 48000;
  const cw = Math.max(1, Math.round(da.w));
  const ch = Math.max(1, Math.round(da.h));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = setupHiDpiCanvas(canvas, cw, ch);
    if (!ctx) return;

    if (isStereo) {
      const ptsR = shortsToCanvasPoints(
        computeEmoF2Curve(
          {
            hpfOn: hpfROn,
            hpfFreq: hpfRFreq,
            hpfQ: hpfRQ,
            lpfOn: lpfROn,
            lpfFreq: lpfRFreq,
            lpfQ: lpfRQ,
          },
          sampleRate,
          minFreq,
          maxFreq,
        ),
        cw,
        ch,
      );
      drawLineStrip(ctx, ptsR, rightColor, rightWidth);
    }

    const ptsL = shortsToCanvasPoints(
      computeEmoF2Curve(
        {
          hpfOn: hpfLOn,
          hpfFreq: hpfLFreq,
          hpfQ: hpfLQ,
          lpfOn: lpfLOn,
          lpfFreq: lpfLFreq,
          lpfQ: lpfLQ,
        },
        sampleRate,
        minFreq,
        maxFreq,
      ),
      cw,
      ch,
    );
    drawLineStrip(ctx, ptsL, leftColor, leftWidth);
  }, [
    cw,
    ch,
    sampleRate,
    minFreq,
    maxFreq,
    isStereo,
    leftColor,
    leftWidth,
    rightColor,
    rightWidth,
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

  return <GraphCanvasShell controller={controller} bgSrc={bgSrc} canvasRef={canvasRef} />;
};

export default GraphCFiltersWidget;
