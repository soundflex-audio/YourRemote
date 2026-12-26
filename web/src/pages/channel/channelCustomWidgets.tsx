import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { CustomWidgetRegistry, GuiWidgetComponent, GuiWidgetProps } from '../../guitree';
import {
  evaluateDynTransferDb,
  evaluateEqResponseDb,
  type DynSpec,
  type EqBandSpec,
  type FilterSpec,
} from '../../guitree/custom';
import {
  routeKey,
  stripShortNumber,
  trackKey,
  type MeterExtReading,
  type MixerOp,
  type PatchAssignment,
  type PatchSnapshot,
  type StripState,
} from '../../types';
import {
  IoPatchMenu,
  PATCH_TAP_META,
  PATCH_TRACK_TYPE,
  buildPatchChangeWithConflicts,
  findHardwareOutputsForTrack,
  findInputSourceForTrack,
  findSideChainSource,
  formatCompactEndpointLabel,
  formatInputShortLabel,
  formatSideChainLabel,
  makePatchAssignment,
  makeTrackOutputSrcEndpoint,
  nextTapPoint,
  srcFieldsToTapPoint,
  type PatchChangeRequest,
  type PatchTabId,
} from '../../patch';
import type { ParsedTrackDspState } from '../overview/DynEqBay';
import type { RackSlotSummary } from './channelGuiTreeBinding';
import { meterDbToRatio } from '../../faderCurve';
import { PluginPickerMenu } from '../../components/PluginPickerMenu';
import type { WmsdClientStore } from '../../wmsdClient';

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

function roleAccentColor(role: number): string {
  switch (role) {
    case 4:
      return '#60a5fa'; // Filter
    case 1:
      return '#fbbf24'; // Dynamics
    case 2:
      return '#38c9ff'; // EQ
    default:
      return '#8ea2b8';
  }
}

export interface ChannelCustomWidgetDeps {
  strip: StripState;
  allStrips: ReadonlyArray<StripState>;
  activeRouteKeys: ReadonlySet<string>;
  patch: PatchSnapshot;
  rackSlots: ReadonlyArray<RackSlotSummary>;
  selectedPluginSlot: number | null;
  dsp: ParsedTrackDspState;
  meterSnap: MeterExtReading | null;
  wmsdStore: WmsdClientStore | null;
  onSelectRackSlot: (slot: number) => void;
  onPluginLoaded: (slot: number) => void;
  onPluginRemoved: (slot: number) => void;
  onToggleRackBypass: (slot: number, currentlyBypassed: boolean) => void;
  onToggleRackDisable: (slot: number, currentlyDisabled: boolean) => void;
  onSelectTrack: (track: StripState['id']) => void;
  onOp: (op: MixerOp) => void;
  onRequestPatchChange?: (req: PatchChangeRequest) => void;
  onOpenPatchTab?: (tab: PatchTabId) => void;
}

/**
 * Create the `customWidgets` registry passed into `<WavesGUITreeRenderer>` for `EMO-Track`.
 * Covers all `EMO-Track` `Custom="True"` & `Graph` controllers:
 * - `NonAlignedSlotsContainer` (8-slot vertical Rack with native sprites & inline plugin open)
 * - `WCIOListGraph` (Input / Output live route list)
 * - `EQ Graph` (4-band EQ + HP/LP magnitude curve over native grid ResID 148 & gloss 50)
 * - `DYN Graph` + `DYN Gate Marker` + `DYN Comp Marker` (transfer curve over native grid 149 & gloss 51)
 * - `DYN Deesser Graph` (DeEsser response over native grid 656)
 * - `Input Gain Graph L/R A/B` (preamp gain arc ring around preamp knob)
 */
