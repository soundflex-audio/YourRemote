import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GraphicStreamCanvas,
  WavesGUITreeRenderer,
  ensureBundleSprites,
  fetchAssetCatalog,
  findPluginBundleByName,
  formatParamDisplay,
  getNormalizedParamDefault,
  type AssetCatalog,
  type BundleAssetEntry,
  type GuiTreeBinding,
  type ParsedGuiTree,
  type ParsedParam,
  type ParsedParamTable,
} from '../../guitree';
import { BUILTIN_CUSTOM_WIDGETS } from '../../guitree/custom';
import {
  YourRemoteTransport,
  type ConnectionStatus,
  type TransportMode,
} from '../../transport';
import {
  stripShortNumber,
  type StripState,
  type TrackId,
  type WmsdQueryItem,
} from '../../types';
import {
  WmsdClientStore,
  createPluginGuiTreeBinding,
  useWmsdStoreVersion,
  type CachedPluginParams,
} from '../../wmsdClient';

export interface LiveDiscoveredSlot {
  track: TrackId;
  trackLabel: string;
  trackName: string;
  slot: number;
  pluginName: string;
  subcomp: string;
  bypassed: boolean;
  disabled: boolean;
}

export interface PreviewReadyPayload {
  token: number;
  status: 'ok' | 'empty' | 'not_found' | 'error';
  query: string;
  bundle: string;
  subComp: string;
  width: number;
  height: number;
  controllers: number;
  picts: number;
  brokenImgs: number;
  totalImgs: number;
  liveTrack?: TrackId;
  liveSlot?: number;
  liveParamCount?: number;
  liveDisabledCount?: number;
  error?: string;
}

declare global {
  interface Window {
    __YR_PREVIEW_READY?: PreviewReadyPayload;
    __YR_SET_PREVIEW?: (query: string, subComp?: string) => number;
    __YR_PREVIEW_CATALOG?: BundleAssetEntry[];
    __YR_LIVE_STATUS?: 'idle' | 'connecting' | 'scanning' | 'ready' | 'error';
    __YR_LIVE_ERROR?: string;
    __YR_LIVE_SLOTS?: LiveDiscoveredSlot[];
    __YR_SCAN_LIVE_SLOTS?: () => Promise<LiveDiscoveredSlot[]>;
    __YR_SET_LIVE_SLOT?: (trackType: number, trackIndex: number, slot: number) => number;
  }
}

function stripChannelSuffix(name: string): { base: string; channelHint: 'mono' | 'stereo' | null } {
  const trimmed = name.trim();
  if (/\s+Mono\/Stereo$/i.test(trimmed)) {
    return { base: trimmed.replace(/\s+Mono\/Stereo$/i, '').trim(), channelHint: 'stereo' };
  }
  if (/\s+Stereo$/i.test(trimmed)) {
    return { base: trimmed.replace(/\s+Stereo$/i, '').trim(), channelHint: 'stereo' };
  }
  if (/\s+Mono$/i.test(trimmed)) {
    return { base: trimmed.replace(/\s+Mono$/i, '').trim(), channelHint: 'mono' };
  }
  if (/\s+(5\.0|5\.1|Stereo\/5\.0|Stereo\/5\.1|Mono\/5\.0|Mono\/5\.1)$/i.test(trimmed)) {
    return {
      base: trimmed
        .replace(/\s+(5\.0|5\.1|Stereo\/5\.0|Stereo\/5\.1|Mono\/5\.0|Mono\/5\.1)$/i, '')
        .trim(),
      channelHint: 'stereo',
    };
  }
  return { base: trimmed, channelHint: null };
}

function pickDefaultSubComp(
  entry: BundleAssetEntry,
  explicitSubComp: string,
  channelHint: 'mono' | 'stereo' | null,
): string | undefined {
  const subs = entry.subcomps ?? [];
  const trimmed = explicitSubComp.trim().toUpperCase();
  if (trimmed) return trimmed;
  if (subs.length === 0) return undefined;
  if (channelHint === 'mono') {
    const mono = subs.find((s) => s.toUpperCase().endsWith('M'));
    if (mono) return mono;
  }
  const stereo = subs.find((s) => s.toUpperCase().endsWith('S'));
  if (stereo) return stereo;
  return subs[0];
}

function formatTrackLabel(strip: StripState): string {
  const shortNum = stripShortNumber(strip.id);
  const name = strip.name.trim();
  if (name && name.toLowerCase() !== shortNum.toLowerCase()) {
    return `${shortNum} (${name})`;
  }
  return shortNum;
}

