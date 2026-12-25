import React, { useEffect, useMemo, useState } from 'react';
import { RotaryKnob } from '../../components/RotaryKnob';
import { lv1SpriteUrl, useZipAssetsVersion, type Lv1SkinManifest } from '../../lv1Skin';
import {
  trackKey,
  type AuxBusInfo,
  type MeterExtReading,
  type StripState,
  type TrackId,
} from '../../types';
import {
  useWmsdBatch,
  useWmsdStoreVersion,
  type WmsdClientStore,
} from '../../wmsdClient';
import { getDuganIemWmsdItems } from './modes';
import { readRackSlotsFromStore } from './RackBay';
import './overview.css';

export interface DuganIemBayProps {
  mode: 'dugan' | 'iem';
  strip: StripState;
  skin: Lv1SkinManifest;
  wmsdStore?: WmsdClientStore | null;
  auxBuses?: AuxBusInfo[];
  flippedAux?: AuxBusInfo | null;
  selected?: boolean;
  rotated90?: boolean;
  onOpenPlugin?: (track: TrackId, slot: number) => void;
  onSelect?: (key: string) => void;
  skipFetch?: boolean;
}

function formatPanVal(panNorm: number): string {
  const deg = Math.max(-45, Math.min(45, panNorm * 45));
  if (Math.abs(deg) < 0.05) return 'C';
  return deg < 0 ? `L${Math.abs(deg).toFixed(0)}` : `R${deg.toFixed(0)}`;
}

/**
 * Native LV1 Dugan AutoMix (OVVDugan) / eMo IEM & Nx (OVVNx) Bay (94x276).
 * Reads real group=4 plugin slot presence, live v2 extMeter.automixGr, and group=5 IEM/Nx controls.
 * Displays an honest dimmed inactive state whenever Dugan or eMo IEM / Nx is not loaded.
 */
