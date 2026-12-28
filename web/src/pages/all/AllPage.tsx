import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  dbToNorm,
  formatLv1Db,
  getContrastText,
  getLv1PaletteColor,
  meterDbToRatio,
  normToDb,
} from '../../faderCurve';
import { lv1SpriteUrl, useZipAssetsVersion, type Lv1SkinManifest } from '../../lv1Skin';
import { isAltResetActive } from '../../stores/uiStore';
import {
  getAllPageGroups,
  stripShortNumber,
  trackKey,
  type AllPageGroup,
  type AuxBusInfo,
  type MeterReading,
  type MixerOp,
  type SendState,
  type StripState,
  type TrackId,
} from '../../types';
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

function stripCanSendTo(strip: StripState, bus: AuxBusInfo): boolean {
  if (strip.id.track_type !== 0 && strip.id.track_type !== 1 && strip.id.track_type !== 2) {
    return false;
  }
  return !(strip.id.track_type === bus.track.track_type && strip.id.index === bus.track.index);
}

function clampDb(db: number): number {
  if (!Number.isFinite(db) || db <= -144) return -144.0;
  if (db >= 10) return 10.0;
  return Math.round(db * 10) / 10;
}

function parseNumericDb(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === '-inf' || s === 'inf' || s === '-oo') return -144.0;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? clampDb(n) : null;
}

