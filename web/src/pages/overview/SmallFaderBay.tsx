import React, { useEffect, useRef, useState } from 'react';
import { RotaryKnob } from '../../components/RotaryKnob';
import {
  dbToNorm,
  formatLv1Db,
  formatPeakDb,
  meterDbToRatio,
  normToDb,
} from '../../faderCurve';
import { lv1SpriteUrl, useZipAssetsVersion, type Lv1SkinManifest } from '../../lv1Skin';
import {
  trackKey,
  type AuxBusInfo,
  type MeterReading,
  type MixerOp,
  type SendState,
  type StripState,
} from '../../types';
import './overview.css';

export interface SmallFaderBayProps {
  strip: StripState;
  skin: Lv1SkinManifest;
  selected: boolean;
  isMasterPinned?: boolean;
  flippedAux: AuxBusInfo | null;
  mixBussActive?: boolean;
  rotated90?: boolean;
  stale: boolean;
  onSelect: (key: string) => void;
  onOp: (op: MixerOp) => void;
  registerMeter: (key: string, fn: ((m: MeterReading) => void) | null) => void;
}

const W = 94;
const H = 276;

function pct(px: number, total: number): string {
  return `${((px / total) * 100).toFixed(4)}%`;
}

function stripCanSendTo(strip: StripState, bus: AuxBusInfo): boolean {
  if (strip.id.track_type !== 0 && strip.id.track_type !== 1 && strip.id.track_type !== 2) {
    return false;
  }
  return !(strip.id.track_type === bus.track.track_type && strip.id.index === bus.track.index);
}

function parseNumericDb(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === '-inf' || s === 'inf' || s === '-oo') return -144.0;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? Math.max(-144, Math.min(10, Math.round(n * 10) / 10)) : null;
}

