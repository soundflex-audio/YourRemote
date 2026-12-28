import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { dbToNorm, getContrastText, getLv1PaletteColor } from '../faderCurve';
import type { CustomWidgetRegistry, GuiWidgetComponent } from '../guitree';
import { isAltResetActive } from '../stores/uiStore';
import type { Lv1SkinManifest } from '../lv1Skin';
import {
  EMPTY_PATCH_SNAPSHOT,
  IoPatchMenu,
  formatStripInputCapLabel,
  type PatchChangeRequest,
  type PatchTabId,
} from '../patch';
import {
  CustomLayoutDropdown,
  CustomLayoutSubmenu,
  type CustomSlotContext,
} from './CustomLayoutMenu';
import {
  DuganIemBay,
  DynEqBay,
  RackBay,
  SmallFaderBay,
  normalizeBayMode,
  type OverviewBayMode,
} from '../pages/overview';
import { OvvXmlModule } from '../pages/overview/OvvXmlModule';
import {
  createOverviewCustomWidgets,
  type OverviewCustomWidgetDeps,
} from '../pages/overview/overviewCustomWidgets';
import { createOverviewGuiTreeBinding } from '../pages/overview/overviewGuiTreeBinding';
import {
  trackKey,
  type AuxBusInfo,
  type InternalRoute,
  type MeterReading,
  type MixerOp,
  type PatchSnapshot,
  type RouteTargets,
  type StripState,
  type TopBayMode,
  type TrackId,
} from '../types';
import { useWmsdStoreVersion, type WmsdClientStore } from '../wmsdClient';

export interface ChannelStripProps {
  strip: StripState;
  skin: Lv1SkinManifest;
  selected: boolean;
  isMasterPinned?: boolean;
  topBayMode: TopBayMode | OverviewBayMode;
  midBayMode?: OverviewBayMode;
  lowBayMode?: OverviewBayMode;
  bigFader?: boolean;
  wmsdStore?: WmsdClientStore | null;
  auxBayBuses: AuxBusInfo[];
  allAuxBuses?: AuxBusInfo[];
  flippedAux: AuxBusInfo | null;
  mixBussFlipOverride?: boolean;
  /** Optional callback; Mix Buss toggling is controlled on the Channel page. */
  onToggleMixBussFlip?: (key: string) => void;
  routeSet: Set<string>;
  routes: InternalRoute[];
  stripsMap: Map<string, StripState>;
  routeTargets: RouteTargets;
  rotated90?: boolean;
  stale: boolean;
  pending: boolean;
  onSelect: (key: string) => void;
  onOp: (op: MixerOp) => void;
  onOpenPlugin?: (track: TrackId, slot: number) => void;
  onOpenChannel?: (track: TrackId) => void;
  patch?: PatchSnapshot;
  onRequestPatchChange?: (req: PatchChangeRequest) => void;
  onOpenPatchTab?: (tab: PatchTabId) => void;
  customSlot?: CustomSlotContext | null;
  registerMeter: (key: string, fn: ((m: MeterReading) => void) | null) => void;
}

function getAuxBusesForMode(
  mode: OverviewBayMode,
  auxBayBuses: AuxBusInfo[],
  allAuxBuses?: AuxBusInfo[],
): AuxBusInfo[] {
  const src = allAuxBuses && allAuxBuses.length > 0 ? allAuxBuses : auxBayBuses;
  if (mode === 'fx') {
    return src
      .filter((b) => b.track.track_type === 2)
      .sort((a, b) => a.track.index - b.track.index)
      .slice(0, 8);
  }
  const mons = src
    .filter((b) => b.track.track_type === 25)
    .sort((a, b) => a.track.index - b.track.index);
  if (mode === 'mon1') return mons.slice(0, 8);
  if (mode === 'mon2') return mons.slice(8, 16);
  if (mode === 'mon3') return mons.slice(16, 24);
  return auxBayBuses;
}

