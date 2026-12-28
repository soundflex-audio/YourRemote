import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  dbToNorm,
  getContrastText,
  getLv1PaletteColor,
  meterDbToRatio,
  normToDb,
} from '../../faderCurve';
import {
  ensureOverviewBundle,
  lv1SpriteUrl,
  useZipAssetsVersion,
  type Lv1SkinManifest,
} from '../../lv1Skin';
import { isAltResetActive } from '../../stores/uiStore';
import {
  trackKey,
  type AuxBusInfo,
  type MeterReading,
  type MixerOp,
  type SendState,
  type StripState,
  type TrackId,
} from '../../types';
import {
  OVFS_FADER_RECT,
  OVLA_HEADERS,
  OVLA_STAGE_H,
  OVLA_STAGE_W,
  computeAllStageFit,
  formatAllStripName,
  formatAllStripNumber,
  resolveOvlaSlots,
  stripCanSendToAux,
  type AllStageFit,
} from './allModel';
import './all.css';

export interface AllPageProps {
  strips: StripState[];
  auxBuses: AuxBusInfo[];
  skin: Lv1SkinManifest;
  selectedKey?: string;
  stale?: boolean;
  onSelect?: (key: string) => void;
  onOp: (op: MixerOp) => void;
  onOpenChannel?: (track: TrackId) => void;
  registerMeter: (key: string, fn: ((m: MeterReading) => void) | null) => void;
}

function clampDb(db: number): number {
  if (!Number.isFinite(db) || db <= -144) return -144.0;
  if (db >= 10) return 10.0;
  return Math.round(db * 10) / 10;
}

const FADER_TRAVEL_PX = OVFS_FADER_RECT.h - OVFS_FADER_RECT.thumbH;

interface AllFaderSmallStripProps {
  strip: StripState;
  left: number;
  top: number;
  useSprites: boolean;
  selected: boolean;
  linked: boolean;
  tempLinkSelectMode: boolean;
  flippedAux: AuxBusInfo | null;
  stale: boolean;
  onTapStrip: (strip: StripState) => void;
  onFaderStart: (strip: StripState) => void;
  onFaderChange: (strip: StripState, nextDb: number, force: boolean) => void;
  onToggleMute: (strip: StripState) => void;
  onToggleSolo: (strip: StripState) => void;
  onToggleSendOn: (strip: StripState, auxIndex: number, nextOn: boolean) => void;
  onOpenChannel?: (track: TrackId) => void;
  registerMeter: (key: string, fn: ((m: MeterReading) => void) | null) => void;
}

