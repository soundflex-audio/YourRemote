import React, { useEffect, useMemo, useState } from 'react';
import type { Lv1SkinManifest } from '../../lv1Skin';
import {
  trackKey,
  type AuxBusInfo,
  type MeterExtReading,
  type StripState,
  type TrackId,
} from '../../types';
import { useWmsdBatch, useWmsdStoreVersion, type WmsdClientStore } from '../../wmsdClient';
import { getDuganIemWmsdItems } from './modes';
import { OvvXmlModule } from './OvvXmlModule';
import { createOverviewGuiTreeBinding } from './overviewGuiTreeBinding';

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

/**
 * Official LV1 Dugan AutoMix (`OVVDugan`, 94x276) and Nx/IEM (`OVVNx`, 94x276) Bay
 * rendered directly through `WavesGUITreeRenderer`.
 */
export const DuganIemBay = React.memo(function DuganIemBay({
  mode,
  strip,
  wmsdStore = null,
  auxBuses,
  flippedAux = null,
  selected = false,
  onSelect,
  skipFetch = false,
}: DuganIemBayProps) {
  const version = useWmsdStoreVersion(wmsdStore);
  const [meterSnap, setMeterSnap] = useState<MeterExtReading | null>(null);

  const firstAuxIdx = flippedAux?.aux_index ?? auxBuses?.[0]?.aux_index;
  const queryItems = useMemo(
    () => (skipFetch ? [] : getDuganIemWmsdItems(strip.id, mode, firstAuxIdx)),
    [skipFetch, strip.id.track_type, strip.id.index, mode, firstAuxIdx],
  );
  useWmsdBatch(skipFetch ? null : wmsdStore, queryItems, `ovv-${mode}-${trackKey(strip.id)}`);

  useEffect(() => {
    if (!wmsdStore || mode !== 'dugan') {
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
  }, [wmsdStore, mode, strip.id.track_type, strip.id.index]);

  const binding = useMemo(() => {
    void version;
    return createOverviewGuiTreeBinding({
      strip,
      selected,
      wmsdStore,
      meterSnap,
      onOp: () => {},
      onSelect,
    });
  }, [strip, selected, wmsdStore, meterSnap, version, onSelect]);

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
