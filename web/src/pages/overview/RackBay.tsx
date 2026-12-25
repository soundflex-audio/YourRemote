import React, { useMemo } from 'react';
import { lv1SpriteUrl, useZipAssetsVersion, type Lv1SkinManifest } from '../../lv1Skin';
import { trackKey, type StripState, type TrackId } from '../../types';
import {
  useWmsdBatch,
  useWmsdStoreVersion,
  wmsdKey,
  type WmsdClientStore,
} from '../../wmsdClient';
import { getRackSlotWmsdItems } from './modes';
import './overview.css';

export interface RackBayProps {
  strip: StripState;
  skin: Lv1SkinManifest;
  wmsdStore?: WmsdClientStore | null;
  selected?: boolean;
  onOpenPlugin?: (track: TrackId, slot: number) => void;
  onSelect?: (key: string) => void;
  /** Set true if parent already batch-fetched visible strips via getVisibleBayWmsdItems. */
  skipFetch?: boolean;
}

export interface RackSlotSummary {
  slot: number;
  populated: boolean;
  name: string;
  subcomp: string;
  bypassed: boolean;
  disabled: boolean;
  role: number;
}

export function readRackSlotsFromStore(
  store: WmsdClientStore | null | undefined,
  track: TrackId,
): RackSlotSummary[] {
  const slots: RackSlotSummary[] = [];
  for (let slot = 0; slot < 8; slot++) {
    const get = (cid: number) =>
      store?.getCachedValue({
        tt: track.track_type,
        track: track.index,
        group: 4,
        sec_type: slot,
        sec_idx: -1,
        cid,
      });

    const has = get(0);
    const sub = get(1);
    const byp = get(3);
    const dsb = get(4);
    const nm = get(6);
    const rl = get(21);

    const rawName = (nm?.ok ? nm.text : '') || (has?.ok ? has.text : '');
    const cleanName = rawName.trim();
    const populated = Boolean(
      (has?.ok && (has.value > 0.5 || has.text.trim().length > 0)) || cleanName.length > 0,
    );

    slots.push({
      slot,
      populated,
      name: cleanName,
      subcomp: sub?.ok ? sub.text.trim() : '',
      bypassed: Boolean(byp?.ok && byp.value > 0.5),
      disabled: Boolean(dsb?.ok && dsb.value > 0.5),
      role: rl?.ok ? Math.round(rl.value) : 0,
    });
  }
  return slots;
}

function pct(px: number, total: number): string {
  return `${((px / total) * 100).toFixed(4)}%`;
}

const W = 94;
const H = 276;

/**
 * Native LV1 OVVRack Bay (94x276): 8 plugin insert slots bound to WMSD group=4.
 * Click a populated slot to open the plugin editor; click its tiny right edge toggle for bypass (cid=3).
 */
export const RackBay = React.memo(function RackBay({
  strip,
  skin,
  wmsdStore = null,
  selected = false,
  onOpenPlugin,
  onSelect,
  skipFetch = false,
}: RackBayProps) {
  useZipAssetsVersion();
  const storeVersion = useWmsdStoreVersion(wmsdStore);
  const items = useMemo(
    () => (skipFetch ? [] : getRackSlotWmsdItems(strip.id)),
    [skipFetch, strip.id.track_type, strip.id.index],
  );
  const { values } = useWmsdBatch(wmsdStore, items, skipFetch ? undefined : 'ovv-rack');

  const slots = useMemo<RackSlotSummary[]>(() => {
    void values;
    void storeVersion;
    return readRackSlotsFromStore(wmsdStore, strip.id);
  }, [wmsdStore, strip.id, values, storeVersion]);

  const useSprites = skin.available;
  const baseBgUrl = useSprites ? lv1SpriteUrl('OVVRack', 600) : '';
  const key = trackKey(strip.id);

  const handleToggleBypass = (e: React.MouseEvent, slot: number, currentBypassed: boolean) => {
    e.stopPropagation();
    onSelect?.(key);
    if (!wmsdStore) return;
    void wmsdStore
      .setValue(
        {
          tt: strip.id.track_type,
          track: strip.id.index,
          group: 4,
          sec_type: slot,
          sec_idx: -1,
          cid: 3,
        },
        currentBypassed ? 0 : 1,
      )
      .catch(() => {
        // Store handles rollback on failure
      });
  };

  return (
    <div
      className={`ovv-bay-canvas ovv-rack-canvas ${selected ? 'selected' : ''}`}
      style={{
        backgroundImage: baseBgUrl ? `url("${baseBgUrl}")` : undefined,
      }}
      data-wmsd-track={wmsdKey({ tt: strip.id.track_type, track: strip.id.index, group: 4 })}
    >
      {slots.map((s) => {
        const topPx = 3 + s.slot * 34;
        const stateClass = !s.populated
          ? 'empty'
          : s.disabled
            ? 'disabled'
            : s.bypassed
              ? 'bypassed'
              : 'active';

        const spriteRes = !s.populated
          ? 452
          : s.disabled
            ? 4511
            : s.bypassed
              ? 451
              : 450;

        return (
          <div
            key={s.slot}
            className={`lv1-abs ovv-rack-slot ${stateClass} ${useSprites ? 'has-sprite' : ''}`}
            style={{
              left: pct(2, W),
              top: pct(topPx, H),
              width: pct(90, W),
              height: pct(32, H),
              backgroundImage: useSprites
                ? `url("${lv1SpriteUrl('OVVRack', spriteRes)}")`
                : undefined,
            }}
          >
            {s.populated ? (
              <>
                <button
                  type="button"
                  className="ovv-rack-open-btn"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect?.(key);
                    onOpenPlugin?.(strip.id, s.slot);
                  }}
                >
                  <span className="ovv-rack-slot-name">{s.name || `Slot ${s.slot + 1}`}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Bypass slot ${s.slot + 1}`}
                  className={`ovv-rack-byp-btn ${s.bypassed ? 'on' : ''}`}
                  disabled={s.disabled || !wmsdStore}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => handleToggleBypass(e, s.slot, s.bypassed)}
                >
                  {s.bypassed ? 'B' : 'I'}
                </button>
              </>
            ) : (
              <span className="ovv-rack-empty-num">{s.slot + 1}</span>
            )}
          </div>
        );
      })}
    </div>
  );
});
