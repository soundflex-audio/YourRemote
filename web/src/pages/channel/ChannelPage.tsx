import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  dbToNorm,
  formatLv1Db,
  formatTrimGainDb,
  getContrastText,
  getLv1PaletteColor,
  meterDbToRatio,
  normToDb,
} from '../../faderCurve';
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
import {
  bundleSpriteUrl,
  TRANSPARENT_PIXEL,
  useZipAssetsVersion,
} from '../../lv1Skin';
import {
  resolvePluginRenderer,
  selectComponentForViewMode,
  type PluginViewMode,
} from '../../plugins';
import {
  routeKey,
  stripShortNumber,
  trackKey,
  type AuxBusInfo,
  type MeterExtReading,
  type MixerOp,
  type RouteTargets,
  type StripState,
  type TrackId,
} from '../../types';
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
  PLUGIN_VIEWER_RECT,
  trackToEmoTrackSubComp,
  transformEmoTrackTree,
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
}

type MobileSection = 'input' | 'dsp' | 'sends' | 'output';

const TAP_POINTS: ReadonlyArray<{ val: number; label: string; cls: string }> = [
  { val: 0, label: 'INP', cls: 'is-inp' },
  { val: 1, label: 'PRE', cls: 'is-pre' },
  { val: 2, label: 'PST', cls: 'is-pst' },
  { val: 3, label: 'PSP', cls: 'is-psp' },
];

const emoTrackBaseTreeCache = new Map<string, ParsedGuiTree>();
const emoTrackParamCache = new Map<string, ParsedParamTable>();

