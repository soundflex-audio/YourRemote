import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  WavesGUITreeRenderer,
  ensureBundleSprites,
  getCachedBundleXml,
  loadBundleXml,
  parseGuiXml,
  parseParamXml,
  type ParsedGuiTree,
  type ParsedParamTable,
} from '../../guitree';
import { useZipAssetsVersion } from '../../lv1Skin';
import {
  resolvePluginRenderer,
  selectComponentForViewMode,
  type PluginViewMode,
} from '../../plugins';
import {
  trackKey,
  type AuxBusInfo,
  type MeterExtReading,
  type MixerOp,
  type PatchSnapshot,
  type RouteTargets,
  type StripState,
  type TrackId,
} from '../../types';
import {
  EMPTY_PATCH_SNAPSHOT,
  type PatchChangeRequest,
  type PatchTabId,
} from '../../patch';
import {
  usePluginParams,
  useWmsdBatch,
  useWmsdStoreVersion,
  wmsdKey,
  type WmsdClientStore,
} from '../../wmsdClient';
import { readTrackDspState } from '../overview/DynEqBay';
import {
  createChannelCustomWidgets,
  type ChannelCustomWidgetDeps,
} from './channelCustomWidgets';
import {
  buildChannelWmsdQueryItems,
  createChannelGuiTreeBinding,
  type RackSlotSummary,
} from './channelGuiTreeBinding';
import {
  EMO_TRACK_VIEW_H,
  EMO_TRACK_VIEW_W,
  MOBILE_CHANNEL_ZONES,
  PLUGIN_VIEWER_RECT,
  sliceEmoTrackZone,
  trackToEmoTrackSubComp,
  transformEmoTrackTree,
  type MobileChannelZoneId,
} from './channelSubComp';
import { WaveSystemToolbar, type WaveSystemPresetItem } from './WaveSystemToolbar';
import type { PluginPresetState } from '../../types';
import './channel.css';

export interface ChannelPageProps {
  strips: StripState[];
  selectedTrack: TrackId | null;
  onSelectTrack: (track: TrackId) => void;
  wmsdStore: WmsdClientStore | null;
  auxBuses: AuxBusInfo[];
  routeTargets: RouteTargets;
  activeRouteKeys: ReadonlySet<string>;
  muteGroups: boolean[];
  onOp: (op: MixerOp) => void;
  /** Strictly web-local Mix Buss override (FX tt=2 & Monitor tt=25 ONLY — never written to LV1) */
  mixBussFlipOverride?: boolean;
  onToggleMixBussFlip?: (trackKeyStr: string) => void;
  /** Optional callback to subscribe selected track to v2 extended meters (Input + GR) */
  onSubscribeExtMeters?: (tracks: TrackId[]) => void;
  /** External request from Overview/Mixer to open a specific Rack slot inline inside Channel */
  requestedPlugin?: { track: TrackId; slot: number; seq: number } | null;
  /** Notify parent route state whenever the active inline plugin slot changes */
  onPluginSlotChange?: (slot: number | null) => void;
  patch?: PatchSnapshot;
  onRequestPatchChange?: (req: PatchChangeRequest) => void;
  onOpenPatchTab?: (tab: PatchTabId) => void;
}



const emoTrackBaseTreeCache = new Map<string, ParsedGuiTree>();
const emoTrackParamCache = new Map<string, ParsedParamTable>();



function stripCanSendTo(strip: StripState, bus: AuxBusInfo): boolean {
  if (strip.id.track_type !== 0 && strip.id.track_type !== 1 && strip.id.track_type !== 2) {
    return false;
  }
  return !(strip.id.track_type === bus.track.track_type && strip.id.index === bus.track.index);
}

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 780 : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 780px)');
    const onChange = () => setIsMobile(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isMobile;
}

