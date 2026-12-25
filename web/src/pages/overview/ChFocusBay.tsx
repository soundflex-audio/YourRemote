import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Lv1SkinManifest } from '../../lv1Skin';
import {
  trackKey,
  type AuxBusInfo,
  type MeterExtReading,
  type MixerOp,
  type RouteTargets,
  type StripState,
  type TrackId,
} from '../../types';
import { useWmsdBatch, useWmsdStoreVersion, type WmsdClientStore } from '../../wmsdClient';
import { readTrackDspState } from './DynEqBay';
import { getDynEqWmsdItems, getRackSlotWmsdItems } from './modes';
import { OvvXmlModule } from './OvvXmlModule';
import {
  createOverviewCustomWidgets,
  type OverviewCustomWidgetDeps,
} from './overviewCustomWidgets';
import { createOverviewGuiTreeBinding } from './overviewGuiTreeBinding';
import { readRackSlotsFromStore } from './RackBay';

export interface ChFocusBayProps {
  strip: StripState | null;
  skin: Lv1SkinManifest;
  wmsdStore?: WmsdClientStore | null;
  auxBuses: AuxBusInfo[];
  routeSet: Set<string>;
  routeTargets: RouteTargets;
  onOp: (op: MixerOp) => void;
  onOpenPlugin?: (track: TrackId, slot: number) => void;
  onOpenChannel?: (track: TrackId) => void;
}

const CH_FOCUS_TOTAL_W = 128 + 117 + 828 + 600; // 1673px native LV1 Ch Focus row
const CH_FOCUS_H = 276;

/**
 * Official LV1 Channel Focus Bay (`OVVInputCh` 128x276 + `OVVRackCh` 117x276 +
 * `OVVDynEqCh` 828x276 + `OVVRouteCh` 600x276 = 1673x276), rendered 1:1 through
 * `WavesGUITreeRenderer` with zero hand-drawn cards or custom chrome.
 */
export const ChFocusBay = React.memo(function ChFocusBay({
  strip,
  wmsdStore = null,
  routeSet,
  routeTargets,
  onOp,
  onOpenPlugin,
  onOpenChannel,
}: ChFocusBayProps) {
  const version = useWmsdStoreVersion(wmsdStore);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [meterSnap, setMeterSnap] = useState<MeterExtReading | null>(null);

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        setBox((prev) =>
          Math.abs(prev.w - w) < 0.5 && Math.abs(prev.h - h) < 0.5
            ? prev
            : { w, h },
        );
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [Boolean(strip)]);

  const queryItems = useMemo(() => {
    if (!strip) return [];
    const tt = strip.id.track_type;
    const tr = strip.id.index;
    return [
      ...getDynEqWmsdItems(strip.id),
      ...getRackSlotWmsdItems(strip.id),
      { tt, track: tr, group: 0, sec_type: -1, sec_idx: -1, cid: 6, mode: 0 },
      { tt, track: tr, group: 0, sec_type: -1, sec_idx: -1, cid: 17, mode: 0 },
      { tt, track: tr, group: 0, sec_type: 0, sec_idx: 0, cid: 18, mode: 0 },
      { tt, track: tr, group: 0, sec_type: 0, sec_idx: 1, cid: 18, mode: 0 },
      { tt, track: tr, group: 0, sec_type: 1, sec_idx: 0, cid: 18, mode: 0 },
      { tt, track: tr, group: 0, sec_type: 1, sec_idx: 1, cid: 18, mode: 0 },
      { tt, track: tr, group: 3, sec_type: 0, sec_idx: -1, cid: 7, mode: 0 },
    ];
  }, [strip?.id.track_type, strip?.id.index]);

  useWmsdBatch(wmsdStore, queryItems, 'ovv-ch-focus');

  useEffect(() => {
    if (!wmsdStore || !strip) {
      setMeterSnap(null);
      return;
    }
    const poll = () => {
      const m = wmsdStore.getExtMeter(strip.id);
      if (m) setMeterSnap({ ...m });
    };
    poll();
    const id = window.setInterval(poll, 60);
    return () => window.clearInterval(id);
  }, [wmsdStore, strip?.id.track_type, strip?.id.index]);

  const dsp = useMemo(() => {
    void version;
    if (!strip) return readTrackDspState(null, { track_type: 0, index: 0 });
    return readTrackDspState(wmsdStore, strip.id);
  }, [wmsdStore, strip, version]);

  const rackSlots = useMemo(() => {
    void version;
    if (!strip) return [];
    return readRackSlotsFromStore(wmsdStore, strip.id);
  }, [wmsdStore, strip, version]);

  const customDepsRef = useRef<OverviewCustomWidgetDeps>({
    strip: strip ?? ({ id: { track_type: 0, index: 0 }, name: '', channels: 1 } as StripState),
    rackSlots,
    dsp,
    meterSnap,
    onOpenPlugin,
    onOpenChannel,
    onOp,
  });
  if (strip) {
    customDepsRef.current = {
      strip,
      rackSlots,
      dsp,
      meterSnap,
      onOpenPlugin,
      onOpenChannel,
      onOp,
    };
  }
  const customWidgets = useMemo(() => createOverviewCustomWidgets(customDepsRef), []);

  const binding = useMemo(() => {
    if (!strip) return null;
    void version;
    return createOverviewGuiTreeBinding({
      strip,
      selected: true,
      wmsdStore,
      routeTargets,
      activeRouteKeys: routeSet,
      meterSnap,
      onOp,
      onOpenChannel,
    });
  }, [strip, version, wmsdStore, routeTargets, routeSet, meterSnap, onOp, onOpenChannel]);

  if (!strip || !binding) {
    return <div ref={hostRef} style={{ width: '100%', height: '100%', background: '#0e0e0e' }} />;
  }

  const scaleX = box.w > 0 ? box.w / CH_FOCUS_TOTAL_W : 1;
  const scaleY = box.h > 0 ? box.h / CH_FOCUS_H : 1;
  const fitScale = Math.min(scaleX, scaleY);

  return (
    <div
      ref={hostRef}
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#0c0c0c',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'flex-start',
          width: `${Math.round(CH_FOCUS_TOTAL_W * fitScale)}px`,
          height: `${Math.round(CH_FOCUS_H * fitScale)}px`,
          overflow: 'hidden',
          visibility: box.w > 0 ? 'visible' : 'hidden',
        }}
      >
        <OvvXmlModule
          bundle="OVVInputCh"
          subComp="ovIC"
          binding={binding}
          customWidgets={customWidgets}
          scaleMode="native"
          scale={fitScale}
        />
        <OvvXmlModule
          bundle="OVVRackCh"
          subComp="ovRh"
          binding={binding}
          customWidgets={customWidgets}
          scaleMode="native"
          scale={fitScale}
        />
        <OvvXmlModule
          bundle="OVVDynEqCh"
          subComp="ovDC"
          binding={binding}
          customWidgets={customWidgets}
          scaleMode="native"
          scale={fitScale}
        />
        <OvvXmlModule
          bundle="OVVRouteCh"
          subComp="ovRC"
          binding={binding}
          customWidgets={customWidgets}
          scaleMode="native"
          scale={fitScale}
        />
      </div>
    </div>
  );
});

export default ChFocusBay;