function SmallPanArc({ panNorm }: { panNorm: number }) {
  const deg = Math.max(-135, Math.min(135, panNorm * 135));
  if (Math.abs(deg) < 0.8) return null;
  const cx = 28;
  const cy = 28;
  const r = 25.5;
  const toRad = (a: number) => ((a - 90) * Math.PI) / 180;
  const x1 = cx + r * Math.cos(toRad(0));
  const y1 = cy + r * Math.sin(toRad(0));
  const x2 = cx + r * Math.cos(toRad(deg));
  const y2 = cy + r * Math.sin(toRad(deg));
  const sweep = deg > 0 ? 1 : 0;
  const d = `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 0 ${sweep} ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  return (
    <svg viewBox="0 0 56 56" width="100%" height="100%" aria-hidden="true">
      <path d={d} fill="none" stroke="#38c9ff" strokeWidth="3.8" strokeLinecap="butt" />
    </svg>
  );
}

/**
 * Native LV1 OVVFaderDim compact 94x276 fader bay.
 * Uses exact LV1 sprites: BG 14210/9020 (normal), 14212/9021 (SOF), 14214/9024 (Mix Buss),
 * Mute 810/811, Clip 819, Fader Cap 415/416, with crisp CSS fallback.
 */
export const SmallFaderBay = React.memo(function SmallFaderBay({
  strip,
  skin,
  selected,
  isMasterPinned = false,
  flippedAux,
  mixBussActive = false,
  rotated90 = false,
  stale,
  onSelect,
  onOp,
  registerMeter,
}: SmallFaderBayProps) {
  useZipAssetsVersion();
  const key = trackKey(strip.id);
  const isStereo = strip.channels >= 2;
  const isMaster = strip.id.track_type === 3 || isMasterPinned;
  const useSprites = skin.available;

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

  const targetDb = sofSend
    ? sofSend.level_db
    : mixBussActive
      ? (strip.input_fader_db ?? strip.fader_db)
      : strip.fader_db;
  const targetPan = sofSend ? sofSend.pan ?? 0.0 : strip.pan;

  const trackRef = useRef<HTMLDivElement | null>(null);
  const barLRef = useRef<HTMLDivElement | null>(null);
  const barRRef = useRef<HTMLDivElement | null>(null);
  const peakTextRef = useRef<HTMLSpanElement | null>(null);
  const peakBoxRef = useRef<HTMLButtonElement | null>(null);
  const peakValRef = useRef<number>(-144.0);
  const clippedRef = useRef<boolean>(false);

  const draggingRef = useRef<boolean>(false);
  const grabOffsetRef = useRef<number>(0);
  const lockUntilRef = useRef<number>(0);
  const lastEmitRef = useRef<number>(0);

  const [localDb, setLocalDb] = useState<number>(targetDb);
  const [faderDragging, setFaderDragging] = useState<boolean>(false);
  const [livePan, setLivePan] = useState<number>(targetPan);
  const [panDragging, setPanDragging] = useState<boolean>(false);
  const [editingDb, setEditingDb] = useState<boolean>(false);
  const [editText, setEditText] = useState<string>('');
  const editInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!draggingRef.current && performance.now() > lockUntilRef.current) {
      setLocalDb(targetDb);
    }
  }, [targetDb, flippedAux?.aux_index, mixBussActive]);

  useEffect(() => {
    if (!panDragging) {
      setLivePan(targetPan);
    }
  }, [targetPan, panDragging, flippedAux?.aux_index]);

  useEffect(() => {
    if (editingDb && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingDb]);

  const applyPeak = () => {
    if (peakTextRef.current) peakTextRef.current.textContent = formatPeakDb(peakValRef.current);
    if (peakBoxRef.current) peakBoxRef.current.classList.toggle('clipped', clippedRef.current);
  };

  useEffect(() => {
    registerMeter(key, (m) => {
      const rL = meterDbToRatio(m.dbL);
      const rR = meterDbToRatio(isStereo ? m.dbR : m.dbL);
      if (barLRef.current) {
        barLRef.current.style.clipPath = `inset(${((1 - rL) * 100).toFixed(2)}% 0 0 0)`;
      }
      if (barRRef.current) {
        barRRef.current.style.clipPath = `inset(${((1 - rR) * 100).toFixed(2)}% 0 0 0)`;
      }
      const peak = isStereo ? Math.max(m.dbL, m.dbR) : m.dbL;
      let changed = false;
      if (peak > peakValRef.current) {
        peakValRef.current = peak;
        changed = true;
      }
      if (m.clipL || (isStereo && m.clipR) || peak >= 0.0) {
        if (!clippedRef.current) {
          clippedRef.current = true;
          changed = true;
        }
      }
      if (changed) applyPeak();
    });
    return () => registerMeter(key, null);
  }, [key, isStereo, registerMeter]);

  useEffect(() => {
    if (stale) {
      if (barLRef.current) barLRef.current.style.clipPath = 'inset(100% 0 0 0)';
      if (barRRef.current) barRRef.current.style.clipPath = 'inset(100% 0 0 0)';
    }
  }, [stale]);

  const computeNorm = (clientX: number, clientY: number, offset = 0): number => {
    const el = trackRef.current;
    if (!el) return dbToNorm(localDb);
    const rect = el.getBoundingClientRect();
    const raw = rotated90
      ? (clientX - rect.left) / Math.max(1, rect.width)
      : 1 - (clientY - rect.top) / Math.max(1, rect.height);
    return Math.max(0, Math.min(1, raw + offset));
  };

  const emitDb = (db: number, force: boolean) => {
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

  const onFaderDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (sofActive && !sofAllowed) return;
    e.preventDefault();
    e.stopPropagation();
    onSelect(key);
    if (e.altKey) {
      setLocalDb(0.0);
      lockUntilRef.current = performance.now() + 260;
      emitDb(0.0, true);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    setFaderDragging(true);
    const clickedCap = (e.target as HTMLElement | null)?.closest('.ovv-sf-cap') !== null;
    if (clickedCap) {
      grabOffsetRef.current = dbToNorm(localDb) - computeNorm(e.clientX, e.clientY, 0);
    } else {
      grabOffsetRef.current = 0;
      const nextDb = normToDb(computeNorm(e.clientX, e.clientY, 0));
      setLocalDb(nextDb);
      emitDb(nextDb, true);
    }
  };

  const onFaderMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const nextDb = normToDb(computeNorm(e.clientX, e.clientY, grabOffsetRef.current));
    setLocalDb(nextDb);
    emitDb(nextDb, false);
  };

  const onFaderUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setFaderDragging(false);
    lockUntilRef.current = performance.now() + 260;
    const nextDb = normToDb(computeNorm(e.clientX, e.clientY, grabOffsetRef.current));
    setLocalDb(nextDb);
    emitDb(nextDb, true);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore release failure
    }
  };

  const openDbEditor = (e: React.MouseEvent) => {
    if (sofActive && !sofAllowed) return;
    e.stopPropagation();
    setEditText(formatLv1Db(localDb));
    setEditingDb(true);
  };

  const commitDbEditor = () => {
    setEditingDb(false);
    const parsed = parseNumericDb(editText);
    if (parsed !== null) {
      setLocalDb(parsed);
      lockUntilRef.current = performance.now() + 260;
      emitDb(parsed, true);
    }
  };

  const bgRes = sofAllowed
    ? selected
      ? 9021
      : 14212
    : mixBussActive
      ? selected
        ? 9024
        : 14214
      : selected
        ? 9020
        : 14210;
  const bgUrl = useSprites ? lv1SpriteUrl('OVVFaderDim', bgRes) : '';
  const faderNorm = dbToNorm(localDb);
  const showPanKnob = !isMaster && (!sofActive || (sofAllowed && (flippedAux?.channels ?? 2) >= 2));

  return (
    <div
      className={`ovv-bay-canvas ovv-sf-canvas ${selected ? 'selected-bg' : ''} ${
        sofAllowed ? 'sof-bg' : mixBussActive ? 'mixbuss-bg' : ''
      }`}
      style={{
        backgroundImage: bgUrl ? `url("${bgUrl}")` : undefined,
      }}
    >
      {/* PanArc (l=19, t=3, w=56, h=56) */}
      {showPanKnob && (
        <div
          className="lv1-abs ovv-sf-pan-arc"
          style={{ left: pct(19, W), top: pct(3, H), width: pct(56, W), height: pct(56, H) }}
        >
          <SmallPanArc panNorm={livePan} />
        </div>
      )}

      {/* Pan Knob (l=22, t=6, w=50, h=50) */}
      <div
        className="lv1-abs lv1-pan-slot"
        style={{ left: pct(22, W), top: pct(6, H), width: pct(50, W), height: pct(50, H) }}
      >
        {isMaster ? (
          <span className={`lv1-master-label ${selected ? 'dark' : ''}`}>Master</span>
        ) : showPanKnob ? (
          <RotaryKnob
            variant="pan"
            useSprites={useSprites}
            rotated90={rotated90}
            selected={selected}
            value={(livePan + 1) / 2}
            resetValue={0.5}
            onDragChange={setPanDragging}
            onChange={(n) => {
              const nextPan = Math.round((n * 2 - 1) * 1000) / 1000;
              setLivePan(nextPan);
              if (sofSend && flippedAux) {
                onOp({
                  op: 'set_send_pan',
                  track: strip.id,
                  aux_index: flippedAux.aux_index,
                  pan: nextPan,
                });
              } else {
                onOp({ op: 'set_pan', track: strip.id, pan: nextPan });
              }
            }}
          />
        ) : (
          <span className={`lv1-master-label ${selected ? 'dark' : ''}`}>
            {sofAllowed ? 'Mono' : '--'}
          </span>
        )}
      </div>

      {/* MUTE Button (l=12, t=65, w=70, h=22) */}
      <button
        type="button"
        className={`lv1-abs lv1-sprite-btn lv1-mute-ctrl ${strip.mute ? 'on' : ''}`}
        style={{ left: pct(12, W), top: pct(65, H), width: pct(70, W), height: pct(22, H) }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onOp({ op: 'set_mute', track: strip.id, muted: !strip.mute });
        }}
      >
        {useSprites && (
          <img
            className="lv1-sprite-full"
            src={lv1SpriteUrl('OVVFaderDim', strip.mute ? 811 : 810)}
            alt=""
            draggable={false}
          />
        )}
        <span className={`lv1-btn-txt lv1-mute-txt ${strip.mute ? 'dark' : ''}`}>MUTE</span>
      </button>

      {/* Fader dB Readout + Double-Click Inline Input (l=12, t=90, w=70, h=20) */}
      <div
        className={`lv1-abs lv1-fader-db-box ovv-sf-db ${selected ? 'selected-bg' : ''}`}
        style={{ left: pct(12, W), top: pct(90, H), width: pct(70, W), height: pct(20, H) }}
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={openDbEditor}
      >
        {editingDb ? (
          <input
            ref={editInputRef}
            type="text"
            inputMode="decimal"
            className="lv1-inline-edit"
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
            onBlur={commitDbEditor}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') {
                e.preventDefault();
                commitDbEditor();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setEditingDb(false);
              }
            }}
          />
        ) : sofActive && !sofAllowed ? (
          '--'
        ) : (
          formatLv1Db(localDb)
        )}
      </div>

      {/* Peak Hold Box (l=12, t=110, w=70, h=16) */}
      <button
        ref={peakBoxRef}
        type="button"
        className={`lv1-abs lv1-peak-box ovv-sf-peak ${selected ? 'selected-bg' : ''}`}
        style={{ left: pct(12, W), top: pct(110, H), width: pct(70, W), height: pct(16, H) }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          peakValRef.current = -144.0;
          clippedRef.current = false;
          applyPeak();
        }}
      >
        {useSprites && (
          <img
            className="lv1-sprite-full lv1-peak-bg-clip"
            src={lv1SpriteUrl('OVVFaderDim', 819)}
            alt=""
            draggable={false}
          />
        )}
        <span ref={peakTextRef} className="lv1-peak-txt">
          -Inf
        </span>
      </button>

      {/* Meter Troughs (exact OVVFaderDim coords: L 37..45, R 49..57, M 43..51, t=127, h=130) */}
      {isStereo ? (
        <>
          <div
            className="lv1-abs lv1-meter-trough"
            style={{ left: pct(37, W), top: pct(127, H), width: pct(8, W), height: pct(130, H) }}
          >
            <div ref={barLRef} className="lv1-meter-fill" style={{ clipPath: 'inset(100% 0 0 0)' }} />
          </div>
          <div
            className="lv1-abs lv1-meter-trough"
            style={{ left: pct(49, W), top: pct(127, H), width: pct(8, W), height: pct(130, H) }}
          >
            <div ref={barRRef} className="lv1-meter-fill" style={{ clipPath: 'inset(100% 0 0 0)' }} />
          </div>
        </>
      ) : (
        <div
          className="lv1-abs lv1-meter-trough"
          style={{ left: pct(43, W), top: pct(127, H), width: pct(8, W), height: pct(130, H) }}
        >
          <div ref={barLRef} className="lv1-meter-fill" style={{ clipPath: 'inset(100% 0 0 0)' }} />
        </div>
      )}

      {/* Center Rail */}
      <div
        className="lv1-abs lv1-fader-rail"
        style={{ left: pct(45.5, W), top: pct(127, H), width: pct(3, W), height: pct(130, H) }}
      />

      {/* Interactive Compact Fader Travel Zone */}
      <div
        ref={trackRef}
        className="lv1-abs lv1-fader-interactive"
        style={{ left: pct(25, W), top: pct(127, H), width: pct(44, W), height: pct(130, H) }}
        onPointerDown={onFaderDown}
        onPointerMove={onFaderMove}
        onPointerUp={onFaderUp}
        onPointerCancel={onFaderUp}
        onDoubleClick={openDbEditor}
      >
        {(!sofActive || sofAllowed) && (
          <div
            className="ovv-sf-cap"
            style={{
              bottom: `${(faderNorm * 100).toFixed(2)}%`,
              height: pct(38, 130),
            }}
          >
            {useSprites ? (
              <img
                className="lv1-fader-cap-img"
                src={lv1SpriteUrl('OVVFaderDim', faderDragging ? 416 : 415)}
                alt=""
                draggable={false}
              />
            ) : (
              <div className={`ovv-sf-cap-fallback ${faderDragging ? 'active' : ''}`} />
            )}
          </div>
        )}
      </div>
    </div>
  );
});
