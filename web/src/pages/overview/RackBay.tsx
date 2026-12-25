import React, { useMemo, useRef } from 'react';
import type { Lv1SkinManifest } from '../../lv1Skin';
import { trackKey, type StripState, type TrackId } from '../../types';
import { useWmsdBatch, useWmsdStoreVersion, type WmsdClientStore } from '../../wmsdClient';
import { readTrackDspState } from './DynEqBay';
import { getRackSlotWmsdItems } from './modes';
import { OvvXmlModule } from './OvvXmlModule';
import {
  createOverviewCustomWidgets,
  type OverviewCustomWidgetDeps,
} from './overviewCustomWidgets';
import { createOverviewGuiTreeBinding } from './overviewGuiTreeBinding';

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

/**
 * Official LV1 8-Slot Rack Bay (`OVVRack`, 94x276) rendered through `WavesGUITreeRenderer`.
 */
export const RackBay = React.memo(function RackBay({
  strip,
  wmsdStore = null,
  selected = false,
  onOpenPlugin,
  onSelect,
  skipFetch = false,
}: RackBayProps) {
  const version = useWmsdStoreVersion(wmsdStore);
  const queryItems = useMemo(
    () => (skipFetch ? [] : getRackSlotWmsdItems(strip.id)),
    [skipFetch, strip.id.track_type, strip.id.index],
  );
  useWmsdBatch(skipFetch ? null : wmsdStore, queryItems, `ovv-rack-${trackKey(strip.id)}`);

  const rackSlots = useMemo(() => {
    void version;
    return readRackSlotsFromStore(wmsdStore, strip.id);
  }, [wmsdStore, strip.id, version]);

  const emptyDsp = useMemo(() => readTrackDspState(null, strip.id), [strip.id]);

  const customDepsRef = useRef<OverviewCustomWidgetDeps>({
    strip,
    rackSlots,
    dsp: emptyDsp,
    meterSnap: null,
    onOpenPlugin,
  });
  customDepsRef.current = { strip, rackSlots, dsp: emptyDsp, meterSnap: null, onOpenPlugin };
  const customWidgets = useMemo(() => createOverviewCustomWidgets(customDepsRef), []);

  const binding = useMemo(
    () =>
      createOverviewGuiTreeBinding({
        strip,
        selected,
        wmsdStore,
        onOp: () => {},
        onSelect,
      }),
    [strip, selected, wmsdStore, onSelect],
  );

  return (
    <div style={{ width: '100%', height: '100%', overflow: 'hidden' }}>
      <OvvXmlModule
        bundle="OVVRack"
        subComp="ovRc"
        binding={binding}
        customWidgets={customWidgets}
        scaleMode="native"
        scale={1}
      />
    </div>
  );
});

export default RackBay;
