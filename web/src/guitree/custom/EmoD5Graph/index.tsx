import React, { useEffect, useRef, useState } from 'react';
import type { GuiWidgetProps } from '../../widgets';
import { getSpriteDimsByUrl, rememberSpriteDims } from '../../zipStore';
import {
  computeEmoD5Eq,
  computeEmoD5Transfer,
} from '../emoD5Math';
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
 * Waves `EMO-D5` main dynamics transfer curve (`<cCONTROLLER Name="Graph" />`, 242x242).
 * Uses the dynamics transfer-curve math from `emoD5Math.ts`.
 */
export const EmoD5TransferGraphWidget: React.FC<GuiWidgetProps> = (props) => {
  const { controller, resolveSprite, bypassed = false } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const bgResId = controller.backgroundImages[0] ?? '2202';
  const bgSrc = resolveSprite(bgResId);

  const gateOn = readParamBool(props, 'PARAM_GATE_ON', false);
  const gateExp = readParamDiscrete(props, 'PARAM_GATE_EXP', 0);
  const gateThreshDb = readParamRealWorld(props, 'PARAM_GATE_THRESH', -24);
  const gateFloorDb = readParamRealWorld(props, 'PARAM_GATE_FLOOR', -144);
  const gateRatio = readParamRealWorld(props, 'PARAM_GATE_RATIO', 4.0);
  const gateKnee = readParamRealWorld(props, 'PARAM_GATE_KNEE', 5.0);

  const compOn = readParamBool(props, 'PARAM_COMP_ON', false);
  const compThreshDb = readParamRealWorld(props, 'PARAM_COMP_THRESH', -14);
  const compRatio = readParamRealWorld(props, 'PARAM_COMP_RATIO', 3.0);
  const compKneeIdx = readParamDiscrete(props, 'PARAM_COMP_KNEE', 1);
  const compMixPct = clampNum(readParamRealWorld(props, 'PARAM_COMP_MIX', 100), 0, 100);

  const limOn = readParamBool(props, 'PARAM_LIMITER_ON', false);
  const limThreshDb = readParamRealWorld(props, 'PARAM_LIMITER_THRESH', 0);
  const limAutoMakeup = readParamBool(props, 'PARAM_LIMITER_AUTO_MAKEUP', false);
  const limMakeupDb = readParamRealWorld(props, 'PARAM_LIMITER_MAKEUP', 0);

  const lvlOn = readParamBool(props, 'PARAM_LEVELLER_ON', false);
  const lvlTargetDb = readParamRealWorld(props, 'PARAM_LEVELLER_TARGET', -14);
  const lvlRangeDb = readParamRealWorld(props, 'PARAM_LEVELLER_RANGE', 6);

  const da = controller.drawArea && controller.drawArea.w > 0 ? controller.drawArea : controller.rect;
  const cw = Math.max(1, Math.round(da.w));
  const ch = Math.max(1, Math.round(da.h));

  const curveDc = getParamDrawClass(props, 'PARAM_COMP_GATE_GRAPH');
  const limDc = getParamDrawClass(props, 'PARAM_LIM_GRAPH');
  const lvlDc = getParamDrawClass(props, 'PARAM_LEVELLER_TARGET');

  const curveColor = bypassed
    ? '#8b95a5'
    : colorToRgba(curveDc?.lineColor, 'rgb(255, 255, 0)');
  const curveWidth = Math.max(1.0, curveDc?.lineThickness ?? 1.0);
  const limBorderColor = bypassed
    ? 'rgba(139, 149, 165, 0.5)'
    : colorToRgba(limDc?.borderColorBottom ?? limDc?.borderColorTop, 'rgba(255, 0, 0, 0.85)');
  const limFillTop = bypassed
    ? 'rgba(139, 149, 165, 0.15)'
    : colorToRgba(limDc?.fillColorTop, 'rgba(255, 0, 0, 0.35)', 0.35);
  const limFillBottom = bypassed
    ? 'rgba(139, 149, 165, 0.08)'
    : colorToRgba(limDc?.fillColorBottom, 'rgba(255, 0, 0, 0.18)', 0.18);
  const lvlColor = bypassed
    ? 'rgba(139, 149, 165, 0.45)'
    : colorToRgba(lvlDc?.lineColor, 'rgba(10, 155, 190, 0.784)');
  const lvlWidth = lvlDc?.lineThickness && lvlDc.lineThickness > 0 ? lvlDc.lineThickness : 5.0;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = setupHiDpiCanvas(canvas, cw, ch);
    if (!ctx) return;

    const curves = computeEmoD5Transfer({
      gateOn,
      gateExp,
      gateThreshDb,
      gateFloorDb,
      gateRatio,
      gateKnee,
      compOn,
      compThreshDb,
      compRatio,
      compKneeIdx,
      compMixPct,
      limOn,
      limThreshDb,
      limAutoMakeup,
      limMakeupDb,
      lvlOn,
      lvlTargetDb,
      lvlRangeDb,
    });

    // 1. Limiter ceiling pipe (`PARAM_LIM_GRAPH`)
    const limTopPts = shortsToCanvasPoints(curves.limTop, cw, ch);
    const limBotPts = shortsToCanvasPoints(curves.limBottom, cw, ch);
    if (limOn && curves.limTop[0][1] > curves.limBottom[0][1]) {
      drawGradientPipe(ctx, limTopPts, limBotPts, ch, {
        fillTop: limFillTop,
        fillBottom: limFillBottom,
        borderBottom: limBorderColor,
        borderWidth: 1.5,
      });
    } else {
      const y = clampNum(limBotPts[0].y, 0.75, ch - 0.75);
      drawLineStrip(
        ctx,
        [
          { x: 0, y },
          { x: cw, y },
        ],
        limBorderColor,
        1.5,
      );
    }

    // 2. Leveler target highlight along transfer curve (`PARAM_LEVELLER_TARGET`)
    if (lvlOn) {
      const lvlPts = shortsToCanvasPoints(curves.levellerTarget, cw, ch);
      drawLineStrip(ctx, lvlPts, lvlColor, lvlWidth);
    }

    // 3. Main yellow Gate/Exp + Comp transfer curve (`PARAM_COMP_GATE_GRAPH`)
    const mainPts = shortsToCanvasPoints(curves.compGate, cw, ch);
    drawLineStrip(ctx, mainPts, curveColor, curveWidth);
  }, [
    cw,
    ch,
    gateOn,
    gateExp,
    gateThreshDb,
    gateFloorDb,
    gateRatio,
    gateKnee,
    compOn,
    compThreshDb,
    compRatio,
    compKneeIdx,
    compMixPct,
    limOn,
    limThreshDb,
    limAutoMakeup,
    limMakeupDb,
    lvlOn,
    lvlTargetDb,
    lvlRangeDb,
    curveColor,
    curveWidth,
    limBorderColor,
    limFillTop,
    limFillBottom,
    lvlColor,
    lvlWidth,
  ]);

  return <GraphCanvasShell controller={controller} bgSrc={bgSrc} canvasRef={canvasRef} />;
};

