import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import type { Lv1SkinManifest } from '../../lv1Skin';
import {
  trackKey,
  type AuxBusInfo,
  type MeterReading,
  type MixerOp,
  type StripState,
} from '../../types';
import { OvvXmlModule } from './OvvXmlModule';
import { createOverviewGuiTreeBinding } from './overviewGuiTreeBinding';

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

/**
 * Official LV1 Compact Fader Bay (`OVVFaderDim`, 94x276) rendered through `WavesGUITreeRenderer`
 * with zero-rerender 33 Hz DOM-ref meter fan-out.
 */
export const SmallFaderBay = React.memo(function SmallFaderBay({
  strip,
  selected,
  flippedAux,
  mixBussActive = false,
  onSelect,
  onOp,
  registerMeter,
}: SmallFaderBayProps) {
  const tk = trackKey(strip.id);
  const meterSubsRef = useRef<Set<(m: MeterReading) => void>>(new Set());

  useEffect(() => {
    const dispatch = (m: MeterReading) => {
      for (const fn of meterSubsRef.current) fn(m);
    };
    registerMeter(tk, dispatch);
    return () => registerMeter(tk, null);
  }, [registerMeter, tk]);

  const subscribeStripMeter = useCallback((cb: (m: MeterReading) => void) => {
    meterSubsRef.current.add(cb);
    return () => {
      meterSubsRef.current.delete(cb);
    };
  }, []);

  const binding = useMemo(
    () =>
      createOverviewGuiTreeBinding({
        strip,
        selected,
        flippedAux,
        mixBussActive,
        subscribeStripMeter,
        onOp,
        onSelect,
      }),
    [strip, selected, flippedAux, mixBussActive, subscribeStripMeter, onOp, onSelect],
  );

  return (
    <div style={{ width: '100%', height: '100%', overflow: 'hidden' }}>
      <OvvXmlModule bundle="OVVFaderDim" subComp="ovFD" binding={binding} scaleMode="native"
        scale={1} />
    </div>
  );
});

export default SmallFaderBay;
