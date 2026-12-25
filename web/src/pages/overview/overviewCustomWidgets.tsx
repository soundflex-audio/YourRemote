import React, { useMemo, useRef, useState } from 'react';
import { dbToNorm, formatLv1Db, normToDb } from '../../faderCurve';
import type { CustomWidgetRegistry, GuiWidgetComponent } from '../../guitree';
import { evaluateDynTransferDb, evaluateEqResponseDb } from '../../guitree/custom/dspMath';
import type { AuxBusInfo, MeterExtReading, MixerOp, StripState, TrackId } from '../../types';
import type { ParsedTrackDspState } from './DynEqBay';
import type { RackSlotSummary } from './RackBay';

const EQ_MIN_FREQ = 16;
const EQ_MAX_FREQ = 21357;
const EQ_MIN_DB = -18;
const EQ_MAX_DB = 18;
const DYN_MIN_DB = -100;
const DYN_MAX_DB = 0;

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

export interface OverviewCustomWidgetDeps {
  strip: StripState;
  rackSlots: ReadonlyArray<RackSlotSummary>;
  dsp: ParsedTrackDspState;
  meterSnap: MeterExtReading | null;
  auxBusesForBay?: ReadonlyArray<AuxBusInfo>;
  selectedPluginSlot?: number | null;
  onOpenPlugin?: (track: TrackId, slot: number) => void;
  onOpenChannel?: (track: TrackId) => void;
  onOp?: (op: MixerOp) => void;
}

/**
 * Shared custom widget registry for all official LV1 `Overview.bundle` (`OVV*.bundle`) XML views:
 * - `SlotControl` (`OVVRack` & `OVVRackCh` 8-slot rack pills using official sprites 450/445/452/451/4511)
 * - `SlotsGrid` (declarative layout container — no visual frame)
 * - `Dyn/EQ EQ Graph` & `Dyn/EQ EQ Graph Channel` (4-band EQ + HP/LP magnitude curve over native grid)
 * - `Dyn/EQ Dyn Graph` & `Dyn/EQ Dyn Graph Channel` (Gate/Comp/Lvl/Lim transfer curve over native grid)
 * - `SliderAndButton` (`OVVAux` horizontal aux-send level bar + click/drag using sprites 595/592..594/597)
 */