/**
 * Waves `EMO-D5` lower sidechain/DeEsser filter graph (`<cCONTROLLER Name="Eq Graph" />`).
 * Uses the sidechain/DeEsser filter curve math from `emoD5Math.ts`.
 */
export const EmoD5EqGraphWidget: React.FC<GuiWidgetProps> = (props) => {
  const { controller, resolveSprite, bypassed = false } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const bgResId = controller.backgroundImages[0] ?? '200';
  const bgSrc = resolveSprite(bgResId);
  const sampleRate = props.sampleRate && props.sampleRate > 0 ? props.sampleRate : 48000;

  const deesserOn = readParamBool(props, 'PARAM_DEESSER_ON', false);
  const deesserFreq = readParamRealWorld(props, 'PARAM_DEESSER_FREQ', 4490);
  const deesserRangeDb = readParamRealWorld(props, 'PARAM_DEESSER_RANGE', -6);
  const deesserQ = readParamRealWorld(props, 'PARAM_DEESSER_Q', Math.SQRT1_2);
  const deesserMode = readParamDiscrete(props, 'PARAM_DEESSER_MODE', 0);

  const compHpfOn = readParamBool(props, 'PARAM_COMP_HPF_ON', false);
  const compHpfFreq = readParamRealWorld(props, 'PARAM_COMP_HPF_FREQ', 60);
  const compLpfOn = readParamBool(props, 'PARAM_COMP_LPF_ON', false);
  const compLpfFreq = readParamRealWorld(props, 'PARAM_COMP_LPF_FREQ', 15000);

  const gateHpfOn = readParamBool(props, 'PARAM_GATE_HPF_ON', false);
  const gateHpfFreq = readParamRealWorld(props, 'PARAM_GATE_HPF_FREQ', 60);
  const gateLpfOn = readParamBool(props, 'PARAM_GATE_LPF_ON', false);
  const gateLpfFreq = readParamRealWorld(props, 'PARAM_GATE_LPF_FREQ', 15000);

  const da = controller.drawArea && controller.drawArea.w > 0 ? controller.drawArea : controller.rect;
  const cw = Math.max(1, Math.round(da.w));
  const ch = Math.max(1, Math.round(da.h));

  const deEsBaseDc = getParamDrawClass(props, 'PARAM_DEESSER_GRAPH');
  const deEsRangeDc = getParamDrawClass(props, 'PARAM_DEESSER_RANGE_GRAPH');
  const compEqDc = getParamDrawClass(props, 'PARAM_COMP_EQ_GRAPH');
  const gateEqDc = getParamDrawClass(props, 'PARAM_GATE_EQ_GRAPH');

  const deEsBaseColor = bypassed
    ? 'rgba(139, 149, 165, 0.5)'
    : colorToRgba(deEsBaseDc?.lineColor, 'rgb(113, 86, 200)');
  const deEsCurveColor = bypassed
    ? 'rgba(139, 149, 165, 0.65)'
    : colorToRgba(deEsRangeDc?.borderColorBottom ?? deEsRangeDc?.borderColorTop, 'rgba(160, 0, 160, 0.9)');
  const deEsFillTop = bypassed
    ? 'rgba(139, 149, 165, 0.22)'
    : colorToRgba(deEsRangeDc?.fillColorTop, 'rgba(80, 0, 80, 0.627)');
  const deEsFillBot = bypassed
    ? 'rgba(139, 149, 165, 0.12)'
    : colorToRgba(deEsRangeDc?.fillColorBottom, 'rgba(230, 0, 230, 0.373)');
  const compEqColor = bypassed
    ? 'rgba(139, 149, 165, 0.6)'
    : colorToRgba(compEqDc?.lineColor, 'rgb(243, 91, 18)');
  const gateEqColor = bypassed
    ? 'rgba(139, 149, 165, 0.6)'
    : colorToRgba(gateEqDc?.lineColor, 'rgb(6, 100, 255)');

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = setupHiDpiCanvas(canvas, cw, ch);
    if (!ctx) return;

    const curves = computeEmoD5Eq(
      {
        compHpfOn,
        compHpfFreq,
        compLpfOn,
        compLpfFreq,
        gateHpfOn,
        gateHpfFreq,
        gateLpfOn,
        gateLpfFreq,
        deesserOn,
        deesserMode,
        deesserFreq,
        deesserQ,
        deesserRangeDb,
      },
      sampleRate,
    );

    // 1. Native purple-blue 0 dB baseline (`PARAM_DEESSER_GRAPH`)
    drawLineStrip(
      ctx,
      [
        { x: 0, y: 0.5 },
        { x: cw, y: 0.5 },
      ],
      deEsBaseColor,
      1.0,
    );

    // 2. DeEsser range curve / pipe (`PARAM_DEESSER_RANGE_GRAPH`)
    const dTop = shortsToCanvasPoints(curves.deesserRangeTop, cw, ch);
    const dBot = shortsToCanvasPoints(curves.deesserRangeBottom, cw, ch);
    if (deesserOn) {
      drawGradientPipe(ctx, dTop, dBot, ch, {
        fillTop: deEsFillTop,
        fillBottom: deEsFillBot,
        borderBottom: deEsCurveColor,
        borderWidth: 2.0,
      });
    } else {
      drawLineStrip(ctx, dBot, deEsCurveColor, 2.0);
    }

    // 3. Gate sidechain HPF/LPF curve (`PARAM_GATE_EQ_GRAPH`)
    if (gateHpfOn || gateLpfOn) {
      drawLineStrip(ctx, shortsToCanvasPoints(curves.gateEq, cw, ch), gateEqColor, gateEqDc?.lineThickness ?? 1.3);
    }

    // 4. Comp sidechain HPF/LPF curve (`PARAM_COMP_EQ_GRAPH`)
    if (compHpfOn || compLpfOn) {
      drawLineStrip(ctx, shortsToCanvasPoints(curves.compEq, cw, ch), compEqColor, compEqDc?.lineThickness ?? 1.3);
    }
  }, [
    cw,
    ch,
    sampleRate,
    deesserOn,
    deesserFreq,
    deesserRangeDb,
    deesserQ,
    deesserMode,
    compHpfOn,
    compHpfFreq,
    compLpfOn,
    compLpfFreq,
    gateHpfOn,
    gateHpfFreq,
    gateLpfOn,
    gateLpfFreq,
    deEsBaseColor,
    deEsCurveColor,
    deEsFillTop,
    deEsFillBot,
    compEqColor,
    gateEqColor,
    compEqDc?.lineThickness,
    gateEqDc?.lineThickness,
  ]);

  return <GraphCanvasShell controller={controller} bgSrc={bgSrc} canvasRef={canvasRef} />;
};