interface CompactAllStripProps {
  strip: StripState;
  skin: Lv1SkinManifest;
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

const CompactAllStrip = React.memo(function CompactAllStrip({
  strip,
  skin,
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
}: CompactAllStripProps) {
  useZipAssetsVersion();
  const key = trackKey(strip.id);
  const isStereo = strip.channels >= 2;
  const useSprites = skin.available;
  const stripColor = getLv1PaletteColor(strip.color_index);
  const stripTextColor = getContrastText(stripColor);

  const sofActive = flippedAux !== null;
  const sofAllowed = sofActive && stripCanSendTo(strip, flippedAux);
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
  const draggingRef = useRef<boolean>(false);
  const grabOffsetRef = useRef<number>(0);
  const lockUntilRef = useRef<number>(0);
  const lastEmitRef = useRef<number>(0);

  const [localDb, setLocalDb] = useState<number>(targetDb);
  const [dragging, setDragging] = useState<boolean>(false);
  const [editingDb, setEditingDb] = useState<boolean>(false);
  const [editVal, setEditVal] = useState<string>('');
  const editInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!draggingRef.current && performance.now() > lockUntilRef.current) {
      setLocalDb(targetDb);
    }
  }, [targetDb, flippedAux?.aux_index]);

  useEffect(() => {
    if (editingDb && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingDb]);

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
    });
    return () => registerMeter(key, null);
  }, [key, isStereo, registerMeter]);

  useEffect(() => {
    if (stale) {
      if (barLRef.current) barLRef.current.style.clipPath = 'inset(100% 0 0 0)';
      if (barRRef.current) barRRef.current.style.clipPath = 'inset(100% 0 0 0)';
    }
  }, [stale]);

  const computeNorm = (clientY: number, offset = 0): number => {
    const el = trackRef.current;
    if (!el) return dbToNorm(localDb);
    const rect = el.getBoundingClientRect();
    const raw = 1 - (clientY - rect.top) / Math.max(1, rect.height);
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
    const clickedCap = (e.target as HTMLElement | null)?.closest('.all-fader-cap') !== null;
    if (clickedCap) {
      grabOffsetRef.current = dbToNorm(localDb) - computeNorm(e.clientY, 0);
    } else {
      grabOffsetRef.current = 0;
      const nextDb = normToDb(computeNorm(e.clientY, 0));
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
      // Ignore release failure
    }
  };

  const openDbEditor = (e: React.MouseEvent) => {
    if (tempLinkSelectMode || (sofActive && !sofAllowed)) return;
    e.stopPropagation();
    onFaderStart(strip);
    setEditVal(formatLv1Db(localDb));
    setEditingDb(true);
  };

  const commitDbEditor = () => {
    setEditingDb(false);
    const parsed = parseNumericDb(editVal);
    if (parsed !== null) {
      setLocalDb(parsed);
      lockUntilRef.current = performance.now() + 260;
      emit(parsed, true);
    }
  };

  const bgSpriteRes = sofAllowed
    ? selected
      ? 5011
      : 14221
    : selected
      ? 5000
      : 14220;
  const bgUrl = useSprites ? lv1SpriteUrl('OVVFaderSmall', bgSpriteRes) : '';
  const faderNorm = dbToNorm(localDb);

  return (
    <div
      className={`all-strip ${selected ? 'selected' : ''} ${linked ? 'temp-linked' : ''} ${
        sofAllowed ? 'sof-active' : sofActive ? 'sof-na' : ''
      } ${tempLinkSelectMode ? 'link-picking' : ''}`}
      style={{
        backgroundImage: bgUrl ? `url("${bgUrl}")` : undefined,
      }}
      onClick={() => onTapStrip(strip)}
    >
      {/* Color-coded Name Header (double-click opens Channel page) */}
      <div
        className="all-strip-namebar"
        style={{ backgroundColor: stripColor, color: stripTextColor }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          onOpenChannel?.(strip.id);
        }}
      >
        <span className="all-strip-name">{strip.name}</span>
      </div>

      {/* Compact Control Row: Mute or Send ON + Cue */}
      <div className="all-strip-btnrow">
        {sofAllowed && sofSend && flippedAux ? (
          <button
            type="button"
            className={`all-mini-btn send ${sofSend.on ? 'on' : ''}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSendOn(strip, flippedAux.aux_index, !sofSend.on);
            }}
          >
            {sofSend.on ? 'ON' : 'OFF'}
          </button>
        ) : (
          <button
            type="button"
            className={`all-mini-btn mute ${strip.mute ? 'on' : ''}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleMute(strip);
            }}
          >
            M
          </button>
        )}
        <button
          type="button"
          className={`all-mini-btn solo ${strip.solo ? 'on' : ''}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onToggleSolo(strip);
          }}
        >
          {useSprites ? (
            <img
              className="all-cue-sprite"
              src={lv1SpriteUrl('OVVFaderSmall', strip.solo ? 405 : 404)}
              alt="Cue"
              draggable={false}
            />
          ) : (
            'S'
          )}
        </button>
      </div>

      {/* Numeric dB Readout */}
      <div
        className="all-strip-db"
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={openDbEditor}
      >
        {editingDb ? (
          <input
            ref={editInputRef}
            type="text"
            inputMode="decimal"
            className="all-inline-db"
            value={editVal}
            onChange={(e) => setEditVal(e.target.value)}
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

      {/* Vertical Meter + Compact Fader Track */}
      <div
        ref={trackRef}
        className="all-fader-zone"
        onPointerDown={onFaderPointerDown}
        onPointerMove={onFaderPointerMove}
        onPointerUp={onFaderPointerUp}
        onPointerCancel={onFaderPointerUp}
        onDoubleClick={openDbEditor}
      >
        <div className="all-meters-pair" aria-hidden="true">
          <div className="all-meter-trough">
            <div ref={barLRef} className="all-meter-fill" style={{ clipPath: 'inset(100% 0 0 0)' }} />
          </div>
          {isStereo && (
            <div className="all-meter-trough">
              <div
                ref={barRRef}
                className="all-meter-fill"
                style={{ clipPath: 'inset(100% 0 0 0)' }}
              />
            </div>
          )}
        </div>

        <div className="all-fader-rail" aria-hidden="true" />

        {(!sofActive || sofAllowed) && (
          <div
            className={`all-fader-cap ${dragging ? 'dragging' : ''}`}
            style={{ bottom: `${(faderNorm * 100).toFixed(2)}%` }}
          />
        )}
      </div>

      {/* Bottom Colored Strip Number & Temp Link Indicator */}
      <div
        className="all-strip-footer"
        style={{ backgroundColor: stripColor, color: stripTextColor }}
      >
        <span className="all-strip-num">{stripShortNumber(strip.id)}</span>
        {linked && <span className="all-link-badge">L</span>}
      </div>
    </div>
  );
});

/**
 * LV1 All (OVLA) Console Overview Page:
 * Displays compact OVVFaderSmall-style vertical strips for all console tracks
 * (Channels, Groups, FX, Monitors, Masters, Matrix, Link DCA, Cue / Talkback)
 * with strictly web-local Temp Link and Global Aux Flip.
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
  const [tempLinkMode, setTempLinkMode] = useState<boolean>(false);
  const [linkedKeys, setLinkedKeys] = useState<Set<string>>(() => new Set());
  const [flippedAuxIndex, setFlippedAuxIndex] = useState<number | null>(null);
  const [activeGroupFilter, setActiveGroupFilter] = useState<string>('all');

  // Snapshot of linked strips' starting dB values at the start of a drag so relative offsets stay intact
  const dragOriginRef = useRef<{
    leaderKey: string;
    leaderStartDb: number;
    memberStartDb: Map<string, number>;
  } | null>(null);

  const groups = useMemo<AllPageGroup[]>(() => getAllPageGroups(strips), [strips]);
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

  const flippedAux = useMemo<AuxBusInfo | null>(
    () =>
      flippedAuxIndex !== null
        ? sortedAuxBuses.find((b) => b.aux_index === flippedAuxIndex) ?? null
        : null,
    [sortedAuxBuses, flippedAuxIndex],
  );

  // Prune any linked keys that no longer exist in current strips snapshot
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
      if (flippedAux && stripCanSendTo(s, flippedAux)) {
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
          if (member) {
            memberStartDb.set(k, getCurrentLevelDb(member));
          }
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
          if (!stripCanSendTo(target, flippedAux)) return;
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
          if (member) {
            onOp({ op: 'set_mute', track: member.id, muted: nextMuted });
          }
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
          if (member) {
            onOp({ op: 'set_solo', track: member.id, solo: nextSolo });
          }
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
          if (member && stripCanSendTo(member, flippedAux)) {
            onOp({ op: 'set_send_on', track: member.id, aux_index: auxIndex, on: nextOn });
          }
        }
      } else {
        onOp({ op: 'set_send_on', track: leader.id, aux_index: auxIndex, on: nextOn });
      }
    },
    [linkedKeys, stripsByKey, flippedAux, onOp],
  );

  const visibleGroups = useMemo(
    () =>
      activeGroupFilter === 'all'
        ? groups
        : groups.filter((g) => g.id === activeGroupFilter),
    [groups, activeGroupFilter],
  );

  return (
    <div className="all-page-root">
      {/* Strictly web-local All Page Toolbar (Temp Link + Global Aux Flip + Group Filter) */}
      <div className="all-toolbar">
        <div className="all-tool-cluster">
          <button
            type="button"
            className={`all-tool-btn templink ${tempLinkMode ? 'active' : ''}`}
            onClick={() => setTempLinkMode((v) => !v)}
          >
            {tempLinkMode ? 'Picking Link' : 'Temp Link'}
          </button>
          {linkedKeys.size > 0 && (
            <>
              <span className="all-link-count">{linkedKeys.size} linked</span>
              <button
                type="button"
                className="all-tool-btn subtle"
                onClick={() => {
                  setLinkedKeys(new Set());
                  setTempLinkMode(false);
                }}
              >
                Clear Link
              </button>
            </>
          )}
        </div>

        <div className="all-tool-cluster">
          <label className="all-flip-label" htmlFor="all-aux-flip-select">
            Aux Flip
          </label>
          <select
            id="all-aux-flip-select"
            className={`all-flip-select ${flippedAux ? 'active' : ''}`}
            value={flippedAuxIndex === null ? '' : String(flippedAuxIndex)}
            onChange={(e) => {
              const raw = e.target.value;
              setFlippedAuxIndex(raw === '' ? null : Number.parseInt(raw, 10));
            }}
          >
            <option value="">Main Faders</option>
            {sortedAuxBuses.map((b) => (
              <option key={b.aux_index} value={String(b.aux_index)}>
                {b.name}
              </option>
            ))}
          </select>
          {flippedAux && (
            <button
              type="button"
              className="all-tool-btn sof-exit"
              onClick={() => setFlippedAuxIndex(null)}
            >
              Exit Flip
            </button>
          )}
        </div>

        <div className="all-group-filters">
          <button
            type="button"
            className={`all-filter-chip ${activeGroupFilter === 'all' ? 'active' : ''}`}
            onClick={() => setActiveGroupFilter('all')}
          >
            All ({strips.length})
          </button>
          {groups.map((g) => (
            <button
              key={g.id}
              type="button"
              className={`all-filter-chip ${g.isUtility ? 'utility' : ''} ${
                activeGroupFilter === g.id ? 'active' : ''
              }`}
              onClick={() => setActiveGroupFilter(g.id)}
            >
              {g.label} ({g.strips.length})
            </button>
          ))}
        </div>
      </div>

      {/* Grouped Compact Fader Banks */}
      <div className="all-groups-scroller">
        {visibleGroups.length === 0 ? (
          <div className="all-empty-state">Waiting for console strip snapshot</div>
        ) : (
          visibleGroups.map((group) => (
            <section
              key={group.id}
              className={`all-group-section ${group.isUtility ? 'utility' : ''}`}
            >
              <header className="all-group-hdr">
                <span className="all-group-title">{group.label}</span>
                <span className="all-group-count">{group.strips.length}</span>
              </header>
              <div className="all-group-bank">
                {group.strips.map((strip) => {
                  const k = trackKey(strip.id);
                  return (
                    <CompactAllStrip
                      key={k}
                      strip={strip}
                      skin={skin}
                      selected={selectedKey === k}
                      linked={linkedKeys.has(k)}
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
                  );
                })}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
};