/**
 * Official LV1 Channel Strip built 100% from disk `Overview.bundle` (`OVV*.bundle`) XMLs
 * rendered through `WavesGUITreeRenderer` (`OvvXmlModule`):
 * - Header: `OVVInputIO` (94x44)
 * - Bays (Top / Mid / Low): `OVVInput`, `OVVInputMatrix`, `OVVAux`, `OVVRoute`,
 *   `OVVRouteGroup`, `OVVRouteMain`, `OVVRack`, `OVVDynEq`, `OVVFaderDim`, `OVVDugan`, `OVVNx`
 * - Name Strip: `OVVStripPanel` (94x45)
 * - Lower Stage: `OVVFaderLarge` / `OVVFaderMaster` (94x606) OR 2x 276px Bays + `OVVCue` (94x54)
 *
 * Uses a single `registerMeter` callback fanned out locally to a Set so every 33 Hz
 * meter leg updates DOM refs directly with zero React re-renders.
 */
export const ChannelStrip = React.memo(function ChannelStrip({
  strip,
  skin,
  selected,
  isMasterPinned = false,
  topBayMode,
  midBayMode = 'input',
  lowBayMode = 'small-fader',
  bigFader = true,
  wmsdStore = null,
  auxBayBuses,
  allAuxBuses,
  flippedAux,
  mixBussFlipOverride,
  routeSet,
  stripsMap,
  routeTargets,
  rotated90 = false,
  stale,
  pending,
  onSelect,
  onOp,
  onOpenPlugin,
  onOpenChannel,
  patch,
  onRequestPatchChange,
  onOpenPatchTab,
  customSlot = null,
  registerMeter,
}: ChannelStripProps) {
  const version = useWmsdStoreVersion(wmsdStore, strip.id);
  const tk = trackKey(strip.id);
  const isMaster =
    isMasterPinned ||
    strip.id.track_type === 3 ||
    strip.id.track_type === 4 ||
    strip.id.track_type === 5;
  const isMatrixStrip = strip.id.track_type === 7;
  const mixBussActive =
    mixBussFlipOverride !== undefined ? mixBussFlipOverride : Boolean(strip.mix_buss_mode);

  const [matrixViewTab, setMatrixViewTab] = useState(0);

  // Single 33 Hz meter subscription per strip, fanned out to all mounted OVV meter widgets
  const meterListenersRef = useRef<Set<(m: MeterReading) => void>>(new Set());
  useEffect(() => {
    const dispatch = (m: MeterReading) => {
      for (const fn of meterListenersRef.current) fn(m);
    };
    registerMeter(tk, dispatch);
    return () => registerMeter(tk, null);
  }, [tk, registerMeter]);

  const subscribeStripMeter = useCallback((cb: (m: MeterReading) => void) => {
    meterListenersRef.current.add(cb);
    return () => {
      meterListenersRef.current.delete(cb);
    };
  }, []);

  // Forward multi-subscriber registration to SmallFaderBay with leak-free slot cleanup
  const smallMeterBySlotRef = useRef<Map<string, (m: MeterReading) => void>>(new Map());
  const makeSmallMeterRegistrar = useCallback(
    (slotKey: string) => (_key: string, fn: ((m: MeterReading) => void) | null) => {
      const prev = smallMeterBySlotRef.current.get(slotKey);
      if (prev) {
        meterListenersRef.current.delete(prev);
        smallMeterBySlotRef.current.delete(slotKey);
      }
      if (fn) {
        smallMeterBySlotRef.current.set(slotKey, fn);
        meterListenersRef.current.add(fn);
      }
    },
    [],
  );
  const registerTopSmallMeter = useMemo(() => makeSmallMeterRegistrar('top'), [makeSmallMeterRegistrar]);
  const registerMidSmallMeter = useMemo(() => makeSmallMeterRegistrar('mid'), [makeSmallMeterRegistrar]);
  const registerLowSmallMeter = useMemo(() => makeSmallMeterRegistrar('low'), [makeSmallMeterRegistrar]);

  const normTop = normalizeBayMode(topBayMode);
  const normMid = normalizeBayMode(midBayMode);
  const normLow = normalizeBayMode(lowBayMode);
  const showTopBay = normTop !== 'off';

  const layout = skin.layout;
  const inputIoH = `${layout.input_io_h}px`;
  const bayH = `${layout.input_h}px`;
  const stripPanelH = `${layout.strip_panel_h}px`;
  const faderLargeH = `${layout.fader_large_h}px`;
  const footerCueH = '54px';

  // Build shared strip-level binding + custom widget registry (one per strip render)
  const makeBinding = useCallback(
    (bayAuxBuses?: ReadonlyArray<AuxBusInfo>) => {
      const inner = createOverviewGuiTreeBinding({
        strip,
        selected,
        wmsdStore,
        auxBusesForBay: bayAuxBuses,
        flippedAux,
        mixBussActive,
        routeTargets,
        activeRouteKeys: routeSet,
        patch,
        subscribeStripMeter,
        matrixViewTab,
        onMatrixViewTabChange: setMatrixViewTab,
        onOp,
        onSelect,
        onOpenChannel,
      });
      return {
        ...inner,
        getDefaultValue: (key: string) => {
          if (key === 'Fader') return dbToNorm(0);
          if (key === 'Ovv Pan' || key === 'PanArc') return 0.5;
          if (key.includes('Trim')) return dbToNorm(0);
          if (key.includes('Gain')) return 0;
          return inner.getDefaultValue?.(key);
        },
        onAction: (key: string, payload?: unknown) => {
          if ((payload as { reset?: boolean } | undefined)?.reset) {
            onSelect(tk);
          }
          inner.onAction?.(key, payload);
        },
      };
    },
    [
      strip,
      selected,
      wmsdStore,
      flippedAux,
      mixBussActive,
      routeTargets,
      routeSet,
      patch,
      subscribeStripMeter,
      matrixViewTab,
      onOp,
      onSelect,
      onOpenChannel,
      tk,
      version,
    ],
  );

  const baseBinding = useMemo(() => makeBinding(auxBayBuses), [makeBinding, auxBayBuses]);

  // Interactive OVVInputIO cap selectors (InSrc L / InSrc R) opening IoPatchMenu
  const inputIoDepsRef = useRef({
    strip,
    patch: patch ?? EMPTY_PATCH_SNAPSHOT,
    stripsMap,
    onSelect,
    onRequestPatchChange,
    onOpenPatchTab,
    customSlot,
  });
  inputIoDepsRef.current = {
    strip,
    patch: patch ?? EMPTY_PATCH_SNAPSHOT,
    stripsMap,
    onSelect,
    onRequestPatchChange,
    onOpenPatchTab,
    customSlot,
  };

  const inputIoCustomWidgets = useMemo<CustomWidgetRegistry>(() => {
    const makeInSrcWidget = (leg: 0 | 1): GuiWidgetComponent => {
      const InSrcWidget: GuiWidgetComponent = ({ controller }) => {
        const deps = inputIoDepsRef.current;
        const st = deps.strip;
        const isStereo = st.channels >= 2;
        const activeBank: 0 | 1 = st.input?.bank === 1 ? 1 : 0;
        const hasHwInput = st.id.track_type === 0 || st.id.track_type === 8;
        const stripColor = getLv1PaletteColor(st.color_index);
        const textColor = getContrastText(stripColor);

        if (!hasHwInput) {
          if (leg !== 0 || !deps.customSlot) return null;
          return (
            <CustomLayoutDropdown ctx={deps.customSlot} currentTrack={st.id}>
              <button
                type="button"
                className="yr-ovv-insrc-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  deps.onSelect(trackKey(st.id));
                }}
                style={{
                  left: 0,
                  top: '2px',
                  width: `${controller.rect.w || 94}px`,
                  height: '40px',
                  zIndex: controller.zIndex + 2,
                  color: textColor,
                  fontSize: '12px',
                  justifyContent: 'flex-end',
                  paddingRight: '6px',
                }}
                aria-label="Custom Layout Menu"
              >
                <span className="yr-ovv-insrc-caret" aria-hidden="true">▾</span>
              </button>
            </CustomLayoutDropdown>
          );
        }
        if (leg === 1 && !isStereo) return null;

        const label = formatStripInputCapLabel(deps.patch, st.id, activeBank, leg);
        const allStrips = Array.from(deps.stripsMap.values());
        const topPx = leg === 0 ? 2 : 22;
        const heightPx = 20;

        return (
          <IoPatchMenu
            mode="input"
            snapshot={deps.patch}
            strips={allStrips}
            track={st.id}
            trackChannels={st.channels}
            bank={activeBank}
            leg={leg}
            onRequestPatchChange={deps.onRequestPatchChange}
            onOpenPatchTab={deps.onOpenPatchTab}
            extraMenuContent={
              deps.customSlot ? (
                <CustomLayoutSubmenu ctx={deps.customSlot} currentTrack={st.id} />
              ) : undefined
            }
            side="bottom"
            align="start"
          >
            <button
              type="button"
              className="yr-ovv-insrc-btn"
              onClick={(e) => {
                e.stopPropagation();
                deps.onSelect(trackKey(st.id));
              }}
              style={{
                left: 0,
                top: `${topPx}px`,
                width: `${controller.rect.w || 94}px`,
                height: `${heightPx}px`,
                zIndex: controller.zIndex + 2,
                color: textColor,
                fontSize: '12px',
              }}
            >
              <span className="yr-ovv-insrc-text">{label}</span>
              <span className="yr-ovv-insrc-caret" aria-hidden="true">▾</span>
            </button>
          </IoPatchMenu>
        );
      };
      return InSrcWidget;
    };

    return {
      'OVVInputIO::InSrc L': makeInSrcWidget(0),
      'OVVInputIO::InSrc R': makeInSrcWidget(1),
    };
  }, []);

  const makeAuxWidgetsRef = useRef<OverviewCustomWidgetDeps>({
    strip,
    rackSlots: [],
    dsp: {
      hasF2: false,
      f2Bypassed: true,
      hpf: undefined,
      lpf: undefined,
      hasD5: false,
      d5Bypassed: true,
      dyn: { bypassed: true },
      hasQ4: false,
      q4Bypassed: true,
      bands: [],
    },
    meterSnap: null,
    auxBusesForBay: auxBayBuses,
    onOpenPlugin,
    onOpenChannel,
    onOp,
  });
  makeAuxWidgetsRef.current = {
    ...makeAuxWidgetsRef.current,
    strip,
    auxBusesForBay: auxBayBuses,
    onOpenPlugin,
    onOpenChannel,
    onOp,
  };
  const baseCustomWidgets = useMemo(() => createOverviewCustomWidgets(makeAuxWidgetsRef), []);

  const renderBay = (mode: OverviewBayMode, slotKey: 'top' | 'mid' | 'low') => {
    if (mode === 'off' || mode === 'ch-focus') {
      return <OvvXmlModule bundle="OVVEmpty" subComp="ovEB" binding={baseBinding} scaleMode="native" scale={1} />;
    }
    if (mode === 'rack') {
      return (
        <RackBay
          strip={strip}
          skin={skin}
          wmsdStore={wmsdStore}
          selected={selected}
          onOpenPlugin={onOpenPlugin}
          onSelect={onSelect}
        />
      );
    }
    if (mode === 'dyn-eq') {
      return (
        <DynEqBay
          strip={strip}
          skin={skin}
          wmsdStore={wmsdStore}
          selected={selected}
          onOpenChannel={onOpenChannel}
          onSelect={onSelect}
        />
      );
    }
    if (mode === 'small-fader') {
      return (
        <SmallFaderBay
          strip={strip}
          skin={skin}
          selected={selected}
          flippedAux={flippedAux}
          mixBussActive={mixBussActive}
          rotated90={rotated90}
          stale={stale}
          onSelect={onSelect}
          onOp={onOp}
          registerMeter={
            slotKey === 'top'
              ? registerTopSmallMeter
              : slotKey === 'mid'
                ? registerMidSmallMeter
                : registerLowSmallMeter
          }
        />
      );
    }
    if (mode === 'dugan' || mode === 'iem') {
      return (
        <DuganIemBay
          mode={mode}
          strip={strip}
          skin={skin}
          wmsdStore={wmsdStore}
          selected={selected}
          rotated90={rotated90}
          onOpenPlugin={onOpenPlugin}
          onSelect={onSelect}
        />
      );
    }
    if (mode === 'input') {
      if (isMatrixStrip) {
        return (
          <OvvXmlModule
            bundle="OVVInputMatrix"
            subComp="ovIM"
            binding={baseBinding}
            customWidgets={baseCustomWidgets}
            scaleMode="native"
            scale={1}
          />
        );
      }
      return <OvvXmlModule bundle="OVVInput" subComp="ovIn" binding={baseBinding} scaleMode="native" scale={1} />;
    }
    if (mode === 'group-route') {
      return (
        <OvvXmlModule bundle="OVVRouteGroup" subComp="ovRG" binding={baseBinding} scaleMode="native" scale={1} />
      );
    }
    if (mode === 'main-route') {
      return (
        <OvvXmlModule bundle="OVVRouteMain" subComp="ovRM" binding={baseBinding} scaleMode="native" scale={1} />
      );
    }
    // Aux modes: 'fx' | 'mon1' | 'mon2' | 'mon3'
    const bayBuses = getAuxBusesForMode(mode, auxBayBuses, allAuxBuses);
    const auxBinding = makeBinding(bayBuses);
    return (
      <AuxBayWrapper
        key={slotKey}
        strip={strip}
        bayBuses={bayBuses}
        binding={auxBinding}
        onOp={onOp}
        onOpenChannel={onOpenChannel}
      />
    );
  };

  return (
    <div
      className={`lv1-strip ${selected ? 'selected' : ''} ${pending ? 'pending' : ''} ${stale ? 'stale' : ''}`}
      style={{
        width: `${layout.strip_w}px`,
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        position: 'relative',
        flexShrink: 0,
        userSelect: 'none',
        overflow: 'hidden',
      }}
      onClick={() => onSelect(tk)}
    >
      {/* 1. Top IO Cap (44px) + Top Bay (276px) */}
      {showTopBay && (
        <>
          <div style={{ width: '100%', height: inputIoH, flexShrink: 0, overflow: 'hidden' }}>
            <OvvXmlModule
              bundle="OVVInputIO"
              subComp="ovII"
              binding={baseBinding}
              customWidgets={inputIoCustomWidgets}
              scaleMode="native"
              scale={1}
            />
          </div>
          <div style={{ width: '100%', height: bayH, flexShrink: 0, overflow: 'hidden' }}>
            {renderBay(normTop, 'top')}
          </div>
        </>
      )}

      {/* 2. Strip Name & Indicators Panel (45px) */}
      <div
        style={{ width: '100%', height: stripPanelH, flexShrink: 0, overflow: 'hidden' }}
        onDoubleClick={(e) => {
          if (isAltResetActive(e)) return;
          // Double-clicking the lower sub-bar of OVVStripPanel opens the Channel page
          const rect = e.currentTarget.getBoundingClientRect();
          if (e.clientY - rect.top > rect.height * 0.56) {
            e.stopPropagation();
            onSelect(tk);
            onOpenChannel?.(strip.id);
          }
        }}
      >
        <OvvXmlModule
          bundle="OVVStripPanel"
          subComp="ovSP"
          binding={baseBinding}
          scaleMode="native"
          scale={1}
        />
      </div>

      {/* 3. Lower Stage: Big Fader (606px) OR Mid (276) + Low (276) + Cue Footer (54) = 606px */}
      {bigFader ? (
        <div style={{ width: '100%', height: faderLargeH, flexShrink: 0, overflow: 'hidden' }}>
          <OvvXmlModule
            bundle={isMaster ? 'OVVFaderMaster' : 'OVVFaderLarge'}
            subComp={isMaster ? 'ovFM' : 'ovFL'}
            binding={baseBinding}
            scaleMode="native"
            scale={1}
          />
        </div>
      ) : (
        <>
          <div style={{ width: '100%', height: bayH, flexShrink: 0, overflow: 'hidden' }}>
            {renderBay(normMid, 'mid')}
          </div>
          <div style={{ width: '100%', height: bayH, flexShrink: 0, overflow: 'hidden' }}>
            {renderBay(normLow, 'low')}
          </div>
          <div style={{ width: '100%', height: footerCueH, flexShrink: 0, overflow: 'hidden' }}>
            <OvvXmlModule
              bundle="OVVCue"
              subComp="ovCu"
              binding={baseBinding}
              scaleMode="native"
              scale={1}
            />
          </div>
        </>
      )}
    </div>
  );
});