async function scanAllLiveSlots(
  store: WmsdClientStore,
  strips: ReadonlyArray<StripState>,
): Promise<LiveDiscoveredSlot[]> {
  const trackMetaByKey = new Map<string, StripState>();
  const items: WmsdQueryItem[] = [];

  for (const s of strips) {
    if (s.id.track_type === 12) continue; // DCA / Link strips have no plugin rack
    trackMetaByKey.set(`${s.id.track_type}:${s.id.index}`, s);
    for (let slot = 0; slot < 8; slot++) {
      for (const cid of [0, 1, 3, 4, 6]) {
        items.push({
          tt: s.id.track_type,
          track: s.id.index,
          group: 4,
          sec_type: slot,
          sec_idx: -1,
          cid,
          mode: 0,
        });
      }
    }
  }

  if (items.length === 0) return [];
  const entries = await store.batchGet(items);

  const slotMap = new Map<
    string,
    {
      tt: number;
      track: number;
      slot: number;
      hasVal: number;
      hasText: string;
      name6: string;
      subcomp: string;
      bypassed: boolean;
      disabled: boolean;
    }
  >();

  for (const e of entries) {
    if (!e.ok) continue;
    const key = `${e.tt}:${e.track}:${e.sec_type}`;
    let cur = slotMap.get(key);
    if (!cur) {
      cur = {
        tt: e.tt,
        track: e.track,
        slot: e.sec_type,
        hasVal: 0,
        hasText: '',
        name6: '',
        subcomp: '',
        bypassed: false,
        disabled: false,
      };
      slotMap.set(key, cur);
    }
    const text = (e.text || '').trim();
    if (e.cid === 0) {
      cur.hasVal = e.value;
      cur.hasText = text;
    } else if (e.cid === 1) {
      cur.subcomp = text;
    } else if (e.cid === 3) {
      cur.bypassed = e.value > 0.5;
    } else if (e.cid === 4) {
      cur.disabled = e.value > 0.5;
    } else if (e.cid === 6) {
      cur.name6 = text;
    }
  }

  const out: LiveDiscoveredSlot[] = [];
  for (const cur of slotMap.values()) {
    const pluginName = (cur.name6 || cur.hasText).trim();
    const populated = Boolean(cur.hasVal > 0.5 || cur.hasText.length > 0 || pluginName.length > 0);
    if (!populated || !pluginName) continue;
    const strip = trackMetaByKey.get(`${cur.tt}:${cur.track}`);
    out.push({
      track: { track_type: cur.tt, index: cur.track },
      trackLabel: strip ? formatTrackLabel(strip) : `${cur.tt}:${cur.track}`,
      trackName: strip?.name.trim() ?? '',
      slot: cur.slot,
      pluginName,
      subcomp: cur.subcomp,
      bypassed: cur.bypassed,
      disabled: cur.disabled,
    });
  }

  out.sort((a, b) => {
    if (a.track.track_type !== b.track.track_type) return a.track.track_type - b.track.track_type;
    if (a.track.index !== b.track.index) return a.track.index - b.track.index;
    return a.slot - b.slot;
  });
  return out;
}

function createOfflineBinding(
  tree: ParsedGuiTree | null,
  params: ParsedParamTable | null,
  overrides: Record<string, number>,
  onChange: (key: string, value: number) => void,
): GuiTreeBinding {
  const ctrlByName = new Map<string, ParsedParam>();
  if (tree && params) {
    for (const c of tree.controllers) {
      if (c.primaryParam) {
        const p = params.byName.get(c.primaryParam);
        if (p) ctrlByName.set(c.name, p);
      }
    }
  }

  const resolveParam = (name: string): ParsedParam | undefined => {
    if (!params) return undefined;
    return params.byName.get(name) ?? ctrlByName.get(name);
  };

  const hiddenOverlayNames = new Set<string>();
  if (tree) {
    for (const c of tree.controllers) {
      if (
        c.flags.HideWhenDisabled &&
        /(demo|not\s*activ|missing|error|alert|warning|tooltip|help|info\s*box|popup\s*msg|no\s*anchor)/i.test(
          `${c.name} ${c.primaryParam ?? ''}`,
        )
      ) {
        hiddenOverlayNames.add(c.name);
        if (c.primaryParam) hiddenOverlayNames.add(c.primaryParam);
      }
    }
  }

  return {
    hasParam(name: string): boolean {
      return resolveParam(name) !== undefined;
    },
    getValue(name: string): number {
      const p = resolveParam(name);
      const key = p ? p.name : name;
      if (key in overrides) return overrides[key];
      if (name in overrides) return overrides[name];
      if (p) return getNormalizedParamDefault(p);
      return 0;
    },
    setValue(name: string, normalized: number): void {
      const p = resolveParam(name);
      const key = p ? p.name : name;
      onChange(key, normalized);
    },
    getDefaultValue(name: string): number | undefined {
      const p = resolveParam(name);
      return p ? getNormalizedParamDefault(p) : undefined;
    },
    getDisplay(name: string): string {
      const p = resolveParam(name);
      if (!p) return '';
      const key = p.name;
      const val = key in overrides ? overrides[key] : getNormalizedParamDefault(p);
      return formatParamDisplay(p, val);
    },
    getParamOptions(name: string) {
      const p = resolveParam(name);
      if (!p) return undefined;
      const entries = Object.entries(p.discreteLabels);
      if (entries.length === 0) return undefined;
      return entries.map(([k, label]) => ({
        value: Number(k),
        label,
      }));
    },
    getMeter(): number {
      return 0;
    },
    isDisabled(name: string): boolean {
      return hiddenOverlayNames.has(name);
    },
    isVisible(): boolean {
      return true;
    },
  };
}