const AllFaderSmallStrip = React.memo(function AllFaderSmallStrip({
  strip,
  left,
  top,
  useSprites,
  selected,
  linked,
  tempLinkSelectMode,
  flippedAux,
  stale,
  onTapStrip,
  onFaderStart,
  onFaderChange,
  onToggleMute,
  onToggleSolo,
  onToggleSendOn,
  onOpenChannel,
  registerMeter,
}: AllFaderSmallStripProps) {
  useZipAssetsVersion();
  const key = trackKey(strip.id);
  const isStereo = strip.channels >= 2;
  const stripColor = getLv1PaletteColor(strip.color_index);
  const stripTextColor = getContrastText(stripColor);

  const sofActive = flippedAux !== null;
  const sofAllowed = sofActive && stripCanSendToAux(strip, flippedAux);
  const sofSend: SendState | null = sofAllowed
    ? strip.sends?.find((s) => s.aux_index === flippedAux.aux_index) ?? {
        aux_index: flippedAux.aux_index,
        on: false,
        level_db: -144.0,
        pan: 0.0,
      }
    : null;

  const targetDb = sofSend ? sofSend.level_db : strip.fader_db;

  const trackRef = useRef<HTMLDivElement | null>(null);
  const barLRef = useRef<HTMLDivElement | null>(null);
  const barRRef = useRef<HTMLDivElement | null>(null);
  const clipRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<boolean>(false);
  const grabOffsetRef = useRef<number>(0);
  const lockUntilRef = useRef<number>(0);
  const lastEmitRef = useRef<number>(0);

  const [localDb, setLocalDb] = useState<number>(targetDb);
  const [dragging, setDragging] = useState<boolean>(false);

  useEffect(() => {
    if (!draggingRef.current && performance.now() > lockUntilRef.current) {
      setLocalDb(targetDb);
    }
  }, [targetDb, flippedAux?.aux_index]);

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
      if (clipRef.current) {
        const clipped = Boolean(m.clipL || (isStereo && m.clipR));
        clipRef.current.style.opacity = clipped ? '1' : '0';
      }
    });
    return () => registerMeter(key, null);
  }, [key, isStereo, registerMeter]);

  useEffect(() => {
    if (stale) {
      if (barLRef.current) barLRef.current.style.clipPath = 'inset(100% 0 0 0)';
      if (barRRef.current) barRRef.current.style.clipPath = 'inset(100% 0 0 0)';
      if (clipRef.current) clipRef.current.style.opacity = '0';
    }
  }, [stale]);

  const computeNorm = (clientY: number, offset = 0): number => {
    const el = trackRef.current;
    if (!el) return dbToNorm(localDb);
    const rect = el.getBoundingClientRect();
    const scaledThumbH = rect.height * (OVFS_FADER_RECT.thumbH / OVFS_FADER_RECT.h);
    const travel = Math.max(1, rect.height - scaledThumbH);
    const raw = 1 - (clientY - (rect.top + scaledThumbH / 2)) / travel;
    return Math.max(0, Math.min(1, raw + offset));
  };

  const emit = (db: number, force: boolean) => {
    const now = performance.now();
    if (!force && now - lastEmitRef.current < 28) return;
    lastEmitRef.current = now;
    onFaderChange(strip, db, force);
  };

  const onFaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (tempLinkSelectMode) {
      e.stopPropagation();
      onTapStrip(strip);
      return;
    }
    if (sofActive && !sofAllowed) return;
    e.preventDefault();
    e.stopPropagation();
    onTapStrip(strip);
    onFaderStart(strip);
    if (isAltResetActive(e)) {
      setLocalDb(0.0);
      lockUntilRef.current = performance.now() + 260;
      emit(0.0, true);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    setDragging(true);
    const currentNorm = dbToNorm(localDb);
    const pointerNorm = computeNorm(e.clientY, 0);
    // Preserve grab offset when touching directly on the fader cap; jump when tapping track
    const thumbHalfNorm = (OVFS_FADER_RECT.thumbH / 2) / FADER_TRAVEL_PX;
    if (Math.abs(pointerNorm - currentNorm) <= thumbHalfNorm * 1.15) {
      grabOffsetRef.current = currentNorm - pointerNorm;
    } else {
      grabOffsetRef.current = 0;
      const nextDb = normToDb(pointerNorm);
      setLocalDb(nextDb);
      emit(nextDb, true);
    }
  };

  const onFaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const nextDb = normToDb(computeNorm(e.clientY, grabOffsetRef.current));
    setLocalDb(nextDb);
    emit(nextDb, false);
  };

  const onFaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    lockUntilRef.current = performance.now() + 260;
    const nextDb = normToDb(computeNorm(e.clientY, grabOffsetRef.current));
    setLocalDb(nextDb);
    emit(nextDb, true);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore release failure when pointer capture was already dropped
    }
  };

  const bgResId =
    sofActive && sofAllowed
      ? selected
        ? 5011
        : 14221
      : selected
        ? 5000
        : 14220;
  const bgUrl = useSprites ? lv1SpriteUrl('OVVFaderSmall', bgResId) : '';
  const faderNorm = dbToNorm(localDb);
  const capTopPx = (1 - faderNorm) * FADER_TRAVEL_PX;

  const displayName = formatAllStripName(strip);
  const slotNum = formatAllStripNumber(strip.id);

  return (
    <div
      className={`all-strip ${useSprites ? '' : 'no-sprite'} ${selected ? 'selected' : ''} ${
        linked ? 'temp-linked' : ''
      } ${sofAllowed ? 'sof-active' : sofActive ? 'sof-na' : ''} ${
        tempLinkSelectMode ? 'link-picking' : ''
      }`}
      style={{
        left: `${left}px`,
        top: `${top}px`,
        backgroundImage: bgUrl ? `url("${bgUrl}")` : undefined,
      }}
      data-strip-key={key}
      onClick={() => onTapStrip(strip)}
    >
      {/* Top 2-line colored header with native 14223 rounded border mask (double-click jumps to Channel page) */}
      <div
        className="all-strip-namebar"
        style={{ color: stripTextColor }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          onOpenChannel?.(strip.id);
        }}
      >
        <div className="all-strip-name-fill" style={{ backgroundColor: stripColor }} />
        {useSprites && (
          <img
            className="all-strip-name-mask"
            src={lv1SpriteUrl('OVVFaderSmall', 14223)}
            alt=""
            draggable={false}
          />
        )}
        <span className="all-strip-name">{displayName}</span>
      </div>

      {/* Temp-link indicator dot */}
      {linked && <span className="all-strip-link-dot" aria-hidden="true" />}

      {/* Mute (or Send ON/OFF during Aux Flip) */}
      {sofAllowed && sofSend && flippedAux ? (
        <button
          type="button"
          className={`all-strip-mute-btn send ${sofSend.on ? 'on' : ''}`}
          aria-label={`Send ${strip.name} to ${flippedAux.name}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onToggleSendOn(strip, flippedAux.aux_index, !sofSend.on);
          }}
        >
          <span className="all-strip-mute-fallback">ON</span>
        </button>
      ) : (
        <button
          type="button"
          className={`all-strip-mute-btn ${strip.mute ? 'on' : ''}`}
          aria-label={`Mute ${strip.name}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onToggleMute(strip);
          }}
        >
          {useSprites ? (
            <img
              className="all-strip-mute-img"
              src={lv1SpriteUrl('OVVFaderSmall', strip.mute ? 441 : 440)}
              alt=""
              draggable={false}
            />
          ) : (
            <span className="all-strip-mute-fallback">M</span>
          )}
        </button>
      )}

      {/* Meter clip LED (OVVFaderSmall l=11, t=52, w=16, h=5) */}
      <div ref={clipRef} className="all-meter-clip" style={{ opacity: 0 }} aria-hidden="true" />

      {/* Stereo or Mono VU meter bars */}
      {isStereo ? (
        <>
          <div className="all-meter-bar left" aria-hidden="true">
            <div ref={barLRef} className="all-meter-fill" style={{ clipPath: 'inset(100% 0 0 0)' }} />
          </div>
          <div className="all-meter-bar right" aria-hidden="true">
            <div ref={barRRef} className="all-meter-fill" style={{ clipPath: 'inset(100% 0 0 0)' }} />
          </div>
        </>
      ) : (
        <div className="all-meter-bar mono" aria-hidden="true">
          <div ref={barLRef} className="all-meter-fill" style={{ clipPath: 'inset(100% 0 0 0)' }} />
        </div>
      )}

      {/* Vertical Fader track & native OVVFaderSmall cap */}
      <div
        ref={trackRef}
        className={`all-fader-zone ${sofActive && !sofAllowed ? 'disabled' : ''}`}
        onPointerDown={onFaderPointerDown}
        onPointerMove={onFaderPointerMove}
        onPointerUp={onFaderPointerUp}
        onPointerCancel={onFaderPointerUp}
      >
        {!useSprites && <div className="all-fader-rail-fallback" aria-hidden="true" />}
        {(!sofActive || sofAllowed) &&
          (useSprites ? (
            <img
              className="all-fader-cap-img"
              src={lv1SpriteUrl('OVVFaderSmall', dragging ? 416 : 415)}
              alt=""
              draggable={false}
              style={{ top: `${capTopPx.toFixed(2)}px` }}
            />
          ) : (
            <div
              className="all-fader-cap-fallback"
              style={{ top: `${(capTopPx + 2.5).toFixed(2)}px` }}
            />
          ))}
      </div>

      {/* Bottom Cue headphones toggle */}
      <button
        type="button"
        className={`all-strip-cue-btn ${strip.solo ? 'on' : ''}`}
        aria-label={`Cue ${strip.name}`}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onToggleSolo(strip);
        }}
      >
        {useSprites ? (
          <img
            className="all-strip-cue-img"
            src={lv1SpriteUrl('OVVFaderSmall', strip.solo ? 405 : 404)}
            alt=""
            draggable={false}
          />
        ) : (
          <span className="all-strip-cue-fallback">C</span>
        )}
      </button>

      {/* Bottom channel number */}
      <span className="all-strip-num">{slotNum}</span>
    </div>
  );
});