export function createChannelCustomWidgets(
  depsRef: React.MutableRefObject<ChannelCustomWidgetDeps>,
): CustomWidgetRegistry {
  // 1. NonAlignedSlotsContainer (l=253, t=113, w=136, h=856; 8 slots x 136x107)
  const NonAlignedSlotsContainerWidget: GuiWidgetComponent = ({
    controller,
    resolveSprite,
  }) => {
    const deps = depsRef.current;
    const bgSrc = resolveSprite('14000');
    const slotSelectedSrc = resolveSprite('14200');
    const slotIdleSrc = resolveSprite('14201');
    const slotDisabledSrc = resolveSprite('14206');
    const bypassOnSrc = resolveSprite('750');
    const bypassOffSrc = resolveSprite('752');
    const vuBgSrc = resolveSprite('6532');
    const vuFgSrc = resolveSprite('6533');

    const vuRatioL = meterDbToRatio(deps.meterSnap?.dbL ?? -144);
    const vuRatioR = meterDbToRatio(deps.meterSnap?.dbR ?? -144);
    const isStereo = deps.strip.channels >= 2;

    return (
      <div
        className="yr-emo-slots-container"
        style={{
          position: 'absolute',
          left: `${controller.rect.l}px`,
          top: `${controller.rect.t}px`,
          width: `${controller.rect.w}px`,
          height: `${controller.rect.h}px`,
          zIndex: controller.zIndex,
          overflow: 'hidden',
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

        {deps.rackSlots.map((rs) => {
          const isSelected = deps.selectedPluginSlot === rs.slot;
          const cardSrc = rs.disabled
            ? slotDisabledSrc ?? slotIdleSrc
            : isSelected
              ? slotSelectedSrc ?? slotIdleSrc
              : slotIdleSrc;
          const bypSrc = rs.bypassed ? bypassOnSrc : bypassOffSrc;
          const accent = roleAccentColor(rs.role);

          const slotCard = (
            <div
              key={rs.slot}
              className={`yr-emo-slot${rs.populated ? ' is-populated' : ' is-empty'}${isSelected ? ' is-selected' : ''}${rs.bypassed ? ' is-bypassed' : ''}${rs.disabled ? ' is-disabled' : ''}`}
              style={{
                position: 'absolute',
                left: 0,
                top: `${rs.slot * 107}px`,
                width: '136px',
                height: '107px',
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (rs.populated) {
                  deps.onSelectRackSlot(rs.slot);
                }
              }}
            >
              {cardSrc && (
                <img
                  src={cardSrc}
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

              {/* Slot Title (<SlotText l=9 t=6 w=112 h=18>) */}
              <div
                style={{
                  position: 'absolute',
                  left: '9px',
                  top: '6px',
                  width: '118px',
                  height: '18px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: '12px',
                  fontWeight: 700,
                  color: rs.populated ? (isSelected ? '#ffffff' : '#e7e7e7') : '#5d6c7d',
                  overflow: 'hidden',
                  whiteSpace: 'nowrap',
                  textOverflow: 'ellipsis',
                  pointerEvents: rs.populated ? 'auto' : 'none',
                }}
              >
                <span
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    flex: '1 1 auto',
                    pointerEvents: 'none',
                  }}
                >
                  {rs.populated ? rs.name : 'Add Plugin'}
                </span>
                {rs.populated ? (
                  <PluginPickerMenu
                    store={deps.wmsdStore}
                    track={deps.strip.id}
                    trackChannels={deps.strip.channels}
                    slot={rs.slot}
                    populated={true}
                    currentPluginName={rs.name}
                    onPluginLoaded={deps.onPluginLoaded}
                    onPluginRemoved={deps.onPluginRemoved}
                  >
                    <button
                      type="button"
                      onClick={(e) => e.stopPropagation()}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        padding: '0 2px',
                        marginLeft: '4px',
                        fontSize: '10px',
                        lineHeight: '16px',
                        color: '#9ba7b8',
                        cursor: 'pointer',
                        flexShrink: 0,
                      }}
                    >
                      ▾
                    </button>
                  </PluginPickerMenu>
                ) : (
                  <span
                    style={{
                      fontSize: '9px',
                      color: '#7a8494',
                      flexShrink: 0,
                      marginLeft: '4px',
                    }}
                  >
                    ▾
                  </span>
                )}
              </div>

              {/* Bypass Button (<SlotBypass l=13 t=28 w=28 h=28>) */}
              {rs.populated && (
                <button
                  type="button"
                  className="yr-emo-slot-bypass"
                  style={{
                    position: 'absolute',
                    left: '13px',
                    top: '28px',
                    width: '28px',
                    height: '28px',
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    deps.onToggleRackBypass(rs.slot, rs.bypassed);
                  }}
                >
                  {bypSrc ? (
                    <img
                      src={bypSrc}
                      alt=""
                      draggable={false}
                      style={{ width: '100%', height: '100%', display: 'block', pointerEvents: 'none' }}
                    />
                  ) : (
                    <span>{rs.bypassed ? 'BYP' : 'IN'}</span>
                  )}
                </button>
              )}

              {/* Slot VU Bars (<SlotVULeft l=22 t=61 w=4 h=37>, <SlotVURight l=29 t=61 w=4 h=37>) */}
              {rs.populated && (
                <>
                  <div
                    style={{
                      position: 'absolute',
                      left: '22px',
                      top: '61px',
                      width: '4px',
                      height: '37px',
                      background: '#11161d',
                      overflow: 'hidden',
                      pointerEvents: 'none',
                    }}
                  >
                    {vuBgSrc && (
                      <img
                        src={vuBgSrc}
                        alt=""
                        draggable={false}
                        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
                      />
                    )}
                    {vuFgSrc ? (
                      <img
                        src={vuFgSrc}
                        alt=""
                        draggable={false}
                        style={{
                          position: 'absolute',
                          inset: 0,
                          width: '100%',
                          height: '100%',
                          clipPath: `inset(${((1 - vuRatioL) * 100).toFixed(1)}% 0 0 0)`,
                        }}
                      />
                    ) : (
                      <div
                        style={{
                          position: 'absolute',
                          left: 0,
                          right: 0,
                          bottom: 0,
                          height: `${(vuRatioL * 100).toFixed(1)}%`,
                          background: '#4ade80',
                        }}
                      />
                    )}
                  </div>
                  {isStereo && (
                    <div
                      style={{
                        position: 'absolute',
                        left: '29px',
                        top: '61px',
                        width: '4px',
                        height: '37px',
                        background: '#11161d',
                        overflow: 'hidden',
                        pointerEvents: 'none',
                      }}
                    >
                      {vuBgSrc && (
                        <img
                          src={vuBgSrc}
                          alt=""
                          draggable={false}
                          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
                        />
                      )}
                      {vuFgSrc ? (
                        <img
                          src={vuFgSrc}
                          alt=""
                          draggable={false}
                          style={{
                            position: 'absolute',
                            inset: 0,
                            width: '100%',
                            height: '100%',
                            clipPath: `inset(${((1 - vuRatioR) * 100).toFixed(1)}% 0 0 0)`,
                          }}
                        />
                      ) : (
                        <div
                          style={{
                            position: 'absolute',
                            left: 0,
                            right: 0,
                            bottom: 0,
                            height: `${(vuRatioR * 100).toFixed(1)}%`,
                            background: '#4ade80',
                          }}
                        />
                      )}
                    </div>
                  )}
                </>
              )}

              {/* Plugin Preview Card Area (<PluginIconRect l=44 t=44 w=84 h=56>) */}
              {rs.populated && (
                <div
                  style={{
                    position: 'absolute',
                    left: '46px',
                    top: '40px',
                    width: '82px',
                    height: '58px',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'center',
                    alignItems: 'center',
                    padding: '4px 6px',
                    boxSizing: 'border-box',
                    borderRadius: '3px',
                    background: isSelected ? 'rgba(56, 201, 255, 0.12)' : 'rgba(8, 11, 16, 0.65)',
                    border: `1px solid ${isSelected ? 'rgba(56, 201, 255, 0.55)' : 'rgba(255, 255, 255, 0.08)'}`,
                    gap: '4px',
                  }}
                >
                  <div
                    style={{
                      width: '100%',
                      height: '2px',
                      borderRadius: '1px',
                      background: accent,
                      opacity: rs.bypassed || rs.disabled ? 0.35 : 0.85,
                    }}
                  />
                  <span
                    style={{
                      fontSize: '10px',
                      fontWeight: 600,
                      color: rs.bypassed || rs.disabled ? '#6f7b8c' : '#cbd5e1',
                      maxWidth: '100%',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {rs.name}
                  </span>
                  {rs.disabled && (
                    <span
                      style={{
                        fontSize: '9px',
                        fontWeight: 700,
                        color: '#ef4444',
                      }}
                    >
                      OFF
                    </span>
                  )}
                </div>
              )}
            </div>
          );

          if (!rs.populated) {
            return (
              <PluginPickerMenu
                key={rs.slot}
                store={deps.wmsdStore}
                track={deps.strip.id}
                trackChannels={deps.strip.channels}
                slot={rs.slot}
                populated={false}
                onPluginLoaded={deps.onPluginLoaded}
                onPluginRemoved={deps.onPluginRemoved}
              >
                {slotCard}
              </PluginPickerMenu>
            );
          }

          return slotCard;
        })}
      </div>
    );
  };

  // 2. EQ Graph (l=799, t=52, w=467, h=190; bg=148, gloss=50)
  const ChannelEqGraphWidget: GuiWidgetComponent = ({
    controller,
    resolveSprite,
  }) => {
    const deps = depsRef.current;
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const bgSrc = resolveSprite(controller.backgroundImages[0] ?? '148');
    const glossSrc = resolveSprite(controller.glossImages[0] ?? '50');
    const cw = Math.max(1, Math.round(controller.rect.w));
    const ch = Math.max(1, Math.round(controller.rect.h));
    const validRect = controller.rect.w > 0 && controller.rect.h > 0;

    const bands: EqBandSpec[] = deps.dsp.bands;
    const hpf: FilterSpec | undefined = deps.dsp.f2Bypassed ? undefined : deps.dsp.hpf;
    const lpf: FilterSpec | undefined = deps.dsp.f2Bypassed ? undefined : deps.dsp.lpf;
    const bypassed = deps.dsp.hasQ4 ? deps.dsp.q4Bypassed : false;

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
      const tw = Math.round(cw * dpr);
      const th = Math.round(ch * dpr);
      if (canvas.width !== tw || canvas.height !== th) {
        canvas.width = tw;
        canvas.height = th;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, cw, ch);

      const logMin = Math.log(EQ_MIN_FREQ);
      const logSpan = Math.log(EQ_MAX_FREQ / EQ_MIN_FREQ);
      const dbSpan = EQ_MAX_DB - EQ_MIN_DB;
      const zeroY = (EQ_MAX_DB / dbSpan) * ch;
      const samples = Math.max(180, Math.round(cw * 0.6));

      ctx.beginPath();
      ctx.moveTo(0, zeroY);
      const ptsY = new Float32Array(samples + 1);
      for (let i = 0; i <= samples; i++) {
        const t = i / samples;
        const x = t * cw;
        const freq = Math.exp(logMin + t * logSpan);
        const db = evaluateEqResponseDb(bands, freq, hpf, lpf);
        const y = ((EQ_MAX_DB - clamp(db, EQ_MIN_DB - 6, EQ_MAX_DB + 6)) / dbSpan) * ch;
        ptsY[i] = y;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(cw, zeroY);
      ctx.closePath();
      ctx.fillStyle = bypassed ? 'rgba(130,142,158,0.10)' : 'rgba(255, 138, 31, 0.10)';
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const x = (i / samples) * cw;
        if (i === 0) ctx.moveTo(x, ptsY[i]);
        else ctx.lineTo(x, ptsY[i]);
      }
      ctx.strokeStyle = bypassed ? '#8b95a5' : '#ff8a1f';
      ctx.lineWidth = 1.9;
      ctx.lineJoin = 'round';
      ctx.stroke();

      ctx.restore();
    }, [cw, ch, bands, hpf, lpf, bypassed]);

    if (!validRect) return null;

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
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill' }}
          />
        )}
        <canvas
          ref={canvasRef}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }}
        />
        {glossSrc && (
          <img
            src={glossSrc}
            alt=""
            draggable={false}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill', opacity: 0.7 }}
          />
        )}
      </div>
    );
  };

  // 3. DYN Graph (l=508, t=52, w=202, h=190; bg=149, gloss=51)
  const ChannelDynGraphWidget: GuiWidgetComponent = ({
    controller,
    resolveSprite,
  }) => {
    const deps = depsRef.current;
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const bgSrc = resolveSprite(controller.backgroundImages[0] ?? '149');
    const glossSrc = resolveSprite(controller.glossImages[0] ?? '51');
    const cw = Math.max(1, Math.round(controller.rect.w));
    const ch = Math.max(1, Math.round(controller.rect.h));
    const dyn: DynSpec = deps.dsp.dyn;
    const inPeak = deps.meterSnap
      ? deps.strip.channels >= 2
        ? Math.max(deps.meterSnap.inL, deps.meterSnap.inR)
        : deps.meterSnap.inL
      : undefined;

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
      const tw = Math.round(cw * dpr);
      const th = Math.round(ch * dpr);
      if (canvas.width !== tw || canvas.height !== th) {
        canvas.width = tw;
        canvas.height = th;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, cw, ch);

      const dbToX = (db: number) => ((clamp(db, DYN_MIN_DB, DYN_MAX_DB) - DYN_MIN_DB) / (DYN_MAX_DB - DYN_MIN_DB)) * cw;
      const dbToY = (db: number) => (1 - (clamp(db, DYN_MIN_DB, DYN_MAX_DB) - DYN_MIN_DB) / (DYN_MAX_DB - DYN_MIN_DB)) * ch;

      // Unity 1:1 diagonal reference
      ctx.strokeStyle = 'rgba(255,255,255,0.18)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(0, ch);
      ctx.lineTo(cw, 0);
      ctx.stroke();
      ctx.setLineDash([]);

      // Transfer curve
      const steps = 100;
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const inDb = DYN_MIN_DB + (i / steps) * (DYN_MAX_DB - DYN_MIN_DB);
        const outDb = evaluateDynTransferDb(dyn, inDb);
        const x = dbToX(inDb);
        const y = dbToY(outDb);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = dyn.bypassed ? '#8b95a5' : '#fbbf24';
      ctx.lineWidth = 2.2;
      ctx.lineJoin = 'round';
      ctx.stroke();

      // Operating point dot
      if (inPeak !== undefined && Number.isFinite(inPeak) && inPeak > -140) {
        const x = dbToX(inPeak);
        const y = dbToY(evaluateDynTransferDb(dyn, inPeak));
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.strokeStyle = '#38c9ff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }

      ctx.restore();
    }, [cw, ch, dyn, inPeak]);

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
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill' }}
          />
        )}
        <canvas
          ref={canvasRef}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }}
        />
        {glossSrc && (
          <img
            src={glossSrc}
            alt=""
            draggable={false}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill', opacity: 0.7 }}
          />
        )}
      </div>
    );
  };

  // 4. DYN Gate / Comp Interactive Markers on DYN Graph
  const makeDynMarkerWidget = (kind: 'gate' | 'comp'): GuiWidgetComponent => {
    const DynMarkerWidget: React.FC<GuiWidgetProps> = ({
      controller,
      binding,
      resolveSprite,
      disabled,
      scale,
    }) => {
      const deps = depsRef.current;
      const [dragging, setDragging] = useState(false);
      const dragRef = useRef<{ startX: number; startY: number; startThresh: number; startSec: number } | null>(null);

      const isGate = kind === 'gate';
      const bypassKey = isGate ? 'PARAM_DYN_GATE_BYPASS' : 'PARAM_DYN_COMP_BYPASS';
      const threshKey = isGate ? 'PARAM_DYN_GATE_THRESH' : 'PARAM_DYN_COMP_THRESH';
      const secKey = isGate ? 'PARAM_DYN_GATE_FLOOR' : 'PARAM_DYN_COMP_RATIO';

      const isOn = binding.getValue(bypassKey) >= 0.5;
      const fallbackThreshDb = isGate
        ? -144 + clamp(binding.getValue(threshKey), 0, 1) * 144
        : -48 + clamp(binding.getValue(threshKey), 0, 1) * 48;
      const threshDb = isGate
        ? deps.dsp.dyn.gate?.threshDb ?? fallbackThreshDb
        : deps.dsp.dyn.comp?.threshDb ?? fallbackThreshDb;
      const outDb = evaluateDynTransferDb(deps.dsp.dyn, threshDb);

      const cx = ((clamp(threshDb, DYN_MIN_DB, DYN_MAX_DB) - DYN_MIN_DB) / (DYN_MAX_DB - DYN_MIN_DB)) * controller.rect.w;
      const cy = (1 - (clamp(outDb, DYN_MIN_DB, DYN_MAX_DB) - DYN_MIN_DB) / (DYN_MAX_DB - DYN_MIN_DB)) * controller.rect.h;

      const onImg = controller.classImages.find((i) => i.type === 'On')?.resId;
      const offImg = controller.classImages.find((i) => i.type === 'Off')?.resId;
      const src = resolveSprite((isOn ? onImg : offImg) ?? onImg ?? offImg ?? '');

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
            overflow: 'visible',
          }}
        >
          <div
            onPointerDown={(e) => {
              if (disabled) return;
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              setDragging(true);
              dragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                startThresh: binding.getValue(threshKey),
                startSec: binding.getValue(secKey),
              };
              binding.beginGesture?.([threshKey, secKey]);
            }}
            onPointerMove={(e) => {
              if (!dragRef.current || disabled) return;
              const dx = (e.clientX - dragRef.current.startX) / Math.max(0.25, scale);
              const dy = (dragRef.current.startY - e.clientY) / Math.max(0.25, scale);
              const fine = e.shiftKey ? 0.3 : 1;
              if (e.altKey) {
                // Alt + vertical drag adjusts Ratio (Comp) / Floor (Gate), matching EMO-Track GUIXML
                binding.setValue(
                  secKey,
                  clamp(dragRef.current.startSec + (dy * fine) / Math.max(1, controller.rect.h), 0, 1),
                );
                return;
              }
              // Threshold marker travels along the 45-degree diagonal: support vertical, horizontal,
              // or diagonal dragging seamlessly (LV1 declares MouseVertical on DYN markers).
              const diagDelta = (dx + dy) * 0.7071;
              const span = Math.max(1, Math.min(controller.rect.w, controller.rect.h));
              binding.setValue(
                threshKey,
                clamp(dragRef.current.startThresh + (diagDelta * fine) / span, 0, 1),
              );
            }}
            onPointerUp={(e) => {
              if (dragRef.current) {
                dragRef.current = null;
                setDragging(false);
                binding.endGesture?.([threshKey, secKey]);
                try {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                } catch {
                  // Ignore
                }
              }
            }}
            onDoubleClick={(e) => {
              if (disabled) return;
              e.stopPropagation();
              binding.setValue(bypassKey, isOn ? 0 : 1);
            }}
            style={{
              position: 'absolute',
              left: `${cx}px`,
              top: `${cy}px`,
              transform: 'translate(-50%, -50%)',
              pointerEvents: 'auto',
              touchAction: 'none',
              cursor: disabled ? 'default' : dragging ? 'grabbing' : 'grab',
            }}
          >
            {src ? (
              <img
                src={src}
                alt=""
                draggable={false}
                style={{
                  display: 'block',
                  width: '18px',
                  height: '18px',
                  objectFit: 'contain',
                  pointerEvents: 'none',
                }}
              />
            ) : (
              <div
                style={{
                  width: '16px',
                  height: '16px',
                  borderRadius: '50%',
                  background: isOn ? (isGate ? '#38c9ff' : '#fbbf24') : '#525d6d',
                  border: '2px solid #ffffff',
                  fontSize: '9px',
                  fontWeight: 700,
                  color: '#0a0f15',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {isGate ? 'G' : 'C'}
              </div>
            )}
          </div>
        </div>
      );
    };
    return DynMarkerWidget;
  };

  // 5. DYN Deesser Graph (l=424, t=685, w=305, h=96; bg=656)
  const ChannelDeEsserGraphWidget: GuiWidgetComponent = ({
    controller,
    binding,
    resolveSprite,
  }) => {
    const deps = depsRef.current;
    const bgSrc = resolveSprite(controller.backgroundImages[0] ?? '656');
    const enabled = binding.getValue('PARAM_DYN_DEESSER_BYPASS') >= 0.5;
    const freqHz = deps.dsp.dyn.deEsser?.freqHz ?? 4500;
    const threshDb = deps.dsp.dyn.deEsser?.threshDb ?? -8;
    // EMO-Track DeEsser Type: 0 = Shelf, 1 = Bell/Band, 2 = Notch
    const isShelf = binding.getValue('PARAM_DYN_DEESSER_EQ_TYPE') < 0.5;
    const freqFrac = clamp(Math.log(clamp(freqHz, 32, 20000) / 32) / Math.log(20000 / 32), 0.1, 0.92);
    const depthFrac = clamp(((-threshDb) / 48) * 0.65, 0.14, 0.72);
    const w = controller.rect.w;
    const h = controller.rect.h;
    const fx = freqFrac * w;
    const zeroY = h * 0.22;
    const dipY = Math.min(h - 6, zeroY + depthFrac * (h - zeroY));

    return (
      <div
        style={{
          position: 'absolute',
          left: `${controller.rect.l}px`,
          top: `${controller.rect.t}px`,
          width: `${w}px`,
          height: `${h}px`,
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
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill' }}
          />
        )}
        <svg width={w} height={h} style={{ position: 'absolute', inset: 0, display: 'block' }}>
          {/* Downward purple attenuation curve (Shelf or Bell) matching LV1 */}
          {isShelf ? (
            <path
              d={`M 0 ${zeroY} L ${Math.max(0, fx - 26)} ${zeroY} C ${fx - 6} ${zeroY}, ${fx + 6} ${dipY}, ${Math.min(w, fx + 28)} ${dipY} L ${w} ${dipY}`}
              fill="none"
              stroke={enabled ? '#8b5cf6' : 'rgba(139, 92, 246, 0.55)'}
              strokeWidth={1.8}
            />
          ) : (
            <path
              d={`M 0 ${zeroY} L ${Math.max(0, fx - 34)} ${zeroY} Q ${fx} ${dipY} ${Math.min(w, fx + 34)} ${zeroY} L ${w} ${zeroY}`}
              fill="none"
              stroke={enabled ? '#8b5cf6' : 'rgba(139, 92, 246, 0.55)'}
              strokeWidth={1.8}
            />
          )}
        </svg>
      </div>
    );
  };

  // 6. Input Gain Graph L/R A/B (arc ring around Preamp Gain knob)
  const InputGainGraphWidget: GuiWidgetComponent = ({
    controller,
    bindKey,
    binding,
    disabled,
  }) => {
    if (disabled) return null;
    const val = clamp(binding.getValue(bindKey), 0, 1);
    const w = controller.rect.w;
    const h = controller.rect.h;
    const r = Math.min(w, h) / 2 - 4;
    const cx = w / 2;
    const cy = h / 2;
    const startDeg = -135;
    const endDeg = startDeg + val * 270;
    const toRad = (deg: number) => ((deg - 90) * Math.PI) / 180;
    const x1 = cx + r * Math.cos(toRad(startDeg));
    const y1 = cy + r * Math.sin(toRad(startDeg));
    const x2 = cx + r * Math.cos(toRad(endDeg));
    const y2 = cy + r * Math.sin(toRad(endDeg));
    const largeArc = endDeg - startDeg > 180 ? 1 : 0;

    return (
      <div
        style={{
          position: 'absolute',
          left: `${controller.rect.l}px`,
          top: `${controller.rect.t}px`,
          width: `${w}px`,
          height: `${h}px`,
          zIndex: controller.zIndex,
          pointerEvents: 'none',
        }}
      >
        <svg width={w} height={h} style={{ display: 'block' }}>
          {val > 0.005 && (
            <path
              d={`M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`}
              fill="none"
              stroke="#e7e7e7"
              strokeWidth={3.5}
              strokeLinecap="round"
            />
          )}
        </svg>
      </div>
    );
  };

  // 7. Input Local Left / Input Local Right (48px hardware input patch selector slot)
  const makeInputLocalWidget = (leg: 0 | 1): GuiWidgetComponent => {
    const InputLocalWidget: GuiWidgetComponent = ({ controller }) => {
      const deps = depsRef.current;
      const isStereo = deps.strip.channels >= 2;
      if (leg === 1 && !isStereo) return null;

      const bank: 0 | 1 = deps.strip.input?.bank === 1 ? 1 : 0;
      const asgn = findInputSourceForTrack(deps.patch, deps.strip.id, bank, leg);
      const isConnected = asgn !== null;
      const label = isConnected
        ? formatInputShortLabel(deps.patch, deps.strip.id, bank, leg)
        : '';

      const topPx = isStereo ? controller.rect.t + (leg === 0 ? 0 : 25) : controller.rect.t;
      const heightPx = isStereo ? 23 : controller.rect.h;

      return (
        <IoPatchMenu
          mode="input"
          snapshot={deps.patch}
          strips={deps.allStrips}
          track={deps.strip.id}
          trackChannels={deps.strip.channels}
          bank={bank}
          leg={leg}
          onRequestPatchChange={deps.onRequestPatchChange}
          onOpenPatchTab={deps.onOpenPatchTab}
          side="bottom"
          align="start"
        >
          <button
            type="button"
            className={`yr-emo-in-local-btn${isConnected ? ' is-connected' : ''}${isStereo ? ' is-stereo' : ''}`}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'absolute',
              left: `${controller.rect.l}px`,
              top: `${topPx}px`,
              width: `${controller.rect.w}px`,
              height: `${heightPx}px`,
              zIndex: controller.zIndex + 2,
            }}
          >
            <span className="yr-emo-in-local-badge">
              {bank === 1 ? 'B' : 'A'}
              {isStereo ? (leg === 0 ? ' L' : ' R') : ''}
            </span>
            <span className="yr-emo-in-local-label">{label}</span>
            <span className="yr-emo-in-local-caret">▾</span>
          </button>
        </IoPatchMenu>
      );
    };
    return InputLocalWidget;
  };

  // 8. SideChainPopup (top-center plugin view key source selector, writes dst_extra=1)
  const SideChainPopupWidget: GuiWidgetComponent = ({ controller, resolveSprite }) => {
    const deps = depsRef.current;
    const slot = deps.selectedPluginSlot ?? 0;
    const asgn = findSideChainSource(deps.patch, deps.strip.id, slot);
    const sourceLabel = formatSideChainLabel(deps.patch, deps.allStrips, deps.strip.id, slot);
    const isConnected = asgn !== null;
    const bgSrc = resolveSprite('760');

    return (
      <IoPatchMenu
        mode="sidechain"
        snapshot={deps.patch}
        strips={deps.allStrips}
        track={deps.strip.id}
        slot={slot}
        onRequestPatchChange={deps.onRequestPatchChange}
        onOpenPatchTab={deps.onOpenPatchTab}
        side="bottom"
        align="center"
      >
        <button
          type="button"
          className={`yr-emo-sc-btn${isConnected ? ' is-connected' : ''}`}
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'absolute',
            left: `${controller.rect.l}px`,
            top: `${controller.rect.t}px`,
            width: `${controller.rect.w}px`,
            height: `${controller.rect.h}px`,
            zIndex: controller.zIndex + 10,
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
                opacity: 0.9,
              }}
            />
          )}
          <span className="yr-emo-sc-inner">
            <span className="yr-emo-sc-val">{sourceLabel}</span>
            <span className="yr-emo-sc-caret">▾</span>
          </span>
        </button>
      </IoPatchMenu>
    );
  };

  // 9. Output List Add button in Output drawer header
  const OutputListAddWidget: GuiWidgetComponent = ({ controller }) => {
    const deps = depsRef.current;
    return (
      <IoPatchMenu
        mode="output"
        snapshot={deps.patch}
        strips={deps.allStrips}
        track={deps.strip.id}
        trackChannels={deps.strip.channels}
        onRequestPatchChange={deps.onRequestPatchChange}
        onOpenPatchTab={deps.onOpenPatchTab}
        side="left"
        align="start"
      >
        <button
          type="button"
          className="yr-emo-out-add-btn"
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'absolute',
            left: `${controller.rect.l}px`,
            top: `${controller.rect.t}px`,
            width: `${controller.rect.w}px`,
            height: `${controller.rect.h}px`,
            zIndex: controller.zIndex + 2,
          }}
        >
          + Add
        </button>
      </IoPatchMenu>
    );
  };

  // 10. WCIOListGraph (Input / Output live routing list + Hardware Direct Out / Outputs)
  const WcIoListGraphWidget: GuiWidgetComponent = ({
    controller,
    resolveSprite,
  }) => {
    const deps = depsRef.current;
    const isInputList = controller.name.toLowerCase().includes('input');
    const bgId = controller.backgroundImages[0] ?? '69';
    const bgSrc = resolveSprite(bgId);
    const isChannelDirectOut = deps.strip.id.track_type === PATCH_TRACK_TYPE.CH;
    const isStereo = deps.strip.channels >= 2;

    const hwOutputs = useMemo<PatchAssignment[]>(() => {
      if (isInputList) return [];
      return findHardwareOutputsForTrack(deps.patch, deps.strip.id);
    }, [deps.patch, deps.strip.id, isInputList]);

    const rows = useMemo(() => {
      const me = deps.strip.id;
      const list: Array<{ strip: StripState; direction: 'in' | 'out' }> = [];
      for (const other of deps.allStrips) {
        if (isInputList) {
          if (deps.activeRouteKeys.has(routeKey(other.id, me))) {
            list.push({ strip: other, direction: 'in' });
          }
        } else {
          if (deps.activeRouteKeys.has(routeKey(me, other.id))) {
            list.push({ strip: other, direction: 'out' });
          }
        }
      }
      return list;
    }, [deps.strip.id, deps.allStrips, deps.activeRouteKeys, isInputList]);

    const handleCycleDirectOutTap = (asgn: PatchAssignment) => {
      const curTap = srcFieldsToTapPoint(asgn.src) ?? 'PST';
      const nextTap = nextTapPoint(curTap);
      const leg = asgn.src.sec_idx >= 0 ? asgn.src.sec_idx : 0;
      const updated = makePatchAssignment(
        makeTrackOutputSrcEndpoint(deps.strip.id, nextTap, leg),
        asgn.dst,
        asgn.flags,
      );
      deps.onRequestPatchChange?.(
        buildPatchChangeWithConflicts(
          deps.patch,
          deps.allStrips,
          [asgn],
          [updated],
          `Update Direct Out Tap (${nextTap})`,
        ),
      );
    };

    const handleRemoveHwOutput = (asgn: PatchAssignment) => {
      deps.onRequestPatchChange?.({
        title: 'Disconnect Hardware Output',
        unassign: [asgn],
        assign: [],
        conflicts: [],
      });
    };

    return (
      <div
        className="yr-emo-io-list"
        style={{
          position: 'absolute',
          left: `${controller.rect.l}px`,
          top: `${controller.rect.t}px`,
          width: `${controller.rect.w}px`,
          height: `${controller.rect.h}px`,
          zIndex: controller.zIndex,
          overflowY: 'auto',
          boxSizing: 'border-box',
          padding: '8px',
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
              zIndex: 0,
            }}
          />
        )}
        <div style={{ position: 'relative', zIndex: 1, display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {!isInputList && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <div className="yr-emo-io-section-head">
                <span className="yr-emo-io-head">
                  {isChannelDirectOut ? 'Direct Out' : 'Hardware Out'} ({hwOutputs.length})
                </span>
                <IoPatchMenu
                  mode="output"
                  snapshot={deps.patch}
                  strips={deps.allStrips}
                  track={deps.strip.id}
                  trackChannels={deps.strip.channels}
                  onRequestPatchChange={deps.onRequestPatchChange}
                  onOpenPatchTab={deps.onOpenPatchTab}
                  side="left"
                  align="start"
                >
                  <button
                    type="button"
                    className="yr-emo-io-add-btn"
                    onClick={(e) => e.stopPropagation()}
                  >
                    + Add Output
                  </button>
                </IoPatchMenu>
              </div>
              {hwOutputs.length === 0 ? (
                <div className="yr-emo-io-empty">
                  {isChannelDirectOut ? 'No Direct Out assigned' : 'No hardware outputs'}
                </div>
              ) : (
                hwOutputs.map((asgn, idx) => {
                  const dstLabel = formatCompactEndpointLabel(asgn.dst, deps.patch, deps.allStrips);
                  const tap = srcFieldsToTapPoint(asgn.src) ?? 'PST';
                  const tapMeta = PATCH_TAP_META[tap];
                  const leg = asgn.src.sec_idx === 1 ? 'R' : 'L';
                  return (
                    <div
                      key={`hw_${asgn.dst.track_idx}_${asgn.dst.sec_idx}_${idx}`}
                      className="yr-emo-io-row"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {isStereo && <span className="yr-emo-io-leg-badge">{leg}</span>}
                      <span className="yr-emo-io-name">{dstLabel}</span>
                      {isChannelDirectOut && (
                        <button
                          type="button"
                          className="yr-emo-io-tap-badge"
                          style={{
                            color: tapMeta.color,
                            borderColor: tapMeta.color,
                            background: tapMeta.bgColor,
                          }}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleCycleDirectOutTap(asgn);
                          }}
                        >
                          {tapMeta.label}
                        </button>
                      )}
                      <button
                        type="button"
                        className="yr-emo-io-rm"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemoveHwOutput(asgn);
                        }}
                      >
                        X
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <div className="yr-emo-io-head">
              {isInputList ? 'Assigned Inputs' : 'Internal Routes'} ({rows.length})
            </div>
            {rows.length === 0 ? (
              <div className="yr-emo-io-empty">
                {isInputList ? 'No internal inputs' : 'No internal routes'}
              </div>
            ) : (
              rows.map(({ strip: target }) => (
                <div
                  key={trackKey(target.id)}
                  className="yr-emo-io-row"
                  onClick={(e) => {
                    e.stopPropagation();
                    deps.onSelectTrack(target.id);
                  }}
                >
                  <span className="yr-emo-io-num">{stripShortNumber(target.id)}</span>
                  <span className="yr-emo-io-name">{target.name}</span>
                  <button
                    type="button"
                    className="yr-emo-io-rm"
                    onClick={(e) => {
                      e.stopPropagation();
                      deps.onOp({
                        op: 'set_internal_route',
                        src: isInputList ? target.id : deps.strip.id,
                        dst: isInputList ? deps.strip.id : target.id,
                        assigned: false,
                      });
                    }}
                  >
                    X
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    );
  };

  return {
    NonAlignedSlotsContainer: NonAlignedSlotsContainerWidget,
    'Slots Container': NonAlignedSlotsContainerWidget,
    'Input Local Left': makeInputLocalWidget(0),
    'Input Local Right': makeInputLocalWidget(1),
    SideChainPopup: SideChainPopupWidget,
    'Output List Add': OutputListAddWidget,
    WCIOListGraph: WcIoListGraphWidget,
    'EQ Graph': ChannelEqGraphWidget,
    'DYN Graph': ChannelDynGraphWidget,
    'DYN Gate Marker': makeDynMarkerWidget('gate'),
    'DYN Comp Marker': makeDynMarkerWidget('comp'),
    'DYN Deesser Graph': ChannelDeEsserGraphWidget,
    'Input Gain Graph L A': InputGainGraphWidget,
    'Input Gain Graph L B': InputGainGraphWidget,
    'Input Gain Graph R A': InputGainGraphWidget,
    'Input Gain Graph R B': InputGainGraphWidget,
  };
}