export const PluginPreviewHarness: React.FC = () => {
  const initialParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const bareMode = initialParams.get('bare') === '1';

  const [liveMode, setLiveMode] = useState<boolean>(() => initialParams.get('live') === '1');
  const [catalog, setCatalog] = useState<AssetCatalog | null>(null);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [query, setQuery] = useState<string>(() => initialParams.get('preview_plugin') ?? '');
  const [explicitSubComp, setExplicitSubComp] = useState<string>(
    () => initialParams.get('subcomp') ?? '',
  );
  const [searchFilter, setSearchFilter] = useState('');
  const [overrides, setOverrides] = useState<Record<string, number>>({});
  const [loadedTree, setLoadedTree] = useState<ParsedGuiTree | null>(null);
  const [loadedParams, setLoadedParams] = useState<ParsedParamTable | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [renderToken, setRenderToken] = useState(1);

  // Live LV1 session state (only active when liveMode === true)
  const [wmsdStore, setWmsdStore] = useState<WmsdClientStore | null>(null);
  const [connStatus, setConnStatus] = useState<ConnectionStatus>('connecting');
  const [connMode, setConnMode] = useState<TransportMode>('disconnected');
  const [liveStrips, setLiveStrips] = useState<StripState[]>([]);
  const [liveSlots, setLiveSlots] = useState<LiveDiscoveredSlot[]>([]);
  const [liveScanState, setLiveScanState] = useState<'idle' | 'connecting' | 'scanning' | 'ready' | 'error'>('idle');
  const [liveScanError, setLiveScanError] = useState<string>('');
  const [activeLiveSlot, setActiveLiveSlot] = useState<LiveDiscoveredSlot | null>(null);
  const [liveParamsData, setLiveParamsData] = useState<CachedPluginParams | null>(null);
  const [liveDisabledCount, setLiveDisabledCount] = useState<number>(0);
  const [liveParamsReadyToken, setLiveParamsReadyToken] = useState<number>(0);
  const [liveParamsError, setLiveParamsError] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const tokenRef = useRef(1);
  const liveSlotsRef = useRef<LiveDiscoveredSlot[]>([]);
  const liveStripsRef = useRef<StripState[]>([]);
  const wmsdStoreRef = useRef<WmsdClientStore | null>(null);
  const initialScanDoneRef = useRef(false);

  const storeVersion = useWmsdStoreVersion(wmsdStore, activeLiveSlot?.track ?? null, activeLiveSlot?.slot);

  useEffect(() => {
    liveSlotsRef.current = liveSlots;
  }, [liveSlots]);

  useEffect(() => {
    liveStripsRef.current = liveStrips;
  }, [liveStrips]);

  useEffect(() => {
    let cancelled = false;
    fetchAssetCatalog()
      .then((cat) => {
        if (cancelled) return;
        setCatalog(cat);
        if (cat) {
          window.__YR_PREVIEW_CATALOG = cat.bundles.filter(
            (b) => b.scope === 'plugins' && b.has_gui_xml,
          );
        }
        setCatalogLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setCatalogLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Live LV1 transport & WmsdClientStore lifecycle
  useEffect(() => {
    if (!liveMode) {
      window.__YR_LIVE_STATUS = 'idle';
      window.__YR_LIVE_SLOTS = [];
      setWmsdStore(null);
      wmsdStoreRef.current = null;
      setLiveStrips([]);
      setLiveSlots([]);
      setActiveLiveSlot(null);
      setLiveScanState('idle');
      initialScanDoneRef.current = false;
      return;
    }

    setLiveScanState('connecting');
    window.__YR_LIVE_STATUS = 'connecting';
    window.__YR_LIVE_ERROR = '';
    initialScanDoneRef.current = false;

    const tr = new YourRemoteTransport({
      onStatusChange: (st, m) => {
        setConnStatus(st);
        setConnMode(m);
      },
      onReliableMsg: (msg) => {
        if (msg.type === 'snapshot') {
          setLiveStrips([...msg.strips]);
        } else if (msg.type === 'delta' && msg.patch.kind === 'strip_updated') {
          const updated = msg.patch.strip;
          setLiveStrips((prev) => {
            const idx = prev.findIndex(
              (s) => s.id.track_type === updated.id.track_type && s.id.index === updated.id.index,
            );
            if (idx < 0) return [...prev, updated];
            const next = [...prev];
            next[idx] = updated;
            return next;
          });
        }
      },
      onMeterPacket: () => {},
      onRtt: () => {},
    });

    const store = new WmsdClientStore(tr);
    wmsdStoreRef.current = store;
    setWmsdStore(store);
    tr.start();

    return () => {
      store.destroy();
      wmsdStoreRef.current = null;
      setWmsdStore(null);
      tr.destroy();
    };
  }, [liveMode]);

  const runLiveSlotScan = useCallback(async (): Promise<LiveDiscoveredSlot[]> => {
    const store = wmsdStoreRef.current;
    const strips = liveStripsRef.current;
    if (!store || !store.isConnected() || strips.length === 0) {
      return [];
    }
    setLiveScanState('scanning');
    setLiveScanError('');
    window.__YR_LIVE_STATUS = 'scanning';
    try {
      const discovered = await scanAllLiveSlots(store, strips);
      setLiveSlots(discovered);
      window.__YR_LIVE_SLOTS = discovered;
      setLiveScanState('ready');
      window.__YR_LIVE_STATUS = 'ready';
      return discovered;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLiveScanError(msg);
      setLiveScanState('error');
      window.__YR_LIVE_STATUS = 'error';
      window.__YR_LIVE_ERROR = msg;
      return [];
    }
  }, []);

  // Automatically trigger full-console rack scan once live LV1 snapshot + connection are ready
  useEffect(() => {
    if (!liveMode || !wmsdStore || connStatus !== 'connected' || liveStrips.length === 0) return;
    if (initialScanDoneRef.current) return;
    initialScanDoneRef.current = true;
    void runLiveSlotScan();
  }, [liveMode, wmsdStore, connStatus, liveStrips.length, runLiveSlotScan]);

  const selectLiveSlot = useCallback((slotInfo: LiveDiscoveredSlot) => {
    const nextToken = tokenRef.current + 1;
    tokenRef.current = nextToken;
    window.__YR_PREVIEW_READY = undefined;
    setLoadedTree(null);
    setLoadedParams(null);
    setLoadFailed(false);
    setLiveParamsData(null);
    setLiveDisabledCount(0);
    setLiveParamsReadyToken(0);
    setLiveParamsError(null);
    setActiveLiveSlot(slotInfo);
    setQuery(slotInfo.pluginName);
    setExplicitSubComp(slotInfo.subcomp);
    setRenderToken(nextToken);
    return nextToken;
  }, []);

  // Auto-select first discovered live slot in interactive (non-bare) live mode
  useEffect(() => {
    if (!liveMode || bareMode || activeLiveSlot || liveSlots.length === 0) return;
    selectLiveSlot(liveSlots[0]);
  }, [liveMode, bareMode, activeLiveSlot, liveSlots, selectLiveSlot]);

  // Load live plugin parameters, DisplayOnly states, disabled flags, and WMSD subscription
  useEffect(() => {
    if (!liveMode || !wmsdStore || !activeLiveSlot) return;
    const activeToken = renderToken;
    const { track, slot } = activeLiveSlot;
    let cancelled = false;

    const unsubWmsd = wmsdStore.subscribe(`preview-live:${track.track_type}:${track.index}:${slot}`, [
      { tracks: [track], groups: [4] },
    ]);

    (async () => {
      try {
        const paramsRes = await wmsdStore.enumPluginParams(track, slot);
        if (cancelled || tokenRef.current !== activeToken) return;
        const disabledList = await wmsdStore.getPluginDisabledParams(track, slot).catch(() => []);
        if (cancelled || tokenRef.current !== activeToken) return;
        setLiveParamsData(paramsRes);
        setLiveDisabledCount(disabledList.length);
        setLiveParamsError(null);
        setLiveParamsReadyToken(activeToken);
      } catch (err) {
        if (cancelled || tokenRef.current !== activeToken) return;
        setLiveParamsError(err instanceof Error ? err.message : String(err));
        setLiveParamsReadyToken(activeToken);
      }
    })();

    const pollId = !bareMode
      ? window.setInterval(() => {
          wmsdStore
            .getPluginDisabledParams(track, slot)
            .then((list) => {
              if (!cancelled) setLiveDisabledCount(list.length);
            })
            .catch(() => {});
        }, 500)
      : null;

    return () => {
      cancelled = true;
      unsubWmsd();
      if (pollId !== null) window.clearInterval(pollId);
    };
  }, [liveMode, wmsdStore, activeLiveSlot, renderToken, bareMode]);

  const pluginBundles = useMemo(() => {
    if (!catalog) return [];
    return catalog.bundles
      .filter((b) => b.scope === 'plugins' && b.has_gui_xml)
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [catalog]);

  // Expose fast in-page switch APIs for automated headless capture without full page reloads.
  useEffect(() => {
    window.__YR_SET_PREVIEW = (nextQuery: string, nextSubComp?: string) => {
      const nextToken = tokenRef.current + 1;
      tokenRef.current = nextToken;
      window.__YR_PREVIEW_READY = undefined;
      setLiveMode(false);
      setActiveLiveSlot(null);
      setOverrides({});
      setLoadedTree(null);
      setLoadedParams(null);
      setLoadFailed(false);
      setQuery(nextQuery);
      setExplicitSubComp(nextSubComp ?? '');
      setRenderToken(nextToken);
      return nextToken;
    };

    window.__YR_SCAN_LIVE_SLOTS = () => runLiveSlotScan();

    window.__YR_SET_LIVE_SLOT = (trackType: number, trackIndex: number, slot: number) => {
      const matched = liveSlotsRef.current.find(
        (s) => s.track.track_type === trackType && s.track.index === trackIndex && s.slot === slot,
      );
      const target: LiveDiscoveredSlot = matched ?? {
        track: { track_type: trackType, index: trackIndex },
        trackLabel: `${trackType}:${trackIndex}`,
        trackName: '',
        slot,
        pluginName: '',
        subcomp: '',
        bypassed: false,
        disabled: false,
      };
      return selectLiveSlot(target);
    };

    return () => {
      delete window.__YR_SET_PREVIEW;
      delete window.__YR_SCAN_LIVE_SLOTS;
      delete window.__YR_SET_LIVE_SLOT;
    };
  }, [runLiveSlotScan, selectLiveSlot]);

  // Resolve target bundle & SubComp from offline query or live LV1 slot
  const resolved = useMemo(() => {
    if (!catalogLoaded) {
      return { entry: null as BundleAssetEntry | null, subComp: undefined as string | undefined };
    }

    if (liveMode) {
      if (!activeLiveSlot || liveParamsReadyToken !== renderToken || liveParamsError) {
        return { entry: null, subComp: undefined };
      }
      const effName = (liveParamsData?.pluginName || activeLiveSlot.pluginName || '').trim();
      const effSub = (liveParamsData?.subcomp || activeLiveSlot.subcomp || '').trim();
      if (!effName && !effSub) return { entry: null, subComp: undefined };
      const { base, channelHint } = stripChannelSuffix(effName);
      const entry =
        findPluginBundleByName(effName, effSub || undefined) ??
        findPluginBundleByName(base, effSub || undefined) ??
        null;
      if (!entry) return { entry: null, subComp: effSub || undefined };
      return {
        entry,
        subComp: pickDefaultSubComp(entry, effSub, channelHint),
      };
    }

    const effectiveQuery = query.trim();
    if (!effectiveQuery) {
      const first = !bareMode ? (pluginBundles[0] ?? null) : null;
      return {
        entry: first,
        subComp: first ? pickDefaultSubComp(first, '', null) : undefined,
      };
    }
    const { base, channelHint } = stripChannelSuffix(effectiveQuery);
    const entry =
      findPluginBundleByName(effectiveQuery, explicitSubComp || undefined) ??
      findPluginBundleByName(base, explicitSubComp || undefined) ??
      null;
    if (!entry) return { entry: null, subComp: undefined };
    return {
      entry,
      subComp: pickDefaultSubComp(entry, explicitSubComp, channelHint),
    };
  }, [
    catalogLoaded,
    liveMode,
    activeLiveSlot,
    liveParamsReadyToken,
    renderToken,
    liveParamsError,
    liveParamsData,
    query,
    explicitSubComp,
    bareMode,
    pluginBundles,
  ]);

  const handleOverrideChange = useCallback((key: string, value: number) => {
    setOverrides((prev) => ({ ...prev, [key]: value }));
  }, []);

  const offlineBinding = useMemo(
    () => createOfflineBinding(loadedTree, loadedParams, overrides, handleOverrideChange),
    [loadedTree, loadedParams, overrides, handleOverrideChange],
  );

  const liveBinding = useMemo(() => {
    void storeVersion;
    if (!liveMode || !wmsdStore || !activeLiveSlot || !liveParamsData) return null;
    return createPluginGuiTreeBinding(
      wmsdStore,
      activeLiveSlot.track,
      activeLiveSlot.slot,
      liveParamsData.params,
      { disabled: activeLiveSlot.disabled },
    );
  }, [liveMode, wmsdStore, activeLiveSlot, liveParamsData, storeVersion]);

  const activeBinding = liveMode && liveBinding ? liveBinding : offlineBinding;

  const selectInteractive = useCallback((bundleName: string, subComp = '') => {
    const nextToken = tokenRef.current + 1;
    tokenRef.current = nextToken;
    window.__YR_PREVIEW_READY = undefined;
    setOverrides({});
    setLoadedTree(null);
    setLoadedParams(null);
    setLoadFailed(false);
    setQuery(bundleName);
    setExplicitSubComp(subComp);
    setRenderToken(nextToken);
    const url = new URL(window.location.href);
    url.searchParams.set('preview_plugin', bundleName);
    if (subComp) url.searchParams.set('subcomp', subComp);
    else url.searchParams.delete('subcomp');
    window.history.replaceState(null, '', url.toString());
  }, []);

  // Wait for live params (when liveMode) + ZIP unpack + XML tree + all <img> elements to decode,
  // then signal __YR_PREVIEW_READY.
  useEffect(() => {
    if (!catalogLoaded) return;
    const activeToken = renderToken;
    let cancelled = false;

    if (liveMode) {
      if (!activeLiveSlot) return;
      if (liveParamsReadyToken !== activeToken) return;
      if (liveParamsError) {
        window.__YR_PREVIEW_READY = {
          token: activeToken,
          status: 'error',
          query: activeLiveSlot.pluginName,
          bundle: '',
          subComp: activeLiveSlot.subcomp,
          width: 0,
          height: 0,
          controllers: 0,
          picts: 0,
          brokenImgs: 0,
          totalImgs: 0,
          liveTrack: activeLiveSlot.track,
          liveSlot: activeLiveSlot.slot,
          error: liveParamsError,
        };
        return;
      }
    }

    if (!resolved.entry) {
      const hasQuery = liveMode ? Boolean(activeLiveSlot) : Boolean(query.trim());
      if (hasQuery) {
        window.__YR_PREVIEW_READY = {
          token: activeToken,
          status: 'not_found',
          query: liveMode ? (liveParamsData?.pluginName || activeLiveSlot?.pluginName || '') : query,
          bundle: '',
          subComp: liveMode
            ? (liveParamsData?.subcomp || activeLiveSlot?.subcomp || '')
            : explicitSubComp,
          width: 0,
          height: 0,
          controllers: 0,
          picts: 0,
          brokenImgs: 0,
          totalImgs: 0,
          ...(liveMode && activeLiveSlot
            ? {
                liveTrack: activeLiveSlot.track,
                liveSlot: activeLiveSlot.slot,
                liveParamCount: liveParamsData?.params.length ?? 0,
                liveDisabledCount,
              }
            : {}),
        };
      }
      return;
    }

    if (loadFailed) {
      window.__YR_PREVIEW_READY = {
        token: activeToken,
        status: 'empty',
        query,
        bundle: resolved.entry.name,
        subComp: resolved.subComp ?? '',
        width: 0,
        height: 0,
        controllers: 0,
        picts: 0,
        brokenImgs: 0,
        totalImgs: 0,
        ...(liveMode && activeLiveSlot
          ? {
              liveTrack: activeLiveSlot.track,
              liveSlot: activeLiveSlot.slot,
              liveParamCount: liveParamsData?.params.length ?? 0,
              liveDisabledCount,
            }
          : {}),
      };
      return;
    }

    if (!loadedTree) return;

    const entry = resolved.entry;
    const activeSubComp = resolved.subComp ?? '';

    (async () => {
      try {
        await ensureBundleSprites('plugins', entry.name);
      } catch {
        // Proceed even if sprite unpack returned null
      }
      if (cancelled || tokenRef.current !== activeToken) return;

      // Allow React to flush updated blob URLs into DOM
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      if (cancelled || tokenRef.current !== activeToken) return;

      const stage = stageRef.current;
      const imgs = stage ? Array.from(stage.querySelectorAll('img')) : [];
      await Promise.all(
        imgs.map(
          (img) =>
            new Promise<void>((resolve) => {
              if (img.complete) {
                resolve();
                return;
              }
              const timer = window.setTimeout(resolve, 1500);
              const done = () => {
                window.clearTimeout(timer);
                resolve();
              };
              img.addEventListener('load', done, { once: true });
              img.addEventListener('error', done, { once: true });
            }),
        ),
      );
      if (cancelled || tokenRef.current !== activeToken) return;

      // In live mode, wait briefly for 0x04 GraphicStream frames & HideWhenDisabled layout settle
      if (liveMode) {
        await new Promise<void>((r) => window.setTimeout(r, 350));
        if (cancelled || tokenRef.current !== activeToken) return;
      }

      // Final paint settle frame
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      if (cancelled || tokenRef.current !== activeToken) return;

      const finalImgs = stage ? Array.from(stage.querySelectorAll('img')) : [];
      const brokenImgs = finalImgs.filter((img) => !img.complete || img.naturalWidth === 0).length;
      const isEmpty = loadedTree.controllers.length === 0 && loadedTree.picts.length === 0;
      const stageRect = stage ? stage.getBoundingClientRect() : null;
      const actualW =
        stageRect && stageRect.width > 0 ? Math.round(stageRect.width) : loadedTree.viewRect.w;
      const actualH =
        stageRect && stageRect.height > 0 ? Math.round(stageRect.height) : loadedTree.viewRect.h;

      window.__YR_PREVIEW_READY = {
        token: activeToken,
        status: isEmpty ? 'empty' : 'ok',
        query: liveMode ? (liveParamsData?.pluginName || activeLiveSlot?.pluginName || '') : query,
        bundle: entry.name,
        subComp: activeSubComp,
        width: actualW,
        height: actualH,
        controllers: loadedTree.controllers.length,
        picts: loadedTree.picts.length,
        brokenImgs,
        totalImgs: finalImgs.length,
        ...(liveMode && activeLiveSlot
          ? {
              liveTrack: activeLiveSlot.track,
              liveSlot: activeLiveSlot.slot,
              liveParamCount: liveParamsData?.params.length ?? 0,
              liveDisabledCount,
            }
          : {}),
      };
    })();

    return () => {
      cancelled = true;
    };
  }, [
    catalogLoaded,
    liveMode,
    activeLiveSlot,
    liveParamsReadyToken,
    liveParamsError,
    liveParamsData,
    liveDisabledCount,
    resolved.entry,
    resolved.subComp,
    loadedTree,
    loadFailed,
    query,
    explicitSubComp,
    renderToken,
  ]);

  const filteredBundles = useMemo(() => {
    const q = searchFilter.trim().toLowerCase();
    if (!q) return pluginBundles;
    return pluginBundles.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        (b.aliases ?? []).some((a) => a.toLowerCase().includes(q)),
    );
  }, [pluginBundles, searchFilter]);

  const filteredLiveSlots = useMemo(() => {
    const q = searchFilter.trim().toLowerCase();
    if (!q) return liveSlots;
    return liveSlots.filter((s) =>
      `${s.pluginName} ${s.subcomp} ${s.trackLabel}`.toLowerCase().includes(q),
    );
  }, [liveSlots, searchFilter]);

  const canRenderStage = Boolean(
    resolved.entry && (!liveMode || (wmsdStore && activeLiveSlot && liveBinding)),
  );

  const rendererNode = canRenderStage && resolved.entry ? (
    <div
      id="yr-preview-stage"
      ref={stageRef}
      style={{
        position: 'relative',
        display: 'inline-block',
        lineHeight: 0,
        background: '#000',
      }}
    >
      <WavesGUITreeRenderer
        key={`${resolved.entry.name}::${resolved.subComp ?? '*'}::${renderToken}`}
        scope="plugins"
        bundle={resolved.entry.name}
        subComp={resolved.subComp}
        bypassed={liveMode ? Boolean(activeLiveSlot?.bypassed) : false}
        binding={activeBinding}
        customWidgets={BUILTIN_CUSTOM_WIDGETS}
        scaleMode="native"
        scale={1}
        onLoaded={(tree, params) => {
          setLoadedTree(tree);
          setLoadedParams(params);
          if (tree.controllers.length === 0 && tree.picts.length === 0) {
            setLoadFailed(true);
          }
        }}
        overlay={
          liveMode && wmsdStore && activeLiveSlot && loadedTree ? (
            <GraphicStreamCanvas
              store={wmsdStore}
              track={activeLiveSlot.track}
              slot={activeLiveSlot.slot}
              width={loadedTree.viewRect.w}
              height={loadedTree.viewRect.h}
            />
          ) : undefined
        }
        fallback={
          <div style={{ padding: '24px', color: '#9ca3af', fontSize: '13px' }}>
            Loading {resolved.entry.name}...
          </div>
        }
      />
    </div>
  ) : (
    <div style={{ padding: '24px', color: '#9ca3af', fontSize: '13px' }}>
      {liveMode
        ? liveScanState === 'connecting'
          ? 'Connecting to live LV1...'
          : liveScanState === 'scanning'
            ? 'Scanning all LV1 rack slots...'
            : liveParamsError
              ? `Live param error: ${liveParamsError}`
              : activeLiveSlot
                ? liveParamsReadyToken !== renderToken
                  ? `Loading live params for ${activeLiveSlot.pluginName}...`
                  : `Plugin bundle not found: ${activeLiveSlot.pluginName} [${activeLiveSlot.subcomp}]`
                : liveSlots.length === 0
                  ? 'No populated plugin slots found in running LV1 session'
                  : 'Select a live plugin slot'
        : catalogLoaded
          ? `Plugin not found: ${query || '(none selected)'}`
          : 'Loading asset catalog...'}
    </div>
  );

  if (bareMode) {
    return (
      <div
        style={{
          margin: 0,
          padding: 0,
          minWidth: '100vw',
          minHeight: '100vh',
          background: '#000',
          overflow: 'auto',
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'flex-start',
        }}
      >
        {rendererNode}
      </div>
    );
  }

  return (
    <div
      style={{
        display: 'flex',
        width: '100vw',
        height: '100vh',
        background: '#161616',
        color: '#e5e5e5',
        fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif',
        overflow: 'hidden',
      }}
    >
      {/* Left sidebar */}
      <aside
        style={{
          width: '280px',
          flexShrink: 0,
          background: '#222222',
          borderRight: '1px solid #3c3c3c',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div style={{ padding: '10px', borderBottom: '1px solid #3c3c3c' }}>
          <div style={{ display: 'flex', gap: '4px', marginBottom: '8px' }}>
            <button
              type="button"
              onClick={() => setLiveMode(false)}
              style={{
                flex: 1,
                background: !liveMode ? '#38c9ff' : '#161616',
                color: !liveMode ? '#111' : '#ccc',
                border: '1px solid #555',
                padding: '4px 6px',
                fontSize: '11px',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              Offline ({pluginBundles.length})
            </button>
            <button
              type="button"
              onClick={() => setLiveMode(true)}
              style={{
                flex: 1,
                background: liveMode ? '#22c55e' : '#161616',
                color: liveMode ? '#09150d' : '#ccc',
                border: '1px solid #555',
                padding: '4px 6px',
                fontSize: '11px',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              Live LV1 ({liveSlots.length})
            </button>
          </div>
          {liveMode && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: '11px',
                color: connStatus === 'connected' ? '#4ade80' : '#fbbf24',
                marginBottom: '6px',
              }}
            >
              <span>
                {connStatus === 'connected' ? `Connected (${connMode})` : connStatus}
                {liveScanError ? ` - ${liveScanError}` : ''}
              </span>
              <button
                type="button"
                onClick={() => void runLiveSlotScan()}
                style={{
                  background: '#1a1a1a',
                  color: '#ddd',
                  border: '1px solid #555',
                  padding: '2px 7px',
                  fontSize: '11px',
                  cursor: 'pointer',
                }}
              >
                Rescan
              </button>
            </div>
          )}
          <input
            type="text"
            value={searchFilter}
            onChange={(e) => setSearchFilter(e.target.value)}
            placeholder={liveMode ? 'Filter live slots...' : 'Search bundle...'}
            style={{
              width: '100%',
              boxSizing: 'border-box',
              background: '#141414',
              color: '#f0f0f0',
              border: '1px solid #555',
              padding: '5px 8px',
              fontSize: '12px',
              outline: 'none',
            }}
          />
        </div>
        <div style={{ flex: 1, overflowY: 'auto' }}>
          {liveMode
            ? filteredLiveSlots.map((s) => {
                const active =
                  activeLiveSlot?.track.track_type === s.track.track_type &&
                  activeLiveSlot?.track.index === s.track.index &&
                  activeLiveSlot?.slot === s.slot;
                return (
                  <div
                    key={`${s.track.track_type}:${s.track.index}:${s.slot}`}
                    onClick={() => selectLiveSlot(s)}
                    style={{
                      padding: '6px 10px',
                      fontSize: '12px',
                      cursor: 'pointer',
                      background: active ? '#22c55e' : 'transparent',
                      color: active ? '#07140c' : '#e0e0e0',
                      fontWeight: active ? 700 : 400,
                      borderBottom: '1px solid #2d2d2d',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: '6px',
                      }}
                    >
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {s.pluginName}
                      </span>
                      <span style={{ opacity: 0.75, fontSize: '11px', flexShrink: 0 }}>
                        {s.subcomp}
                      </span>
                    </div>
                    <div style={{ fontSize: '10px', opacity: 0.75, marginTop: '2px' }}>
                      {s.trackLabel} Slot {s.slot}
                      {s.bypassed ? ' [BYP]' : ''}
                      {s.disabled ? ' [DIS]' : ''}
                    </div>
                  </div>
                );
              })
            : filteredBundles.map((b) => {
                const active = resolved.entry?.name === b.name;
                return (
                  <div
                    key={b.name}
                    onClick={() => selectInteractive(b.name, '')}
                    style={{
                      padding: '6px 10px',
                      fontSize: '12px',
                      cursor: 'pointer',
                      background: active ? '#38c9ff' : 'transparent',
                      color: active ? '#111' : '#e0e0e0',
                      fontWeight: active ? 700 : 400,
                      borderBottom: '1px solid #2d2d2d',
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: '6px',
                    }}
                  >
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {b.name}
                    </span>
                    <span style={{ opacity: 0.7, fontSize: '11px', flexShrink: 0 }}>
                      {b.subcomps?.length ?? 0}
                    </span>
                  </div>
                );
              })}
        </div>
      </aside>

      {/* Main preview canvas */}
      <main
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <header
          style={{
            height: '42px',
            flexShrink: 0,
            background: '#2b2b2b',
            borderBottom: '1px solid #444',
            padding: '0 14px',
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            fontSize: '12px',
          }}
        >
          <span style={{ fontWeight: 700, color: '#fff' }}>
            {liveMode && activeLiveSlot
              ? `${activeLiveSlot.trackLabel} S${activeLiveSlot.slot}: ${activeLiveSlot.pluginName}`
              : resolved.entry
                ? resolved.entry.name
                : 'Select a plugin'}
          </span>
          {loadedTree && (
            <span style={{ color: '#9ca3af' }}>
              {loadedTree.viewRect.w}x{loadedTree.viewRect.h} ({loadedTree.controllers.length} ctrls,{' '}
              {loadedTree.picts.length} picts)
            </span>
          )}
          {liveMode && activeLiveSlot && liveParamsData && (
            <span style={{ color: '#4ade80' }}>
              Live params: {liveParamsData.params.length}, disabled: {liveDisabledCount}
            </span>
          )}
          {!liveMode && resolved.entry?.subcomps && resolved.entry.subcomps.length > 0 && (
            <div style={{ display: 'flex', gap: '4px', marginLeft: 'auto', flexWrap: 'wrap' }}>
              {resolved.entry.subcomps.slice(0, 10).map((sc) => {
                const isCur = resolved.subComp === sc;
                return (
                  <button
                    key={sc}
                    type="button"
                    onClick={() => selectInteractive(resolved.entry!.name, sc)}
                    style={{
                      background: isCur ? '#38c9ff' : '#1a1a1a',
                      color: isCur ? '#111' : '#ddd',
                      border: '1px solid #555',
                      padding: '2px 7px',
                      fontSize: '11px',
                      fontWeight: isCur ? 700 : 500,
                      cursor: 'pointer',
                    }}
                  >
                    {sc}
                  </button>
                );
              })}
            </div>
          )}
        </header>
        <div
          style={{
            flex: 1,
            overflow: 'auto',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '20px',
            background: '#111',
          }}
        >
          {rendererNode}
        </div>
      </main>
    </div>
  );
};