/**
 * Waves `EMO-D5` right combined attenuation meter (`<cCONTROLLER Name="GraphAttn" />`, ResID 202).
 */
export const EmoD5AttnGraphWidget: React.FC<GuiWidgetProps> = (props) => {
  const { controller, binding, resolveSprite } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const bgSrc = resolveSprite(controller.backgroundImages[0] ?? '202');

  const da = controller.drawArea && controller.drawArea.w > 0 ? controller.drawArea : controller.rect;
  const cw = Math.max(1, Math.round(da.w));
  const ch = Math.max(1, Math.round(da.h));

  const lvlAtten = binding.getMeter ? binding.getMeter('PARAM_LEVELLER_ATTEN') : 0;
  const compAtten = binding.getMeter ? binding.getMeter('PARAM_COMP_ATTEN') : 0;
  const limAtten = binding.getMeter ? binding.getMeter('PARAM_LIMITER_ATTEN') : 0;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = setupHiDpiCanvas(canvas, cw, ch);
    if (!ctx) return;
    const drawBar = (norm: number, x: number, w: number, color: string) => {
      const h = clampNum(norm, 0, 1) * ch;
      if (h < 0.5) return;
      ctx.fillStyle = color;
      ctx.fillRect(x, 0, w, h);
    };
    const colW = Math.max(2, Math.floor(cw / 3));
    drawBar(lvlAtten, 0, colW, 'rgba(48, 186, 203, 0.85)');
    drawBar(compAtten, colW, colW, 'rgba(243, 91, 18, 0.85)');
    drawBar(limAtten, colW * 2, cw - colW * 2, 'rgba(255, 0, 0, 0.85)');
  }, [cw, ch, lvlAtten, compAtten, limAtten]);

  return <GraphCanvasShell controller={controller} bgSrc={bgSrc} canvasRef={canvasRef} />;
};