export const DuganIemBay = React.memo(function DuganIemBay({
  mode,
  strip,
  skin,
  wmsdStore = null,
  auxBuses = [],
  flippedAux = null,
  selected = false,
  rotated90 = false,
  onOpenPlugin,
  onSelect,
  skipFetch = false,
}: DuganIemBayProps) {
  useZipAssetsVersion();
  const storeVersion = useWmsdStoreVersion(wmsdStore);
  const key = trackKey(strip.id);
  const useSprites = skin.available;

  // Target monitor/IEM aux bus for group=5 Pan IEM / Width IEM
  const targetAux = useMemo<AuxBusInfo | null>(() => {
    if (mode !== 'iem') return null;
    if (flippedAux) return flippedAux;
    const mon = auxBuses.find((b) => b.track.track_type === 25);
    return mon ?? auxBuses[0] ?? null;
  }, [mode, flippedAux, auxBuses]);

  const items = useMemo(
    () => (skipFetch ? [] : getDuganIemWmsdItems(strip.id, mode, targetAux?.aux_index)),
    [skipFetch, strip.id.track_type, strip.id.index, mode, targetAux?.aux_index],
  );
  const { values } = useWmsdBatch(
    wmsdStore,
    items,
    skipFetch ? undefined : `ovv-${mode}`,
  );

  const [extMeter, setExtMeter] = useState<MeterExtReading | undefined>(() =>
    mode === 'dugan' ? wmsdStore?.getExtMeter(strip.id) : undefined,
  );

  useEffect(() => {
    if (mode !== 'dugan' || !wmsdStore) {
      setExtMeter(undefined);
      return;
    }
    const tick = () => {
      const next = wmsdStore.getExtMeter(strip.id);
      setExtMeter((prev) => {
        if (!next && !prev) return prev;
        if (prev && next && prev.automixGr === next.automixGr) return prev;
        return next ? { ...next } : undefined;
      });
    };
    tick();
    const id = window.setInterval(tick, 60);
    return () => window.clearInterval(id);
  }, [mode, wmsdStore, strip.id.track_type, strip.id.index]);

  const slots = useMemo(() => {
    void values;
    void storeVersion;
    return readRackSlotsFromStore(wmsdStore, strip.id);
  }, [wmsdStore, strip.id, values, storeVersion]);

  if (mode === 'dugan') {
    const duganSlot = slots.find(
      (s) =>
        s.populated &&
        (s.name.toLowerCase().includes('dugan') || s.name.toLowerCase().includes('automix')),
    );
    const grRaw = extMeter?.automixGr ?? 0;
    const grMag = Number.isFinite(grRaw) ? Math.max(0, Math.abs(grRaw)) : 0;
    const duganActive = Boolean(duganSlot && !duganSlot.disabled && !duganSlot.bypassed);
    const hasDugan = Boolean(duganSlot) || grMag > 0.05;
    const grPct = Math.min(100, (grMag / 30) * 100);
    const bgUrl = useSprites ? lv1SpriteUrl('OVVDugan', 579) : '';

    return (
      <div
        className={`ovv-bay-canvas ovv-dugan-canvas ${selected ? 'selected' : ''} ${
          hasDugan ? 'active' : 'inactive'
        }`}
        style={{ backgroundImage: bgUrl ? `url("${bgUrl}")` : undefined }}
      >
        <div className="ovv-di-header">
          <span className="ovv-di-title">Dugan</span>
          {duganSlot ? (
            <button
              type="button"
              className={`ovv-di-pill ${duganSlot.bypassed ? 'bypassed' : 'active'}`}
              disabled={duganSlot.disabled || !wmsdStore}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onSelect?.(key);
                void wmsdStore
                  ?.setValue(
                    {
                      tt: strip.id.track_type,
                      track: strip.id.index,
                      group: 4,
                      sec_type: duganSlot.slot,
                      sec_idx: -1,
                      cid: 3,
                    },
                    duganSlot.bypassed ? 0 : 1,
                  )
                  .catch(() => {});
              }}
            >
              {duganSlot.bypassed ? 'BYP' : 'ON'}
            </button>
          ) : (
            <span className="ovv-di-pill absent">OFF</span>
          )}
        </div>

        {hasDugan ? (
          <>
            <div className="ovv-dugan-meter-wrap">
              <div className="ovv-dugan-meter-trough">
                <div
                  className={`ovv-dugan-meter-fill ${duganActive ? '' : 'dim'}`}
                  style={{ height: `${grPct.toFixed(1)}%` }}
                />
              </div>
              <div className="ovv-dugan-gr-val">
                {grMag >= 0.05 ? `-${grMag.toFixed(1)}` : '0.0'} dB
              </div>
            </div>
            {duganSlot && onOpenPlugin && (
              <button
                type="button"
                className="ovv-di-open-btn"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect?.(key);
                  onOpenPlugin(strip.id, duganSlot.slot);
                }}
              >
                {duganSlot.name}
              </button>
            )}
          </>
        ) : (
          <div className="ovv-di-inactive-box">
            <span className="ovv-di-inactive-lbl">Dugan</span>
            <span className="ovv-di-inactive-sub">Not Loaded</span>
          </div>
        )}
      </div>
    );
  }

  // IEM / Nx Mode (group=5 Pan IEM cid=7, Width IEM cid=9, Nx On cid=10)
  const iemSlot = slots.find(
    (s) =>
      s.populated &&
      (s.name.toLowerCase().includes('iem') || s.name.toLowerCase().includes('nx')),
  );
  const auxIdx = targetAux?.aux_index ?? -1;
  const panEntry =
    auxIdx >= 0
      ? wmsdStore?.getCachedValue({
          tt: strip.id.track_type,
          track: strip.id.index,
          group: 5,
          sec_type: auxIdx,
          sec_idx: -1,
          cid: 7,
        })
      : undefined;
  const widthEntry =
    auxIdx >= 0
      ? wmsdStore?.getCachedValue({
          tt: strip.id.track_type,
          track: strip.id.index,
          group: 5,
          sec_type: auxIdx,
          sec_idx: -1,
          cid: 9,
        })
      : undefined;
  const nxEntry =
    auxIdx >= 0
      ? wmsdStore?.getCachedValue({
          tt: strip.id.track_type,
          track: strip.id.index,
          group: 5,
          sec_type: auxIdx,
          sec_idx: -1,
          cid: 10,
        })
      : undefined;

  const hasIemControls = Boolean(
    iemSlot || (widthEntry && widthEntry.ok) || (nxEntry && nxEntry.ok),
  );
  const panNorm =
    panEntry && panEntry.ok && Number.isFinite(panEntry.value)
      ? Math.max(-1, Math.min(1, panEntry.value / 45))
      : 0;
  const widthVal =
    widthEntry && widthEntry.ok && Number.isFinite(widthEntry.value)
      ? Math.max(-1.4, Math.min(1.4, widthEntry.value))
      : 1.0;
  const nxOn = Boolean(nxEntry && nxEntry.ok && nxEntry.value > 0.5);
  const bgUrl = useSprites ? lv1SpriteUrl('OVVNx', 517) : '';

  return (
    <div
      className={`ovv-bay-canvas ovv-iem-canvas ${selected ? 'selected' : ''} ${
        hasIemControls ? 'active' : 'inactive'
      }`}
      style={{ backgroundImage: bgUrl ? `url("${bgUrl}")` : undefined }}
    >
      <div className="ovv-di-header">
        <span className="ovv-di-title">{targetAux ? targetAux.name : 'eMo IEM'}</span>
        {nxEntry?.ok ? (
          <button
            type="button"
            className={`ovv-di-pill ${nxOn ? 'active' : 'absent'}`}
            disabled={!wmsdStore || auxIdx < 0}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onSelect?.(key);
              if (!wmsdStore || auxIdx < 0) return;
              void wmsdStore
                .setValue(
                  {
                    tt: strip.id.track_type,
                    track: strip.id.index,
                    group: 5,
                    sec_type: auxIdx,
                    sec_idx: -1,
                    cid: 10,
                  },
                  nxOn ? 0 : 1,
                )
                .catch(() => {});
            }}
          >
            Nx
          </button>
        ) : (
          <span className="ovv-di-pill absent">OFF</span>
        )}
      </div>

      {hasIemControls ? (
        <div className="ovv-iem-controls">
          <div className="ovv-iem-knob-row">
            <span className="ovv-iem-lbl">Pan IEM</span>
            <div className="ovv-iem-knob-box">
              <RotaryKnob
                variant="input"
                useSprites={useSprites}
                rotated90={rotated90}
                value={(panNorm + 1) / 2}
                resetValue={0.5}
                onChange={(n) => {
                  if (!wmsdStore || auxIdx < 0) return;
                  const nextPanDeg = Math.round((n * 90 - 45) * 10) / 10;
                  void wmsdStore
                    .setValue(
                      {
                        tt: strip.id.track_type,
                        track: strip.id.index,
                        group: 5,
                        sec_type: auxIdx,
                        sec_idx: -1,
                        cid: 7,
                      },
                      nextPanDeg,
                      3,
                    )
                    .catch(() => {});
                }}
              />
            </div>
            <span className="ovv-iem-val">{formatPanVal(panNorm)}</span>
          </div>

          <div className="ovv-iem-knob-row">
            <span className="ovv-iem-lbl">Width</span>
            <div className="ovv-iem-knob-box">
              <RotaryKnob
                variant="input"
                useSprites={useSprites}
                rotated90={rotated90}
                value={(widthVal + 1.4) / 2.8}
                resetValue={(1.0 + 1.4) / 2.8}
                onChange={(n) => {
                  if (!wmsdStore || auxIdx < 0) return;
                  const nextW = Math.round((n * 2.8 - 1.4) * 100) / 100;
                  void wmsdStore
                    .setValue(
                      {
                        tt: strip.id.track_type,
                        track: strip.id.index,
                        group: 5,
                        sec_type: auxIdx,
                        sec_idx: -1,
                        cid: 9,
                      },
                      nextW,
                      3,
                    )
                    .catch(() => {});
                }}
              />
            </div>
            <span className="ovv-iem-val">{widthVal.toFixed(2)}</span>
          </div>

          {iemSlot && onOpenPlugin && (
            <button
              type="button"
              className="ovv-di-open-btn"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onSelect?.(key);
                onOpenPlugin(strip.id, iemSlot.slot);
              }}
            >
              {iemSlot.name}
            </button>
          )}
        </div>
      ) : (
        <div className="ovv-di-inactive-box">
          <span className="ovv-di-inactive-lbl">eMo IEM / Nx</span>
          <span className="ovv-di-inactive-sub">Inactive</span>
        </div>
      )}
    </div>
  );
});
