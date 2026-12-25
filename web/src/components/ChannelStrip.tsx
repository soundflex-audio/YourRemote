import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  LV1_FADER_TICKS,
  dbToNorm,
  formatLv1Db,
  formatPeakDb,
  formatTrimGainDb,
  getContrastText,
  getLv1PaletteColor,
  meterDbToRatio,
  normToDb,
} from '../faderCurve';
import { lv1SpriteUrl, useZipAssetsVersion, type Lv1SkinManifest } from '../lv1Skin';
import {
  DuganIemBay,
  DynEqBay,
  RackBay,
  SmallFaderBay,
  type OverviewBayMode,
} from '../pages/overview';
import {
  routeKey,
  stripShortNumber,
  trackKey,
  type AuxBusInfo,
  type InternalRoute,
  type MatrixInputState,
  type MeterReading,
  type MixerOp,
  type RouteTargets,
  type SendState,
  type StripState,
  type TopBayMode,
  type TrackId,
} from '../types';
import type { WmsdClientStore } from '../wmsdClient';
import { RotaryKnob } from './RotaryKnob';

export interface ChannelStripProps {
  strip: StripState;
  skin: Lv1SkinManifest;
  selected: boolean;
  isMasterPinned?: boolean;
  topBayMode: TopBayMode | OverviewBayMode;
  midBayMode?: OverviewBayMode;
  lowBayMode?: OverviewBayMode;
  bigFader?: boolean;
  wmsdStore?: WmsdClientStore | null;
  auxBayBuses: AuxBusInfo[];
  allAuxBuses?: AuxBusInfo[];
  flippedAux: AuxBusInfo | null;
  mixBussFlipOverride?: boolean;
  /** Retained optional for App.tsx compatibility; Mix Buss toggle lives strictly on Channel page. */
  onToggleMixBussFlip?: (key: string) => void;
  routeSet: Set<string>;
  routes: InternalRoute[];
  stripsMap: Map<string, StripState>;
  routeTargets: RouteTargets;
  rotated90?: boolean;
  stale: boolean;
  pending: boolean;
  onSelect: (key: string) => void;
  onOp: (op: MixerOp) => void;
  onOpenPlugin?: (track: TrackId, slot: number) => void;
  onOpenChannel?: (track: TrackId) => void;
  registerMeter: (key: string, fn: ((m: MeterReading) => void) | null) => void;
}

type BaySlotName = 'top' | 'mid' | 'low';

type EditField =
  | 'name'
  | 'fader'
  | 'pan'
  | 'gain_l'
  | 'gain_r'
  | 'trim_l'
  | 'trim_r'
  | `send_${number}`
  | `${BaySlotName}_send_${number}`
  | `mtx_${number}`;

function preampDbToNorm(db: number): number {
  return Math.max(0, Math.min(1, (db + 4) / 64));
}

function normToPreampDb(norm: number): number {
  return Math.round((Math.max(0, Math.min(1, norm)) * 64 - 4) * 2) / 2;
}

function formatPanDeg(panNorm: number): string {
  const deg = Math.max(-45, Math.min(45, panNorm * 45));
  return Math.abs(deg) < 0.05 ? '0.0' : deg.toFixed(1);
}

function formatWidthVal(width: number): string {
  const w = Math.max(-1.4, Math.min(1.4, width));
  return Math.abs(w) < 0.005 ? '0.00' : w.toFixed(2);
}

function formatRotateDeg(rot: number): string {
  const r = Math.max(-45, Math.min(45, rot));
  if (Math.abs(r) < 0.05) return 'Rot 0.0°';
  return `Rot ${r > 0 ? '+' : ''}${r.toFixed(1)}°`;
}

function auxSrcFillSprite(src?: number): number {
  switch (src) {
    case 0:
      return 592; // INP green
    case 1:
      return 593; // PRE purple
    case 2:
      return 594; // PST orange
    default:
      return 591; // PSP sky-blue
  }
}

function mtxTapFillSprite(tapPoint?: number): number {
  switch (tapPoint) {
    case 1:
      return 592; // INP green
    case 2:
      return 593; // PRE purple
    case 3:
      return 594; // PST orange
    case 4:
      return 591; // PSP sky-blue
    default:
      return 591;
  }
}

function mtxTapMiniSprite(tapPoint?: number): number {
  switch (tapPoint) {
    case 1:
      return 501;
    case 2:
      return 502;
    case 3:
      return 503;
    case 4:
      return 504;
    default:
      return 500;
  }
}

function parseNumericInput(raw: string, allowInf = false): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (allowInf && (s === '-inf' || s === 'inf' || s === '-oo')) return -144.0;
  if (s === 'c' || s === 'center') return 0.0;
  if (s.startsWith('l') && s.length > 1) {
    const n = Number.parseFloat(s.slice(1));
    return Number.isFinite(n) ? -Math.abs(n) : null;
  }
  if (s.startsWith('r') && s.length > 1) {
    const n = Number.parseFloat(s.slice(1));
    return Number.isFinite(n) ? Math.abs(n) : null;
  }
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

function pct(px: number, total: number): string {
  return `${((px / total) * 100).toFixed(4)}%`;
}

function stripCanSendTo(strip: StripState, bus: AuxBusInfo): boolean {
  if (strip.id.track_type !== 0 && strip.id.track_type !== 1 && strip.id.track_type !== 2) {
    return false;
  }
  return !(strip.id.track_type === bus.track.track_type && strip.id.index === bus.track.index);
}