/**
 * Waves `EMO-D5` left gate envelope bar (`<cCONTROLLER Name="GraphGate" />`).
 */
export const EmoD5GateGraphWidget: React.FC<GuiWidgetProps> = (props) => {
  const { controller, binding, resolveSprite } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const bgSrc = controller.backgroundImages[0] ? resolveSprite(controller.backgroundImages[0]) : undefined;

  const da = controller.drawArea && controller.drawArea.w > 0 ? controller.drawArea : controller.rect;
  const cw = Math.max(1, Math.round(da.w));
  const ch = Math.max(1, Math.round(da.h));
  const gateEnv = binding.getMeter ? binding.getMeter('PARAM_GATE_ENV') : 0;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = setupHiDpiCanvas(canvas, cw, ch);
    if (!ctx) return;
    const h = clampNum(gateEnv, 0, 1) * ch;
    if (h >= 0.5) {
      ctx.fillStyle = 'rgba(0, 220, 50, 0.7)';
      ctx.fillRect(0, ch - h, cw, h);
    }
  }, [cw, ch, gateEnv]);

  return <GraphCanvasShell controller={controller} bgSrc={bgSrc} canvasRef={canvasRef} />;
};

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function dynDbToNorm(db: number): number {
  return clamp01((db + 100) / 100);
}