const AuxBayWrapper = React.memo(function AuxBayWrapper({
  strip,
  bayBuses,
  binding,
  onOp,
  onOpenChannel,
}: {
  strip: StripState;
  bayBuses: AuxBusInfo[];
  binding: ReturnType<typeof createOverviewGuiTreeBinding>;
  onOp: (op: MixerOp) => void;
  onOpenChannel?: (track: TrackId) => void;
}) {
  const depsRef = useRef<OverviewCustomWidgetDeps>({
    strip,
    rackSlots: [],
    dsp: {
      hasF2: false,
      f2Bypassed: true,
      hpf: undefined,
      lpf: undefined,
      hasD5: false,
      d5Bypassed: true,
      dyn: { bypassed: true },
      hasQ4: false,
      q4Bypassed: true,
      bands: [],
    },
    meterSnap: null,
    auxBusesForBay: bayBuses,
    onOp,
    onOpenChannel,
  });
  depsRef.current = { ...depsRef.current, strip, auxBusesForBay: bayBuses, onOp, onOpenChannel };
  const customWidgets = useMemo(() => createOverviewCustomWidgets(depsRef), []);

  return (
    <OvvXmlModule
      bundle="OVVAux"
      subComp="ovAu"
      binding={binding}
      customWidgets={customWidgets}
      scaleMode="native"
      scale={1}
    />
  );
});