export function createOverviewCustomWidgets(
  depsRef: React.MutableRefObject<OverviewCustomWidgetDeps>,
): CustomWidgetRegistry {
  // 1. SlotControl (OVVRack 94x32 & OVVRackCh 90x32)
  const SlotControlWidget: GuiWidgetComponent = ({ controller, resolveSprite }) => {
    const deps = depsRef.current;
    const m = controller.name.match(/(\d+)$/);
    const slotIdx = m ? Number.parseInt(m[1], 10) : -1;
    const rs = slotIdx >= 0 ? deps.rackSlots[slotIdx] : undefined;
    const isSelected = deps.selectedPluginSlot === slotIdx;

    const populatedId = controller.classImages.find((i) => i.type === 'SlotPopulatedImage')?.resId ?? '450';
    const selectedId = controller.classImages.find((i) => i.type === 'SlotSelectedImage')?.resId ?? '445';
    const emptyId = controller.classImages.find((i) => i.type === 'SlotEmptyImage')?.resId ?? '452';
    const bypassId = controller.classImages.find((i) => i.type === 'SlotBypassImage')?.resId ?? '451';
    const disabledId = controller.classImages.find((i) => i.type === 'SlotDisabledImage')?.resId ?? '4511';

    let spriteId = emptyId;
    let textColor = '#7d8794';
    if (rs?.populated) {
      if (rs.disabled) {
        spriteId = disabledId;
        textColor = '#e7e7e7';
      } else if (isSelected) {
        spriteId = selectedId;
        textColor = '#111111';
      } else if (rs.bypassed) {
        spriteId = bypassId;
        textColor = '#e7e7e7';
      } else {
        spriteId = populatedId;
        textColor = '#111111';
      }
    }

    const src = resolveSprite(spriteId);

    return (
      <div
        onClick={(e) => {
          e.stopPropagation();
          if (rs?.populated && deps.onOpenPlugin) {
            deps.onOpenPlugin(deps.strip.id, rs.slot);
          } else if (deps.onOpenChannel) {
            deps.onOpenChannel(deps.strip.id);
          }
        }}
        style={{
          position: 'absolute',
          left: `${controller.rect.l}px`,
          top: `${controller.rect.t}px`,
          width: `${controller.rect.w}px`,
          height: `${controller.rect.h}px`,
          zIndex: controller.zIndex,
          cursor: rs?.populated ? 'pointer' : 'default',
          userSelect: 'none',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '0 4px',
          boxSizing: 'border-box',
        }}
      >
        {src && (
          <img
            src={src}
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
        <span
          style={{
            position: 'relative',
            zIndex: 1,
            width: '100%',
            textAlign: 'center',
            fontFamily: "'Montserrat', sans-serif",
            fontSize: '12px',
            fontWeight: 700,
            color: textColor,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            pointerEvents: 'none',
          }}
        >
          {rs?.populated ? rs.name : ''}
        </span>
      </div>
    );
  };

  const EmptyContainerWidget: GuiWidgetComponent = () => null;

  // 2. Native EQ Graph (OVVDynEq 82x50 thumbnail & OVVDynEqCh 484x146 interactive curve)
  const OverviewEqGraphWidget: GuiWidgetComponent = ({ controller, resolveSprite }) => {
    const deps = depsRef.current;
    const { w, h } = controller.rect;
    const isThumb = w < 150;
    const bgSrc = controller.backgroundImages[0] ? resolveSprite(controller.backgroundImages[0]) : undefined;
    const glossSrc = controller.glossImages[0] ? resolveSprite(controller.glossImages[0]) : undefined;

    const { linePath, fillPath } = useMemo(() => {
      const steps = isThumb ? 44 : 110;
      const logMin = Math.log(EQ_MIN_FREQ);
      const logSpan = Math.log(EQ_MAX_FREQ / EQ_MIN_FREQ);
      const zeroY = h * 0.5;
      const pts: Array<[number, number]> = [];
      const eqActive = deps.dsp.hasQ4 && !deps.dsp.q4Bypassed;
      const filtActive = deps.dsp.hasF2 && !deps.dsp.f2Bypassed;
      const activeBands = eqActive ? deps.dsp.bands : [];
      const hpf = filtActive ? deps.dsp.hpf : undefined;
      const lpf = filtActive ? deps.dsp.lpf : undefined;

      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const freq = Math.exp(logMin + t * logSpan);
        const db = clamp(evaluateEqResponseDb(activeBands, freq, hpf, lpf), EQ_MIN_DB, EQ_MAX_DB);
        const x = t * w;
        const y = ((EQ_MAX_DB - db) / (EQ_MAX_DB - EQ_MIN_DB)) * h;
        pts.push([x, y]);
      }

      const line = pts
        .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
        .join(' ');
      const fill = `${line} L${w.toFixed(1)},${zeroY.toFixed(1)} L0,${zeroY.toFixed(1)} Z`;
      return { linePath: line, fillPath: fill };
    }, [deps.dsp, w, h, isThumb]);

    const active =
      (deps.dsp.hasQ4 && !deps.dsp.q4Bypassed) || (deps.dsp.hasF2 && !deps.dsp.f2Bypassed);

    return (
      <div
        onClick={(e) => {
          if (isThumb && deps.onOpenChannel) {
            e.stopPropagation();
            deps.onOpenChannel(deps.strip.id);
          }
        }}
        style={{
          position: 'absolute',
          left: `${controller.rect.l}px`,
          top: `${controller.rect.t}px`,
          width: `${w}px`,
          height: `${h}px`,
          zIndex: controller.zIndex,
          overflow: 'hidden',
          cursor: isThumb ? 'pointer' : 'default',
          pointerEvents: isThumb ? 'auto' : 'none',
        }}
      >
        {bgSrc && (
          <img
            src={bgSrc}
            alt=""
            draggable={false}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill' }}
          />
        )}
        <svg
          width={w}
          height={h}
          viewBox={`0 0 ${w} ${h}`}
          style={{ position: 'absolute', inset: 0, display: 'block', pointerEvents: 'none' }}
        >
          <line x1={0} y1={h * 0.5} x2={w} y2={h * 0.5} stroke="rgba(255,255,255,0.14)" strokeWidth={1} />
          <path d={fillPath} fill={active ? 'rgba(245, 166, 35, 0.22)' : 'rgba(130, 145, 165, 0.10)'} />
          <path
            d={linePath}
            fill="none"
            stroke={active ? '#f5a623' : '#6c7685'}
            strokeWidth={isThumb ? 1.4 : 1.8}
          />
        </svg>
        {glossSrc && (
          <img
            src={glossSrc}
            alt=""
            draggable={false}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill' }}
          />
        )}
      </div>
    );
  };

  // 3. Native DYN Transfer Graph (OVVDynEq 58x50 thumbnail & OVVDynEqCh 117x124 curve)
  const OverviewDynGraphWidget: GuiWidgetComponent = ({ controller, resolveSprite }) => {
    const deps = depsRef.current;
    const { w, h } = controller.rect;
    const isThumb = w < 90;
    const bgSrc = controller.backgroundImages[0] ? resolveSprite(controller.backgroundImages[0]) : undefined;
    const glossSrc = controller.glossImages[0] ? resolveSprite(controller.glossImages[0]) : undefined;

    const linePath = useMemo(() => {
      const steps = isThumb ? 32 : 72;
      const pts: Array<[number, number]> = [];
      for (let i = 0; i <= steps; i++) {
        const inDb = DYN_MIN_DB + (i / steps) * (DYN_MAX_DB - DYN_MIN_DB);
        const outDb = clamp(evaluateDynTransferDb(deps.dsp.dyn, inDb), DYN_MIN_DB, DYN_MAX_DB);
        const x = ((inDb - DYN_MIN_DB) / (DYN_MAX_DB - DYN_MIN_DB)) * w;
        const y = ((DYN_MAX_DB - outDb) / (DYN_MAX_DB - DYN_MIN_DB)) * h;
        pts.push([x, y]);
      }
      return pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    }, [deps.dsp.dyn, w, h, isThumb]);

    const inPeak = Math.max(deps.meterSnap?.inL ?? -144, deps.meterSnap?.inR ?? -144);
    const hasDot = Number.isFinite(inPeak) && inPeak > -95;
    const dotX = hasDot ? ((clamp(inPeak, DYN_MIN_DB, DYN_MAX_DB) - DYN_MIN_DB) / 100) * w : 0;
    const dotOut = hasDot ? clamp(evaluateDynTransferDb(deps.dsp.dyn, inPeak), DYN_MIN_DB, DYN_MAX_DB) : 0;
    const dotY = hasDot ? ((DYN_MAX_DB - dotOut) / 100) * h : 0;

    return (
      <div
        onClick={(e) => {
          if (isThumb && deps.onOpenChannel) {
            e.stopPropagation();
            deps.onOpenChannel(deps.strip.id);
          }
        }}
        style={{
          position: 'absolute',
          left: `${controller.rect.l}px`,
          top: `${controller.rect.t}px`,
          width: `${w}px`,
          height: `${h}px`,
          zIndex: controller.zIndex,
          overflow: 'hidden',
          cursor: isThumb ? 'pointer' : 'default',
          pointerEvents: isThumb ? 'auto' : 'none',
        }}
      >
        {bgSrc && (
          <img
            src={bgSrc}
            alt=""
            draggable={false}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill' }}
          />
        )}
        <svg
          width={w}
          height={h}
          viewBox={`0 0 ${w} ${h}`}
          style={{ position: 'absolute', inset: 0, display: 'block', pointerEvents: 'none' }}
        >
          <line x1={0} y1={h} x2={w} y2={0} stroke="rgba(255,255,255,0.16)" strokeWidth={1} strokeDasharray="2 2" />
          <path
            d={linePath}
            fill="none"
            stroke={deps.dsp.hasD5 && !deps.dsp.d5Bypassed ? '#f5b041' : '#6c7685'}
            strokeWidth={isThumb ? 1.4 : 1.8}
          />
          {hasDot && <circle cx={dotX} cy={dotY} r={isThumb ? 2 : 3} fill="#38c9ff" />}
        </svg>
        {glossSrc && (
          <img
            src={glossSrc}
            alt=""
            draggable={false}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill' }}
          />
        )}
      </div>
    );
  };

  // 4. SliderAndButton (OVVAux horizontal aux send & OVVInputMatrix source level bars)
  const SliderAndButtonWidget: GuiWidgetComponent = ({
    controller,
    bindKey,
    binding,
    resolveSprite,
    disabled,
    scale,
  }) => {
    const deps = depsRef.current;
    const [hovered, setHovered] = useState(false);
    const [dragging, setDragging] = useState(false);
    const dragRef = useRef<{
      startPos: number;
      lastPos: number;
      moved: boolean;
      curVal: number;
      rotated90: boolean;
      effScale: number;
    } | null>(null);

    const mAux = controller.name.match(/Aux Send (\d+) Gain/i);
    const mMtx = !mAux ? controller.name.match(/Mtx Src (\d+) Gain/i) : null;
    const isMatrix = Boolean(mMtx);
    const slotNum = mAux
      ? Number.parseInt(mAux[1], 10) - 1
      : mMtx
        ? Number.parseInt(mMtx[1], 10) - 1
        : -1;

    const bus = !isMatrix && slotNum >= 0 ? deps.auxBusesForBay?.[slotNum] : undefined;
    const sendState = bus
      ? (deps.strip.sends ?? []).find((s) => s.aux_index === bus.aux_index)
      : undefined;
    const mtxState = isMatrix
      ? (deps.strip.matrix_inputs ?? []).find((m) => m.slot === slotNum)
      : undefined;

    if (!isMatrix && !bus) return null;

    const isOn = isMatrix ? Boolean(mtxState && !mtxState.bypass) : Boolean(sendState?.on);
    const levelDb = isMatrix ? (mtxState?.gain_db ?? -144) : (sendState?.level_db ?? -144);
    const val = isMatrix || bus ? dbToNorm(levelDb) : binding.getValue(bindKey);

    const bgSrc = resolveSprite('595');
    // Official LV1 tap-point fill sprites: 592=INP green, 593=PRE purple, 594=PST orange, 591=PSP cyan
    const tapSprite = isMatrix
      ? '591'
      : sendState?.src === 0
        ? '592'
        : sendState?.src === 1
          ? '593'
          : sendState?.src === 2
            ? '594'
            : '591';
    const fgSrc = isOn ? resolveSprite(tapSprite) : undefined;
    const thumbId = dragging || hovered ? '598' : '597';
    const thumbSrc = resolveSprite(thumbId);

    const emitLevel = (nextNorm: number) => {
      const db = normToDb(nextNorm);
      if (isMatrix) {
        deps.onOp?.({
          op: 'set_matrix_input_gain',
          track: deps.strip.id,
          slot: slotNum,
          db,
        });
      } else if (bus) {
        deps.onOp?.({
          op: 'set_send_level',
          track: deps.strip.id,
          aux_index: bus.aux_index,
          db,
        });
      }
    };

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (disabled) return;
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
      const box = e.currentTarget.getBoundingClientRect();
      const rotated90 = box.height > box.width * 1.4;
      const screenSpan = rotated90 ? box.height : box.width;
      const effScale = screenSpan > 4 ? screenSpan / Math.max(1, controller.rect.w) : Math.max(0.25, scale);
      const pos = rotated90 ? e.clientY : e.clientX;
      dragRef.current = { startPos: pos, lastPos: pos, moved: false, curVal: val, rotated90, effScale };
    };

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragRef.current || disabled) return;
      const pos = dragRef.current.rotated90 ? e.clientY : e.clientX;
      if (Math.abs(pos - dragRef.current.startPos) > 4) dragRef.current.moved = true;
      if (!dragRef.current.moved) return;
      const dx = (pos - dragRef.current.lastPos) / Math.max(0.2, dragRef.current.effScale);
      dragRef.current.lastPos = pos;
      const next = clamp(dragRef.current.curVal + dx / Math.max(40, controller.rect.w), 0, 1);
      dragRef.current.curVal = next;
      emitLevel(next);
    };

    const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragRef.current) return;
      const wasClick = !dragRef.current.moved;
      dragRef.current = null;
      setDragging(false);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      if (wasClick) {
        if (isMatrix) {
          deps.onOp?.({
            op: 'set_matrix_input_bypass',
            track: deps.strip.id,
            slot: slotNum,
            bypass: isOn,
          });
        } else if (bus) {
          deps.onOp?.({
            op: 'set_send_on',
            track: deps.strip.id,
            aux_index: bus.aux_index,
            on: !isOn,
          });
        }
      }
    };

    const onDoubleClick = (e: React.MouseEvent) => {
      e.stopPropagation();
      emitLevel(dbToNorm(0));
    };

    const labelText =
      hovered || dragging
        ? formatLv1Db(levelDb)
        : isMatrix
          ? `IN ${slotNum + 1}`
          : `${slotNum + 1} ${isOn ? 'ON' : 'OFF'}`;

    return (
      <div
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={onDoubleClick}
        style={{
          position: 'absolute',
          left: `${controller.rect.l}px`,
          top: `${controller.rect.t}px`,
          width: `${controller.rect.w}px`,
          height: `${controller.rect.h}px`,
          zIndex: controller.zIndex,
          cursor: disabled ? 'default' : 'ew-resize',
          touchAction: 'none',
          userSelect: 'none',
          opacity: disabled ? 0.45 : isOn ? 1 : 0.72,
          overflow: 'hidden',
        }}
      >
        {bgSrc && (
          <img
            src={bgSrc}
            alt=""
            draggable={false}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill', pointerEvents: 'none' }}
          />
        )}
        {fgSrc && (
          <img
            src={fgSrc}
            alt=""
            draggable={false}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: 'fill',
              clipPath: `inset(0 ${((1 - clamp(val, 0, 1)) * 100).toFixed(1)}% 0 0)`,
              pointerEvents: 'none',
            }}
          />
        )}
        {thumbSrc && (
          <img
            src={thumbSrc}
            alt=""
            draggable={false}
            style={{
              position: 'absolute',
              left: `${Math.round(clamp(val, 0, 1) * Math.max(0, controller.rect.w - 6))}px`,
              top: 0,
              height: '100%',
              width: '6px',
              objectFit: 'fill',
              pointerEvents: 'none',
            }}
          />
        )}
        <div
          style={{
            position: 'relative',
            zIndex: 2,
            width: '100%',
            height: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 6px',
            fontFamily: "'Montserrat', sans-serif",
            fontSize: '11px',
            fontWeight: 700,
            color: isOn ? '#111111' : '#e7e7e7',
            pointerEvents: 'none',
            boxSizing: 'border-box',
          }}
        >
          <span>{labelText}</span>
        </div>
      </div>
    );
  };

  return {
    SlotControl: SlotControlWidget,
    SlotsGrid: EmptyContainerWidget,
    'Dyn/EQ EQ Graph': OverviewEqGraphWidget,
    'Dyn/EQ EQ Graph Channel': OverviewEqGraphWidget,
    'Dyn/EQ Dyn Graph': OverviewDynGraphWidget,
    'Dyn/EQ Dyn Graph Channel': OverviewDynGraphWidget,
    SliderAndButton: SliderAndButtonWidget,
  };
}