interface D5MarkerShellProps {
  widgetProps: GuiWidgetProps;
  cx: number;
  cy: number;
  alignTopLeft?: boolean;
  isOn: boolean;
  onOffParam: string;
  dragMode: 'comp' | 'gate' | 'lim' | 'deesser';
  secondaryCycle?: { param: string; steps: number };
  altVertParam?: string;
  resetParams: Array<{ name: string; defaultNorm: number }>;
}

const EmoD5MarkerShell: React.FC<D5MarkerShellProps> = ({
  widgetProps,
  cx,
  cy,
  alignTopLeft = false,
  isOn,
  onOffParam,
  dragMode,
  secondaryCycle,
  altVertParam,
  resetParams,
}) => {
  const { controller, binding, resolveSprite, resolveSpriteScale, disabled = false, scale = 1 } =
    widgetProps;
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);
  const dragRef = useRef<{
    isAlt: boolean;
    startX: number;
    startY: number;
    startV1: number;
    startV2: number;
    startAlt: number;
    moved: boolean;
    gestureKeys: string[];
  } | null>(null);

  const onImg = controller.classImages.find((i) => i.type === 'On')?.resId;
  const offImg = controller.classImages.find((i) => i.type === 'Off')?.resId;
  const baseResId = isOn ? (onImg ?? offImg) : (offImg ?? onImg);
  const src = baseResId ? resolveSprite(baseResId) : undefined;
  const spriteScale = baseResId && resolveSpriteScale ? resolveSpriteScale(baseResId) : 1;

  const sel = controller.selectionImages;
  const selResId = dragging
    ? (sel.Active ?? sel.Selected)
    : hovered
      ? sel.Selected
      : undefined;
  const selSrc = selResId ? resolveSprite(selResId) : undefined;

  const primaryKeys =
    dragMode === 'comp'
      ? ['PARAM_COMP_THRESH']
      : dragMode === 'gate'
        ? ['PARAM_GATE_THRESH']
        : dragMode === 'lim'
          ? ['PARAM_LIMITER_THRESH']
          : ['PARAM_DEESSER_FREQ', 'PARAM_DEESSER_RANGE'];

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const isAlt = e.altKey;
    const gestureKeys = isAlt && altVertParam ? [altVertParam] : !isAlt ? primaryKeys : [];
    if (gestureKeys.length > 0 && !isAlt) {
      binding.beginGesture?.(gestureKeys);
    }
    setDragging(true);
    dragRef.current = {
      isAlt,
      startX: e.clientX,
      startY: e.clientY,
      startV1: clamp01(binding.getValue(primaryKeys[0])),
      startV2: primaryKeys[1] ? clamp01(binding.getValue(primaryKeys[1])) : 0,
      startAlt: altVertParam ? clamp01(binding.getValue(altVertParam)) : 0,
      moved: false,
      gestureKeys,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || disabled) return;
    const rawDx = e.clientX - drag.startX;
    const rawDy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(rawDx, rawDy) > 3) {
      drag.moved = true;
      if (drag.isAlt && drag.gestureKeys.length > 0) {
        binding.beginGesture?.(drag.gestureKeys);
      }
    }
    const dx = rawDx / Math.max(0.25, scale);
    const dy = (drag.startY - e.clientY) / Math.max(0.25, scale);
    const fine = e.shiftKey ? 0.25 : 1;

    if (drag.isAlt) {
      if (!drag.moved || !altVertParam) return;
      const denom = e.shiftKey ? 450 : 150;
      binding.setValue(altVertParam, clamp01(drag.startAlt + dy / denom));
      return;
    }

    const w = Math.max(1, controller.rect.w);
    const h = Math.max(1, controller.rect.h);
    if (dragMode === 'comp') {
      const dDb = ((dx + dy) * 0.5 * fine * 100) / w;
      binding.setValue('PARAM_COMP_THRESH', clamp01(drag.startV1 + dDb / 48));
    } else if (dragMode === 'gate') {
      const dDb = ((dx + dy) * 0.5 * fine * 100) / w;
      binding.setValue('PARAM_GATE_THRESH', clamp01(drag.startV1 + dDb / 144));
    } else if (dragMode === 'lim') {
      const dDb = (dy * fine * 100) / h;
      binding.setValue('PARAM_LIMITER_THRESH', clamp01(drag.startV1 + dDb / 48));
    } else {
      binding.setValue('PARAM_DEESSER_FREQ', clamp01(drag.startV1 + (dx * fine) / w));
      binding.setValue('PARAM_DEESSER_RANGE', clamp01(drag.startV2 + (dy * fine) / h));
    }
  };

  const finishPointer = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragging(false);
    if (drag.gestureKeys.length > 0 && (!drag.isAlt || drag.moved)) {
      binding.endGesture?.(drag.gestureKeys);
    }
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (!cancelled && !disabled && drag.isAlt && !drag.moved) {
      for (const rp of resetParams) {
        binding.setValue(rp.name, rp.defaultNorm);
      }
    }
  };

  const onContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!secondaryCycle || disabled) return;
    e.preventDefault();
    e.stopPropagation();
    const cur = binding.getValue(secondaryCycle.param);
    const curIdx = Math.max(
      0,
      Math.min(
        secondaryCycle.steps - 1,
        cur > 1 ? Math.round(cur) : Math.round(clamp01(cur) * (secondaryCycle.steps - 1)),
      ),
    );
    const nextIdx = (curIdx + 1) % secondaryCycle.steps;
    binding.setValue(secondaryCycle.param, nextIdx / (secondaryCycle.steps - 1));
  };

  return (
    <div
      style={{
        position: 'absolute',
        left: `${controller.rect.l}px`,
        top: `${controller.rect.t}px`,
        width: `${controller.rect.w}px`,
        height: `${controller.rect.h}px`,
        zIndex: controller.zIndex,
        pointerEvents: 'none',
        overflow: 'hidden',
      }}
    >
      <div
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishPointer(e, false)}
        onPointerCancel={(e) => finishPointer(e, true)}
        onContextMenu={onContextMenu}
        onDoubleClick={(e) => {
          if (disabled || e.altKey) return;
          e.stopPropagation();
          binding.setValue(onOffParam, isOn ? 0 : 1);
        }}
        style={{
          position: 'absolute',
          left: `${cx}px`,
          top: `${cy}px`,
          transform: alignTopLeft ? 'translate(0, 0)' : 'translate(-50%, -50%)',
          pointerEvents: 'auto',
          touchAction: 'none',
          cursor: disabled ? 'default' : dragging ? 'grabbing' : 'grab',
        }}
      >
        {src ? (
          <div style={{ position: 'relative', display: 'inline-block', lineHeight: 0 }}>
            <img
              src={src}
              alt=""
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  rememberSpriteDims(src, img.naturalWidth, img.naturalHeight);
                  const cur = getSpriteDimsByUrl(src) ?? imgDims;
                  if (!cur || cur.w !== img.naturalWidth || cur.h !== img.naturalHeight) {
                    setImgDims({ w: img.naturalWidth, h: img.naturalHeight });
                  }
                }
              }}
              style={{
                display: 'block',
                width: (getSpriteDimsByUrl(src) ?? imgDims) ? `${(getSpriteDimsByUrl(src) ?? imgDims)!.w / spriteScale}px` : undefined,
                height: (getSpriteDimsByUrl(src) ?? imgDims) ? `${(getSpriteDimsByUrl(src) ?? imgDims)!.h / spriteScale}px` : undefined,
                pointerEvents: 'none',
                userSelect: 'none',
              }}
            />
            {selSrc && (
              <img
                src={selSrc}
                alt=""
                draggable={false}
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: '50%',
                  transform: 'translate(-50%, -50%)',
                  pointerEvents: 'none',
                  userSelect: 'none',
                }}
              />
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
};