export const ChannelPage: React.FC<ChannelPageProps> = ({
  strips,
  selectedTrack,
  onSelectTrack,
  wmsdStore,
  auxBuses,
  routeTargets,
  activeRouteKeys,
  muteGroups,
  onOp,
  mixBussFlipOverride,
  onToggleMixBussFlip,
  onSubscribeExtMeters,
  requestedPlugin,
  onPluginSlotChange,
  patch,
  onRequestPatchChange,
  onOpenPatchTab,
}) => {
  const effectivePatch = patch ?? EMPTY_PATCH_SNAPSHOT;
  const zipVersion = useZipAssetsVersion();
  const wmsdVersion = useWmsdStoreVersion(wmsdStore);
  const isMobile = useIsMobileViewport();

  const [mobileZone, setMobileZone] = useState<MobileChannelZoneId>('input');
  const [selectedPluginSlot, setSelectedPluginSlot] = useState<number | null>(() =>
    requestedPlugin && selectedTrack && trackKey(requestedPlugin.track) === trackKey(selectedTrack)
      ? requestedPlugin.slot
      : null,
  );
  const [inlineViewMode, setInlineViewMode] = useState<PluginViewMode>('native');
  const [auxPage, setAuxPage] = useState<number>(0);
  const [outputListOpen, setOutputListOpen] = useState<boolean>(false);
  const [inputListOpen, setInputListOpen] = useState<boolean>(false);
  const [localMixBussFlips, setLocalMixBussFlips] = useState<Record<string, boolean>>({});
  const [meterSnap, setMeterSnap] = useState<MeterExtReading | null>(null);

  // Raw EMO-Track XML documents — initialize synchronously from preloaded xmlCache to eliminate mount flash
  const [rawDocs, setRawDocs] = useState<{
    guiXml: string | null;
    paramXml: string | null;
    loaded: boolean;
    failed: boolean;
  }>(() => {
    const guiXml = getCachedBundleXml('emo-track', 'EMO-Track', 'GUIXML.xml') ?? null;
    const paramXml = getCachedBundleXml('emo-track', 'EMO-Track', 'ParamXML.xml') ?? null;
    return { guiXml, paramXml, loaded: Boolean(guiXml), failed: false };
  });

  // Measure desktop XML stage synchronously before paint for zero-flash 1920x984 fitScale alignment
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  useEffect(() => {
    void ensureBundleSprites('emo-track', 'EMO-Track');
    if (rawDocs.loaded && rawDocs.guiXml) return;
    let cancelled = false;
    void (async () => {
      const [guiXml, paramXml] = await Promise.all([
        loadBundleXml('emo-track', 'EMO-Track', 'GUIXML.xml'),
        loadBundleXml('emo-track', 'EMO-Track', 'ParamXML.xml'),
      ]);
      if (cancelled) return;
      if (!guiXml) {
        setRawDocs({ guiXml: null, paramXml: null, loaded: true, failed: true });
      } else {
        setRawDocs({ guiXml, paramXml, loaded: true, failed: false });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [rawDocs.loaded, rawDocs.guiXml]);

  const currentIdx = useMemo(() => {
    if (strips.length === 0) return -1;
    if (!selectedTrack) return 0;
    const key = trackKey(selectedTrack);
    const hit = strips.findIndex((s) => trackKey(s.id) === key);
    return hit >= 0 ? hit : 0;
  }, [strips, selectedTrack]);

  const strip = currentIdx >= 0 ? strips[currentIdx] : null;
  const hasXmlStage = Boolean(strip) && !rawDocs.failed;

  useLayoutEffect(() => {
    if (!hasXmlStage) return;
    const el = stageRef.current;
    if (!el) return;
    // Measure exact content-box synchronously (matching ResizeObserver contentRect so
    // initial pre-paint scale never overshoots by stage padding and shrinks on frame 2).
    const measureNow = () => {
      const cs = window.getComputedStyle(el);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const w = el.clientWidth - padX;
      const h = el.clientHeight - padY;
      if (w > 0 && h > 0) {
        setStageSize((prev) =>
          Math.abs(prev.w - w) < 0.5 && Math.abs(prev.h - h) < 0.5 ? prev : { w, h },
        );
      }
    };
    measureNow();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measureNow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasXmlStage]);
  const currentKey = strip ? trackKey(strip.id) : '';
  const subComp = strip ? trackToEmoTrackSubComp(strip.id) : 'MCCH';
  const isStereo = (strip?.channels ?? 1) >= 2;
  const inputBank = strip?.input?.bank === 1 ? 1 : 0;
  const isMixBussCapable = strip?.id.track_type === 2 || strip?.id.track_type === 25;
  const mixBussActive = isMixBussCapable
    ? (mixBussFlipOverride ?? localMixBussFlips[currentKey] ?? Boolean(strip?.mix_buss_mode))
    : false;

  // Sync requested plugin jump from Overview/Mixer or reset inline plugin view on manual track switch
  const lastHandledReqSeqRef = useRef<number>(-1);
  const pendingReqSlotRef = useRef<number | null>(null);
  const prevTrackKeyRef = useRef<string>(currentKey);
  useEffect(() => {
    const trackChanged = prevTrackKeyRef.current !== currentKey;
    prevTrackKeyRef.current = currentKey;

    if (
      requestedPlugin &&
      requestedPlugin.seq !== lastHandledReqSeqRef.current &&
      trackKey(requestedPlugin.track) === currentKey
    ) {
      lastHandledReqSeqRef.current = requestedPlugin.seq;
      pendingReqSlotRef.current = requestedPlugin.slot;
      setSelectedPluginSlot(requestedPlugin.slot);
      setMobileZone('input');
      setOutputListOpen(false);
      setInputListOpen(false);
      if (trackChanged) setAuxPage(0);
      return;
    }

    if (trackChanged) {
      pendingReqSlotRef.current = null;
      setSelectedPluginSlot(null);
      setOutputListOpen(false);
      setInputListOpen(false);
      setAuxPage(0);
    }
  }, [currentKey, requestedPlugin]);

  useEffect(() => {
    if (!strip) return;
    if (
      requestedPlugin &&
      requestedPlugin.seq !== lastHandledReqSeqRef.current &&
      trackKey(requestedPlugin.track) === currentKey
    ) {
      return;
    }
    if (pendingReqSlotRef.current !== null && selectedPluginSlot !== pendingReqSlotRef.current) {
      return;
    }
    pendingReqSlotRef.current = null;
    onPluginSlotChange?.(selectedPluginSlot);
  }, [strip, currentKey, requestedPlugin, selectedPluginSlot, onPluginSlotChange]);

  // Subscribe selected track to 33 Hz v2 extended meters (Output + Input + GR)
  useEffect(() => {
    if (!strip || !onSubscribeExtMeters) return;
    onSubscribeExtMeters([strip.id]);
  }, [strip?.id.track_type, strip?.id.index, onSubscribeExtMeters]);

  // Poll live ext meters from WmsdClientStore at 25 Hz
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
    const id = window.setInterval(poll, 40);
    return () => window.clearInterval(id);
  }, [wmsdStore, strip?.id.track_type, strip?.id.index]);

  const eligibleAuxBuses = useMemo(
    () => (strip ? auxBuses.filter((bus) => stripCanSendTo(strip, bus)) : []),
    [strip, auxBuses],
  );

  // Batch-query selected track's live WMSD state (Input, Filter, DYN, EQ, Rack 8 slots, Latency, Aux Tap Points)
  const channelQueryItems = useMemo(
    () => (strip ? buildChannelWmsdQueryItems(strip.id, eligibleAuxBuses) : []),
    [strip?.id.track_type, strip?.id.index, eligibleAuxBuses],
  );

  const { values: wmsdMap } = useWmsdBatch(
    wmsdStore,
    channelQueryItems,
    strip ? `channel:${strip.id.track_type}:${strip.id.index}` : undefined,
  );

  // Fetch native LV1 GetCtrlProps (min/max/num_steps) once per selected track for group=1/2/3
  // so mode=0 writes and normalized readbacks match LV1's exact state range.
  useEffect(() => {
    if (!wmsdStore || !strip) return;
    const dspAddrs = channelQueryItems
      .filter((it) => it.group === 1 || it.group === 2 || it.group === 3)
      .map((it) => ({
        tt: it.tt,
        track: it.track,
        group: it.group,
        sec_type: it.sec_type,
        sec_idx: it.sec_idx,
        cid: it.cid,
      }));
    if (dspAddrs.length === 0) return;
    const run = () => {
      if (!wmsdStore.isConnected()) return;
      void wmsdStore.batchGetProps(dspAddrs).catch(() => {});
    };
    run();
    return wmsdStore.onReconnect(run);
  }, [wmsdStore, strip?.id.track_type, strip?.id.index, channelQueryItems]);

  const readWmsd = useCallback(
    (group: number, secType: number, cid: number) => {
      if (!strip) return undefined;
      return wmsdMap.get(
        wmsdKey({
          tt: strip.id.track_type,
          track: strip.id.index,
          group,
          sec_type: secType,
          sec_idx: -1,
          cid,
        }),
      );
    },
    [strip, wmsdMap],
  );

  // Build 8 rack slot summaries
  const rackSlots = useMemo<RackSlotSummary[]>(() => {
    if (!strip) return [];
    return Array.from({ length: 8 }, (_, slot) => {
      const hasContents = (readWmsd(4, slot, 0)?.value ?? 0) >= 0.5;
      const populatedEntry = readWmsd(4, slot, 1);
      const bypassEntry = readWmsd(4, slot, 3);
      const disableEntry = readWmsd(4, slot, 4);
      const nameEntry = readWmsd(4, slot, 6);
      const roleEntry = readWmsd(4, slot, 21);

      const name = nameEntry?.text || readWmsd(4, slot, 0)?.text || '';
      const subcompStr = populatedEntry?.text || '';
      const populated = hasContents || Boolean(name);
      return {
        slot,
        populated,
        name,
        subcomp: subcompStr,
        bypassed: Boolean(bypassEntry?.ok && bypassEntry.value >= 0.5),
        disabled: Boolean(disableEntry?.ok && disableEntry.value >= 0.5),
        role: roleEntry?.ok ? Math.round(roleEntry.value) : 0,
      };
    });
  }, [strip, readWmsd]);

  const activeRackSlot =
    selectedPluginSlot !== null ? rackSlots[selectedPluginSlot] ?? null : null;
  const pluginViewOpen = selectedPluginSlot !== null;
  const isGeqPluginActive = Boolean(
    pluginViewOpen && activeRackSlot && /\bgeq\b/i.test(activeRackSlot.name),
  );

  // Live built-in DSP state (F2/D5/Q4) for EQ Graph / DYN Graph / DeEsser Graph
  const dspState = useMemo(() => {
    void wmsdMap;
    void wmsdVersion;
    if (!strip) return readTrackDspState(null, { track_type: 0, index: 0 });
    return readTrackDspState(wmsdStore, strip.id);
  }, [wmsdStore, strip, wmsdMap, wmsdVersion]);

  // Enumerate params for the active inline rack slot as soon as a slot is selected
  const inlineParamRes = usePluginParams(
    pluginViewOpen ? wmsdStore : null,
    strip?.id ?? null,
    pluginViewOpen ? selectedPluginSlot : null,
  );

  const inlineResolved = useMemo(() => {
    void zipVersion;
    if (selectedPluginSlot === null) return null;
    const resolvedName = inlineParamRes.data?.pluginName || activeRackSlot?.name || '';
    if (!resolvedName && !activeRackSlot?.populated) return null;
    return resolvePluginRenderer(
      resolvedName,
      inlineParamRes.data?.subcomp || activeRackSlot?.subcomp || '',
      activeRackSlot?.role ?? 0,
    );
  }, [selectedPluginSlot, activeRackSlot, inlineParamRes.data, zipVersion]);

  useEffect(() => {
    if (!inlineResolved) return;
    setInlineViewMode(inlineResolved.hasNativeSkin ? 'native' : 'pagetable');
  }, [currentKey, selectedPluginSlot, inlineResolved?.hasNativeSkin]);

  const slotRevision = strip && selectedPluginSlot !== null
    ? wmsdStore?.getSlotRevision(strip.id, selectedPluginSlot) : undefined;

  // Native LV1 plugin preset list, current preset name, and Setup A/B state
  const [presetState, setPresetState] = useState<PluginPresetState | null>(null);
  const presetRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (presetRefreshTimerRef.current !== null) {
      clearTimeout(presetRefreshTimerRef.current);
      presetRefreshTimerRef.current = null;
    }
    if (!pluginViewOpen || !wmsdStore || !strip || selectedPluginSlot === null || slotRevision === null) {
      setPresetState(null);
      return;
    }
    let cancelled = false;
    setPresetState(null);
    void wmsdStore
      .getPluginPresets(strip.id, selectedPluginSlot)
      .then((st) => {
        if (!cancelled) setPresetState(st);
      })
      .catch(() => {
        if (!cancelled) setPresetState(null);
      });
    return () => {
      cancelled = true;
      if (presetRefreshTimerRef.current !== null) {
        clearTimeout(presetRefreshTimerRef.current);
        presetRefreshTimerRef.current = null;
      }
    };
  }, [pluginViewOpen, wmsdStore, currentKey, selectedPluginSlot, slotRevision]);

  const scheduleInlinePluginRefresh = useCallback(
    (trackId: TrackId, slot: number) => {
      if (!wmsdStore) return;
      if (presetRefreshTimerRef.current !== null) {
        clearTimeout(presetRefreshTimerRef.current);
      }
      presetRefreshTimerRef.current = setTimeout(() => {
        presetRefreshTimerRef.current = null;
        void wmsdStore.enumPluginParams(trackId, slot).catch(() => {});
        void wmsdStore
          .getPluginPresets(trackId, slot)
          .then((fresh) => {
            setPresetState((prev) =>
              fresh.presets.length > 0 || !prev
                ? fresh
                : { ...fresh, presets: prev.presets },
            );
          })
          .catch(() => {});
      }, 140);
    },
    [wmsdStore],
  );

  const toolbarPresetItems = useMemo<WaveSystemPresetItem[] | undefined>(() => {
    if (!presetState?.presets?.length) return undefined;
    return presetState.presets.map((p) => ({
      id: `${p.section}:${p.index}:${p.name}`,
      label: p.name,
      group: p.section,
    }));
  }, [presetState]);

  const parsedCurrentPreset = useMemo(() => {
    const raw = presetState?.current_preset?.trim() ?? '';
    if (!raw) return { name: undefined as string | undefined, dirty: false };
    const dirty = raw.endsWith('*');
    const name = dirty ? raw.slice(0, -1).trim() : raw;
    return { name: name || undefined, dirty };
  }, [presetState]);

  const activeSetupAB: 'A' | 'B' | undefined =
    presetState?.active_setup === 'A' || presetState?.active_setup === 'B'
      ? presetState.active_setup
      : undefined;

  const handleSelectPreset = useCallback(
    (presetId: string) => {
      if (!wmsdStore || !strip || selectedPluginSlot === null || !presetState) return;
      const target = presetState.presets.find(
        (p) => `${p.section}:${p.index}:${p.name}` === presetId,
      );
      if (!target) return;
      const trackId = strip.id;
      const slot = selectedPluginSlot;
      void wmsdStore
        .runPluginPresetAction(trackId, slot, {
          action: 'load_preset',
          section: target.section,
          index: target.index,
          name: target.name,
        })
        .then((next) => {
          setPresetState((prev) => ({
            ...next,
            current_preset: next.current_preset || target.name,
            presets: next.presets.length > 0 ? next.presets : prev?.presets ?? [],
          }));
          scheduleInlinePluginRefresh(trackId, slot);
        })
        .catch(() => {});
    },
    [wmsdStore, strip, selectedPluginSlot, presetState, scheduleInlinePluginRefresh],
  );

  const handleStepPreset = useCallback(
    (delta: -1 | 1) => {
      if (!presetState?.presets?.length) return;
      const list = presetState.presets;
      const curName = parsedCurrentPreset.name?.toLowerCase() ?? '';
      const curIdx = curName
        ? list.findIndex((p) => p.name.trim().toLowerCase() === curName)
        : -1;
      const nextIdx =
        curIdx >= 0
          ? (curIdx + delta + list.length) % list.length
          : delta > 0
            ? 0
            : list.length - 1;
      const item = list[nextIdx];
      if (item) {
        handleSelectPreset(`${item.section}:${item.index}:${item.name}`);
      }
    },
    [presetState, parsedCurrentPreset.name, handleSelectPreset],
  );

  const handleSwitchSetup = useCallback(
    (next: 'A' | 'B') => {
      if (!wmsdStore || !strip || selectedPluginSlot === null) return;
      const trackId = strip.id;
      const slot = selectedPluginSlot;
      void wmsdStore
        .runPluginPresetAction(trackId, slot, { action: 'set_setup', setup: next })
        .then((st) => {
          setPresetState((prev) => ({
            ...st,
            active_setup: st.active_setup || next,
            presets: st.presets.length > 0 ? st.presets : prev?.presets ?? [],
          }));
          scheduleInlinePluginRefresh(trackId, slot);
        })
        .catch(() => {});
    },
    [wmsdStore, strip, selectedPluginSlot, scheduleInlinePluginRefresh],
  );

  const handleCopySetup = useCallback(() => {
    if (!wmsdStore || !strip || selectedPluginSlot === null) return;
    const trackId = strip.id;
    const slot = selectedPluginSlot;
    void wmsdStore
      .runPluginPresetAction(trackId, slot, { action: 'copy_setup' })
      .then((st) => {
        setPresetState((prev) => ({
          ...st,
          presets: st.presets.length > 0 ? st.presets : prev?.presets ?? [],
        }));
      })
      .catch(() => {});
  }, [wmsdStore, strip, selectedPluginSlot]);

  // Parse & cache base EMO-Track GUIXML / ParamXML per SubComp
  const baseParsed = useMemo<{
    tree: ParsedGuiTree | null;
    params: ParsedParamTable | null;
  }>(() => {
    if (!rawDocs.guiXml) return { tree: null, params: null };
    let tree = emoTrackBaseTreeCache.get(subComp);
    if (!tree) {
      tree = parseGuiXml(rawDocs.guiXml, { subComp, preferredOs: 'Win' });
      emoTrackBaseTreeCache.set(subComp, tree);
    }
    let params = emoTrackParamCache.get(subComp) ?? null;
    if (!params && rawDocs.paramXml) {
      params = parseParamXml(rawDocs.paramXml, subComp);
      emoTrackParamCache.set(subComp, params);
    }
    return { tree, params };
  }, [rawDocs.guiXml, rawDocs.paramXml, subComp]);

  // Transform base tree for current Aux page, Mono/Stereo, Input Bank, Mix Buss, Drawers & PluginView
  const transformedTree = useMemo(() => {
    if (!baseParsed.tree) return null;
    return transformEmoTrackTree(baseParsed.tree, {
      subComp,
      auxPage,
      isStereo,
      inputBank,
      mixBussActive,
      outputListOpen,
      inputListOpen,
      pluginViewOpen,
      isGeqPluginActive,
    });
  }, [
    baseParsed.tree,
    subComp,
    auxPage,
    isStereo,
    inputBank,
    mixBussActive,
    outputListOpen,
    inputListOpen,
    pluginViewOpen,
    isGeqPluginActive,
  ]);

  const handleToggleMixBuss = useCallback(() => {
    // STRICT WEB-LOCAL STATE ONLY: NEVER write group=0 cid=21 to LV1!
    if (onToggleMixBussFlip) {
      onToggleMixBussFlip(currentKey);
    } else {
      setLocalMixBussFlips((prev) => ({ ...prev, [currentKey]: !mixBussActive }));
    }
  }, [onToggleMixBussFlip, currentKey, mixBussActive]);

  const handleSelectRackSlot = useCallback((slot: number) => {
    setSelectedPluginSlot((prev) => (prev === slot ? null : slot));
  }, []);

  const handlePluginLoaded = useCallback((slot: number) => {
    setSelectedPluginSlot(slot);
  }, []);

  const handlePluginRemoved = useCallback((slot: number) => {
    setSelectedPluginSlot((prev) => (prev === slot ? null : prev));
  }, []);

  const handleToggleRackBypass = useCallback(
    (slot: number, currentlyBypassed: boolean) => {
      if (!wmsdStore || !strip) return;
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
          currentlyBypassed ? 0 : 1,
          0,
        )
        .catch(() => {});
    },
    [wmsdStore, strip],
  );

  const handleToggleRackDisable = useCallback(
    (slot: number, currentlyDisabled: boolean) => {
      if (!wmsdStore || !strip) return;
      void wmsdStore
        .setValue(
          {
            tt: strip.id.track_type,
            track: strip.id.index,
            group: 4,
            sec_type: slot,
            sec_idx: -1,
            cid: 4,
          },
          currentlyDisabled ? 0 : 1,
          0,
        )
        .catch(() => {});
    },
    [wmsdStore, strip],
  );

  // Stable ref for custom widgets so WavesGUITreeRenderer never remounts widgets on meter ticks
  const customDepsRef = useRef<ChannelCustomWidgetDeps>({
    strip: strip ?? {
      id: { track_type: 0, index: 0 },
      name: '',
      fader_db: 0,
      mute: false,
      solo: false,
      pan: 0,
      color_index: 0,
      channels: 1,
    },
    allStrips: strips,
    activeRouteKeys,
    patch: effectivePatch,
    rackSlots,
    selectedPluginSlot,
    dsp: dspState,
    meterSnap,
    wmsdStore,
    onSelectRackSlot: handleSelectRackSlot,
    onPluginLoaded: handlePluginLoaded,
    onPluginRemoved: handlePluginRemoved,
    onToggleRackBypass: handleToggleRackBypass,
    onToggleRackDisable: handleToggleRackDisable,
    onSelectTrack,
    onOp,
    onRequestPatchChange,
    onOpenPatchTab,
  });

  if (strip) {
    customDepsRef.current = {
      strip,
      allStrips: strips,
      activeRouteKeys,
      patch: effectivePatch,
      rackSlots,
      selectedPluginSlot,
      dsp: dspState,
      meterSnap,
      wmsdStore,
      onSelectRackSlot: handleSelectRackSlot,
      onPluginLoaded: handlePluginLoaded,
      onPluginRemoved: handlePluginRemoved,
      onToggleRackBypass: handleToggleRackBypass,
      onToggleRackDisable: handleToggleRackDisable,
      onSelectTrack,
      onOp,
      onRequestPatchChange,
      onOpenPatchTab,
    };
  }

  const customWidgets = useMemo(() => createChannelCustomWidgets(customDepsRef), []);

  const channelBinding = useMemo(() => {
    if (!strip) return null;
    void wmsdVersion;
    return createChannelGuiTreeBinding({
      strip,
      allStrips: strips,
      patch: effectivePatch,
      wmsdStore,
      wmsdMap,
      auxBuses,
      eligibleAuxBuses,
      routeTargets,
      activeRouteKeys,
      muteGroups,
      meterSnap,
      mixBussActive,
      auxPage,
      outputListOpen,
      inputListOpen,
      selectedPluginSlot,
      onOp,
      onToggleMixBuss: handleToggleMixBuss,
      onSetAuxPage: setAuxPage,
      onToggleOutputList: () => setOutputListOpen((v) => !v),
      onToggleInputList: () => setInputListOpen((v) => !v),
      onClosePluginView: () => setSelectedPluginSlot(null),
    });
  }, [
    strip,
    strips,
    effectivePatch,
    wmsdStore,
    wmsdMap,
    wmsdVersion,
    auxBuses,
    eligibleAuxBuses,
    routeTargets,
    activeRouteKeys,
    muteGroups,
    meterSnap,
    mixBussActive,
    auxPage,
    outputListOpen,
    inputListOpen,
    selectedPluginSlot,
    onOp,
    handleToggleMixBuss,
  ]);

  const activeMobileZone = useMemo(
    () => MOBILE_CHANNEL_ZONES.find((z) => z.id === mobileZone) ?? MOBILE_CHANNEL_ZONES[0],
    [mobileZone],
  );

  const renderedTree = useMemo(() => {
    if (!transformedTree) return null;
    if (!isMobile) return transformedTree;
    return sliceEmoTrackZone(transformedTree, activeMobileZone);
  }, [transformedTree, isMobile, activeMobileZone]);

  if (!strip) {
    return (
      <div className="yr-ch-page" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div className="yr-ch-pill">No tracks available</div>
      </div>
    );
  }

  const InlinePluginComp =
    inlineResolved ? selectComponentForViewMode(inlineResolved, inlineViewMode) : null;

  const targetW = isMobile ? activeMobileZone.w : EMO_TRACK_VIEW_W;
  const targetH = EMO_TRACK_VIEW_H;
  const fitScale =
    stageSize.w > 0 && stageSize.h > 0
      ? Math.min(isMobile ? 2 : 1, stageSize.w / targetW, stageSize.h / targetH)
      : 1;
  const fittedW = Math.max(1, Math.round(targetW * fitScale));
  const fittedH = Math.max(1, Math.round(targetH * fitScale));

  const renderInlinePluginHost = (style?: React.CSSProperties) => (
    <div className="yr-ch-plugin-viewer" style={style}>
      <WaveSystemToolbar
        pluginName={
          inlineParamRes.data?.pluginName ||
          activeRackSlot?.name ||
          `Slot ${(selectedPluginSlot ?? 0) + 1}`
        }
        bypassed={activeRackSlot?.bypassed ?? false}
        disabled={activeRackSlot?.disabled ?? false}
        hasNativeSkin={Boolean(inlineResolved?.hasNativeSkin)}
        viewMode={inlineViewMode}
        presetName={parsedCurrentPreset.name}
        presetDirty={parsedCurrentPreset.dirty}
        presetItems={toolbarPresetItems}
        onSelectPreset={toolbarPresetItems ? handleSelectPreset : undefined}
        onStepPreset={toolbarPresetItems ? handleStepPreset : undefined}
        activeSetup={activeSetupAB}
        onSwitchSetup={activeSetupAB ? handleSwitchSetup : undefined}
        onCopySetup={activeSetupAB ? handleCopySetup : undefined}
        onToggleBypass={() => {
          if (activeRackSlot) {
            handleToggleRackBypass(activeRackSlot.slot, activeRackSlot.bypassed);
          }
        }}
        onToggleDisable={() => {
          if (activeRackSlot) {
            handleToggleRackDisable(activeRackSlot.slot, activeRackSlot.disabled);
          }
        }}
        onChangeViewMode={setInlineViewMode}
      />
      <div className="yr-ch-plugin-viewer-body">
        {InlinePluginComp && inlineResolved && selectedPluginSlot !== null ? (
          <InlinePluginComp
            store={wmsdStore}
            track={strip.id}
            slot={selectedPluginSlot}
            pluginName={inlineParamRes.data?.pluginName || activeRackSlot?.name || ''}
            subcomp={inlineParamRes.data?.subcomp || activeRackSlot?.subcomp || ''}
            bypassed={activeRackSlot?.bypassed ?? false}
            disabled={activeRackSlot?.disabled ?? false}
            paramsOverride={inlineParamRes.data?.params}
            onSwitchViewMode={setInlineViewMode}
          />
        ) : (
          <div className="yr-ch-xml-loading" style={{ margin: 'auto' }}>
            Loading plugin...
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="yr-ch-page">
      {/* Mobile portrait: LV1 flat 5-zone tab bar over sliced official EMO-Track XML */}
      {isMobile && (
        <div className="yr-ch-mobile-tabs">
          {pluginViewOpen && (
            <button
              type="button"
              className="yr-ch-mobile-tab is-back"
              onClick={() => setSelectedPluginSlot(null)}
            >
              Main
            </button>
          )}
          {MOBILE_CHANNEL_ZONES.map((z) => (
            <button
              key={z.id}
              type="button"
              className={`yr-ch-mobile-tab${!pluginViewOpen && mobileZone === z.id ? ' is-active' : ''}`}
              onClick={() => {
                setSelectedPluginSlot(null);
                setMobileZone(z.id);
              }}
            >
              {z.label}
            </button>
          ))}
        </div>
      )}

      {/* Official Waves EMO-Track XML Renderer (Full 1920x984 desktop / 5-zone sliced mobile) */}
      {rawDocs.failed ? (
        <div className="yr-ch-xml-stage">
          <div className="yr-ch-xml-loading">EMO-Track XML assets unavailable</div>
        </div>
      ) : isMobile && pluginViewOpen && selectedPluginSlot !== null ? (
        <div className="yr-ch-mobile-plugin-stage">
          {renderInlinePluginHost({ position: 'relative', inset: 0, width: '100%', height: '100%' })}
        </div>
      ) : (
        <div ref={stageRef} className="yr-ch-xml-stage">
          {renderedTree && channelBinding ? (
            <div
              className="yr-ch-xml-canvas-box"
              style={{
                width: `${fittedW}px`,
                height: `${fittedH}px`,
                visibility: stageSize.w > 0 ? 'visible' : 'hidden',
              }}
            >
              <WavesGUITreeRenderer
                scope="emo-track"
                bundle="EMO-Track"
                subComp={subComp}
                scaleMode="native"
                scale={fitScale}
                parsedTree={renderedTree}
                parsedParams={baseParsed.params ?? undefined}
                binding={channelBinding}
                customWidgets={customWidgets}
              />

              {/* Desktop Embedded Rack Plugin Host aligned to <PluginViewerRectOffset l=403 t=43 w=1244 h=926> */}
              {!isMobile &&
                pluginViewOpen &&
                selectedPluginSlot !== null &&
                renderInlinePluginHost({
                  left: `${Math.round(PLUGIN_VIEWER_RECT.l * fitScale)}px`,
                  top: `${Math.round(PLUGIN_VIEWER_RECT.t * fitScale)}px`,
                  width: `${Math.round(PLUGIN_VIEWER_RECT.w * fitScale)}px`,
                  height: `${Math.round(PLUGIN_VIEWER_RECT.h * fitScale)}px`,
                })}
            </div>
          ) : (
            <div className="yr-ch-xml-loading">Loading EMO-Track interface...</div>
          )}
        </div>
      )}
    </div>
  );
};

export default ChannelPage;