function roleColor(role: number): string {
  switch (role) {
    case 4:
      return '#60a5fa';
    case 1:
      return '#fbbf24';
    case 2:
      return '#38c9ff';
    default:
      return '#94a3b8';
  }
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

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
}) => {
  const zipVersion = useZipAssetsVersion();
  const wmsdVersion = useWmsdStoreVersion(wmsdStore);
  const isMobile = useIsMobileViewport();

  const [mobileSection, setMobileSection] = useState<MobileSection>('dsp');
  const [selectedPluginSlot, setSelectedPluginSlot] = useState<number | null>(() =>
    requestedPlugin && selectedTrack && trackKey(requestedPlugin.track) === trackKey(selectedTrack)
      ? requestedPlugin.slot
      : null,
  );
  const [inlineViewMode, setInlineViewMode] = useState<PluginViewMode>('native');
  const [auxPage, setAuxPage] = useState<number>(0);
  const [outputListOpen, setOutputListOpen] = useState<boolean>(false);
  const [inputListOpen, setInputListOpen] = useState<boolean>(false);
  const [editingFader, setEditingFader] = useState(false);
  const [faderDraft, setFaderDraft] = useState('');
  const [editingSendIdx, setEditingSendIdx] = useState<number | null>(null);
  const [sendDraft, setSendDraft] = useState('');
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
  const faderDragRef = useRef<{ startY: number; startNorm: number } | null>(null);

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
  const hasDesktopStage = Boolean(strip) && !isMobile && !rawDocs.failed;

  useLayoutEffect(() => {
    if (!hasDesktopStage) return;
    const el = stageRef.current;
    if (!el) return;
    const measureNow = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setStageSize((prev) =>
          Math.abs(prev.w - r.width) < 0.5 && Math.abs(prev.h - r.height) < 0.5
            ? prev
            : { w: r.width, h: r.height },
        );
      }
    };
    measureNow();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r && r.width > 0 && r.height > 0) {
        setStageSize((prev) =>
          Math.abs(prev.w - r.width) < 0.5 && Math.abs(prev.h - r.height) < 0.5
            ? prev
            : { w: r.width, h: r.height },
        );
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasDesktopStage]);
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
      setMobileSection('dsp');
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

  const latencyText = readWmsd(10, -1, 4)?.text || '0.0 ms';
  const stereoLinked = Boolean((readWmsd(0, -1, 6)?.value ?? 0) >= 0.5);
  const delayOn = Boolean((readWmsd(0, -1, 9)?.value ?? 0) >= 0.5);
  const delayMsEntry = readWmsd(0, -1, 10);
  const delayMs = delayMsEntry?.ok ? clamp(delayMsEntry.value, 0, 100) : 0;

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

  // Native LV1 plugin preset list, current preset name, and Setup A/B state
  const [presetState, setPresetState] = useState<PluginPresetState | null>(null);
  const presetRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (presetRefreshTimerRef.current !== null) {
      clearTimeout(presetRefreshTimerRef.current);
      presetRefreshTimerRef.current = null;
    }
    if (!pluginViewOpen || !wmsdStore || !strip || selectedPluginSlot === null) {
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
  }, [pluginViewOpen, wmsdStore, currentKey, selectedPluginSlot]);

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
    rackSlots,
    selectedPluginSlot,
    dsp: dspState,
    meterSnap,
    onSelectRackSlot: handleSelectRackSlot,
    onToggleRackBypass: handleToggleRackBypass,
    onToggleRackDisable: handleToggleRackDisable,
    onSelectTrack,
    onOp,
  });

  if (strip) {
    customDepsRef.current = {
      strip,
      allStrips: strips,
      activeRouteKeys,
      rackSlots,
      selectedPluginSlot,
      dsp: dspState,
      meterSnap,
      onSelectRackSlot: handleSelectRackSlot,
      onToggleRackBypass: handleToggleRackBypass,
      onToggleRackDisable: handleToggleRackDisable,
      onSelectTrack,
      onOp,
    };
  }

  const customWidgets = useMemo(() => createChannelCustomWidgets(customDepsRef), []);

  const channelBinding = useMemo(() => {
    if (!strip) return null;
    void wmsdVersion;
    return createChannelGuiTreeBinding({
      strip,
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

  if (!strip) {
    return (
      <div className="yr-ch-page" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div className="yr-ch-pill">No tracks available</div>
      </div>
    );
  }

  const stripColor = getLv1PaletteColor(strip.color_index);
  const stripContrast = getContrastText(stripColor);

  const mixBussSpriteSrc = bundleSpriteUrl(
    'emo-track',
    'EMO-Track',
    mixBussActive ? 1401 : 1400,
  );
  const hasNativeMixBussSprite = mixBussSpriteSrc !== TRANSPARENT_PIXEL;

  const sendMap = new Map((strip.sends ?? []).map((s) => [s.aux_index, s]));
  const faderNorm = dbToNorm(strip.fader_db);
  const zeroLineBottomPct = dbToNorm(0) * 100;

  const InlinePluginComp =
    inlineResolved ? selectComponentForViewMode(inlineResolved, inlineViewMode) : null;

  // Desktop EMO-Track XML view fit calculation (never upscales past 1:1 native 1920x984)
  const useDesktopXml = !isMobile && !rawDocs.failed;
  const fitScale =
    stageSize.w > 0 && stageSize.h > 0
      ? Math.min(1, stageSize.w / EMO_TRACK_VIEW_W, stageSize.h / EMO_TRACK_VIEW_H)
      : 1;
  const fittedW = Math.max(1, Math.round(EMO_TRACK_VIEW_W * fitScale));
  const fittedH = Math.max(1, Math.round(EMO_TRACK_VIEW_H * fitScale));

  return (
    <div className="yr-ch-page">
      {/* Mobile / Fallback Top Bar (Desktop uses global topbar channel selector & EMO-Track native header) */}
      {!useDesktopXml && (
        <div className="yr-ch-topbar">
          <div className="yr-ch-nav">
            <button
              type="button"
              className="yr-ch-nav-btn"
              disabled={currentIdx <= 0}
              onClick={() => {
                if (currentIdx > 0) onSelectTrack(strips[currentIdx - 1].id);
              }}
            >
              &lt; Prev
            </button>

            <select
              className="yr-ch-picker"
              value={currentKey}
              style={{
                backgroundColor: stripColor,
                color: stripContrast,
                borderColor: stripColor,
              }}
              onChange={(e) => {
                const found = strips.find((s) => trackKey(s.id) === e.target.value);
                if (found) onSelectTrack(found.id);
              }}
            >
              {strips.map((s) => (
                <option
                  key={trackKey(s.id)}
                  value={trackKey(s.id)}
                  style={{ backgroundColor: '#121720', color: '#e6edf5' }}
                >
                  {stripShortNumber(s.id)} - {s.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              className="yr-ch-nav-btn"
              disabled={currentIdx >= strips.length - 1}
              onClick={() => {
                if (currentIdx < strips.length - 1) onSelectTrack(strips[currentIdx + 1].id);
              }}
            >
              Next &gt;
            </button>
          </div>

          <div className="yr-ch-meta">
            <span className="yr-ch-pill is-accent">Latency: {latencyText}</span>
          </div>
        </div>
      )}

      {/* DESKTOP: Official Waves EMO-Track XML Renderer + Embedded PluginViewerRectOffset */}
      {useDesktopXml ? (
        <div ref={stageRef} className="yr-ch-xml-stage">
          {transformedTree && channelBinding ? (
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
                parsedTree={transformedTree}
                parsedParams={baseParsed.params ?? undefined}
                binding={channelBinding}
                customWidgets={customWidgets}
              />

              {/* Embedded Rack Plugin Host aligned to <PluginViewerRectOffset l=403 t=43 w=1244 h=926> */}
              {pluginViewOpen && selectedPluginSlot !== null && (
                <div
                  className="yr-ch-plugin-viewer"
                  style={{
                    left: `${Math.round(PLUGIN_VIEWER_RECT.l * fitScale)}px`,
                    top: `${Math.round(PLUGIN_VIEWER_RECT.t * fitScale)}px`,
                    width: `${Math.round(PLUGIN_VIEWER_RECT.w * fitScale)}px`,
                    height: `${Math.round(PLUGIN_VIEWER_RECT.h * fitScale)}px`,
                  }}
                >
                  <WaveSystemToolbar
                    pluginName={
                      inlineParamRes.data?.pluginName ||
                      activeRackSlot?.name ||
                      `Slot ${selectedPluginSlot + 1}`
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
                    {InlinePluginComp && inlineResolved ? (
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
              )}
            </div>
          ) : (
            <div className="yr-ch-xml-loading">Loading EMO-Track interface...</div>
          )}
        </div>
      ) : (
        /* MOBILE PORTRAIT / FALLBACK COMPACT VIEW (4-Tab Layout, no hardcoded GEQ) */
        <>
          <div className="yr-ch-mobile-tabs">
            {(
              [
                ['input', 'Input'],
                ['dsp', 'Rack & DSP'],
                ['sends', 'Sends'],
                ['output', 'Route & Out'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`yr-ch-mobile-tab${mobileSection === id ? ' is-active' : ''}`}
                onClick={() => setMobileSection(id)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="yr-ch-grid">
            {/* COLUMN 1: INPUT */}
            <section
              className={`yr-ch-col${mobileSection === 'input' ? ' is-mobile-active' : ''}`}
            >
              <div className="yr-ch-col-title">
                <span>Input</span>
                <span>{stripShortNumber(strip.id)}</span>
              </div>

              <div className="yr-ch-card">
                <div className="yr-ch-card-head">
                  <span>Source & Link</span>
                </div>
                <div className="yr-ch-row">
                  {strip.input?.bank !== undefined && (
                    <div style={{ display: 'flex', gap: '4px' }}>
                      <button
                        type="button"
                        className={`yr-ch-btn${strip.input.bank === 0 ? ' is-on' : ''}`}
                        onClick={() => onOp({ op: 'set_input_bank', track: strip.id, bank: 0 })}
                      >
                        Input A
                      </button>
                      <button
                        type="button"
                        className={`yr-ch-btn${strip.input.bank === 1 ? ' is-on' : ''}`}
                        onClick={() => onOp({ op: 'set_input_bank', track: strip.id, bank: 1 })}
                      >
                        Input B
                      </button>
                    </div>
                  )}
                  {isStereo && (
                    <button
                      type="button"
                      className={`yr-ch-btn${stereoLinked ? ' is-on' : ''}`}
                      onClick={() => {
                        if (!wmsdStore) return;
                        void wmsdStore
                          .setValue(
                            { tt: strip.id.track_type, track: strip.id.index, group: 0, cid: 6 },
                            stereoLinked ? 0 : 1,
                            0,
                          )
                          .catch(() => {});
                      }}
                    >
                      Link
                    </button>
                  )}
                </div>
              </div>

              {strip.input && (
                <div className="yr-ch-card">
                  <div className="yr-ch-card-head">
                    <span>Preamp & Polarity</span>
                  </div>

                  {strip.input.preamp_gain_l !== undefined && (
                    <div className="yr-ch-slider-row">
                      <div className="yr-ch-row">
                        <span style={{ fontSize: '11px', color: '#9bb0c6' }}>Preamp L</span>
                        <span className="yr-ch-val-tag">
                          {formatTrimGainDb(strip.input.preamp_gain_l)} dB
                        </span>
                      </div>
                      <input
                        type="range"
                        className="yr-ch-range"
                        min={0}
                        max={60}
                        step={0.5}
                        value={strip.input.preamp_gain_l}
                        onChange={(e) =>
                          onOp({
                            op: 'set_preamp_gain',
                            track: strip.id,
                            leg: 0,
                            db: Number(e.target.value),
                          })
                        }
                      />
                    </div>
                  )}

                  {isStereo && strip.input.preamp_gain_r !== undefined && (
                    <div className="yr-ch-slider-row">
                      <div className="yr-ch-row">
                        <span style={{ fontSize: '11px', color: '#9bb0c6' }}>Preamp R</span>
                        <span className="yr-ch-val-tag">
                          {formatTrimGainDb(strip.input.preamp_gain_r)} dB
                        </span>
                      </div>
                      <input
                        type="range"
                        className="yr-ch-range"
                        min={0}
                        max={60}
                        step={0.5}
                        value={strip.input.preamp_gain_r}
                        onChange={(e) =>
                          onOp({
                            op: 'set_preamp_gain',
                            track: strip.id,
                            leg: 1,
                            db: Number(e.target.value),
                          })
                        }
                      />
                    </div>
                  )}

                  <div className="yr-ch-row" style={{ flexWrap: 'wrap' }}>
                    {strip.input.phantom_l !== undefined && (
                      <button
                        type="button"
                        className={`yr-ch-btn${strip.input.phantom_l ? ' is-red' : ''}`}
                        onClick={() =>
                          onOp({
                            op: 'set_phantom',
                            track: strip.id,
                            leg: 0,
                            enabled: !strip.input?.phantom_l,
                          })
                        }
                      >
                        48V {isStereo ? 'L' : ''}
                      </button>
                    )}
                    {isStereo && strip.input.phantom_r !== undefined && (
                      <button
                        type="button"
                        className={`yr-ch-btn${strip.input.phantom_r ? ' is-red' : ''}`}
                        onClick={() =>
                          onOp({
                            op: 'set_phantom',
                            track: strip.id,
                            leg: 1,
                            enabled: !strip.input?.phantom_r,
                          })
                        }
                      >
                        48V R
                      </button>
                    )}
                    <button
                      type="button"
                      className={`yr-ch-btn${strip.input.polarity_l ? ' is-amber' : ''}`}
                      onClick={() =>
                        onOp({
                          op: 'set_polarity',
                          track: strip.id,
                          leg: 0,
                          inverted: !strip.input?.polarity_l,
                        })
                      }
                    >
                      Ø {isStereo ? 'L' : ''}
                    </button>
                    {isStereo && (
                      <button
                        type="button"
                        className={`yr-ch-btn${strip.input.polarity_r ? ' is-amber' : ''}`}
                        onClick={() =>
                          onOp({
                            op: 'set_polarity',
                            track: strip.id,
                            leg: 1,
                            inverted: !strip.input?.polarity_r,
                          })
                        }
                      >
                        Ø R
                      </button>
                    )}
                  </div>
                </div>
              )}

              {isMixBussCapable && (
                <div className="yr-ch-card">
                  <div className="yr-ch-card-head">
                    <span>Mix Buss (Local View)</span>
                    <span style={{ color: mixBussActive ? '#fbbf24' : '#38c9ff' }}>
                      {mixBussActive ? 'Fader' : 'Trim'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="yr-ch-mixbuss-btn"
                    onClick={handleToggleMixBuss}
                  >
                    {hasNativeMixBussSprite ? (
                      <img src={mixBussSpriteSrc} alt="" draggable={false} />
                    ) : (
                      <span
                        className={`yr-ch-mixbuss-fallback ${mixBussActive ? 'is-fader' : 'is-trim'}`}
                      >
                        {mixBussActive ? 'MIX BUSS: FADER' : 'MIX BUSS: TRIM'}
                      </span>
                    )}
                  </button>
                </div>
              )}

              {mixBussActive ? (
                <div className="yr-ch-card">
                  <div className="yr-ch-card-head">
                    <span>Input Fader</span>
                    <span className="yr-ch-val-tag" style={{ color: '#fbbf24' }}>
                      {formatLv1Db(strip.input_fader_db ?? strip.input?.trim_l ?? 0)} dB
                    </span>
                  </div>
                  <input
                    type="range"
                    className="yr-ch-range"
                    min={0}
                    max={1000}
                    step={1}
                    value={Math.round(
                      dbToNorm(strip.input_fader_db ?? strip.input?.trim_l ?? 0) * 1000,
                    )}
                    onChange={(e) =>
                      onOp({
                        op: 'set_input_fader',
                        track: strip.id,
                        db: normToDb(Number(e.target.value) / 1000),
                      })
                    }
                  />
                </div>
              ) : (
                strip.input && (
                  <div className="yr-ch-card">
                    <div className="yr-ch-card-head">
                      <span>Digital Trim</span>
                    </div>
                    <div className="yr-ch-slider-row">
                      <div className="yr-ch-row">
                        <span style={{ fontSize: '11px', color: '#9bb0c6' }}>
                          {isStereo ? 'Trim L' : 'Trim'}
                        </span>
                        <span className="yr-ch-val-tag">
                          {formatTrimGainDb(strip.input.trim_l ?? 0)} dB
                        </span>
                      </div>
                      <input
                        type="range"
                        className="yr-ch-range"
                        min={-24}
                        max={24}
                        step={0.1}
                        value={clamp(strip.input.trim_l ?? 0, -24, 24)}
                        onChange={(e) =>
                          onOp({
                            op: 'set_trim',
                            track: strip.id,
                            leg: 0,
                            db: Number(e.target.value),
                          })
                        }
                      />
                    </div>
                    {isStereo && (
                      <div className="yr-ch-slider-row">
                        <div className="yr-ch-row">
                          <span style={{ fontSize: '11px', color: '#9bb0c6' }}>Trim R</span>
                          <span className="yr-ch-val-tag">
                            {formatTrimGainDb(strip.input.trim_r ?? 0)} dB
                          </span>
                        </div>
                        <input
                          type="range"
                          className="yr-ch-range"
                          min={-24}
                          max={24}
                          step={0.1}
                          value={clamp(strip.input.trim_r ?? 0, -24, 24)}
                          onChange={(e) =>
                            onOp({
                              op: 'set_trim',
                              track: strip.id,
                              leg: 1,
                              db: Number(e.target.value),
                            })
                          }
                        />
                      </div>
                    )}
                  </div>
                )
              )}

              <div className="yr-ch-card">
                <div className="yr-ch-card-head">
                  <span>Input Delay</span>
                  <button
                    type="button"
                    className={`yr-ch-mini-btn${delayOn ? ' is-warn' : ''}`}
                    onClick={() => {
                      if (!wmsdStore) return;
                      void wmsdStore
                        .setValue(
                          { tt: strip.id.track_type, track: strip.id.index, group: 0, cid: 9 },
                          delayOn ? 0 : 1,
                          0,
                        )
                        .catch(() => {});
                    }}
                  >
                    {delayOn ? 'ON' : 'OFF'}
                  </button>
                </div>
                <div className="yr-ch-slider-row">
                  <div className="yr-ch-row">
                    <span style={{ fontSize: '11px', color: '#9bb0c6' }}>Time</span>
                    <span className="yr-ch-val-tag">
                      {delayMsEntry?.text || `${delayMs.toFixed(1)} ms`}
                    </span>
                  </div>
                  <input
                    type="range"
                    className="yr-ch-range"
                    min={0}
                    max={100}
                    step={0.1}
                    value={delayMs}
                    onChange={(e) => {
                      if (!wmsdStore) return;
                      void wmsdStore
                        .setValue(
                          { tt: strip.id.track_type, track: strip.id.index, group: 0, cid: 10 },
                          Number(e.target.value),
                          3,
                        )
                        .catch(() => {});
                    }}
                  />
                </div>
              </div>

              {strip.id.track_type === 6 && (strip.matrix_inputs?.length ?? 0) > 0 && (
                <div className="yr-ch-card">
                  <div className="yr-ch-card-head">
                    <span>Matrix 12 Inputs</span>
                  </div>
                  {(strip.matrix_inputs ?? []).map((mx) => (
                    <div key={mx.slot} className="yr-ch-slider-row">
                      <div className="yr-ch-row">
                        <button
                          type="button"
                          className={`yr-ch-mini-btn${!mx.bypass ? ' is-warn' : ''}`}
                          onClick={() =>
                            onOp({
                              op: 'set_matrix_input_bypass',
                              track: strip.id,
                              slot: mx.slot,
                              bypass: !mx.bypass,
                            })
                          }
                        >
                          In {mx.slot + 1}
                        </button>
                        <span className="yr-ch-val-tag">{formatLv1Db(mx.gain_db)} dB</span>
                      </div>
                      <input
                        type="range"
                        className="yr-ch-range"
                        min={0}
                        max={1000}
                        step={1}
                        value={Math.round(dbToNorm(mx.gain_db) * 1000)}
                        onChange={(e) =>
                          onOp({
                            op: 'set_matrix_input_gain',
                            track: strip.id,
                            slot: mx.slot,
                            db: normToDb(Number(e.target.value) / 1000),
                          })
                        }
                      />
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* COLUMN 2: RACK 8 SLOTS & INLINE DSP STAGE (no hardcoded 31-Band GEQ) */}
            <section
              className={`yr-ch-col${mobileSection === 'dsp' ? ' is-mobile-active' : ''}`}
            >
              <div className="yr-ch-col-title">
                <span>Plugin Rack & DSP Stage</span>
                {pluginViewOpen && (
                  <button
                    type="button"
                    className="yr-ch-mini-btn"
                    onClick={() => setSelectedPluginSlot(null)}
                  >
                    Main
                  </button>
                )}
              </div>

              <div className="yr-ch-rack-strip">
                {rackSlots.map((rs) => {
                  const selected = selectedPluginSlot === rs.slot;
                  const accent = roleColor(rs.role);
                  return (
                    <div
                      key={rs.slot}
                      className={`yr-ch-rack-slot${!rs.populated ? ' is-empty' : ''}${selected ? ' is-selected' : ''}${rs.bypassed ? ' is-bypassed' : ''}${rs.disabled ? ' is-disabled' : ''}`}
                      style={
                        rs.populated && !selected
                          ? { borderLeftColor: accent, borderLeftWidth: '3px' }
                          : undefined
                      }
                      onClick={() => {
                        if (rs.populated) handleSelectRackSlot(rs.slot);
                      }}
                    >
                      <div className="yr-ch-row">
                        <span style={{ fontSize: '9px', color: '#7d8fa4', fontWeight: 700 }}>
                          S{rs.slot + 1}
                        </span>
                        {rs.subcomp && (
                          <span style={{ fontSize: '9px', color: accent, fontWeight: 700 }}>
                            {rs.subcomp}
                          </span>
                        )}
                      </div>
                      <div className="yr-ch-rack-name">
                        {rs.populated ? rs.name : 'Empty'}
                      </div>
                      {rs.populated && (
                        <div className="yr-ch-rack-actions">
                          <button
                            type="button"
                            className={`yr-ch-mini-btn${rs.bypassed ? ' is-warn' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleToggleRackBypass(rs.slot, rs.bypassed);
                            }}
                          >
                            Byp
                          </button>
                          <button
                            type="button"
                            className={`yr-ch-mini-btn${rs.disabled ? ' is-danger' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleToggleRackDisable(rs.slot, rs.disabled);
                            }}
                          >
                            Dis
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div
                className={`yr-ch-dsp-stage${
                  pluginViewOpen && inlineViewMode === 'native' && inlineResolved?.hasNativeSkin
                    ? ' is-native'
                    : ''
                }`}
              >
                {pluginViewOpen && activeRackSlot && InlinePluginComp && inlineResolved ? (
                  <>
                    <div className="yr-ch-row" style={{ flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <strong style={{ fontSize: '13px' }}>{activeRackSlot.name}</strong>
                        {activeRackSlot.subcomp && (
                          <span className="yr-ch-pill">{activeRackSlot.subcomp}</span>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                        {inlineResolved.hasNativeSkin && (
                          <button
                            type="button"
                            className={`yr-ch-mini-btn${inlineViewMode === 'native' ? ' is-warn' : ''}`}
                            onClick={() => setInlineViewMode('native')}
                          >
                            Native Skin
                          </button>
                        )}
                        <button
                          type="button"
                          className={`yr-ch-mini-btn${inlineViewMode === 'pagetable' ? ' is-warn' : ''}`}
                          onClick={() => setInlineViewMode('pagetable')}
                        >
                          PageTable
                        </button>
                      </div>
                    </div>

                    <InlinePluginComp
                      store={wmsdStore}
                      track={strip.id}
                      slot={activeRackSlot.slot}
                      pluginName={inlineParamRes.data?.pluginName || activeRackSlot.name}
                      subcomp={inlineParamRes.data?.subcomp || activeRackSlot.subcomp}
                      bypassed={activeRackSlot.bypassed}
                      disabled={activeRackSlot.disabled}
                      paramsOverride={inlineParamRes.data?.params}
                      onSwitchViewMode={setInlineViewMode}
                    />
                  </>
                ) : (
                  <div
                    style={{
                      flex: 1,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: '#7d8fa4',
                      fontSize: '12px',
                    }}
                  >
                    Select a populated Rack slot above to open its Waves interface.
                  </div>
                )}
              </div>
            </section>

            {/* COLUMN 3: AUX SENDS */}
            <section
              className={`yr-ch-col${mobileSection === 'sends' ? ' is-mobile-active' : ''}`}
            >
              <div className="yr-ch-col-title">
                <span>Aux Sends</span>
                <span>{eligibleAuxBuses.length}</span>
              </div>

              {eligibleAuxBuses.length === 0 ? (
                <div
                  style={{
                    color: '#7d8fa4',
                    fontSize: '12px',
                    padding: '16px 8px',
                    textAlign: 'center',
                  }}
                >
                  No aux sends for this track.
                </div>
              ) : (
                <div className="yr-ch-send-list">
                  {eligibleAuxBuses.map((bus) => {
                    const st = sendMap.get(bus.aux_index);
                    const isOn = Boolean(st?.on);
                    const levelDb = st?.level_db ?? -144;
                    const pan = st?.pan ?? 0;
                    const liveTap = readWmsd(5, bus.aux_index, 8);
                    const tapVal = liveTap?.ok ? Math.round(liveTap.value) : (st?.src ?? 2);
                    const busColor = getLv1PaletteColor(bus.color_index);

                    return (
                      <div
                        key={bus.aux_index}
                        className={`yr-ch-send-item${isOn ? ' is-on' : ''}`}
                      >
                        <div className="yr-ch-row">
                          <button
                            type="button"
                            className={`yr-ch-btn${isOn ? ' is-on' : ''}`}
                            style={{
                              height: '22px',
                              fontSize: '10px',
                              borderLeft: `3px solid ${busColor}`,
                            }}
                            onClick={() =>
                              onOp({
                                op: 'set_send_on',
                                track: strip.id,
                                aux_index: bus.aux_index,
                                on: !isOn,
                              })
                            }
                          >
                            {bus.name || `Aux ${bus.aux_index + 1}`}
                          </button>

                          {editingSendIdx === bus.aux_index ? (
                            <input
                              autoFocus
                              className="yr-ch-num-input"
                              value={sendDraft}
                              onChange={(e) => setSendDraft(e.target.value)}
                              onBlur={() => {
                                setEditingSendIdx(null);
                                const n = Number.parseFloat(sendDraft);
                                if (Number.isFinite(n)) {
                                  onOp({
                                    op: 'set_send_level',
                                    track: strip.id,
                                    aux_index: bus.aux_index,
                                    db: clamp(n, -144, 10),
                                  });
                                }
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                                if (e.key === 'Escape') setEditingSendIdx(null);
                              }}
                            />
                          ) : (
                            <span
                              className="yr-ch-val-tag"
                              onDoubleClick={() => {
                                setSendDraft(levelDb <= -143 ? '-144' : levelDb.toFixed(1));
                                setEditingSendIdx(bus.aux_index);
                              }}
                            >
                              {formatLv1Db(levelDb)} dB
                            </span>
                          )}
                        </div>

                        <input
                          type="range"
                          className="yr-ch-range"
                          min={0}
                          max={1000}
                          step={1}
                          value={Math.round(dbToNorm(levelDb) * 1000)}
                          onChange={(e) =>
                            onOp({
                              op: 'set_send_level',
                              track: strip.id,
                              aux_index: bus.aux_index,
                              db: normToDb(Number(e.target.value) / 1000),
                            })
                          }
                        />

                        {bus.channels >= 2 && (
                          <div className="yr-ch-row">
                            <span style={{ fontSize: '9px', color: '#7f93a8' }}>Pan</span>
                            <input
                              type="range"
                              className="yr-ch-range"
                              style={{ maxWidth: '130px' }}
                              min={-100}
                              max={100}
                              step={1}
                              value={Math.round(pan * 100)}
                              onChange={(e) =>
                                onOp({
                                  op: 'set_send_pan',
                                  track: strip.id,
                                  aux_index: bus.aux_index,
                                  pan: Number(e.target.value) / 100,
                                })
                              }
                            />
                            <span
                              style={{
                                fontSize: '9px',
                                color: '#9eb2c8',
                                minWidth: '28px',
                                textAlign: 'right',
                              }}
                            >
                              {Math.abs(pan) < 0.02
                                ? 'C'
                                : pan < 0
                                  ? `L${Math.round(-pan * 100)}`
                                  : `R${Math.round(pan * 100)}`}
                            </span>
                          </div>
                        )}

                        <div className="yr-ch-tap-row">
                          {TAP_POINTS.map((tp) => (
                            <button
                              key={tp.val}
                              type="button"
                              className={`yr-ch-tap-btn${tapVal === tp.val ? ` ${tp.cls}` : ''}`}
                              onClick={() => {
                                if (!wmsdStore) return;
                                void wmsdStore
                                  .setValue(
                                    {
                                      tt: strip.id.track_type,
                                      track: strip.id.index,
                                      group: 5,
                                      sec_type: bus.aux_index,
                                      sec_idx: -1,
                                      cid: 8,
                                    },
                                    tp.val,
                                    0,
                                  )
                                  .catch(() => {});
                              }}
                            >
                              {tp.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* COLUMN 4: ROUTE & OUTPUT */}
            <section
              className={`yr-ch-col${mobileSection === 'output' ? ' is-mobile-active' : ''}`}
            >
              <div className="yr-ch-col-title">
                <span>Route & Output</span>
                <span>{formatLv1Db(strip.fader_db)} dB</span>
              </div>

              {routeTargets.mains.length > 0 && (
                <div className="yr-ch-card">
                  <div className="yr-ch-card-head">
                    <span>Main Buses</span>
                  </div>
                  <div className="yr-ch-route-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                    {routeTargets.mains.map((dst) => {
                      const assigned = activeRouteKeys.has(routeKey(strip.id, dst.id));
                      return (
                        <button
                          key={trackKey(dst.id)}
                          type="button"
                          className={`yr-ch-route-btn${assigned ? ' is-on' : ''}`}
                          onClick={() =>
                            onOp({
                              op: 'set_internal_route',
                              src: strip.id,
                              dst: dst.id,
                              assigned: !assigned,
                            })
                          }
                        >
                          {stripShortNumber(dst.id)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {routeTargets.groups.length > 0 && (
                <div className="yr-ch-card">
                  <div className="yr-ch-card-head">
                    <span>Groups</span>
                  </div>
                  <div className="yr-ch-route-grid">
                    {routeTargets.groups.map((dst) => {
                      const assigned = activeRouteKeys.has(routeKey(strip.id, dst.id));
                      return (
                        <button
                          key={trackKey(dst.id)}
                          type="button"
                          className={`yr-ch-route-btn${assigned ? ' is-on' : ''}`}
                          onClick={() =>
                            onOp({
                              op: 'set_internal_route',
                              src: strip.id,
                              dst: dst.id,
                              assigned: !assigned,
                            })
                          }
                        >
                          {stripShortNumber(dst.id)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {routeTargets.matrices.length > 0 && (
                <div className="yr-ch-card">
                  <div className="yr-ch-card-head">
                    <span>Matrix</span>
                  </div>
                  <div className="yr-ch-route-grid">
                    {routeTargets.matrices.map((dst) => {
                      const assigned = activeRouteKeys.has(routeKey(strip.id, dst.id));
                      return (
                        <button
                          key={trackKey(dst.id)}
                          type="button"
                          className={`yr-ch-route-btn${assigned ? ' is-on' : ''}`}
                          onClick={() =>
                            onOp({
                              op: 'set_internal_route',
                              src: strip.id,
                              dst: dst.id,
                              assigned: !assigned,
                            })
                          }
                        >
                          {stripShortNumber(dst.id)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {routeTargets.dcas.length > 0 && (
                <div className="yr-ch-card">
                  <div className="yr-ch-card-head">
                    <span>Link DCA</span>
                  </div>
                  <div className="yr-ch-route-grid">
                    {routeTargets.dcas.map((dst) => {
                      const assigned = activeRouteKeys.has(routeKey(strip.id, dst.id));
                      return (
                        <button
                          key={trackKey(dst.id)}
                          type="button"
                          className={`yr-ch-route-btn${assigned ? ' is-on' : ''}`}
                          onClick={() =>
                            onOp({
                              op: 'set_internal_route',
                              src: strip.id,
                              dst: dst.id,
                              assigned: !assigned,
                            })
                          }
                        >
                          {stripShortNumber(dst.id)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="yr-ch-card">
                <div className="yr-ch-card-head">
                  <span>Mute Groups</span>
                </div>
                <div className="yr-ch-route-grid">
                  {Array.from({ length: 8 }, (_, idx) => {
                    const dst: TrackId = { track_type: 13, index: idx };
                    const assigned = activeRouteKeys.has(routeKey(strip.id, dst));
                    const groupMuted = Boolean(muteGroups[idx]);
                    return (
                      <button
                        key={idx}
                        type="button"
                        className={`yr-ch-route-btn${assigned ? (groupMuted ? ' is-red' : ' is-on') : ''}`}
                        style={!assigned && groupMuted ? { borderColor: '#ef4444' } : undefined}
                        onClick={() =>
                          onOp({
                            op: 'set_internal_route',
                            src: strip.id,
                            dst,
                            assigned: !assigned,
                          })
                        }
                      >
                        MG{idx + 1}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="yr-ch-card">
                <div className="yr-ch-card-head">
                  <span>Pan & Stereo Image</span>
                </div>
                <div className="yr-ch-slider-row">
                  <div className="yr-ch-row">
                    <span style={{ fontSize: '10px', color: '#9bb0c6' }}>Pan</span>
                    <span className="yr-ch-val-tag">
                      {Math.abs(strip.pan) < 0.02
                        ? 'C'
                        : strip.pan < 0
                          ? `L${Math.round(-strip.pan * 100)}`
                          : `R${Math.round(strip.pan * 100)}`}
                    </span>
                  </div>
                  <input
                    type="range"
                    className="yr-ch-range"
                    min={-100}
                    max={100}
                    step={1}
                    value={Math.round(strip.pan * 100)}
                    onDoubleClick={() => onOp({ op: 'set_pan', track: strip.id, pan: 0 })}
                    onChange={(e) =>
                      onOp({ op: 'set_pan', track: strip.id, pan: Number(e.target.value) / 100 })
                    }
                  />
                </div>
              </div>

              <div className="yr-ch-output-stage">
                <div
                  style={{ display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'center' }}
                >
                  <div style={{ display: 'flex', gap: '4px' }}>
                    <button
                      type="button"
                      className={`yr-ch-btn${strip.mute ? ' is-red' : ''}`}
                      onClick={() => onOp({ op: 'set_mute', track: strip.id, muted: !strip.mute })}
                    >
                      MUTE
                    </button>
                    <button
                      type="button"
                      className={`yr-ch-btn${strip.solo ? ' is-amber' : ''}`}
                      onClick={() => onOp({ op: 'set_solo', track: strip.id, solo: !strip.solo })}
                    >
                      SOLO
                    </button>
                  </div>

                  {editingFader ? (
                    <input
                      autoFocus
                      className="yr-ch-num-input"
                      value={faderDraft}
                      onChange={(e) => setFaderDraft(e.target.value)}
                      onBlur={() => {
                        setEditingFader(false);
                        const n = Number.parseFloat(faderDraft);
                        if (Number.isFinite(n)) {
                          onOp({ op: 'set_fader', track: strip.id, db: clamp(n, -144, 10) });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        if (e.key === 'Escape') setEditingFader(false);
                      }}
                    />
                  ) : (
                    <span
                      className="yr-ch-val-tag"
                      onDoubleClick={() => {
                        setFaderDraft(strip.fader_db <= -143 ? '-144' : strip.fader_db.toFixed(1));
                        setEditingFader(true);
                      }}
                    >
                      {formatLv1Db(strip.fader_db)} dB
                    </span>
                  )}

                  <div
                    className="yr-ch-fader-track"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      e.currentTarget.setPointerCapture(e.pointerId);
                      faderDragRef.current = { startY: e.clientY, startNorm: faderNorm };
                    }}
                    onPointerMove={(e) => {
                      if (!faderDragRef.current) return;
                      const dy = faderDragRef.current.startY - e.clientY;
                      const nextNorm = clamp(faderDragRef.current.startNorm + dy / 196, 0, 1);
                      onOp({ op: 'set_fader', track: strip.id, db: normToDb(nextNorm) });
                    }}
                    onPointerUp={(e) => {
                      if (faderDragRef.current) {
                        faderDragRef.current = null;
                        try {
                          e.currentTarget.releasePointerCapture(e.pointerId);
                        } catch {
                          // Ignore
                        }
                      }
                    }}
                    onPointerCancel={() => {
                      faderDragRef.current = null;
                    }}
                    onDoubleClick={() => onOp({ op: 'set_fader', track: strip.id, db: 0 })}
                  >
                    <div className="yr-ch-fader-slot" />
                    <div
                      className="yr-ch-fader-zero"
                      style={{ bottom: `${zeroLineBottomPct}%` }}
                    />
                    <div
                      className="yr-ch-fader-cap"
                      style={{ top: `${(1 - faderNorm) * 100}%` }}
                    />
                  </div>
                </div>

                <div className="yr-ch-meters-group">
                  <div className="yr-ch-meter-col">
                    <div className="yr-ch-meter-bars">
                      <div className="yr-ch-meter-bar">
                        <div
                          className="yr-ch-meter-fill"
                          style={{
                            height: `${(meterDbToRatio(meterSnap?.inL ?? -144) * 100).toFixed(1)}%`,
                          }}
                        />
                      </div>
                      {isStereo && (
                        <div className="yr-ch-meter-bar">
                          <div
                            className="yr-ch-meter-fill"
                            style={{
                              height: `${(meterDbToRatio(meterSnap?.inR ?? -144) * 100).toFixed(1)}%`,
                            }}
                          />
                        </div>
                      )}
                    </div>
                    <span className="yr-ch-meter-label">IN</span>
                  </div>

                  <div className="yr-ch-meter-col">
                    <div className="yr-ch-meter-bars">
                      <div className="yr-ch-meter-bar">
                        <div
                          className="yr-ch-meter-fill"
                          style={{
                            height: `${(meterDbToRatio(meterSnap?.dbL ?? -144) * 100).toFixed(1)}%`,
                          }}
                        />
                      </div>
                      {isStereo && (
                        <div className="yr-ch-meter-bar">
                          <div
                            className="yr-ch-meter-fill"
                            style={{
                              height: `${(meterDbToRatio(meterSnap?.dbR ?? -144) * 100).toFixed(1)}%`,
                            }}
                          />
                        </div>
                      )}
                    </div>
                    <span className="yr-ch-meter-label">OUT</span>
                  </div>
                </div>
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
};

export default ChannelPage;