function computeTransferForMarker(props: GuiWidgetProps) {
  return computeEmoD5Transfer({
    gateOn: readParamBool(props, 'PARAM_GATE_ON', false),
    gateExp: readParamDiscrete(props, 'PARAM_GATE_EXP', 0),
    gateThreshDb: readParamRealWorld(props, 'PARAM_GATE_THRESH', -24),
    gateFloorDb: readParamRealWorld(props, 'PARAM_GATE_FLOOR', -144),
    gateRatio: readParamRealWorld(props, 'PARAM_GATE_RATIO', 4.0),
    gateKnee: readParamRealWorld(props, 'PARAM_GATE_KNEE', 5.0),
    compOn: readParamBool(props, 'PARAM_COMP_ON', false),
    compThreshDb: readParamRealWorld(props, 'PARAM_COMP_THRESH', -14),
    compRatio: readParamRealWorld(props, 'PARAM_COMP_RATIO', 3.0),
    compKneeIdx: readParamDiscrete(props, 'PARAM_COMP_KNEE', 1),
    compMixPct: clampNum(readParamRealWorld(props, 'PARAM_COMP_MIX', 100), 0, 100),
    limOn: readParamBool(props, 'PARAM_LIMITER_ON', false),
    limThreshDb: readParamRealWorld(props, 'PARAM_LIMITER_THRESH', 0),
    limAutoMakeup: readParamBool(props, 'PARAM_LIMITER_AUTO_MAKEUP', false),
    limMakeupDb: readParamRealWorld(props, 'PARAM_LIMITER_MAKEUP', 0),
    lvlOn: readParamBool(props, 'PARAM_LEVELLER_ON', false),
    lvlTargetDb: readParamRealWorld(props, 'PARAM_LEVELLER_TARGET', -14),
    lvlRangeDb: readParamRealWorld(props, 'PARAM_LEVELLER_RANGE', 6),
  });
}

