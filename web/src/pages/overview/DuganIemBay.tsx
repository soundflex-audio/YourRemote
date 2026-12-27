import React, { useEffect, useMemo, useState } from 'react';
import type { Lv1SkinManifest } from '../../lv1Skin';
import {
  type MeterExtReading,
  type StripState,
  type TrackId,
} from '../../types';
import { useWmsdStoreVersion, type WmsdClientStore } from '../../wmsdClient';
import { OvvXmlModule } from './OvvXmlModule';
import { createOverviewGuiTreeBinding } from './overviewGuiTreeBinding';
import { readRackSlotsFromStore } from './RackBay';

export interface DuganIemBayProps {
  mode: 'dugan' | 'iem';
  strip: StripState;
  skin: Lv1SkinManifest;
  wmsdStore?: WmsdClientStore | null;
  selected?: boolean;
  rotated90?: boolean;
  onOpenPlugin?: (track: TrackId, slot: number) => void;
  onSelect?: (key: string) => void;
}

/**
 * Official LV1 Dugan AutoMix (`OVVDugan`, 94x276) and Nx/IEM (`OVVNx`, 94x276) Bay
 * rendered directly through `WavesGUITreeRenderer`.
 *
 * Strictly verifies via rack slot inspection whether Dugan AutoMix or eMo IEM / Nx is
 * actually loaded on this channel; when absent, keeps the native disabled base panel
 * (`AutoMix BG` `579.webp` / `Nx BG` `517.webp`) visible while disabling all interactive
 * controls (which declare `<HideWhenDisabled />` in official XML), matching LV1 1:1.
 */
export const DuganIemBay = React.memo(function DuganIemBay({
  mode,
  strip,
  wmsdStore = null,
  selected = false,
  onSelect,
}: DuganIemBayProps) {
  const version = useWmsdStoreVersion(wmsdStore, strip.id);
  const [meterSnap, setMeterSnap] = useState<MeterExtReading | null>(null);

  const loadedSlot = useMemo(() => {
    void version;
    const slots = readRackSlotsFromStore(wmsdStore, strip.id);
    if (mode === 'dugan') {
      return slots.find((s) => s.populated && /dugan|automix/i.test(s.name)) ?? null;
    }
    return slots.find((s) => s.populated && /\b(iem|nx)\b|emo.?iem/i.test(s.name)) ?? null;
  }, [wmsdStore, strip.id, mode, version]);

  useEffect(() => {
    if (!wmsdStore || mode !== 'dugan' || !loadedSlot) {
      setMeterSnap(null);
      return;
    }
    const poll = () => {
      const m = wmsdStore.getExtMeter(strip.id);
      if (m) setMeterSnap({ ...m });
    };
    poll();
    const id = window.setInterval(poll, 70);
    return () => window.clearInterval(id);
  }, [wmsdStore, mode, loadedSlot, strip.id.track_type, strip.id.index]);

  const binding = useMemo(() => {
    void version;
    const base = createOverviewGuiTreeBinding({
      strip,
      selected,
      wmsdStore,
      meterSnap,
      onOp: () => {},
      onSelect,
    });
    if (!loadedSlot) {
      return {
        ...base,
        isDisabled: (key: string) => {
          if (key === 'AutoMix BG' || key === 'Nx BG') return false;
          return true;
        },
        isVisible: (key: string) => {
          if (key === 'AutoMix BG' || key === 'Nx BG') return true;
          return false;
        },
      };
    }
    return {
      ...base,
      getValue: (key: string) => {
        if (key === 'AutoMix Bypass') return loadedSlot.bypassed ? 1 : 0;
        return base.getValue(key);
      },
    };
  }, [strip, selected, wmsdStore, meterSnap, version, onSelect, loadedSlot]);

  return (
    <div style={{ width: '100%', height: '100%', overflow: 'hidden' }}>
      <OvvXmlModule
        bundle={mode === 'dugan' ? 'OVVDugan' : 'OVVNx'}
        subComp={mode === 'dugan' ? 'ovDg' : 'ovNx'}
        binding={binding}
        scaleMode="native"
        scale={1}
      />
    </div>
  );
});

export default DuganIemBay;