/**
 * LV1 All (OVLA) Console Overview Page:
 * Renders the exact 1920x984 Overview.bundle OVLA 4-row console layout with native
 * OVVFaderSmall (39x231) strips, OVVEmpty (ovEF) placeholder slots, and OVVLinkExtCP
 * Temp Link / Aux Flip controls.
 */
export const AllPage: React.FC<AllPageProps> = ({
  strips,
  auxBuses,
  skin,
  selectedKey = '',
  stale = false,
  onSelect,
  onOp,
  onOpenChannel,
  registerMeter,
}) => {
  useZipAssetsVersion();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [fit, setFit] = useState<AllStageFit>(() =>
    typeof window !== 'undefined'
      ? computeAllStageFit(window.innerWidth, Math.max(300, window.innerHeight - 44))
      : computeAllStageFit(1600, 856),
  );

  const [tempLinkMode, setTempLinkMode] = useState<boolean>(false);
  const [linkedKeys, setLinkedKeys] = useState<Set<string>>(() => new Set());
  const [flippedAuxIndex, setFlippedAuxIndex] = useState<number | null>(null);

  const dragOriginRef = useRef<{
    leaderKey: string;
    leaderStartDb: number;
    memberStartDb: Map<string, number>;
  } | null>(null);

  // Unpack the lightweight OVLA sprite bundles on mount so native LV1 graphics appear immediately
  useEffect(() => {
    if (!skin.available) return;
    void Promise.all([
      ensureOverviewBundle('OVVFaderSmall'),
      ensureOverviewBundle('OVVEmpty'),
      ensureOverviewBundle('OVVLinkExtCP'),
    ]);
  }, [skin.available]);

  // Synchronously measure container before first paint to avoid resize flicker on tab entry
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const next = computeAllStageFit(rect.width, rect.height);
      setFit((prev) =>
        Math.abs(prev.scale - next.scale) < 0.0005 &&
        prev.scaledW === next.scaledW &&
        prev.scaledH === next.scaledH &&
        prev.scrollable === next.scrollable
          ? prev
          : next,
      );
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const resolvedSlots = useMemo(() => resolveOvlaSlots(strips), [strips]);
  const stripsByKey = useMemo(() => {
    const map = new Map<string, StripState>();
    for (const s of strips) map.set(trackKey(s.id), s);
    return map;
  }, [strips]);

  const sortedAuxBuses = useMemo(
    () =>
      [...auxBuses].sort((a, b) =>
        a.track.track_type !== b.track.track_type
          ? a.track.track_type - b.track.track_type
          : a.track.index - b.track.index,
      ),
    [auxBuses],
  );
  const fxBuses = useMemo(
    () => sortedAuxBuses.filter((b) => b.track.track_type === 2),
    [sortedAuxBuses],
  );
  const monBuses = useMemo(
    () => sortedAuxBuses.filter((b) => b.track.track_type !== 2),
    [sortedAuxBuses],
  );

  const flippedAux = useMemo<AuxBusInfo | null>(
    () =>
      flippedAuxIndex !== null
        ? sortedAuxBuses.find((b) => b.aux_index === flippedAuxIndex) ?? null
        : null,
    [sortedAuxBuses, flippedAuxIndex],
  );

  useEffect(() => {
    setLinkedKeys((prev) => {
      let changed = false;
      for (const k of prev) {
        if (!stripsByKey.has(k)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set<string>();
      for (const k of prev) {
        if (stripsByKey.has(k)) next.add(k);
      }
      return next;
    });
  }, [stripsByKey]);

  const getCurrentLevelDb = useCallback(
    (s: StripState): number => {
      if (flippedAux && stripCanSendToAux(s, flippedAux)) {
        return s.sends?.find((sn) => sn.aux_index === flippedAux.aux_index)?.level_db ?? -144.0;
      }
      return s.fader_db;
    },
    [flippedAux],
  );

  const handleTapStrip = useCallback(
    (strip: StripState) => {
      const k = trackKey(strip.id);
      if (tempLinkMode) {
        setLinkedKeys((prev) => {
          const next = new Set(prev);
          if (next.has(k)) next.delete(k);
          else next.add(k);
          return next;
        });
      }
      onSelect?.(k);
    },
    [tempLinkMode, onSelect],
  );

  const handleFaderStart = useCallback(
    (leader: StripState) => {
      const leaderKey = trackKey(leader.id);
      const leaderStartDb = getCurrentLevelDb(leader);
      const memberStartDb = new Map<string, number>();
      if (linkedKeys.has(leaderKey) && linkedKeys.size > 1) {
        for (const k of linkedKeys) {
          const member = stripsByKey.get(k);
          if (member) memberStartDb.set(k, getCurrentLevelDb(member));
        }
      } else {
        memberStartDb.set(leaderKey, leaderStartDb);
      }
      dragOriginRef.current = { leaderKey, leaderStartDb, memberStartDb };
    },
    [linkedKeys, stripsByKey, getCurrentLevelDb],
  );

  const handleFaderChange = useCallback(
    (leader: StripState, nextDb: number) => {
      const leaderKey = trackKey(leader.id);
      const applyLevel = (target: StripState, db: number) => {
        if (flippedAux) {
          if (!stripCanSendToAux(target, flippedAux)) return;
          onOp({
            op: 'set_send_level',
            track: target.id,
            aux_index: flippedAux.aux_index,
            db,
          });
        } else {
          onOp({ op: 'set_fader', track: target.id, db });
        }
      };

      if (linkedKeys.has(leaderKey) && linkedKeys.size > 1) {
        const origin = dragOriginRef.current;
        const leaderStartDb =
          origin && origin.leaderKey === leaderKey
            ? origin.leaderStartDb
            : getCurrentLevelDb(leader);
        const deltaNorm = dbToNorm(nextDb) - dbToNorm(leaderStartDb);

        for (const k of linkedKeys) {
          const member = stripsByKey.get(k);
          if (!member) continue;
          if (k === leaderKey) {
            applyLevel(member, clampDb(nextDb));
          } else {
            const base = origin?.memberStartDb.get(k) ?? getCurrentLevelDb(member);
            const nextNorm = Math.max(0, Math.min(1, dbToNorm(base) + deltaNorm));
            applyLevel(member, clampDb(normToDb(nextNorm)));
          }
        }
      } else {
        applyLevel(leader, clampDb(nextDb));
      }
    },
    [linkedKeys, stripsByKey, flippedAux, onOp, getCurrentLevelDb],
  );

  const handleToggleMute = useCallback(
    (leader: StripState) => {
      const leaderKey = trackKey(leader.id);
      const nextMuted = !leader.mute;
      if (linkedKeys.has(leaderKey) && linkedKeys.size > 1) {
        for (const k of linkedKeys) {
          const member = stripsByKey.get(k);
          if (member) onOp({ op: 'set_mute', track: member.id, muted: nextMuted });
        }
      } else {
        onOp({ op: 'set_mute', track: leader.id, muted: nextMuted });
      }
    },
    [linkedKeys, stripsByKey, onOp],
  );

  const handleToggleSolo = useCallback(
    (leader: StripState) => {
      const leaderKey = trackKey(leader.id);
      const nextSolo = !leader.solo;
      if (linkedKeys.has(leaderKey) && linkedKeys.size > 1) {
        for (const k of linkedKeys) {
          const member = stripsByKey.get(k);
          if (member) onOp({ op: 'set_solo', track: member.id, solo: nextSolo });
        }
      } else {
        onOp({ op: 'set_solo', track: leader.id, solo: nextSolo });
      }
    },
    [linkedKeys, stripsByKey, onOp],
  );

  const handleToggleSendOn = useCallback(
    (leader: StripState, auxIndex: number, nextOn: boolean) => {
      const leaderKey = trackKey(leader.id);
      if (linkedKeys.has(leaderKey) && linkedKeys.size > 1 && flippedAux) {
        for (const k of linkedKeys) {
          const member = stripsByKey.get(k);
          if (member && stripCanSendToAux(member, flippedAux)) {
            onOp({ op: 'set_send_on', track: member.id, aux_index: auxIndex, on: nextOn });
          }
        }
      } else {
        onOp({ op: 'set_send_on', track: leader.id, aux_index: auxIndex, on: nextOn });
      }
    },
    [linkedKeys, stripsByKey, flippedAux, onOp],
  );

  const useSprites = skin.available;
  const emptyBgUrl = useSprites ? lv1SpriteUrl('OVVEmpty', 105) : '';
  const tempLinkActive = tempLinkMode || linkedKeys.size > 0;
  const tempLinkBgUrl = useSprites
    ? lv1SpriteUrl('OVVLinkExtCP', tempLinkActive ? 438 : 437)
    : '';
  const auxFlipBgUrl = useSprites
    ? lv1SpriteUrl('OVVLinkExtCP', flippedAux ? 439 : 437)
    : '';
  const extArrowUrl = useSprites ? lv1SpriteUrl('OVVLinkExtCP', 287) : '';

  return (
    <div
      ref={rootRef}
      className={`all-page-root ${fit.scrollable ? 'scroll-both' : ''}`}
    >
      <div
        className="all-stage-sizer"
        style={{ width: `${fit.scaledW}px`, height: `${fit.scaledH}px` }}
      >
        <div
          className="all-stage"
          style={{
            width: `${OVLA_STAGE_W}px`,
            height: `${OVLA_STAGE_H}px`,
            transform: `scale(${fit.scale})`,
          }}
        >
          {/* Native OVVLinkExtCP top-left bar: Temp Link + Aux Flip */}
          <div className="all-link-ext-cp">
            <div
              className={`all-ext-pill all-ext-pill-templink ${useSprites ? '' : 'no-sprite'} ${
                tempLinkActive ? 'is-temp-active' : ''
              }`}
              style={{ backgroundImage: tempLinkBgUrl ? `url("${tempLinkBgUrl}")` : undefined }}
            >
              <button
                type="button"
                className="all-ext-main-btn"
                onClick={() => setTempLinkMode((v) => !v)}
              >
                <span className="all-ext-label">Temp Link</span>
                {(tempLinkMode || linkedKeys.size > 0) && (
                  <span className="all-ext-sub">
                    {tempLinkMode ? `Pick (${linkedKeys.size})` : `${linkedKeys.size} linked`}
                  </span>
                )}
              </button>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="all-ext-menu-btn"
                    aria-label="Temp Link options"
                  >
                    {useSprites ? (
                      <img className="all-ext-arrow-img" src={extArrowUrl} alt="" draggable={false} />
                    ) : (
                      <span className="all-ext-arrow-fallback">v</span>
                    )}
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="lv1-menu-content" sideOffset={4} align="start">
                    <DropdownMenu.Item
                      className="lv1-menu-item"
                      onSelect={() => setTempLinkMode((v) => !v)}
                    >
                      {tempLinkMode ? 'Done Picking Strips' : 'Pick Strips to Link'}
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="lv1-menu-item"
                      disabled={linkedKeys.size === 0 && !tempLinkMode}
                      onSelect={() => {
                        setLinkedKeys(new Set());
                        setTempLinkMode(false);
                      }}
                    >
                      Clear Temp Link
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>

            <span className="all-auxflip-heading">Aux Flip</span>

            <div
              className={`all-ext-pill all-ext-pill-auxflip ${useSprites ? '' : 'no-sprite'} ${
                flippedAux ? 'is-flip-active' : ''
              }`}
              style={{ backgroundImage: auxFlipBgUrl ? `url("${auxFlipBgUrl}")` : undefined }}
            >
              <DropdownMenu.Root>
                {flippedAux ? (
                  <button
                    type="button"
                    className="all-ext-main-btn"
                    onClick={() => setFlippedAuxIndex(null)}
                  >
                    <span className="all-ext-label">{flippedAux.name}</span>
                  </button>
                ) : (
                  <DropdownMenu.Trigger asChild>
                    <button type="button" className="all-ext-main-btn">
                      <span className="all-ext-label">None</span>
                    </button>
                  </DropdownMenu.Trigger>
                )}
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="all-ext-menu-btn"
                    aria-label="Select Aux Flip bus"
                  >
                    {useSprites ? (
                      <img className="all-ext-arrow-img" src={extArrowUrl} alt="" draggable={false} />
                    ) : (
                      <span className="all-ext-arrow-fallback">v</span>
                    )}
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="lv1-menu-content" sideOffset={4} align="start">
                    <DropdownMenu.Item
                      className="lv1-menu-item"
                      onSelect={() => setFlippedAuxIndex(null)}
                    >
                      <span className="all-menu-row">
                        <span className="all-menu-check">{flippedAuxIndex === null ? '✓' : ''}</span>
                        <span>None</span>
                      </span>
                    </DropdownMenu.Item>
                    {fxBuses.length > 0 && <DropdownMenu.Separator className="lv1-menu-sep" />}
                    {fxBuses.map((b) => (
                      <DropdownMenu.Item
                        key={b.aux_index}
                        className="lv1-menu-item"
                        onSelect={() => setFlippedAuxIndex(b.aux_index)}
                      >
                        <span className="all-menu-row">
                          <span className="all-menu-check">
                            {flippedAuxIndex === b.aux_index ? '✓' : ''}
                          </span>
                          <span>{b.name}</span>
                        </span>
                      </DropdownMenu.Item>
                    ))}
                    {monBuses.length > 0 && <DropdownMenu.Separator className="lv1-menu-sep" />}
                    {monBuses.map((b) => (
                      <DropdownMenu.Item
                        key={b.aux_index}
                        className="lv1-menu-item"
                        onSelect={() => setFlippedAuxIndex(b.aux_index)}
                      >
                        <span className="all-menu-row">
                          <span className="all-menu-check">
                            {flippedAuxIndex === b.aux_index ? '✓' : ''}
                          </span>
                          <span>{b.name}</span>
                        </span>
                      </DropdownMenu.Item>
                    ))}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>
          </div>

          {/* Native OVLA Section Headers */}
          {OVLA_HEADERS.map((hdr) => (
            <div
              key={hdr.id}
              className={`all-section-header ${hdr.align ? `align-${hdr.align}` : ''}`}
              style={{
                left: `${hdr.left}px`,
                top: `${hdr.top}px`,
                width: `${hdr.width}px`,
                height: `${hdr.height}px`,
              }}
            >
              {hdr.label}
            </div>
          ))}

          {/* Native 4-row 13-bank OVVFaderSmall + OVVEmpty slot grid */}
          {strips.length === 0 ? (
            <div className="all-empty-state">Waiting for console snapshot</div>
          ) : (
            resolvedSlots.map((slot) =>
              slot.strip ? (
                <AllFaderSmallStrip
                  key={slot.slotId}
                  strip={slot.strip}
                  left={slot.left}
                  top={slot.top}
                  useSprites={useSprites}
                  selected={trackKey(slot.strip.id) === selectedKey}
                  linked={linkedKeys.has(trackKey(slot.strip.id))}
                  tempLinkSelectMode={tempLinkMode}
                  flippedAux={flippedAux}
                  stale={stale}
                  onTapStrip={handleTapStrip}
                  onFaderStart={handleFaderStart}
                  onFaderChange={handleFaderChange}
                  onToggleMute={handleToggleMute}
                  onToggleSolo={handleToggleSolo}
                  onToggleSendOn={handleToggleSendOn}
                  onOpenChannel={onOpenChannel}
                  registerMeter={registerMeter}
                />
              ) : (
                <div
                  key={slot.slotId}
                  className={`all-slot-empty ${useSprites ? '' : 'no-sprite'}`}
                  style={{
                    left: `${slot.left}px`,
                    top: `${slot.top}px`,
                    backgroundImage: emptyBgUrl ? `url("${emptyBgUrl}")` : undefined,
                  }}
                />
              ),
            )
          )}
        </div>
      </div>
    </div>
  );
};