/** EMO-D5 compressor threshold marker (`CompThreshMarker`). */
export const EmoD5CompMarkerWidget: React.FC<GuiWidgetProps> = (props) => {
  const curves = computeTransferForMarker(props);
  const compThreshDb = readParamRealWorld(props, 'PARAM_COMP_THRESH', 0);
  const idx = Math.max(0, Math.min(99, Math.trunc(dynDbToNorm(compThreshDb) * 100 + 0.5)));
  const pt = curves.compGate[idx] ?? [1000, 1000];
  const cx = (pt[0] / 1000) * props.controller.rect.w;
  const cy = (1 - pt[1] / 1000) * props.controller.rect.h;
  return (
    <EmoD5MarkerShell
      widgetProps={props}
      cx={cx}
      cy={cy}
      isOn={readParamBool(props, 'PARAM_COMP_ON', false)}
      onOffParam="PARAM_COMP_ON"
      dragMode="comp"
      altVertParam="PARAM_COMP_RATIO"
      secondaryCycle={{ param: 'PARAM_COMP_KNEE', steps: 3 }}
      resetParams={[{ name: 'PARAM_COMP_THRESH', defaultNorm: 1 }]}
    />
  );
};

/** EMO-D5 gate threshold marker (`GateThreshMarker`). */
export const EmoD5GateMarkerWidget: React.FC<GuiWidgetProps> = (props) => {
  const curves = computeTransferForMarker(props);
  const gateThreshDb = readParamRealWorld(props, 'PARAM_GATE_THRESH', -144);
  const idx = Math.max(0, Math.min(99, Math.ceil(dynDbToNorm(gateThreshDb) * 100 + 0.5)));
  const pt = curves.compGate[idx] ?? [0, 0];
  const cx = (pt[0] / 1000) * props.controller.rect.w;
  const cy = (1 - pt[1] / 1000) * props.controller.rect.h;
  return (
    <EmoD5MarkerShell
      widgetProps={props}
      cx={cx}
      cy={cy}
      isOn={readParamBool(props, 'PARAM_GATE_ON', false)}
      onOffParam="PARAM_GATE_ON"
      dragMode="gate"
      altVertParam="PARAM_GATE_FLOOR"
      secondaryCycle={{ param: 'PARAM_GATE_EXP', steps: 2 }}
      resetParams={[{ name: 'PARAM_GATE_THRESH', defaultNorm: 0 }]}
    />
  );
};