const EMPTY_BINDING = {
  getValue: () => 0,
  getDisplay: () => '',
  setValue: () => {},
};

export interface EmptyChannelSlotProps {
  skin: Lv1SkinManifest;
  showTopBay: boolean;
  bigFader?: boolean;
  customSlot?: CustomSlotContext | null;
}

/** Official LV1 empty strip column rendered directly from `OVVEmpty.bundle` (`ovEA`..`ovEE`). */
export const EmptyChannelSlot = React.memo(function EmptyChannelSlot({
  skin,
  showTopBay,
  bigFader = true,
  customSlot = null,
}: EmptyChannelSlotProps) {
  const layout = skin.layout;

  return (
    <div
      className="lv1-strip lv1-strip-empty"
      style={{
        width: `${layout.strip_w}px`,
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
        overflow: 'hidden',
      }}
    >
      {showTopBay && (
        <>
          <div style={{ width: '100%', height: `${layout.input_io_h}px`, flexShrink: 0, position: 'relative' }}>
            <OvvXmlModule bundle="OVVEmpty" subComp="ovEA" binding={EMPTY_BINDING} scaleMode="native" scale={1} />
            {customSlot && (
              <CustomLayoutDropdown ctx={customSlot} currentTrack={null}>
                <button
                  type="button"
                  className="yr-custom-empty-cap-btn"
                  aria-label={`Assign Custom Slot ${customSlot.slot + 1}`}
                >
                  <span aria-hidden="true">⌄</span>
                </button>
              </CustomLayoutDropdown>
            )}
          </div>
          <div style={{ width: '100%', height: `${layout.input_h}px`, flexShrink: 0 }}>
            <OvvXmlModule bundle="OVVEmpty" subComp="ovEB" binding={EMPTY_BINDING} scaleMode="native" scale={1} />
          </div>
        </>
      )}
      <div style={{ width: '100%', height: `${layout.strip_panel_h}px`, flexShrink: 0 }}>
        <OvvXmlModule bundle="OVVEmpty" subComp="ovEC" binding={EMPTY_BINDING} scaleMode="native" scale={1} />
      </div>
      {bigFader ? (
        <div style={{ width: '100%', height: `${layout.fader_large_h}px`, flexShrink: 0 }}>
          <OvvXmlModule bundle="OVVEmpty" subComp="ovED" binding={EMPTY_BINDING} scaleMode="native" scale={1} />
        </div>
      ) : (
        <>
          <div style={{ width: '100%', height: `${layout.input_h}px`, flexShrink: 0 }}>
            <OvvXmlModule bundle="OVVEmpty" subComp="ovEB" binding={EMPTY_BINDING} scaleMode="native" scale={1} />
          </div>
          <div style={{ width: '100%', height: `${layout.input_h}px`, flexShrink: 0 }}>
            <OvvXmlModule bundle="OVVEmpty" subComp="ovEB" binding={EMPTY_BINDING} scaleMode="native" scale={1} />
          </div>
          <div style={{ width: '100%', height: '54px', flexShrink: 0 }}>
            <OvvXmlModule bundle="OVVEmpty" subComp="ovEE" binding={EMPTY_BINDING} scaleMode="native" scale={1} />
          </div>
        </>
      )}
    </div>
  );
});