/** SVG PanArc matching LV1's OVVFaderLarge PanArc (l=17, t=2, w=60, h=60, #38c9ff). */
function PanArcOverlay({ panNorm }: { panNorm: number }) {
  const deg = Math.max(-135, Math.min(135, panNorm * 135));
  if (Math.abs(deg) < 0.8) return null;
  const cx = 30;
  const cy = 30;
  const r = 27.5;
  const toRad = (a: number) => ((a - 90) * Math.PI) / 180;
  const startRad = toRad(0);
  const endRad = toRad(deg);
  const x1 = cx + r * Math.cos(startRad);
  const y1 = cy + r * Math.sin(startRad);
  const x2 = cx + r * Math.cos(endRad);
  const y2 = cy + r * Math.sin(endRad);
  const sweep = deg > 0 ? 1 : 0;
  const d = `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 0 ${sweep} ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  return (
    <svg viewBox="0 0 60 60" width="100%" height="100%" aria-hidden="true">
      <path d={d} fill="none" stroke="#38c9ff" strokeWidth="4.2" strokeLinecap="butt" />
    </svg>
  );
}

/** Inline white LV1 text entry box (selects all text on open, Enter/blur commits, Esc cancels). */
function InlineValueInput({
  initialValue,
  className = '',
  inputMode = 'decimal',
  onCommit,
  onCancel,
}: {
  initialValue: string;
  className?: string;
  inputMode?: 'decimal' | 'text';
  onCommit: (raw: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState<string>(initialValue);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const finishedRef = useRef<boolean>(false);

  useEffect(() => {
    const el = inputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, []);

  const commit = () => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onCommit(text);
  };

  const cancel = () => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onCancel();
  };

  return (
    <input
      ref={inputRef}
      type="text"
      inputMode={inputMode}
      className={`lv1-inline-edit ${className}`}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancel();
        }
      }}
    />
  );
}

function HeadphonesFallbackSvg() {
  return (
    <svg className="cue-icon" viewBox="0 0 24 18" aria-hidden="true">
      <path
        d="M4.5 11.2V9.5a7.5 7.5 0 0 1 15 0v1.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <rect x="2.2" y="10" width="3.8" height="6.2" rx="1.6" fill="currentColor" />
      <rect x="18" y="10" width="3.8" height="6.2" rx="1.6" fill="currentColor" />
    </svg>
  );
}

function FallbackFaderCapSvg() {
  return (
    <svg className="lv1-fader-cap-img" viewBox="0 0 62 76" aria-hidden="true">
      <defs>
        <linearGradient id="lv1CapFallback" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#949494" />
          <stop offset="22%" stopColor="#626262" />
          <stop offset="48%" stopColor="#353535" />
          <stop offset="52%" stopColor="#858585" />
          <stop offset="78%" stopColor="#5e5e5e" />
          <stop offset="100%" stopColor="#3d3d3d" />
        </linearGradient>
      </defs>
      <rect
        x="4"
        y="3"
        width="54"
        height="70"
        rx="10"
        fill="url(#lv1CapFallback)"
        stroke="#222"
        strokeWidth="2"
      />
      <rect x="4" y="36" width="54" height="4" fill="#d8d8d8" />
    </svg>
  );
}

/** Single LV1 OVVAux 90x32 horizontal send cell (200/201/202.webp + 597/598.webp slider dot). */
function AuxSendRow({
  slotIndex,
  displayNumber,
  bus,
  send,
  isMonitor,
  isFlippedTarget,
  useSprites,
  rotated90,
  editing,
  onStartEdit,
  onCommitEdit,
  onCancelEdit,
  onToggleOn,
  onLevelChange,
}: {
  slotIndex: number;
  displayNumber: number;
  bus: AuxBusInfo;
  send: SendState;
  isMonitor: boolean;
  isFlippedTarget: boolean;
  useSprites: boolean;
  rotated90: boolean;
  editing: boolean;
  onStartEdit: () => void;
  onCommitEdit: (raw: string) => void;
  onCancelEdit: () => void;
  onToggleOn: () => void;
  onLevelChange: (db: number, force: boolean) => void;
}) {
  const sliderRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<boolean>(false);
  const lastEmitRef = useRef<number>(0);
  const [localDb, setLocalDb] = useState<number>(send.level_db);
  const [activeDrag, setActiveDrag] = useState<boolean>(false);

  useEffect(() => {
    if (!draggingRef.current) {
      setLocalDb(send.level_db);
    }
  }, [send.level_db]);

  const computeNorm = (clientX: number, clientY: number): number => {
    const el = sliderRef.current;
    if (!el) return dbToNorm(localDb);
    const rect = el.getBoundingClientRect();
    const pad = 7;
    const raw = rotated90
      ? (clientY - rect.top - pad) / Math.max(1, rect.height - pad * 2)
      : (clientX - rect.left - pad) / Math.max(1, rect.width - pad * 2);
    return Math.max(0, Math.min(1, raw));
  };

  const emit = (db: number, force: boolean) => {
    const now = performance.now();
    if (!force && now - lastEmitRef.current < 28) return;
    lastEmitRef.current = now;
    onLevelChange(db, force);
  };

  const onSliderDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();
    if (e.altKey) {
      setLocalDb(0.0);
      emit(0.0, true);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    setActiveDrag(true);
    const nextDb = normToDb(computeNorm(e.clientX, e.clientY));
    setLocalDb(nextDb);
    emit(nextDb, true);
  };

  const onSliderMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const nextDb = normToDb(computeNorm(e.clientX, e.clientY));
    setLocalDb(nextDb);
    emit(nextDb, false);
  };

  const onSliderUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setActiveDrag(false);
    const nextDb = normToDb(computeNorm(e.clientX, e.clientY));
    setLocalDb(nextDb);
    emit(nextDb, true);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const norm = dbToNorm(localDb);
  const bgRes = send.on ? (isMonitor ? 202 : 201) : 200;
  const thumbRes = activeDrag ? 598 : 597;
  const showDbText = send.on || activeDrag || editing;
  // Exact 90x32 OVVAux geometry: pill spans x=6..84px (center of 14px thumb moves x=4..72px -> left=4.44%..80.0%)
  const thumbLeftPct = 4.44 + norm * 75.56;
  const fillRightClipPct = Math.max(0, 100 - (12.2 + norm * 75.6));
  const W = 94;
  const IH = 276;
  const topPx = 3 + slotIndex * 34;

  return (
    <div
      className={`lv1-abs lv1-aux-cell ${send.on ? (isMonitor ? 'on-mon' : 'on-fx') : 'off'} ${
        isFlippedTarget ? 'sof-target' : ''
      } ${useSprites ? 'has-sprite' : ''}`}
      style={{
        left: pct(2, W),
        top: pct(topPx, IH),
        width: pct(90, W),
        height: pct(32, IH),
        backgroundImage: useSprites ? `url("${lv1SpriteUrl('OVVAux', bgRes)}")` : undefined,
      }}
      data-aux-index={bus.aux_index}
    >
      {/* Native OVVAux 90x32 pill trough (595.webp) + sky-blue fill (591.webp) + 14x32 thumb (597/598.webp) */}
      {useSprites && (
        <>
          <img
            className="lv1-aux-layer-img"
            src={lv1SpriteUrl('OVVAux', 595)}
            alt=""
            draggable={false}
          />
          {send.on && norm > 0.002 && (
            <img
              className="lv1-aux-layer-img"
              src={lv1SpriteUrl('OVVAux', auxSrcFillSprite(send.src))}
              alt=""
              draggable={false}
              style={{ clipPath: `inset(0 ${fillRightClipPct.toFixed(2)}% 0 0)` }}
            />
          )}
          <img
            className="lv1-aux-thumb-full"
            src={lv1SpriteUrl('OVVAux', thumbRes)}
            alt=""
            draggable={false}
            style={{ left: `${thumbLeftPct.toFixed(2)}%` }}
          />
        </>
      )}

      <div className="lv1-aux-top-row">
        <button
          type="button"
          className={`lv1-aux-on-btn ${send.on ? 'on' : ''}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onToggleOn();
          }}
        >
          {displayNumber} {send.on ? 'ON' : 'OFF'}
        </button>
        <div
          className={`lv1-aux-db-val ${send.on ? 'on' : ''}`}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => {
            e.stopPropagation();
            onStartEdit();
          }}
        >
          {editing ? (
            <InlineValueInput
              initialValue={formatLv1Db(localDb)}
              className="aux-edit"
              onCommit={onCommitEdit}
              onCancel={onCancelEdit}
            />
          ) : showDbText ? (
            formatLv1Db(localDb)
          ) : (
            ''
          )}
        </div>
      </div>

      <div
        ref={sliderRef}
        className="lv1-aux-slider"
        onPointerDown={onSliderDown}
        onPointerMove={onSliderMove}
        onPointerUp={onSliderUp}
        onPointerCancel={onSliderUp}
        onDoubleClick={(e) => {
          e.stopPropagation();
          onStartEdit();
        }}
      >
        {!useSprites && (
          <>
            <div className="lv1-aux-track">
              <div
                className="lv1-aux-track-fill"
                style={{ width: `${(send.on ? norm * 100 : 0).toFixed(1)}%` }}
              />
            </div>
            <div className="lv1-aux-thumb" style={{ left: `${(norm * 100).toFixed(1)}%` }}>
              <span className="lv1-aux-thumb-dot" />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Single LV1 OVVInputMatrix 90x32 interactive Matrix source row (665..668.webp + 595/591..594/597/598.webp). */
function MatrixInputRow({
  rowIndex,
  slot,
  state,
  sourceName,
  assigned,
  tapPoint,
  useSprites,
  rotated90,
  editing,
  onStartEdit,
  onCommitEdit,
  onCancelEdit,
  onToggleBypass,
  onGainChange,
}: {
  rowIndex: number;
  slot: number;
  state: MatrixInputState;
  sourceName: string;
  assigned: boolean;
  tapPoint?: number;
  useSprites: boolean;
  rotated90: boolean;
  editing: boolean;
  onStartEdit: () => void;
  onCommitEdit: (raw: string) => void;
  onCancelEdit: () => void;
  onToggleBypass: () => void;
  onGainChange: (db: number, force: boolean) => void;
}) {
  const sliderRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<boolean>(false);
  const lastEmitRef = useRef<number>(0);
  const [localDb, setLocalDb] = useState<number>(state.gain_db);
  const [activeDrag, setActiveDrag] = useState<boolean>(false);

  useEffect(() => {
    if (!draggingRef.current) {
      setLocalDb(state.gain_db);
    }
  }, [state.gain_db]);

  const computeNorm = (clientX: number, clientY: number): number => {
    const el = sliderRef.current;
    if (!el) return dbToNorm(localDb);
    const rect = el.getBoundingClientRect();
    const pad = 7;
    const raw = rotated90
      ? (clientY - rect.top - pad) / Math.max(1, rect.height - pad * 2)
      : (clientX - rect.left - pad) / Math.max(1, rect.width - pad * 2);
    return Math.max(0, Math.min(1, raw));
  };

  const emit = (db: number, force: boolean) => {
    const now = performance.now();
    if (!force && now - lastEmitRef.current < 28) return;
    lastEmitRef.current = now;
    onGainChange(db, force);
  };

  const onSliderDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();
    if (e.altKey) {
      setLocalDb(0.0);
      emit(0.0, true);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    setActiveDrag(true);
    const nextDb = normToDb(computeNorm(e.clientX, e.clientY));
    setLocalDb(nextDb);
    emit(nextDb, true);
  };

  const onSliderMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const nextDb = normToDb(computeNorm(e.clientX, e.clientY));
    setLocalDb(nextDb);
    emit(nextDb, false);
  };

  const onSliderUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setActiveDrag(false);
    const nextDb = normToDb(computeNorm(e.clientX, e.clientY));
    setLocalDb(nextDb);
    emit(nextDb, true);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const norm = dbToNorm(localDb);
  // OVVInputMatrix bypass sprite: 665=empty, 666=assigned active blue, 667=empty red, 668=assigned bypassed red
  const bgRes = state.bypass ? (assigned ? 668 : 667) : assigned ? 666 : 665;
  const thumbRes = activeDrag ? 598 : 597;
  const showDbText = assigned || activeDrag || editing;
  const thumbLeftPct = 4.44 + norm * 75.56;
  const fillRightClipPct = Math.max(0, 100 - (12.2 + norm * 75.6));
  const W = 94;
  const IH = 276;
  const topPx = 71 + rowIndex * 34;

  return (
    <div
      className={`lv1-abs lv1-aux-cell lv1-mtx-cell ${state.bypass ? 'mtx-muted' : assigned ? 'mtx-on' : 'off'} ${
        useSprites ? 'has-sprite' : ''
      }`}
      style={{
        left: pct(2, W),
        top: pct(topPx, IH),
        width: pct(90, W),
        height: pct(32, IH),
        backgroundImage: useSprites ? `url("${lv1SpriteUrl('OVVInputMatrix', bgRes)}")` : undefined,
      }}
    >
      {useSprites && (
        <>
          <img
            className="lv1-aux-layer-img"
            src={lv1SpriteUrl('OVVInputMatrix', 595)}
            alt=""
            draggable={false}
          />
          {assigned && !state.bypass && norm > 0.002 && (
            <img
              className="lv1-aux-layer-img"
              src={lv1SpriteUrl('OVVInputMatrix', mtxTapFillSprite(tapPoint))}
              alt=""
              draggable={false}
              style={{ clipPath: `inset(0 ${fillRightClipPct.toFixed(2)}% 0 0)` }}
            />
          )}
          <img
            className="lv1-aux-thumb-full"
            src={lv1SpriteUrl('OVVInputMatrix', thumbRes)}
            alt=""
            draggable={false}
            style={{ left: `${thumbLeftPct.toFixed(2)}%` }}
          />
        </>
      )}

      <div className="lv1-aux-top-row">
        <button
          type="button"
          className={`lv1-aux-on-btn lv1-mtx-src-btn ${assigned || state.bypass ? 'dark' : ''}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onToggleBypass();
          }}
        >
          {sourceName || `In ${slot + 1}`}
        </button>
        <div
          className={`lv1-aux-db-val ${assigned || state.bypass ? 'on' : ''}`}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => {
            e.stopPropagation();
            onStartEdit();
          }}
        >
          {editing ? (
            <InlineValueInput
              initialValue={formatLv1Db(localDb)}
              className="aux-edit"
              onCommit={onCommitEdit}
              onCancel={onCancelEdit}
            />
          ) : showDbText ? (
            formatLv1Db(localDb)
          ) : (
            ''
          )}
        </div>
      </div>

      <div
        ref={sliderRef}
        className="lv1-aux-slider"
        onPointerDown={onSliderDown}
        onPointerMove={onSliderMove}
        onPointerUp={onSliderUp}
        onPointerCancel={onSliderUp}
        onDoubleClick={(e) => {
          e.stopPropagation();
          onStartEdit();
        }}
      >
        {!useSprites && (
          <>
            <div className="lv1-aux-track">
              <div
                className="lv1-aux-track-fill"
                style={{ width: `${(assigned && !state.bypass ? norm * 100 : 0).toFixed(1)}%` }}
              />
            </div>
            <div className="lv1-aux-thumb" style={{ left: `${(norm * 100).toFixed(1)}%` }}>
              <span className="lv1-aux-thumb-dot" />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export const ChannelStrip = React.memo(function ChannelStrip({
  strip,
  skin,
  selected,
  isMasterPinned = false,
  topBayMode,
  midBayMode = 'off',
  lowBayMode = 'off',
  bigFader = true,
  wmsdStore = null,
  auxBayBuses,
  allAuxBuses,
  flippedAux,
  mixBussFlipOverride,
  onToggleMixBussFlip: _unusedMixBussToggle,
  routeSet,
  routes,
  stripsMap,
  routeTargets,
  rotated90 = false,
  stale,
  pending,
  onSelect,
  onOp,
  onOpenPlugin,
  onOpenChannel,
  registerMeter,
}: ChannelStripProps) {
  useZipAssetsVersion();
  void _unusedMixBussToggle;
  const key = trackKey(strip.id);
  const barLRef = useRef<HTMLDivElement | null>(null);
  const barRRef = useRef<HTMLDivElement | null>(null);
  const peakTextRef = useRef<HTMLSpanElement | null>(null);
  const peakBoxRef = useRef<HTMLButtonElement | null>(null);
  const peakValueRef = useRef<number>(-144.0);
  const clippedRef = useRef<boolean>(false);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const localMeterSubsRef = useRef<Map<BaySlotName, (m: MeterReading) => void>>(new Map());

  const registerTopMeter = useCallback(
    (_k: string, fn: ((m: MeterReading) => void) | null) => {
      if (fn) localMeterSubsRef.current.set('top', fn);
      else localMeterSubsRef.current.delete('top');
    },
    [],
  );
  const registerMidMeter = useCallback(
    (_k: string, fn: ((m: MeterReading) => void) | null) => {
      if (fn) localMeterSubsRef.current.set('mid', fn);
      else localMeterSubsRef.current.delete('mid');
    },
    [],
  );
  const registerLowMeter = useCallback(
    (_k: string, fn: ((m: MeterReading) => void) | null) => {
      if (fn) localMeterSubsRef.current.set('low', fn);
      else localMeterSubsRef.current.delete('low');
    },
    [],
  );

  const sofActive = flippedAux !== null && !isMasterPinned;
  const sofAllowed = sofActive && stripCanSendTo(strip, flippedAux);
  const sofSend: SendState | null = sofAllowed
    ? strip.sends?.find((s) => s.aux_index === flippedAux.aux_index) ?? {
        aux_index: flippedAux.aux_index,
        on: false,
        level_db: -144.0,
        pan: 0.0,
      }
    : null;

  const supportsMixBuss = strip.input_fader_db !== undefined;
  const mixBussActive =
    !sofActive &&
    supportsMixBuss &&
    (mixBussFlipOverride !== undefined ? mixBussFlipOverride : strip.mix_buss_mode === true);
  const isMatrixStrip = strip.id.track_type === 6;

  const targetFaderDb = sofSend
    ? sofSend.level_db
    : mixBussActive
      ? (strip.input_fader_db ?? strip.fader_db)
      : strip.fader_db;
  const targetPanNorm = sofSend ? sofSend.pan ?? 0.0 : strip.pan;

  const draggingRef = useRef<boolean>(false);
  const faderGrabOffsetRef = useRef<number>(0);
  const dragLockUntilRef = useRef<number>(0);
  const lastEmitRef = useRef<number>(0);
  const [localDb, setLocalDb] = useState<number>(targetFaderDb);
  const [faderDragging, setFaderDragging] = useState<boolean>(false);

  const [panHovering, setPanHovering] = useState<boolean>(false);
  const [panDragging, setPanDragging] = useState<boolean>(false);
  const [panDragMode, setPanDragMode] = useState<'primary' | 'secondary' | 'tertiary' | null>(null);
  const [livePanNorm, setLivePanNorm] = useState<number>(targetPanNorm);
  const [liveWidth, setLiveWidth] = useState<number>(strip.pan_width ?? 1.0);
  const [liveRotate, setLiveRotate] = useState<number>(strip.pan_rotate ?? 0.0);
  const [mtxTab, setMtxTab] = useState<0 | 1>(0);
  const [editingField, setEditingField] = useState<EditField | null>(null);

  const showTopBay = topBayMode !== 'off';

  const isStereo = strip.channels >= 2;
  const isMaster = strip.id.track_type === 3 || isMasterPinned;
  const stripColor = getLv1PaletteColor(strip.color_index);
  const stripTextColor = getContrastText(stripColor);
  const useSprites = skin.available;
  const L = skin.layout;

  // Compute exact vertical percentages from LV1 GUIXML heights:
  // Big Fader: 44 + 276 + 45 + 606 = 971px
  // 3-Bay:     44 + 276 + 45 + 276 + 276 + 54 = 971px
  const lowerTotalH = bigFader ? L.fader_large_h : L.input_h + L.input_h + L.footer.h;
  const totalH = (showTopBay ? L.input_io_h + L.input_h : 0) + L.strip_panel_h + lowerTotalH;
  const inputIoPct = pct(L.input_io_h, totalH);
  const inputPct = pct(L.input_h, totalH);
  const stripPanelPct = pct(L.strip_panel_h, totalH);
  const faderLargePct = pct(L.fader_large_h, totalH);
  const compactFooterPct = pct(L.footer.h, totalH);

  const W = L.strip_w; // 94
  const IH = L.input_h; // 276
  const FH = L.fader_large_h; // 606

  const resolveAuxBusesForMode = (
    bayMode: TopBayMode | OverviewBayMode,
    baySlot: BaySlotName,
  ): AuxBusInfo[] => {
    if (allAuxBuses && allAuxBuses.length > 0) {
      if (bayMode === 'fx') {
        return allAuxBuses
          .filter((b) => b.track.track_type === 2)
          .sort((a, b) => a.track.index - b.track.index)
          .slice(0, 8);
      }
      const mons = allAuxBuses
        .filter((b) => b.track.track_type === 25)
        .sort((a, b) => a.track.index - b.track.index);
      if (bayMode === 'mon1') return mons.slice(0, 8);
      if (bayMode === 'mon2') return mons.slice(8, 16);
      if (bayMode === 'mon3') return mons.slice(16, 24);
      return [];
    }
    return baySlot === 'top' ? auxBayBuses : [];
  };

  useEffect(() => {
    if (!draggingRef.current && performance.now() > dragLockUntilRef.current) {
      setLocalDb(targetFaderDb);
    }
  }, [targetFaderDb, flippedAux?.aux_index, mixBussActive]);

  useEffect(() => {
    if (!panDragging) {
      setLivePanNorm(targetPanNorm);
    }
  }, [targetPanNorm, panDragging, flippedAux?.aux_index]);

  useEffect(() => {
    if (!panDragging && strip.pan_width !== undefined) {
      setLiveWidth(strip.pan_width);
    }
  }, [strip.pan_width, panDragging]);

  useEffect(() => {
    if (!panDragging && strip.pan_rotate !== undefined) {
      setLiveRotate(strip.pan_rotate);
    }
  }, [strip.pan_rotate, panDragging]);

  const applyPeakDisplay = () => {
    const txt = peakTextRef.current;
    const box = peakBoxRef.current;
    if (txt) {
      txt.textContent = formatPeakDb(peakValueRef.current);
    }
    if (box) {
      box.classList.toggle('clipped', clippedRef.current);
    }
  };

  const resetPeakHold = (e: React.MouseEvent) => {
    e.stopPropagation();
    peakValueRef.current = -144.0;
    clippedRef.current = false;
    applyPeakDisplay();
  };

  useEffect(() => {
    registerMeter(key, (m) => {
      for (const fn of localMeterSubsRef.current.values()) {
        fn(m);
      }
      const rL = meterDbToRatio(m.dbL);
      const rR = meterDbToRatio(isStereo ? m.dbR : m.dbL);
      if (barLRef.current) {
        barLRef.current.style.clipPath = `inset(${((1 - rL) * 100).toFixed(2)}% 0 0 0)`;
      }
      if (barRRef.current) {
        barRRef.current.style.clipPath = `inset(${((1 - rR) * 100).toFixed(2)}% 0 0 0)`;
      }
      const instantPeak = isStereo ? Math.max(m.dbL, m.dbR) : m.dbL;
      let changed = false;
      if (instantPeak > peakValueRef.current) {
        peakValueRef.current = instantPeak;
        changed = true;
      }
      if (m.clipL || (isStereo && m.clipR) || instantPeak >= 0.0) {
        if (!clippedRef.current) {
          clippedRef.current = true;
          changed = true;
        }
      }
      if (changed) {
        applyPeakDisplay();
      }
    });
    return () => registerMeter(key, null);
  }, [key, isStereo, registerMeter]);

  useEffect(() => {
    if (stale) {
      if (barLRef.current) barLRef.current.style.clipPath = 'inset(100% 0 0 0)';
      if (barRRef.current) barRRef.current.style.clipPath = 'inset(100% 0 0 0)';
    }
  }, [stale]);

  const computeNormFromPointer = (clientX: number, clientY: number, offsetNorm = 0): number => {
    const el = trackRef.current;
    if (!el) return dbToNorm(localDb);
    const rect = el.getBoundingClientRect();
    const raw = rotated90
      ? (clientX - rect.left) / Math.max(1, rect.width)
      : 1 - (clientY - rect.top) / Math.max(1, rect.height);
    return Math.max(0, Math.min(1, raw + offsetNorm));
  };

  const emitFader = (db: number, force: boolean) => {
    const now = performance.now();
    if (!force && now - lastEmitRef.current < 28) return;
    lastEmitRef.current = now;
    if (sofSend && flippedAux) {
      onOp({ op: 'set_send_level', track: strip.id, aux_index: flippedAux.aux_index, db });
    } else if (mixBussActive) {
      onOp({ op: 'set_input_fader', track: strip.id, db });
    } else if (!sofActive) {
      onOp({ op: 'set_fader', track: strip.id, db });
    }
  };

  const resetFaderUnity = () => {
    if (sofActive && !sofAllowed) return;
    setLocalDb(0.0);
    dragLockUntilRef.current = performance.now() + 260;
    emitFader(0.0, true);
  };

  const onFaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (sofActive && !sofAllowed) return;
    e.preventDefault();
    e.stopPropagation();
    onSelect(key);
    if (e.altKey) {
      resetFaderUnity();
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    setFaderDragging(true);

    const clickedCap = (e.target as HTMLElement | null)?.closest('.lv1-fader-cap') !== null;
    if (clickedCap) {
      const pointerNorm = computeNormFromPointer(e.clientX, e.clientY, 0);
      faderGrabOffsetRef.current = dbToNorm(localDb) - pointerNorm;
    } else {
      faderGrabOffsetRef.current = 0;
      const nextDb = normToDb(computeNormFromPointer(e.clientX, e.clientY, 0));
      setLocalDb(nextDb);
      emitFader(nextDb, true);
    }
  };

  const onFaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const nextDb = normToDb(
      computeNormFromPointer(e.clientX, e.clientY, faderGrabOffsetRef.current),
    );
    setLocalDb(nextDb);
    emitFader(nextDb, false);
  };

  const onFaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setFaderDragging(false);
    dragLockUntilRef.current = performance.now() + 260;
    const nextDb = normToDb(
      computeNormFromPointer(e.clientX, e.clientY, faderGrabOffsetRef.current),
    );
    setLocalDb(nextDb);
    emitFader(nextDb, true);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const commitInlineEdit = (field: EditField, raw: string) => {
    setEditingField(null);
    if (field === 'name') {
      const clean = raw.trim().slice(0, 63);
      if (clean && clean !== strip.name) {
        onOp({ op: 'set_strip_name', track: strip.id, name: clean });
      }
      return;
    }
    const isSendField = field.startsWith('send_') || field.includes('_send_');
    const isMtxField = field.startsWith('mtx_');
    const val = parseNumericInput(
      raw,
      field === 'fader' || field === 'trim_l' || field === 'trim_r' || isSendField || isMtxField,
    );
    if (val === null) return;
    if (isSendField) {
      let busList = auxBayBuses;
      let idxStr = '';
      if (field.startsWith('send_')) {
        idxStr = field.slice(5);
      } else {
        const parts = field.split('_send_');
        const slot = parts[0] as BaySlotName;
        idxStr = parts[1] ?? '';
        const modeForSlot =
          slot === 'top' ? topBayMode : slot === 'mid' ? midBayMode : lowBayMode;
        busList = resolveAuxBusesForMode(modeForSlot, slot);
      }
      const idx = Number.parseInt(idxStr, 10);
      const bus = busList[idx];
      if (!bus) return;
      const db = Math.max(-144, Math.min(10, Math.round(val * 10) / 10));
      onOp({ op: 'set_send_level', track: strip.id, aux_index: bus.aux_index, db });
      return;
    }
    if (isMtxField) {
      const slot = Number.parseInt(field.slice(4), 10);
      if (!Number.isFinite(slot) || slot < 0 || slot >= 12) return;
      const db = Math.max(-144, Math.min(10, Math.round(val * 10) / 10));
      onOp({ op: 'set_matrix_input_gain', track: strip.id, slot, db });
      return;
    }
    switch (field) {
      case 'fader': {
        if (sofActive && !sofAllowed) return;
        const db = Math.max(-144, Math.min(10, Math.round(val * 10) / 10));
        setLocalDb(db);
        dragLockUntilRef.current = performance.now() + 260;
        emitFader(db, true);
        break;
      }
      case 'pan': {
        const clampedDeg = Math.max(-45, Math.min(45, val));
        const panNorm = Math.round((clampedDeg / 45) * 1000) / 1000;
        setLivePanNorm(panNorm);
        if (sofSend && flippedAux) {
          onOp({ op: 'set_send_pan', track: strip.id, aux_index: flippedAux.aux_index, pan: panNorm });
        } else if (!sofActive) {
          onOp({ op: 'set_pan', track: strip.id, pan: panNorm });
        }
        break;
      }
      case 'gain_l':
      case 'gain_r': {
        const db = Math.max(-4, Math.min(60, Math.round(val * 2) / 2));
        onOp({ op: 'set_preamp_gain', track: strip.id, leg: field === 'gain_l' ? 0 : 1, db });
        break;
      }
      case 'trim_l':
      case 'trim_r': {
        const db = Math.max(-144, Math.min(10, Math.round(val * 10) / 10));
        onOp({ op: 'set_trim', track: strip.id, leg: field === 'trim_l' ? 0 : 1, db });
        break;
      }
    }
  };

  const faderNorm = dbToNorm(localDb);
  const input = strip.input;
  const activeBankLetter =
    input?.bank === 1 ? 'B' : input?.bank === 0 ? 'A' : isMaster ? 'A' : '';
  const hasStereoTrim = isStereo && input?.trim_r !== undefined;
  const hasPreampL = input?.preamp_gain_l !== undefined;
  const hasPreampR = input?.preamp_gain_r !== undefined;
  const hasPreamp = hasPreampL || hasPreampR;
  const useStereoPreampLayout = hasPreamp && isStereo;

  const faderBgRes = sofAllowed
    ? selected
      ? 9018
      : 14211
    : mixBussActive
      ? selected
        ? 9023
        : 14213
      : selected
        ? 9000
        : 14207;
  const faderBgUrl = useSprites ? lv1SpriteUrl('OVVFaderLarge', faderBgRes) : '';
  const inputBgUrl = useSprites
    ? isMatrixStrip
      ? lv1SpriteUrl('OVVInputMatrix', 25003)
      : lv1SpriteUrl('OVVInput', 546)
    : '';
  const auxBgUrl = useSprites ? lv1SpriteUrl('OVVAux', 546) : '';
  const routeBgUrl = useSprites ? lv1SpriteUrl('OVVEmpty', 101) : '';
  const routeMainBgUrl = useSprites ? lv1SpriteUrl('OVVEmpty', 101) : '';
  const stripPanelBgUrl = useSprites ? lv1SpriteUrl('OVVStripPanel', 111) : '';

  const showPanKnob = !isMaster && (!sofActive || (sofAllowed && (flippedAux?.channels ?? 2) >= 2));
  const showPanReadout =
    showPanKnob && (panHovering || panDragging) && editingField !== 'fader' && editingField !== 'pan';

  const canRouteMain =
    strip.id.track_type === 0 ||
    strip.id.track_type === 1 ||
    strip.id.track_type === 2 ||
    strip.id.track_type === 25;
  const canRouteGroups = strip.id.track_type === 0 || strip.id.track_type === 2;
  const canRouteMatrices =
    strip.id.track_type === 0 ||
    strip.id.track_type === 1 ||
    strip.id.track_type === 2 ||
    strip.id.track_type === 3 ||
    strip.id.track_type === 4 ||
    strip.id.track_type === 5 ||
    strip.id.track_type === 25;
  const canRouteDca = strip.id.track_type !== 12 && strip.id.track_type !== 3;
  const canRouteMg = strip.id.track_type !== 12 && strip.id.track_type !== 3;

  const topCapBadge =
    topBayMode === 'input' && strip.id.track_type === 0 ? (isStereo ? 'ST' : 'MN') : '';

  const renderInputBay = (heightPct: string) => {
    if (isMatrixStrip) {
      return (
        <div
          className="lv1-input-canvas lv1-mtx-canvas"
          style={{
            height: heightPct,
            backgroundImage: inputBgUrl ? `url("${inputBgUrl}")` : undefined,
          }}
        >
          {/* Top 1-6 / 7-12 View Tab (100/101.webp, l=2, t=3, w=90, h=64) */}
          <div
            className="lv1-abs lv1-mtx-tab-box"
            style={{
              left: pct(2, W),
              top: pct(3, IH),
              width: pct(90, W),
              height: pct(64, IH),
              backgroundImage: useSprites
                ? `url("${lv1SpriteUrl('OVVInputMatrix', mtxTab === 0 ? 100 : 101)}")`
                : undefined,
            }}
          >
            <button
              type="button"
              className={`lv1-mtx-tab-half ${mtxTab === 0 ? 'active' : ''}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                setMtxTab(0);
              }}
            >
              {!useSprites && '1-6'}
            </button>
            <button
              type="button"
              className={`lv1-mtx-tab-half ${mtxTab === 1 ? 'active' : ''}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                setMtxTab(1);
              }}
            >
              {!useSprites && '7-12'}
            </button>
          </div>

          {/* 12 Miniature Matrix Input Level + Bypass Overview Bars (GUIXML exact coords) */}
          {Array.from({ length: 12 }, (_, slotIdx) => {
            const col = slotIdx < 6 ? 0 : 1;
            const row = slotIdx % 6;
            const mi: MatrixInputState = strip.matrix_inputs?.find((m) => m.slot === slotIdx) ?? {
              slot: slotIdx,
              bypass: false,
              gain_db: -144.0,
            };
            const route = routes.find(
              (r) =>
                r.dst.track_type === 6 &&
                r.dst.index === strip.id.index &&
                r.dst_slot === slotIdx,
            );
            const assigned = route !== undefined;
            const norm = assigned && !mi.bypass ? dbToNorm(mi.gain_db) : 0;
            const barLeft = col === 0 ? 7 : 53;
            const barTop = 19 + row * 8;
            const bypLeft = col === 0 ? 9 : 55;
            const bypTop = 24 + row * 8;
            return (
              <React.Fragment key={`mtx-mini-${slotIdx}`}>
                <div
                  className="lv1-abs lv1-mtx-mini-bar"
                  style={{
                    left: pct(barLeft, W),
                    top: pct(barTop, IH),
                    width: pct(34, W),
                    height: pct(5, IH),
                  }}
                >
                  {useSprites ? (
                    <>
                      <img
                        className="lv1-sprite-full"
                        src={lv1SpriteUrl('OVVInputMatrix', 500)}
                        alt=""
                        draggable={false}
                      />
                      {norm > 0.005 && (
                        <img
                          className="lv1-sprite-full lv1-mtx-mini-fill"
                          src={lv1SpriteUrl('OVVInputMatrix', mtxTapMiniSprite(route?.tap_point))}
                          alt=""
                          draggable={false}
                          style={{ clipPath: `inset(0 ${((1 - norm) * 100).toFixed(1)}% 0 0)` }}
                        />
                      )}
                    </>
                  ) : (
                    <div
                      className="lv1-mtx-mini-fallback"
                      style={{ width: `${(norm * 100).toFixed(1)}%` }}
                    />
                  )}
                </div>
                <div
                  className="lv1-abs lv1-mtx-mini-byp"
                  style={{
                    left: pct(bypLeft, W),
                    top: pct(bypTop, IH),
                    width: pct(30, W),
                    height: pct(1.5, IH),
                  }}
                >
                  {useSprites && (
                    <img
                      className="lv1-sprite-full"
                      src={lv1SpriteUrl('OVVInputMatrix', mi.bypass ? 110 : 111)}
                      alt=""
                      draggable={false}
                    />
                  )}
                </div>
              </React.Fragment>
            );
          })}

          {/* 6 Active Interactive Matrix Input Rows (1-6 or 7-12) */}
          {Array.from({ length: 6 }, (_, rowIdx) => {
            const slot = mtxTab * 6 + rowIdx;
            const mi: MatrixInputState = strip.matrix_inputs?.find((m) => m.slot === slot) ?? {
              slot,
              bypass: false,
              gain_db: -144.0,
            };
            const route = routes.find(
              (r) =>
                r.dst.track_type === 6 &&
                r.dst.index === strip.id.index &&
                r.dst_slot === slot,
            );
            const srcStrip = route ? stripsMap.get(trackKey(route.src)) : undefined;
            const sourceName = srcStrip
              ? srcStrip.name
              : route
                ? stripShortNumber(route.src)
                : '';
            const editKey: EditField = `mtx_${slot}`;
            return (
              <MatrixInputRow
                key={slot}
                rowIndex={rowIdx}
                slot={slot}
                state={mi}
                sourceName={sourceName}
                assigned={route !== undefined}
                tapPoint={route?.tap_point}
                useSprites={useSprites}
                rotated90={rotated90}
                editing={editingField === editKey}
                onStartEdit={() => setEditingField(editKey)}
                onCommitEdit={(raw) => commitInlineEdit(editKey, raw)}
                onCancelEdit={() => setEditingField(null)}
                onToggleBypass={() =>
                  onOp({
                    op: 'set_matrix_input_bypass',
                    track: strip.id,
                    slot,
                    bypass: !mi.bypass,
                  })
                }
                onGainChange={(db) =>
                  onOp({
                    op: 'set_matrix_input_gain',
                    track: strip.id,
                    slot,
                    db,
                  })
                }
              />
            );
          })}
        </div>
      );
    }

    return (
      <div
        className="lv1-input-canvas"
        style={{
          height: heightPct,
          backgroundImage: inputBgUrl ? `url("${inputBgUrl}")` : undefined,
        }}
      >
        {/* Input Flip A / B (l=3, t=10, w=88, h=22) */}
        {input?.bank !== undefined && (
          <div
            className="lv1-abs lv1-ab-box"
            style={{
              left: pct(3, W),
              top: pct(10, IH),
              width: pct(88, W),
              height: pct(22, IH),
            }}
          >
            {useSprites ? (
              <>
                <img
                  className="lv1-sprite-full"
                  src={lv1SpriteUrl('OVVInput', 900)}
                  alt=""
                  draggable={false}
                />
                <img
                  className="lv1-sprite-full"
                  src={lv1SpriteUrl('OVVInput', 901)}
                  alt=""
                  draggable={false}
                  style={{
                    clipPath: input.bank === 0 ? 'inset(0 50% 0 0)' : 'inset(0 0 0 50%)',
                  }}
                />
              </>
            ) : (
              <div className="lv1-ab-fallback">
                <span className={input.bank === 0 ? 'on' : ''}>A</span>
                <span className={input.bank === 1 ? 'on' : ''}>B</span>
              </div>
            )}
            <button
              type="button"
              className="lv1-ab-hit left"
              aria-label="Input A"
              onClick={(e) => {
                e.stopPropagation();
                onOp({ op: 'set_input_bank', track: strip.id, bank: 0 });
              }}
            />
            <button
              type="button"
              className="lv1-ab-hit right"
              aria-label="Input B"
              onClick={(e) => {
                e.stopPropagation();
                onOp({ op: 'set_input_bank', track: strip.id, bank: 1 });
              }}
            />
          </div>
        )}

        {/* Preamp Gain + 48V (Mono) */}
        {hasPreamp && input && !useStereoPreampLayout && (
          <>
            <div
              className="lv1-abs"
              style={{
                left: pct(3, W),
                top: pct(71, IH),
                width: pct(88, W),
                height: pct(69, IH),
              }}
            >
              <RotaryKnob
                variant="mono-gain"
                useSprites={useSprites}
                rotated90={rotated90}
                value={preampDbToNorm(input.preamp_gain_l ?? 0)}
                resetValue={preampDbToNorm(0)}
                onChange={(n) =>
                  onOp({
                    op: 'set_preamp_gain',
                    track: strip.id,
                    leg: 0,
                    db: normToPreampDb(n),
                  })
                }
                onDoubleClick={() => setEditingField('gain_l')}
              />
            </div>
            <span
              className="lv1-abs lv1-in-txt-label"
              style={{
                left: pct(3, W),
                top: pct(73, IH),
                width: pct(44, W),
                height: pct(20, IH),
                pointerEvents: 'none',
              }}
            >
              Gain
            </span>
            <div
              className="lv1-abs lv1-in-txt-cyan editable"
              style={{
                left: pct(43, W),
                top: pct(73, IH),
                width: pct(48, W),
                height: pct(20, IH),
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                setEditingField('gain_l');
              }}
            >
              {editingField === 'gain_l' ? (
                <InlineValueInput
                  initialValue={formatTrimGainDb(input.preamp_gain_l ?? 0)}
                  className="input-edit"
                  onCommit={(raw) => commitInlineEdit('gain_l', raw)}
                  onCancel={() => setEditingField(null)}
                />
              ) : (
                formatTrimGainDb(input.preamp_gain_l ?? 0)
              )}
            </div>
            {input.phantom_l !== undefined && (
              <button
                type="button"
                className={`lv1-abs lv1-sprite-btn ${input.phantom_l ? 'active-red' : ''}`}
                style={{
                  left: pct(3, W),
                  top: pct(146, IH),
                  width: pct(88, W),
                  height: pct(22, IH),
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onOp({
                    op: 'set_phantom',
                    track: strip.id,
                    leg: 0,
                    enabled: !input.phantom_l,
                  });
                }}
              >
                {useSprites ? (
                  <img
                    className="lv1-sprite-full"
                    src={lv1SpriteUrl('OVVInput', input.phantom_l ? 509 : 505)}
                    alt="48V"
                    draggable={false}
                  />
                ) : (
                  <span className={`lv1-btn-txt ${input.phantom_l ? 'dark' : ''}`}>48V</span>
                )}
              </button>
            )}
          </>
        )}

        {/* Preamp Gain + 48V (Stereo) */}
        {hasPreamp && input && useStereoPreampLayout && (
          <>
            {hasPreampL && (
              <>
                <div
                  className="lv1-abs lv1-in-txt-cyan center editable"
                  style={{
                    left: pct(2, W),
                    top: pct(50, IH),
                    width: pct(46, W),
                    height: pct(20, IH),
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    setEditingField('gain_l');
                  }}
                >
                  {editingField === 'gain_l' ? (
                    <InlineValueInput
                      initialValue={formatTrimGainDb(input.preamp_gain_l ?? 0)}
                      className="input-edit"
                      onCommit={(raw) => commitInlineEdit('gain_l', raw)}
                      onCancel={() => setEditingField(null)}
                    />
                  ) : (
                    formatTrimGainDb(input.preamp_gain_l ?? 0)
                  )}
                </div>
                <div
                  className="lv1-abs"
                  style={{
                    left: pct(3, W),
                    top: pct(71, IH),
                    width: pct(43, W),
                    height: pct(43, IH),
                  }}
                >
                  <RotaryKnob
                    variant="input"
                    useSprites={useSprites}
                    rotated90={rotated90}
                    value={preampDbToNorm(input.preamp_gain_l ?? 0)}
                    resetValue={preampDbToNorm(0)}
                    onChange={(n) =>
                      onOp({
                        op: 'set_preamp_gain',
                        track: strip.id,
                        leg: 0,
                        db: normToPreampDb(n),
                      })
                    }
                    onDoubleClick={() => setEditingField('gain_l')}
                  />
                </div>
                {input.phantom_l !== undefined && (
                  <button
                    type="button"
                    className={`lv1-abs lv1-sprite-btn ${input.phantom_l ? 'active-red' : ''}`}
                    style={{
                      left: pct(3, W),
                      top: pct(146, IH),
                      width: pct(43, W),
                      height: pct(22, IH),
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOp({
                        op: 'set_phantom',
                        track: strip.id,
                        leg: 0,
                        enabled: !input.phantom_l,
                      });
                    }}
                  >
                    {useSprites ? (
                      <img
                        className="lv1-sprite-full"
                        src={lv1SpriteUrl('OVVInput', input.phantom_l ? 514 : 513)}
                        alt="48V"
                        draggable={false}
                      />
                    ) : (
                      <span className={`lv1-btn-txt ${input.phantom_l ? 'dark' : ''}`}>48V</span>
                    )}
                  </button>
                )}
              </>
            )}
            {hasPreampR && (
              <>
                <div
                  className="lv1-abs lv1-in-txt-cyan center editable"
                  style={{
                    left: pct(46, W),
                    top: pct(50, IH),
                    width: pct(46, W),
                    height: pct(20, IH),
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    setEditingField('gain_r');
                  }}
                >
                  {editingField === 'gain_r' ? (
                    <InlineValueInput
                      initialValue={formatTrimGainDb(input.preamp_gain_r ?? 0)}
                      className="input-edit"
                      onCommit={(raw) => commitInlineEdit('gain_r', raw)}
                      onCancel={() => setEditingField(null)}
                    />
                  ) : (
                    formatTrimGainDb(input.preamp_gain_r ?? 0)
                  )}
                </div>
                <div
                  className="lv1-abs"
                  style={{
                    left: pct(48, W),
                    top: pct(71, IH),
                    width: pct(43, W),
                    height: pct(43, IH),
                  }}
                >
                  <RotaryKnob
                    variant="input"
                    useSprites={useSprites}
                    rotated90={rotated90}
                    value={preampDbToNorm(input.preamp_gain_r ?? 0)}
                    resetValue={preampDbToNorm(0)}
                    onChange={(n) =>
                      onOp({
                        op: 'set_preamp_gain',
                        track: strip.id,
                        leg: 1,
                        db: normToPreampDb(n),
                      })
                    }
                    onDoubleClick={() => setEditingField('gain_r')}
                  />
                </div>
                {input.phantom_r !== undefined && (
                  <button
                    type="button"
                    className={`lv1-abs lv1-sprite-btn ${input.phantom_r ? 'active-red' : ''}`}
                    style={{
                      left: pct(48, W),
                      top: pct(146, IH),
                      width: pct(43, W),
                      height: pct(22, IH),
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOp({
                        op: 'set_phantom',
                        track: strip.id,
                        leg: 1,
                        enabled: !input.phantom_r,
                      });
                    }}
                  >
                    {useSprites ? (
                      <img
                        className="lv1-sprite-full"
                        src={lv1SpriteUrl('OVVInput', input.phantom_r ? 514 : 513)}
                        alt="48V"
                        draggable={false}
                      />
                    ) : (
                      <span className={`lv1-btn-txt ${input.phantom_r ? 'dark' : ''}`}>48V</span>
                    )}
                  </button>
                )}
              </>
            )}
          </>
        )}

        {/* Polarity Ø & Digital Trim — Stereo */}
        {input && hasStereoTrim && (
          <>
            <div
              className="lv1-abs lv1-in-txt-cyan center editable"
              style={{
                left: pct(2, W),
                top: pct(177, IH),
                width: pct(46, W),
                height: pct(20, IH),
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                setEditingField('trim_l');
              }}
            >
              {editingField === 'trim_l' ? (
                <InlineValueInput
                  initialValue={formatTrimGainDb(input.trim_l ?? 0)}
                  className="input-edit"
                  onCommit={(raw) => commitInlineEdit('trim_l', raw)}
                  onCancel={() => setEditingField(null)}
                />
              ) : (
                formatTrimGainDb(input.trim_l ?? 0)
              )}
            </div>
            {input.polarity_r !== undefined && (
              <button
                type="button"
                className={`lv1-abs lv1-sprite-btn ${input.polarity_r ? 'active-cyan' : ''}`}
                style={{
                  left: pct(48, W),
                  top: pct(176, IH),
                  width: pct(43, W),
                  height: pct(22, IH),
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onOp({
                    op: 'set_polarity',
                    track: strip.id,
                    leg: 1,
                    inverted: !input.polarity_r,
                  });
                }}
              >
                {useSprites ? (
                  <img
                    className="lv1-sprite-full"
                    src={lv1SpriteUrl('OVVInput', input.polarity_r ? 519 : 518)}
                    alt="Ø"
                    draggable={false}
                  />
                ) : (
                  <span className={`lv1-btn-txt ${input.polarity_r ? 'dark' : ''}`}>Ø</span>
                )}
              </button>
            )}

            <div
              className="lv1-abs"
              style={{
                left: pct(3, W),
                top: pct(199, IH),
                width: pct(43, W),
                height: pct(43, IH),
              }}
            >
              <RotaryKnob
                variant="input"
                useSprites={useSprites}
                rotated90={rotated90}
                value={dbToNorm(input.trim_l ?? 0)}
                resetValue={dbToNorm(0)}
                onChange={(n) =>
                  onOp({ op: 'set_trim', track: strip.id, leg: 0, db: normToDb(n) })
                }
                onDoubleClick={() => setEditingField('trim_l')}
              />
            </div>
            {input.polarity_l !== undefined && (
              <button
                type="button"
                className={`lv1-abs lv1-sprite-btn ${input.polarity_l ? 'active-cyan' : ''}`}
                style={{
                  left: pct(3, W),
                  top: pct(250, IH),
                  width: pct(43, W),
                  height: pct(22, IH),
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onOp({
                    op: 'set_polarity',
                    track: strip.id,
                    leg: 0,
                    inverted: !input.polarity_l,
                  });
                }}
              >
                {useSprites ? (
                  <img
                    className="lv1-sprite-full"
                    src={lv1SpriteUrl('OVVInput', input.polarity_l ? 519 : 518)}
                    alt="Ø"
                    draggable={false}
                  />
                ) : (
                  <span className={`lv1-btn-txt ${input.polarity_l ? 'dark' : ''}`}>Ø</span>
                )}
              </button>
            )}

            <div
              className="lv1-abs lv1-in-txt-cyan center editable"
              style={{
                left: pct(46, W),
                top: pct(208, IH),
                width: pct(46, W),
                height: pct(20, IH),
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                setEditingField('trim_r');
              }}
            >
              {editingField === 'trim_r' ? (
                <InlineValueInput
                  initialValue={formatTrimGainDb(input.trim_r ?? 0)}
                  className="input-edit"
                  onCommit={(raw) => commitInlineEdit('trim_r', raw)}
                  onCancel={() => setEditingField(null)}
                />
              ) : (
                formatTrimGainDb(input.trim_r ?? 0)
              )}
            </div>
            <div
              className="lv1-abs"
              style={{
                left: pct(48, W),
                top: pct(229, IH),
                width: pct(43, W),
                height: pct(43, IH),
              }}
            >
              <RotaryKnob
                variant="input"
                useSprites={useSprites}
                rotated90={rotated90}
                value={dbToNorm(input.trim_r ?? 0)}
                resetValue={dbToNorm(0)}
                onChange={(n) =>
                  onOp({ op: 'set_trim', track: strip.id, leg: 1, db: normToDb(n) })
                }
                onDoubleClick={() => setEditingField('trim_r')}
              />
            </div>
          </>
        )}

        {/* Polarity Ø & Digital Trim — Mono */}
        {input && !hasStereoTrim && (
          <>
            {input.polarity_l !== undefined && (
              <button
                type="button"
                className={`lv1-abs lv1-sprite-btn ${input.polarity_l ? 'active-cyan' : ''}`}
                style={{
                  left: pct(3, W),
                  top: pct(176, IH),
                  width: pct(88, W),
                  height: pct(22, IH),
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onOp({
                    op: 'set_polarity',
                    track: strip.id,
                    leg: 0,
                    inverted: !input.polarity_l,
                  });
                }}
              >
                {useSprites ? (
                  <img
                    className="lv1-sprite-full"
                    src={lv1SpriteUrl('OVVInput', input.polarity_l ? 516 : 515)}
                    alt="Ø"
                    draggable={false}
                  />
                ) : (
                  <span className={`lv1-btn-txt ${input.polarity_l ? 'dark' : ''}`}>Ø</span>
                )}
              </button>
            )}
            {input.trim_l !== undefined && (
              <>
                <span
                  className="lv1-abs lv1-in-txt-label"
                  style={{
                    left: pct(3, W),
                    top: pct(205, IH),
                    width: pct(44, W),
                    height: pct(20, IH),
                  }}
                >
                  Trim
                </span>
                <div
                  className="lv1-abs lv1-in-txt-cyan editable"
                  style={{
                    left: pct(43, W),
                    top: pct(205, IH),
                    width: pct(48, W),
                    height: pct(20, IH),
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    setEditingField('trim_l');
                  }}
                >
                  {editingField === 'trim_l' ? (
                    <InlineValueInput
                      initialValue={formatTrimGainDb(input.trim_l)}
                      className="input-edit"
                      onCommit={(raw) => commitInlineEdit('trim_l', raw)}
                      onCancel={() => setEditingField(null)}
                    />
                  ) : (
                    formatTrimGainDb(input.trim_l)
                  )}
                </div>
                <div
                  className="lv1-abs"
                  style={{
                    left: pct(26, W),
                    top: pct(227, IH),
                    width: pct(43, W),
                    height: pct(43, IH),
                  }}
                >
                  <RotaryKnob
                    variant="input"
                    useSprites={useSprites}
                    rotated90={rotated90}
                    value={dbToNorm(input.trim_l)}
                    resetValue={dbToNorm(0)}
                    onChange={(n) =>
                      onOp({ op: 'set_trim', track: strip.id, leg: 0, db: normToDb(n) })
                    }
                    onDoubleClick={() => setEditingField('trim_l')}
                  />
                </div>
              </>
            )}
          </>
        )}
      </div>
    );
  };

  const renderBaySlot = (
    bayMode: TopBayMode | OverviewBayMode,
    baySlot: BaySlotName,
    heightPct: string,
  ) => {
    if (bayMode === 'off') {
      return (
        <div className="ovv-bay-slot-wrap" style={{ height: heightPct }}>
          <div
            className="ovv-bay-empty-fill"
            style={{
              backgroundImage: useSprites ? `url("${lv1SpriteUrl('OVVEmpty', 101)}")` : undefined,
            }}
          />
        </div>
      );
    }

    if (bayMode === 'input') {
      return renderInputBay(heightPct);
    }

    if (bayMode === 'rack') {
      return (
        <div className="ovv-bay-slot-wrap" style={{ height: heightPct }}>
          <RackBay
            strip={strip}
            skin={skin}
            wmsdStore={wmsdStore}
            selected={selected}
            onOpenPlugin={onOpenPlugin}
            onSelect={onSelect}
          />
        </div>
      );
    }

    if (bayMode === 'dyn-eq') {
      return (
        <div className="ovv-bay-slot-wrap" style={{ height: heightPct }}>
          <DynEqBay
            strip={strip}
            skin={skin}
            wmsdStore={wmsdStore}
            selected={selected}
            onOpenChannel={onOpenChannel}
            onSelect={onSelect}
          />
        </div>
      );
    }

    if (bayMode === 'small-fader') {
      const slotReg =
        baySlot === 'top'
          ? registerTopMeter
          : baySlot === 'mid'
            ? registerMidMeter
            : registerLowMeter;
      return (
        <div className="ovv-bay-slot-wrap" style={{ height: heightPct }}>
          <SmallFaderBay
            strip={strip}
            skin={skin}
            selected={selected}
            isMasterPinned={isMasterPinned}
            flippedAux={flippedAux}
            mixBussActive={mixBussActive}
            rotated90={rotated90}
            stale={stale}
            onSelect={onSelect}
            onOp={onOp}
            registerMeter={slotReg}
          />
        </div>
      );
    }

    if (bayMode === 'dugan' || bayMode === 'iem') {
      return (
        <div className="ovv-bay-slot-wrap" style={{ height: heightPct }}>
          <DuganIemBay
            mode={bayMode}
            strip={strip}
            skin={skin}
            wmsdStore={wmsdStore}
            auxBuses={allAuxBuses ?? auxBayBuses}
            flippedAux={flippedAux}
            selected={selected}
            rotated90={rotated90}
            onOpenPlugin={onOpenPlugin}
            onSelect={onSelect}
          />
        </div>
      );
    }

    if (bayMode === 'ch-focus') {
      return (
        <div className="ovv-bay-slot-wrap" style={{ height: heightPct }}>
          <div
            className="ovv-bay-focus-placeholder"
            onClick={(e) => {
              e.stopPropagation();
              onSelect(key);
              onOpenChannel?.(strip.id);
            }}
          >
            Focus
          </div>
        </div>
      );
    }

    if (bayMode === 'fx' || bayMode === 'mon1' || bayMode === 'mon2' || bayMode === 'mon3') {
      const buses = resolveAuxBusesForMode(bayMode, baySlot);
      const isMonitor = bayMode !== 'fx';
      const numOffset = bayMode === 'mon2' ? 8 : bayMode === 'mon3' ? 16 : 0;
      return (
        <div
          className="lv1-input-canvas lv1-aux-canvas"
          style={{
            height: heightPct,
            backgroundImage: auxBgUrl ? `url("${auxBgUrl}")` : undefined,
          }}
        >
          {Array.from({ length: 8 }, (_, i) => {
            const bus = buses[i];
            if (!bus || !stripCanSendTo(strip, bus)) {
              return (
                <div
                  key={`${baySlot}-aux-empty-${i}`}
                  className="lv1-abs lv1-aux-cell empty"
                  style={{
                    left: pct(2, W),
                    top: pct(3 + i * 34, IH),
                    width: pct(90, W),
                    height: pct(32, IH),
                  }}
                />
              );
            }
            const send: SendState = strip.sends?.find((s) => s.aux_index === bus.aux_index) ?? {
              aux_index: bus.aux_index,
              on: false,
              level_db: -144.0,
              pan: 0.0,
            };
            const editKey: EditField = `${baySlot}_send_${i}`;
            return (
              <AuxSendRow
                key={`${baySlot}-${bus.aux_index}`}
                slotIndex={i}
                displayNumber={numOffset + i + 1}
                bus={bus}
                send={send}
                isMonitor={isMonitor}
                isFlippedTarget={flippedAux?.aux_index === bus.aux_index}
                useSprites={useSprites}
                rotated90={rotated90}
                editing={editingField === editKey}
                onStartEdit={() => setEditingField(editKey)}
                onCommitEdit={(raw) => commitInlineEdit(editKey, raw)}
                onCancelEdit={() => setEditingField(null)}
                onToggleOn={() =>
                  onOp({
                    op: 'set_send_on',
                    track: strip.id,
                    aux_index: bus.aux_index,
                    on: !send.on,
                  })
                }
                onLevelChange={(db) =>
                  onOp({
                    op: 'set_send_level',
                    track: strip.id,
                    aux_index: bus.aux_index,
                    db,
                  })
                }
              />
            );
          })}
        </div>
      );
    }

    if (bayMode === 'main-route') {
      return (
        <div
          className="lv1-input-canvas ovv-route-main-canvas"
          style={{
            height: heightPct,
            backgroundImage: routeMainBgUrl ? `url("${routeMainBgUrl}")` : undefined,
          }}
        >
          <div className="ovv-route-sec-hdr">Main</div>
          <div className="ovv-route-main-btns">
            {canRouteMain &&
              routeTargets.mains.map((m) => {
                const assigned = routeSet.has(routeKey(strip.id, m.id));
                const isLr = m.id.track_type === 3;
                const lbl = isLr ? 'LR' : m.id.track_type === 4 ? 'C' : 'M';
                const spriteRes = assigned ? (isLr ? 114 : 111) : 110;
                return (
                  <button
                    key={trackKey(m.id)}
                    type="button"
                    className={`lv1-route-tile wide ${assigned ? 'on' : ''} ${
                      useSprites ? 'has-sprite' : ''
                    }`}
                    style={{
                      backgroundImage: useSprites
                        ? `url("${lv1SpriteUrl('OVVRouteMain', spriteRes)}")`
                        : undefined,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOp({
                        op: 'set_internal_route',
                        src: strip.id,
                        dst: m.id,
                        assigned: !assigned,
                      });
                    }}
                  >
                    {lbl}
                  </button>
                );
              })}
          </div>

          <div className="ovv-route-sec-hdr">Matrix 1-8</div>
          <div className="ovv-route-mtx-grid">
            {canRouteMatrices &&
              routeTargets.matrices.slice(0, 8).map((mx) => {
                const assigned = routeSet.has(routeKey(strip.id, mx.id));
                return (
                  <button
                    key={trackKey(mx.id)}
                    type="button"
                    className={`lv1-route-tile mtx ${assigned ? 'on' : ''} ${
                      useSprites ? 'has-sprite' : ''
                    }`}
                    style={{
                      backgroundImage: useSprites
                        ? `url("${lv1SpriteUrl('OVVRouteMain', assigned ? 201 : 200)}")`
                        : undefined,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOp({
                        op: 'set_internal_route',
                        src: strip.id,
                        dst: mx.id,
                        assigned: !assigned,
                      });
                    }}
                  >
                    M{mx.id.index + 1}
                  </button>
                );
              })}
          </div>
        </div>
      );
    }

    if (bayMode === 'group-route') {
      return (
        <div
          className="lv1-input-canvas ovv-route-grp-canvas"
          style={{
            height: heightPct,
            backgroundImage: routeBgUrl ? `url("${routeBgUrl}")` : undefined,
          }}
        >
          {/* Groups 1..16 */}
          <div className="lv1-route-sec">
            {canRouteGroups &&
              routeTargets.groups.slice(0, 16).map((g) => {
                const assigned = routeSet.has(routeKey(strip.id, g.id));
                return (
                  <button
                    key={trackKey(g.id)}
                    type="button"
                    className={`lv1-route-tile ${assigned ? 'on' : ''} ${
                      useSprites ? 'has-sprite' : ''
                    }`}
                    style={{
                      backgroundImage: useSprites
                        ? `url("${lv1SpriteUrl('OVVRouteGroup', assigned ? 201 : 200)}")`
                        : undefined,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOp({
                        op: 'set_internal_route',
                        src: strip.id,
                        dst: g.id,
                        assigned: !assigned,
                      });
                    }}
                  >
                    G{g.id.index + 1}
                  </button>
                );
              })}
          </div>

          {/* Link / DCA 1..16 */}
          <div className="lv1-route-sec">
            {canRouteDca &&
              routeTargets.dcas.slice(0, 16).map((d) => {
                const assigned = routeSet.has(routeKey(strip.id, d.id));
                return (
                  <button
                    key={trackKey(d.id)}
                    type="button"
                    className={`lv1-route-tile ${assigned ? 'on' : ''} ${
                      useSprites ? 'has-sprite' : ''
                    }`}
                    style={{
                      backgroundImage: useSprites
                        ? `url("${lv1SpriteUrl('OVVRouteGroup', assigned ? 201 : 200)}")`
                        : undefined,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOp({
                        op: 'set_internal_route',
                        src: strip.id,
                        dst: d.id,
                        assigned: !assigned,
                      });
                    }}
                  >
                    L{d.id.index + 1}
                  </button>
                );
              })}
          </div>

          {/* Mute Groups 1..8 */}
          <div className="lv1-route-sec">
            {canRouteMg &&
              [0, 1, 2, 3, 4, 5, 6, 7].map((mgIdx) => {
                const dst = { track_type: 13, index: mgIdx };
                const assigned = routeSet.has(routeKey(strip.id, dst));
                return (
                  <button
                    key={mgIdx}
                    type="button"
                    className={`lv1-route-tile mg ${assigned ? 'on' : ''} ${
                      useSprites ? 'has-sprite' : ''
                    }`}
                    style={{
                      backgroundImage: useSprites
                        ? `url("${lv1SpriteUrl('OVVRouteGroup', assigned ? 201 : 200)}")`
                        : undefined,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOp({
                        op: 'set_internal_route',
                        src: strip.id,
                        dst,
                        assigned: !assigned,
                      });
                    }}
                  >
                    M{mgIdx + 1}
                  </button>
                );
              })}
          </div>
        </div>
      );
    }

    // Legacy combined 'route' mode (Main + Groups + Link/DCA + Matrix + Mute Groups)
    return (
      <div
        className="lv1-input-canvas lv1-route-canvas"
        style={{
          height: heightPct,
          backgroundImage: routeBgUrl ? `url("${routeBgUrl}")` : undefined,
        }}
      >
        {/* Main LR / C / M */}
        <div className="lv1-route-sec main">
          {canRouteMain &&
            routeTargets.mains.map((m) => {
              const assigned = routeSet.has(routeKey(strip.id, m.id));
              const lbl = m.id.track_type === 3 ? 'LR' : m.id.track_type === 4 ? 'C' : 'M';
              return (
                <button
                  key={trackKey(m.id)}
                  type="button"
                  className={`lv1-route-tile wide ${assigned ? 'on' : ''} ${
                    useSprites ? 'has-sprite' : ''
                  }`}
                  style={{
                    backgroundImage: useSprites
                      ? `url("${lv1SpriteUrl('OVVRouteGroup', assigned ? 201 : 200)}")`
                      : undefined,
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOp({
                      op: 'set_internal_route',
                      src: strip.id,
                      dst: m.id,
                      assigned: !assigned,
                    });
                  }}
                >
                  {lbl}
                </button>
              );
            })}
        </div>

        {/* Groups (1..8) */}
        <div className="lv1-route-sec groups">
          {canRouteGroups &&
            routeTargets.groups.slice(0, 8).map((g) => {
              const assigned = routeSet.has(routeKey(strip.id, g.id));
              return (
                <button
                  key={trackKey(g.id)}
                  type="button"
                  className={`lv1-route-tile ${assigned ? 'on' : ''} ${
                    useSprites ? 'has-sprite' : ''
                  }`}
                  style={{
                    backgroundImage: useSprites
                      ? `url("${lv1SpriteUrl('OVVRouteGroup', assigned ? 201 : 200)}")`
                      : undefined,
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOp({
                      op: 'set_internal_route',
                      src: strip.id,
                      dst: g.id,
                      assigned: !assigned,
                    });
                  }}
                >
                  {g.id.index + 1}
                </button>
              );
            })}
        </div>

        {/* Link DCAs (1..16) */}
        <div className="lv1-route-sec dcas">
          {canRouteDca &&
            routeTargets.dcas.slice(0, 16).map((d) => {
              const assigned = routeSet.has(routeKey(strip.id, d.id));
              return (
                <button
                  key={trackKey(d.id)}
                  type="button"
                  className={`lv1-route-tile ${assigned ? 'on' : ''} ${
                    useSprites ? 'has-sprite' : ''
                  }`}
                  style={{
                    backgroundImage: useSprites
                      ? `url("${lv1SpriteUrl('OVVRouteGroup', assigned ? 201 : 200)}")`
                      : undefined,
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOp({
                      op: 'set_internal_route',
                      src: strip.id,
                      dst: d.id,
                      assigned: !assigned,
                    });
                  }}
                >
                  {d.id.index + 1}
                </button>
              );
            })}
        </div>

        {/* Matrix Destinations (1..8, tt=6) */}
        {routeTargets.matrices.length > 0 && (
          <div className="lv1-route-sec matrices">
            {canRouteMatrices &&
              routeTargets.matrices.slice(0, 8).map((mx) => {
                const assigned = routeSet.has(routeKey(strip.id, mx.id));
                return (
                  <button
                    key={trackKey(mx.id)}
                    type="button"
                    className={`lv1-route-tile mtx ${assigned ? 'on' : ''} ${
                      useSprites ? 'has-sprite' : ''
                    }`}
                    style={{
                      backgroundImage: useSprites
                        ? `url("${lv1SpriteUrl('OVVRouteGroup', assigned ? 201 : 200)}")`
                        : undefined,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOp({
                        op: 'set_internal_route',
                        src: strip.id,
                        dst: mx.id,
                        assigned: !assigned,
                      });
                    }}
                  >
                    X{mx.id.index + 1}
                  </button>
                );
              })}
          </div>
        )}

        {/* Mute Groups (1..8, tt=13) */}
        <div className="lv1-route-sec mgs">
          {canRouteMg &&
            [0, 1, 2, 3, 4, 5, 6, 7].map((mgIdx) => {
              const dst = { track_type: 13, index: mgIdx };
              const assigned = routeSet.has(routeKey(strip.id, dst));
              return (
                <button
                  key={mgIdx}
                  type="button"
                  className={`lv1-route-tile mg ${assigned ? 'on' : ''} ${
                    useSprites ? 'has-sprite' : ''
                  }`}
                  style={{
                    backgroundImage: useSprites
                      ? `url("${lv1SpriteUrl('OVVRouteGroup', assigned ? 201 : 200)}")`
                      : undefined,
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOp({
                      op: 'set_internal_route',
                      src: strip.id,
                      dst,
                      assigned: !assigned,
                    });
                  }}
                >
                  {mgIdx + 1}
                </button>
              );
            })}
        </div>
      </div>
    );
  };

  return (
    <div
      className={`lv1-strip ${selected ? 'selected' : ''} ${isMasterPinned ? 'master-pinned' : ''} ${
        isMasterPinned && flippedAux ? 'sof-master' : ''
      } ${sofActive && !sofAllowed ? 'sof-na' : ''} ${pending ? 'pending' : ''}`}
      onPointerDown={() => onSelect(key)}
    >
      {/* 1. Top Bay: OVVInputIO (94x44) + Active Top Bay Canvas (94x276) */}
      {showTopBay && (
        <>
          <div
            className="lv1-input-io-cap"
            style={{
              height: inputIoPct,
              backgroundColor: stripColor,
              color: stripTextColor,
            }}
          >
            <span className="lv1-io-cap-label">{topCapBadge}</span>
          </div>
          {renderBaySlot(topBayMode, 'top', inputPct)}
        </>
      )}

      {/* 2. OVVStripPanel (94x45): Name Bar (25) + Processing Group Sub-bar (20) */}
      <div
        className="lv1-strip-panel"
        style={{
          height: stripPanelPct,
          backgroundImage: stripPanelBgUrl ? `url("${stripPanelBgUrl}")` : undefined,
          backgroundSize: stripPanelBgUrl ? '100% 100%' : undefined,
        }}
      >
        <div
          className="lv1-strip-namebar editable"
          style={{ backgroundColor: stripColor, color: stripTextColor }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            setEditingField('name');
          }}
        >
          {editingField === 'name' ? (
            <InlineValueInput
              initialValue={strip.name}
              inputMode="text"
              className="name-edit"
              onCommit={(raw) => commitInlineEdit('name', raw)}
              onCancel={() => setEditingField(null)}
            />
          ) : (
            <span className="lv1-strip-name">{strip.name}</span>
          )}
        </div>
        <div
          className={`lv1-strip-subbar ${selected ? 'selected-bg' : ''}`}
          onClick={(e) => {
            if (!onOpenChannel) return;
            e.stopPropagation();
            onSelect(key);
            onOpenChannel(strip.id);
          }}
        >
          <span className="lv1-sub-badge">{activeBankLetter}</span>
        </div>
      </div>

      {/* 3. Lower Stage: Big Fader (606px) OR 3-Bay Mid (276) + Low (276) + Footer (54) = 606px */}
      {bigFader ? (
        <div
          className={`lv1-fader-canvas ${selected ? 'selected-bg' : ''}`}
          style={{
            height: faderLargePct,
            backgroundImage: faderBgUrl ? `url("${faderBgUrl}")` : undefined,
            backgroundSize: faderBgUrl ? `100% ${pct(L.footer.t, FH)}` : undefined,
          }}
        >
        {/* LV1 Sky-Blue PanArc (l=17, t=2, w=60, h=60) */}
        {showPanKnob && (
          <div
            className="lv1-pan-arc"
            style={{
              left: pct(17, W),
              top: pct(2, FH),
              width: pct(60, W),
              height: pct(60, FH),
            }}
          >
            <PanArcOverlay panNorm={livePanNorm} />
          </div>
        )}

        {/* Pan Knob (l=20, t=5, w=54, h=54) or Master / Mono Aux label */}
        <div
          className="lv1-abs lv1-pan-slot"
          style={{
            left: pct(L.pan.l, W),
            top: pct(L.pan.t, FH),
            width: pct(L.pan.w, W),
            height: pct(L.pan.h, FH),
          }}
        >
          {isMaster ? (
            <span className={`lv1-master-label ${selected ? 'dark' : ''}`}>Master</span>
          ) : showPanKnob ? (
            <RotaryKnob
              variant="pan"
              useSprites={useSprites}
              rotated90={rotated90}
              selected={selected || editingField === 'pan'}
              value={(livePanNorm + 1) / 2}
              secondaryValue={
                !sofActive && isStereo && strip.pan_width !== undefined
                  ? (liveWidth + 1.4) / 2.8
                  : undefined
              }
              tertiaryValue={
                !sofActive && isStereo && strip.pan_rotate !== undefined
                  ? (liveRotate + 45) / 90
                  : undefined
              }
              resetValue={0.5}
              secondaryResetValue={(1.0 + 1.4) / 2.8}
              tertiaryResetValue={0.5}
              onHoverChange={setPanHovering}
              onDragChange={setPanDragging}
              onDragModeChange={setPanDragMode}
              onChange={(n) => {
                const nextPan = Math.round((n * 2 - 1) * 1000) / 1000;
                setLivePanNorm(nextPan);
                if (sofSend && flippedAux) {
                  onOp({
                    op: 'set_send_pan',
                    track: strip.id,
                    aux_index: flippedAux.aux_index,
                    pan: nextPan,
                  });
                } else {
                  onOp({
                    op: 'set_pan',
                    track: strip.id,
                    pan: nextPan,
                  });
                }
              }}
              onSecondaryChange={
                !sofActive && isStereo && strip.pan_width !== undefined
                  ? (n) => {
                      const nextW = Math.round((n * 2.8 - 1.4) * 100) / 100;
                      setLiveWidth(nextW);
                      onOp({
                        op: 'set_pan_width',
                        track: strip.id,
                        width: nextW,
                      });
                    }
                  : undefined
              }
              onTertiaryChange={
                !sofActive && isStereo && strip.pan_rotate !== undefined
                  ? (n) => {
                      const nextRot = Math.round((n * 90 - 45) * 10) / 10;
                      setLiveRotate(nextRot);
                      onOp({
                        op: 'set_pan_rotate',
                        track: strip.id,
                        rotate: nextRot,
                      });
                    }
                  : undefined
              }
              onDoubleClick={() => setEditingField('pan')}
            />
          ) : (
            <span className={`lv1-master-label ${selected ? 'dark' : ''}`}>
              {sofAllowed ? 'Mono' : '—'}
            </span>
          )}
        </div>

        {/* MUTE Button stays exact LV1 channel MUTE even in Sends-on-Fader mode (810/811.webp) */}
        <button
          type="button"
          className={`lv1-abs lv1-sprite-btn lv1-mute-ctrl ${strip.mute ? 'on' : ''}`}
          style={{
            left: pct(L.mute.l, W),
            top: pct(L.mute.t, FH),
            width: pct(L.mute.w, W),
            height: pct(L.mute.h, FH),
          }}
          onClick={(e) => {
            e.stopPropagation();
            onOp({ op: 'set_mute', track: strip.id, muted: !strip.mute });
          }}
        >
          {useSprites && (
            <img
              className="lv1-sprite-full"
              src={lv1SpriteUrl('OVVFaderLarge', strip.mute ? 811 : 810)}
              alt=""
              draggable={false}
            />
          )}
          <span className={`lv1-btn-txt lv1-mute-txt ${strip.mute ? 'dark' : ''}`}>MUTE</span>
        </button>

        {/* Fader dB / Pan Live Readout & LV1 Inline Editor Box (l=12, t=92, w=70, h=20) */}
        <div
          className={`lv1-abs lv1-fader-db-box ${selected ? 'selected-bg' : ''} ${
            showPanReadout ? 'pan-readout' : ''
          }`}
          style={{
            left: pct(L.fader_db.l, W),
            top: pct(L.fader_db.t, FH),
            width: pct(L.fader_db.w, W),
            height: pct(L.fader_db.h, FH),
          }}
          onClick={(e) => {
            if (e.altKey) {
              e.stopPropagation();
              resetFaderUnity();
            }
          }}
          onDoubleClick={(e) => {
            if (sofActive && !sofAllowed) return;
            e.stopPropagation();
            setEditingField('fader');
          }}
        >
          {editingField === 'fader' ? (
            <InlineValueInput
              initialValue={formatLv1Db(localDb)}
              onCommit={(raw) => commitInlineEdit('fader', raw)}
              onCancel={() => setEditingField(null)}
            />
          ) : editingField === 'pan' ? (
            <InlineValueInput
              initialValue={formatPanDeg(livePanNorm)}
              onCommit={(raw) => commitInlineEdit('pan', raw)}
              onCancel={() => setEditingField(null)}
            />
          ) : showPanReadout ? (
            panDragMode === 'tertiary' ? (
              formatRotateDeg(liveRotate)
            ) : !sofActive && isStereo && strip.pan_width !== undefined ? (
              <span className="lv1-pan-readout-split">
                <span>{formatPanDeg(livePanNorm)}</span>
                <span>{formatWidthVal(liveWidth)}</span>
              </span>
            ) : (
              formatPanDeg(livePanNorm)
            )
          ) : sofActive && !sofAllowed ? (
            '—'
          ) : (
            formatLv1Db(localDb)
          )}
        </div>

        {/* Peak Hold Readout (l=12, t=116, w=70, h=20) using native 819.webp on clip */}
        <button
          ref={peakBoxRef}
          type="button"
          className={`lv1-abs lv1-peak-box ${selected ? 'selected-bg' : ''}`}
          style={{
            left: pct(L.peak_db.l, W),
            top: pct(L.peak_db.t, FH),
            width: pct(L.peak_db.w, W),
            height: pct(L.peak_db.h, FH),
          }}
          onClick={resetPeakHold}
        >
          {useSprites && (
            <img
              className="lv1-sprite-full lv1-peak-bg-clip"
              src={lv1SpriteUrl('OVVFaderLarge', 819)}
              alt=""
              draggable={false}
            />
          )}
          <span ref={peakTextRef} className="lv1-peak-txt">
            -Inf
          </span>
        </button>

        {/* Fallback dB ticks ONLY when local LV1 14207.webp is unavailable */}
        {!useSprites && (
          <div
            className="lv1-abs lv1-fallback-ticks"
            style={{
              left: pct(62, W),
              top: pct(L.meter_l.t, FH),
              width: pct(31, W),
              height: pct(L.meter_l.h, FH),
            }}
          >
            {LV1_FADER_TICKS.map((t) => (
              <div
                key={t.label}
                className="lv1-fallback-tick"
                style={{ bottom: `${(t.pos * 100).toFixed(2)}%` }}
              >
                - {t.label}
              </div>
            ))}
          </div>
        )}

        {/* Exact LV1 Meter L / R / M positioned directly over 14207.webp / 9000.webp */}
        {isStereo ? (
          <>
            <div
              className="lv1-abs lv1-meter-trough"
              style={{
                left: pct(L.meter_l.l, W),
                top: pct(L.meter_l.t, FH),
                width: pct(L.meter_l.w, W),
                height: pct(L.meter_l.h, FH),
              }}
            >
              <div
                ref={barLRef}
                className="lv1-meter-fill"
                style={{ clipPath: 'inset(100% 0 0 0)' }}
              />
            </div>
            <div
              className="lv1-abs lv1-meter-trough"
              style={{
                left: pct(L.meter_r.l, W),
                top: pct(L.meter_r.t, FH),
                width: pct(L.meter_r.w, W),
                height: pct(L.meter_r.h, FH),
              }}
            >
              <div
                ref={barRRef}
                className="lv1-meter-fill"
                style={{ clipPath: 'inset(100% 0 0 0)' }}
              />
            </div>
          </>
        ) : (
          <div
            className="lv1-abs lv1-meter-trough"
            style={{
              left: pct(L.meter_m.l, W),
              top: pct(L.meter_m.t, FH),
              width: pct(L.meter_m.w, W),
              height: pct(L.meter_m.h, FH),
            }}
          >
            <div
              ref={barLRef}
              className="lv1-meter-fill"
              style={{ clipPath: 'inset(100% 0 0 0)' }}
            />
          </div>
        )}

        {/* Subtle Center Fader Rail Slot behind cap */}
        <div
          className="lv1-abs lv1-fader-rail"
          style={{
            left: pct(45.5, W),
            top: pct(L.meter_l.t, FH),
            width: pct(3.0, W),
            height: pct(L.meter_l.h, FH),
          }}
        />

        {/* Interactive Fader Travel Zone (exact meter vertical range t=152..545) */}
        <div
          ref={trackRef}
          className="lv1-abs lv1-fader-interactive"
          style={{
            left: pct(L.fader_slider.l, W),
            top: pct(L.meter_l.t, FH),
            width: pct(L.fader_slider.w, W),
            height: pct(L.meter_l.h, FH),
          }}
          onPointerDown={onFaderPointerDown}
          onPointerMove={onFaderPointerMove}
          onPointerUp={onFaderPointerUp}
          onPointerCancel={onFaderPointerUp}
          onDoubleClick={(e) => {
            if (sofActive && !sofAllowed) return;
            e.stopPropagation();
            setEditingField('fader');
          }}
        >
          {/* Native LV1 62x76 Brushed-Silver Fader Cap (833.webp idle / 832.webp yellow active) */}
          {(!sofActive || sofAllowed) && (
            <div
              className="lv1-fader-cap"
              style={{
                bottom: `${(faderNorm * 100).toFixed(2)}%`,
                height: pct(76, L.meter_l.h),
              }}
            >
              {useSprites ? (
                <img
                  className="lv1-fader-cap-img"
                  src={lv1SpriteUrl('OVVFaderLarge', faderDragging ? 832 : 833)}
                  alt=""
                  draggable={false}
                />
              ) : (
                <FallbackFaderCapSvg />
              )}
            </div>
          )}
        </div>

        {/* Colored Footer Block (l=0, t=552, w=94, h=54) + Channel Number + Native Cue Button */}
        <div
          className="lv1-abs lv1-strip-footer"
          style={{
            left: pct(L.footer.l, W),
            top: pct(L.footer.t, FH),
            width: pct(L.footer.w, W),
            height: pct(L.footer.h, FH),
            backgroundColor: stripColor,
            color: stripTextColor,
          }}
        >
          <span className="lv1-footer-num">{stripShortNumber(strip.id)}</span>
          <button
            type="button"
            className={`lv1-abs lv1-sprite-btn lv1-cue-ctrl ${strip.solo ? 'on' : ''}`}
            style={{
              left: pct(L.cue.l, W),
              top: pct(L.cue.t - L.footer.t, L.footer.h),
              width: pct(L.cue.w, W),
              height: pct(L.cue.h, L.footer.h),
            }}
            onClick={(e) => {
              e.stopPropagation();
              onOp({ op: 'set_solo', track: strip.id, solo: !strip.solo });
            }}
          >
            {useSprites ? (
              <img
                className="lv1-sprite-full"
                src={lv1SpriteUrl('OVVFaderLarge', strip.solo ? 129 : 128)}
                alt="Cue"
                draggable={false}
              />
            ) : (
              <HeadphonesFallbackSvg />
            )}
          </button>
        </div>
      </div>
      ) : (
        <>
          {renderBaySlot(midBayMode, 'mid', inputPct)}
          {renderBaySlot(lowBayMode, 'low', inputPct)}
          <div
            className="ovv-3bay-footer"
            style={{
              height: compactFooterPct,
              backgroundColor: stripColor,
              color: stripTextColor,
            }}
          >
            <span className="lv1-footer-num">{stripShortNumber(strip.id)}</span>
            <button
              type="button"
              className={`lv1-abs lv1-sprite-btn lv1-cue-ctrl ${strip.solo ? 'on' : ''}`}
              style={{
                left: pct(L.cue.l, W),
                top: pct(L.cue.t - L.footer.t, L.footer.h),
                width: pct(L.cue.w, W),
                height: pct(L.cue.h, L.footer.h),
              }}
              onClick={(e) => {
                e.stopPropagation();
                onOp({ op: 'set_solo', track: strip.id, solo: !strip.solo });
              }}
            >
              {useSprites ? (
                <img
                  className="lv1-sprite-full"
                  src={lv1SpriteUrl('OVVFaderLarge', strip.solo ? 129 : 128)}
                  alt="Cue"
                  draggable={false}
                />
              ) : (
                <HeadphonesFallbackSvg />
              )}
            </button>
          </div>
        </>
      )}
    </div>
  );
});

export interface EmptyChannelSlotProps {
  skin: Lv1SkinManifest;
  showTopBay: boolean;
  bigFader?: boolean;
}

/**
 * Empty LV1 bank slot rendered with native OVVEmpty sprites (100/101/102/103.webp)
 * so 8-channel layers (Grp/Fx, Masters) keep exact 16-column proportions instead of stretching.
 */
export const EmptyChannelSlot = React.memo(function EmptyChannelSlot({
  skin,
  showTopBay,
  bigFader = true,
}: EmptyChannelSlotProps) {
  useZipAssetsVersion();
  const L = skin.layout;
  const lowerH = bigFader ? L.fader_large_h : L.input_h + L.input_h + L.footer.h;
  const totalH = (showTopBay ? L.input_io_h + L.input_h : 0) + L.strip_panel_h + lowerH;
  const inputIoPct = pct(L.input_io_h, totalH);
  const inputPct = pct(L.input_h, totalH);
  const stripPanelPct = pct(L.strip_panel_h, totalH);
  const faderLargePct = pct(L.fader_large_h, totalH);
  const footerPct = pct(L.footer.h, totalH);
  const useSprites = skin.available;

  return (
    <div className="lv1-strip lv1-empty-slot" aria-hidden="true">
      {showTopBay && (
        <>
          <div
            className="lv1-empty-seg"
            style={{
              height: inputIoPct,
              backgroundImage: useSprites ? `url("${lv1SpriteUrl('OVVEmpty', 100)}")` : undefined,
            }}
          />
          <div
            className="lv1-empty-seg"
            style={{
              height: inputPct,
              backgroundImage: useSprites ? `url("${lv1SpriteUrl('OVVEmpty', 101)}")` : undefined,
            }}
          />
        </>
      )}
      <div
        className="lv1-empty-seg"
        style={{
          height: stripPanelPct,
          backgroundImage: useSprites ? `url("${lv1SpriteUrl('OVVEmpty', 102)}")` : undefined,
        }}
      />
      {bigFader ? (
        <div
          className="lv1-empty-seg lv1-empty-fader"
          style={{
            height: faderLargePct,
            backgroundImage: useSprites ? `url("${lv1SpriteUrl('OVVEmpty', 103)}")` : undefined,
          }}
        />
      ) : (
        <>
          <div
            className="lv1-empty-seg"
            style={{
              height: inputPct,
              backgroundImage: useSprites ? `url("${lv1SpriteUrl('OVVEmpty', 101)}")` : undefined,
            }}
          />
          <div
            className="lv1-empty-seg"
            style={{
              height: inputPct,
              backgroundImage: useSprites ? `url("${lv1SpriteUrl('OVVEmpty', 101)}")` : undefined,
            }}
          />
          <div
            className="lv1-empty-seg"
            style={{
              height: footerPct,
              backgroundImage: useSprites ? `url("${lv1SpriteUrl('OVVEmpty', 100)}")` : undefined,
            }}
          />
        </>
      )}
    </div>
  );
});