/** EMO-D5 limiter threshold marker (`LimiterThreshMarker`). */
export const EmoD5LimMarkerWidget: React.FC<GuiWidgetProps> = (props) => {
  const curves = computeTransferForMarker(props);
  const pt = curves.limBottom[0] ?? [0, 1000];
  const cx = (pt[0] / 1000) * props.controller.rect.w;
  const cy = (1 - pt[1] / 1000) * props.controller.rect.h;
  return (
    <EmoD5MarkerShell
      widgetProps={props}
      cx={cx}
      cy={cy}
      alignTopLeft
      isOn={readParamBool(props, 'PARAM_LIMITER_ON', false)}
      onOffParam="PARAM_LIMITER_ON"
      dragMode="lim"
      resetParams={[{ name: 'PARAM_LIMITER_THRESH', defaultNorm: 1 }]}
    />
  );
};

/** EMO-D5 DeEsser frequency marker (`DeEsserMarker`). */
export const EmoD5DeEsserMarkerWidget: React.FC<GuiWidgetProps> = (props) => {
  const sampleRate = props.sampleRate && props.sampleRate > 0 ? props.sampleRate : 48000;
  const freqNorm = clamp01(props.binding.getValue('PARAM_DEESSER_FREQ'));
  const eqCurves = computeEmoD5Eq(
    {
      compHpfOn: false,
      compHpfFreq: 60,
      compLpfOn: false,
      compLpfFreq: 15000,
      gateHpfOn: false,
      gateHpfFreq: 60,
      gateLpfOn: false,
      gateLpfFreq: 15000,
      deesserOn: readParamBool(props, 'PARAM_DEESSER_ON', false),
      deesserMode: readParamDiscrete(props, 'PARAM_DEESSER_MODE', 0),
      deesserFreq: readParamRealWorld(props, 'PARAM_DEESSER_FREQ', 4490),
      deesserQ: readParamRealWorld(props, 'PARAM_DEESSER_Q', Math.SQRT1_2),
      deesserRangeDb: readParamRealWorld(props, 'PARAM_DEESSER_RANGE', -6),
    },
    sampleRate,
  );
  const idx = Math.max(0, Math.min(99, Math.trunc(freqNorm * 99 + 0.5)));
  const yShort = eqCurves.deesserRangeBottom[idx]?.[1] ?? 500;
  const cx = freqNorm * props.controller.rect.w;
  const cy = (1 - yShort / 1000) * props.controller.rect.h;
  return (
    <EmoD5MarkerShell
      widgetProps={props}
      cx={cx}
      cy={cy}
      isOn={readParamBool(props, 'PARAM_DEESSER_ON', false)}
      onOffParam="PARAM_DEESSER_ON"
      dragMode="deesser"
      resetParams={[
        { name: 'PARAM_DEESSER_FREQ', defaultNorm: 0.784 },
        { name: 'PARAM_DEESSER_RANGE', defaultNorm: 0.5 },
      ]}
    />
  );
};
