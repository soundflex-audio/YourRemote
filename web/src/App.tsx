import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { runSessionAssetPreload, type PreloadProgress } from './assetPreloader';
import { ChannelStrip, EmptyChannelSlot } from './components/ChannelStrip';
import { LayerPanel } from './components/LayerPanel';
import { getContrastText, getLv1PaletteColor } from './faderCurve';
import {
  DEFAULT_SKIN_MANIFEST,
  fetchLv1Skin,
  lv1SpriteUrl,
  useZipAssetsVersion,
  type Lv1SkinManifest,
} from './lv1Skin';
import { AllPage } from './pages/all';
import { ChannelPage } from './pages/channel';
import {
  ChFocusBay,
  bayNeedsExtMeters,
  defaultOverviewBayConfig,
  getActiveBayModes,
  getPresetDef,
  getVisibleBayWmsdItems,
  matchModePreset,
  normalizeBayMode,
  presetToBayConfig,
  type ModePresetId,
  type OverviewBayConfig,
  type OverviewBayMode,
} from './pages/overview';
import {
  readRouteFromLocation,
  replaceRouteInLocation,
  type ConsolePageId,
} from './router';
import {
  YourRemoteTransport,
  type ConnectionStatus,
  type TransportMode,
} from './transport';
import {
  buildCustomLayers,
  buildLv1Layers,
  buildSpillLayers,
  routeKey,
  stripShortNumber,
  trackKey,
  type AuxBusInfo,
  type BankMode,
  type CustomLayoutsState,
  type GlobalControlsState,
  type InternalRoute,
  type MeterReading,
  type MixerOp,
  type MixerViewId,
  type RouteTargets,
  type ScenesState,
  type SpillGroup,
  type StripState,
  type TopBayMode,
  type TrackId,
} from './types';
import { WmsdClientStore, useWmsdBatch } from './wmsdClient';

const LEFT_LABELS_W = 128;
const LEFT_GAP_W = 2;
const STRIP_GAP_W = 1;
const MASTER_SEP_W = 4;

interface ChannelPluginRequest {
  track: TrackId;
  slot: number;
  seq: number;
}

interface MixerViewState {
  bankMode: BankMode;
  prevBankMode: 'factory' | 'custom';
  factoryLayerId: string;
  customLayerId: string;
  spillLayerId: string;
  spillOwnerKey: string;
  selectedKey: string;
  bayConfig: OverviewBayConfig;
  lastActiveTopBay: Exclude<OverviewBayMode, 'off'>;
  flippedAuxIndex: number | null;
}

function makeInitialView(
  initialLayer: string,
  initialMode: BankMode,
  initialBayConfig: OverviewBayConfig,
  initialSof: number | null,
  initialSelectedKey: string,
  mixerIdx: MixerViewId,
): MixerViewState {
  return {
    bankMode: initialMode,
    prevBankMode: initialMode === 'custom' ? 'custom' : 'factory',
    factoryLayerId: initialLayer,
    customLayerId: `custom-m${mixerIdx + 1}-0`,
    spillLayerId: 'spill-p0',
    spillOwnerKey: '',
    selectedKey: initialSelectedKey,
    bayConfig: initialBayConfig,
    lastActiveTopBay: initialBayConfig.top === 'off' ? 'input' : initialBayConfig.top,
    flippedAuxIndex: initialSof,
  };
}

function readWindowSize(): { w: number; h: number } {
  const w = window.visualViewport?.width ?? window.innerWidth;
  const h = window.visualViewport?.height ?? window.innerHeight;
  return { w: Math.max(1, w), h: Math.max(1, h) };
}

function formatClock(d: Date): string {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function isAuxBayMode(mode: OverviewBayMode): boolean {
  return mode === 'fx' || mode === 'mon1' || mode === 'mon2' || mode === 'mon3';
}

function bayCaptionText(mode: OverviewBayMode): string {
  switch (mode) {
    case 'input':
      return 'Input';
    case 'rack':
      return 'Rack';
    case 'dyn-eq':
      return 'Dyn / EQ';
    case 'ch-focus':
      return 'Ch Focus';
    case 'small-fader':
      return 'Fader';
    case 'fx':
      return 'FX Sends';
    case 'mon1':
      return 'Mon 1-8';
    case 'mon2':
      return 'Mon 9-16';
    case 'mon3':
      return 'Mon 17-24';
    case 'group-route':
      return 'Group Route';
    case 'main-route':
      return 'Main Route';
    case 'dugan':
      return 'Dugan';
    case 'iem':
      return 'eMo IEM';
    case 'off':
      return 'Off';
  }
}

export function App() {
  useZipAssetsVersion();
  const [skin, setSkin] = useState<Lv1SkinManifest>(DEFAULT_SKIN_MANIFEST);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [mode, setMode] = useState<TransportMode>('disconnected');
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [rev, setRev] = useState<number>(0);
  const [meterFps, setMeterFps] = useState<number>(0);
  const [meterStale, setMeterStale] = useState<boolean>(false);
  const [droppedPackets, setDroppedPackets] = useState<number>(0);
  const [stripsMap, setStripsMap] = useState<Map<string, StripState>>(() => new Map());
  const [muteGroups, setMuteGroups] = useState<boolean[]>(() => Array(8).fill(false));
  const [globalControls, setGlobalControls] = useState<GlobalControlsState>({
    talk: false,
    talk_preset: null,
    mute_all: false,
  });
  const [scenes, setScenes] = useState<ScenesState>({ list: [], current: null });
  const [customLayouts, setCustomLayouts] = useState<CustomLayoutsState>({
    mixer1: [],
    mixer2: [],
  });
  const [spillGroups, setSpillGroups] = useState<SpillGroup[]>([]);
  const [auxBuses, setAuxBuses] = useState<AuxBusInfo[]>([]);
  const [routes, setRoutes] = useState<InternalRoute[]>([]);
  const [wmsdStore, setWmsdStore] = useState<WmsdClientStore | null>(null);

  // Parse startup route state strictly from URL (no localStorage/sessionStorage)
  const initialRoute = useMemo(() => readRouteFromLocation(), []);

  const [activePage, setActivePage] = useState<ConsolePageId>(initialRoute.page);
  const [lastMixerView, setLastMixerView] = useState<MixerViewId>(
    initialRoute.page === 'mixer2' ? 1 : 0,
  );

  // Strictly web-local Mix Buss overrides per trackKey (NEVER written to LV1 group=0 cid=21)
  const [mixBussFlips, setMixBussFlips] = useState<Record<string, boolean>>({});
  const defaultMixBussFlip = initialRoute.mixBuss;

  const [mixerViews, setMixerViews] = useState<[MixerViewState, MixerViewState]>(() => {
    const buildConfig = (idx: MixerViewId): OverviewBayConfig => {
      const isInitialTarget =
        (idx === 0 && initialRoute.page !== 'mixer2') ||
        (idx === 1 && initialRoute.page === 'mixer2');
      if (isInitialTarget && initialRoute.bayConfig) {
        return initialRoute.bayConfig;
      }
      return defaultOverviewBayConfig();
    };
    const initialSelKey = initialRoute.track ? trackKey(initialRoute.track) : '';
    return [
      makeInitialView(
        initialRoute.layer,
        initialRoute.mode,
        buildConfig(0),
        initialRoute.page === 'mixer2' ? null : initialRoute.sof,
        initialSelKey,
        0,
      ),
      makeInitialView(
        initialRoute.layer,
        initialRoute.mode,
        buildConfig(1),
        initialRoute.page === 'mixer2' ? initialRoute.sof : null,
        initialSelKey,
        1,
      ),
    ];
  });

  const [channelPluginTarget, setChannelPluginTarget] = useState<ChannelPluginRequest | null>(() => {
    if (initialRoute.pluginSlot !== null && initialRoute.track) {
      return { track: initialRoute.track, slot: initialRoute.pluginSlot, seq: 1 };
    }
    return null;
  });
  const [activeChannelPluginSlot, setActiveChannelPluginSlot] = useState<number | null>(
    initialRoute.page === 'channel' ? initialRoute.pluginSlot : null,
  );
  const pendingAutoPluginSlotRef = useRef<number | null>(
    initialRoute.pluginSlot !== null && !initialRoute.track ? initialRoute.pluginSlot : null,
  );
  const [channelExtMeterTracks, setChannelExtMeterTracks] = useState<TrackId[]>([]);

  const [channelMenuOpen, setChannelMenuOpen] = useState<boolean>(false);
  const [scenesMenuOpen, setScenesMenuOpen] = useState<boolean>(false);
  const [talkPresetOpen, setTalkPresetOpen] = useState<boolean>(false);
  const [pendingTracks, setPendingTracks] = useState<Set<string>>(() => new Set());
  const [clockText, setClockText] = useState<string>(() => formatClock(new Date()));
  const [winSize, setWinSize] = useState<{ w: number; h: number }>(readWindowSize);
  const [portraitMode, setPortraitMode] = useState<'vertical' | 'horizontal'>('vertical');
  const [layerDrawerOpen, setLayerDrawerOpen] = useState<boolean>(false);
  const [viewportBox, setViewportBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  const mixerViewportRef = useRef<HTMLDivElement | null>(null);
  const channelPillRef = useRef<HTMLDivElement | null>(null);
  const scenesPillRef = useRef<HTMLDivElement | null>(null);
  const talkGroupRef = useRef<HTMLDivElement | null>(null);
  const transportRef = useRef<YourRemoteTransport | null>(null);
  const pendingCmdMap = useRef<Map<number, string>>(new Map());
  const stripMeterListenersRef = useRef<Map<string, (m: MeterReading) => void>>(new Map());
  const miniMeterListenersRef = useRef<Map<string, Map<string, (m: MeterReading) => void>>>(
    new Map(),
  );
  const meterFramesSecRef = useRef<number>(0);
  const lastMeterAtRef = useRef<number>(0);

  const activeMixer: MixerViewId =
    activePage === 'mixer2' ? 1 : activePage === 'mixer1' ? 0 : lastMixerView;
  const isOverviewPage = activePage === 'mixer1' || activePage === 'mixer2';
  const currentView = mixerViews[activeMixer];

  const selectConsolePage = useCallback((page: ConsolePageId) => {
    setActivePage(page);
    if (page === 'mixer1') setLastMixerView(0);
    else if (page === 'mixer2') setLastMixerView(1);
    setLayerDrawerOpen(false);
  }, []);

  const updateCurrentView = useCallback(
    (updater: (prev: MixerViewState) => MixerViewState) => {
      setMixerViews((prev) => {
        const nextView = updater(prev[activeMixer]);
        if (nextView === prev[activeMixer]) return prev;
        return activeMixer === 0 ? [nextView, prev[1]] : [prev[0], nextView];
      });
    },
    [activeMixer],
  );

  // Close Channel / Scenes / Talk Preset popovers on outside click or Escape
  useEffect(() => {
    if (!channelMenuOpen && !scenesMenuOpen && !talkPresetOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        channelMenuOpen &&
        channelPillRef.current &&
        target &&
        !channelPillRef.current.contains(target)
      ) {
        setChannelMenuOpen(false);
      }
      if (
        scenesMenuOpen &&
        scenesPillRef.current &&
        target &&
        !scenesPillRef.current.contains(target)
      ) {
        setScenesMenuOpen(false);
      }
      if (
        talkPresetOpen &&
        talkGroupRef.current &&
        target &&
        !talkGroupRef.current.contains(target)
      ) {
        setTalkPresetOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setChannelMenuOpen(false);
        setScenesMenuOpen(false);
        setTalkPresetOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [channelMenuOpen, scenesMenuOpen, talkPresetOpen]);

  const [preloadProgress, setPreloadProgress] = useState<PreloadProgress | null>(null);
  const [preloadDismissed, setPreloadDismissed] = useState<boolean>(false);
  const [preloadDone, setPreloadDone] = useState<boolean>(false);
  const liveSessionRef = useRef<{
    store: WmsdClientStore | null;
    strips: ReadonlyArray<StripState>;
  }>({ store: null, strips: [] });

  // Discover runtime LV1 native assets and run full startup preload into browser memory
  // (fonts + all Overview bundles + EMO-Track Channel + all plugins currently loaded in the session)
  useEffect(() => {
    let active = true;
    let hideTimer: number | null = null;
    fetchLv1Skin().then((manifest) => {
      if (!active) return;
      setSkin(manifest);
      if (!manifest.available && !manifest.fonts_available) {
        setPreloadDone(true);
        return;
      }
      void runSessionAssetPreload({
        fontsAvailable: manifest.fonts_available,
        getLiveSession: () => liveSessionRef.current,
        onProgress: (p) => {
          if (!active) return;
          setPreloadProgress(p);
          if (p.phase === 'done') {
            hideTimer = window.setTimeout(() => {
              if (active) setPreloadDone(true);
            }, 320);
          }
        },
        isCancelled: () => !active,
      });
    });
    return () => {
      active = false;
      if (hideTimer !== null) window.clearTimeout(hideTimer);
    };
  }, []);

  // Track physical window orientation (portrait vs landscape)
  useEffect(() => {
    const onResize = () => {
      const next = readWindowSize();
      setWinSize((prev) =>
        Math.abs(prev.w - next.w) < 0.5 && Math.abs(prev.h - next.h) < 0.5 ? prev : next,
      );
    };
    onResize();
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
    };
  }, []);

  const isDevicePortrait = winSize.h > winSize.w;
  const rotateToLandscape = isDevicePortrait && portraitMode === 'horizontal';
  const isVerticalScrollMode = isDevicePortrait && portraitMode === 'vertical';
  const shellW = rotateToLandscape ? winSize.h : winSize.w;
  const shellH = rotateToLandscape ? winSize.w : winSize.h;
  const useLayerDrawer = shellW < 760 || shellH < 500;
  const isNarrowPortrait = isVerticalScrollMode && shellW < 640;
  const isCompactBar = !isNarrowPortrait && (shellH < 520 || shellW < 1120);

  useEffect(() => {
    if (!useLayerDrawer && layerDrawerOpen) {
      setLayerDrawerOpen(false);
    }
  }, [useLayerDrawer, layerDrawerOpen]);

  useEffect(() => {
    if (!isOverviewPage) return;
    const el = mixerViewportRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.max(1, el.clientWidth - 4);
      const h = Math.max(1, el.clientHeight - 4);
      setViewportBox((prev) =>
        Math.abs(prev.w - w) < 0.5 && Math.abs(prev.h - h) < 0.5 ? prev : { w, h },
      );
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [isOverviewPage, rotateToLandscape, isVerticalScrollMode, useLayerDrawer, isNarrowPortrait]);

  useEffect(() => {
    const id = window.setInterval(() => setClockText(formatClock(new Date())), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Initialize WebTransport-first + automatic WSS fallback transport and WmsdClientStore once
  useEffect(() => {
    const tr = new YourRemoteTransport({
      onStatusChange: (st, m) => {
        setStatus(st);
        setMode(m);
      },
      onReliableMsg: (msg) => {
        if (msg.type === 'hello') {
          setRev(msg.rev);
        } else if (msg.type === 'snapshot') {
          setRev(msg.rev);
          const next = new Map<string, StripState>();
          for (const s of msg.strips) {
            next.set(trackKey(s.id), s);
          }
          setStripsMap(next);
          if (msg.mute_groups && msg.mute_groups.length === 8) {
            setMuteGroups([...msg.mute_groups]);
          }
          if (msg.global) {
            setGlobalControls(msg.global);
          }
          if (msg.scenes) {
            setScenes(msg.scenes);
          }
          if (msg.custom_layouts) {
            setCustomLayouts(msg.custom_layouts);
          }
          if (msg.spill_groups) {
            setSpillGroups(msg.spill_groups);
          }
          if (msg.aux_buses) {
            setAuxBuses(msg.aux_buses);
          }
          if (msg.routes) {
            setRoutes(msg.routes);
          }
        } else if (msg.type === 'delta') {
          setRev(msg.rev);
          const patch = msg.patch;
          if (patch.kind === 'strip_updated') {
            const updated = patch.strip;
            const k = trackKey(updated.id);
            setStripsMap((prev) => {
              const next = new Map(prev);
              next.set(k, updated);
              return next;
            });
          } else if (patch.kind === 'mute_group_updated') {
            const { group, muted } = patch;
            if (group >= 0 && group < 8) {
              setMuteGroups((prev) => {
                if (prev[group] === muted) return prev;
                const next = [...prev];
                next[group] = muted;
                return next;
              });
            }
          } else if (patch.kind === 'global_updated') {
            setGlobalControls(patch.global);
          } else if (patch.kind === 'scenes_updated') {
            setScenes(patch.scenes);
          } else if (patch.kind === 'custom_layouts_updated') {
            setCustomLayouts(patch.custom_layouts);
          } else if (patch.kind === 'spill_groups_updated') {
            setSpillGroups(patch.spill_groups);
          } else if (patch.kind === 'aux_buses_updated') {
            setAuxBuses(patch.aux_buses);
          } else if (patch.kind === 'routes_updated') {
            setRoutes(patch.routes);
          }
        } else if (msg.type === 'ack') {
          setRev(msg.rev);
          const tk = pendingCmdMap.current.get(msg.cmd_id);
          if (tk) {
            pendingCmdMap.current.delete(msg.cmd_id);
            setPendingTracks((prev) => {
              const next = new Set(prev);
              next.delete(tk);
              return next;
            });
          }
        } else if (msg.type === 'pong') {
          setRev(msg.server_rev);
        }
      },
      onMeterPacket: (samples, _seq, droppedTotal) => {
        lastMeterAtRef.current = performance.now();
        meterFramesSecRef.current += 1;
        setDroppedPackets(droppedTotal);
        for (const s of samples) {
          const k = trackKey(s.track);
          const reading: MeterReading = {
            dbL: s.dbL,
            dbR: s.dbR,
            clipL: s.clipL,
            clipR: s.clipR,
          };
          const mainCb = stripMeterListenersRef.current.get(k);
          if (mainCb) mainCb(reading);
          const minis = miniMeterListenersRef.current.get(k);
          if (minis) {
            for (const fn of minis.values()) {
              fn(reading);
            }
          }
        }
      },
      onRtt: (rtt) => setRttMs(rtt),
    });
    const store = new WmsdClientStore(tr);
    transportRef.current = tr;
    setWmsdStore(store);
    tr.start();

    const meterMonitor = window.setInterval(() => {
      setMeterFps(meterFramesSecRef.current);
      meterFramesSecRef.current = 0;
      const elapsed = performance.now() - lastMeterAtRef.current;
      setMeterStale(lastMeterAtRef.current > 0 && elapsed > 1200);
    }, 1000);

    return () => {
      window.clearInterval(meterMonitor);
      store.destroy();
      setWmsdStore(null);
      tr.destroy();
      transportRef.current = null;
    };
  }, []);

  const allStrips = useMemo(() => Array.from(stripsMap.values()), [stripsMap]);
  liveSessionRef.current = { store: wmsdStore, strips: allStrips };
  const masterStrip = useMemo(() => stripsMap.get('3:0') ?? null, [stripsMap]);

  const factoryLayers = useMemo(
    () => buildLv1Layers(allStrips, masterStrip !== null),
    [allStrips, masterStrip],
  );

  const customLayers = useMemo(() => {
    const defs = activeMixer === 0 ? customLayouts.mixer1 : customLayouts.mixer2;
    return buildCustomLayers(defs, stripsMap, activeMixer);
  }, [activeMixer, customLayouts, stripsMap]);

  const spillLayers = useMemo(
    () => buildSpillLayers(currentView.spillOwnerKey, spillGroups, stripsMap),
    [currentView.spillOwnerKey, spillGroups, stripsMap],
  );

  const layers =
    currentView.bankMode === 'factory'
      ? factoryLayers
      : currentView.bankMode === 'custom'
        ? customLayers
        : spillLayers;

  const activeLayerId =
    currentView.bankMode === 'factory'
      ? currentView.factoryLayerId
      : currentView.bankMode === 'custom'
        ? currentView.customLayerId
        : currentView.spillLayerId;

  const setActiveLayerId = useCallback(
    (id: string) => {
      updateCurrentView((prev) => {
        if (prev.bankMode === 'factory') {
          return prev.factoryLayerId === id ? prev : { ...prev, factoryLayerId: id };
        }
        if (prev.bankMode === 'custom') {
          return prev.customLayerId === id ? prev : { ...prev, customLayerId: id };
        }
        return prev.spillLayerId === id ? prev : { ...prev, spillLayerId: id };
      });
    },
    [updateCurrentView],
  );

  useEffect(() => {
    if (layers.length === 0) return;
    if (!layers.some((l) => l.id === activeLayerId)) {
      setActiveLayerId(layers[0].id);
    }
  }, [layers, activeLayerId, setActiveLayerId]);

  const activeLayer = useMemo(
    () => layers.find((l) => l.id === activeLayerId) ?? layers[0] ?? null,
    [layers, activeLayerId],
  );

  const visibleStrips = useMemo(() => activeLayer?.strips ?? [], [activeLayer]);
  const visibleSlots = useMemo(
    () => activeLayer?.slots ?? Array<StripState | null>(16).fill(null),
    [activeLayer],
  );

  const selectedKey = currentView.selectedKey;
  const resolveSpillOwner = useCallback(
    (candidateKey: string, fallbackOwner: string): string => {
      const st = candidateKey ? stripsMap.get(candidateKey) : undefined;
      if (st && (st.id.track_type === 12 || st.id.track_type === 1)) {
        return candidateKey;
      }
      if (candidateKey) {
        const dcaGroup = spillGroups.find(
          (g) => g.owner.track_type === 12 && g.members.some((m) => trackKey(m) === candidateKey),
        );
        if (dcaGroup) return trackKey(dcaGroup.owner);
        const busGroup = spillGroups.find(
          (g) => g.owner.track_type === 1 && g.members.some((m) => trackKey(m) === candidateKey),
        );
        if (busGroup) return trackKey(busGroup.owner);
      }
      return fallbackOwner && stripsMap.has(fallbackOwner) ? fallbackOwner : '';
    },
    [stripsMap, spillGroups],
  );

  const setSelectedKey = useCallback(
    (key: string) => {
      updateCurrentView((prev) => {
        const st = key ? stripsMap.get(key) : undefined;
        const nextOwner =
          prev.bankMode === 'spill' && st && (st.id.track_type === 12 || st.id.track_type === 1)
            ? key
            : prev.spillOwnerKey;
        if (prev.selectedKey === key && prev.spillOwnerKey === nextOwner) return prev;
        return {
          ...prev,
          selectedKey: key,
          spillOwnerKey: nextOwner,
          spillLayerId: nextOwner !== prev.spillOwnerKey ? 'spill-p0' : prev.spillLayerId,
        };
      });
    },
    [updateCurrentView, stripsMap],
  );

  const handleSelectTrackId = useCallback(
    (track: TrackId) => {
      setSelectedKey(trackKey(track));
    },
    [setSelectedKey],
  );

  const handleOpenChannel = useCallback(
    (track: TrackId) => {
      setSelectedKey(trackKey(track));
      setChannelPluginTarget(null);
      setActiveChannelPluginSlot(null);
      setActivePage('channel');
      setLayerDrawerOpen(false);
    },
    [setSelectedKey],
  );

  const handleOpenPlugin = useCallback(
    (track: TrackId, slot: number) => {
      setSelectedKey(trackKey(track));
      setActivePage('channel');
      setActiveChannelPluginSlot(slot);
      setLayerDrawerOpen(false);
      setChannelPluginTarget((prev) => ({
        track,
        slot,
        seq: (prev?.seq ?? 0) + 1,
      }));
    },
    [setSelectedKey],
  );

  const handleChangeBankMode = useCallback(
    (bankMode: BankMode) => {
      updateCurrentView((prev) => {
        if (bankMode === 'spill') {
          if (prev.bankMode === 'spill') {
            return { ...prev, bankMode: prev.prevBankMode };
          }
          const ownerKey = resolveSpillOwner(prev.selectedKey, prev.spillOwnerKey);
          return {
            ...prev,
            prevBankMode: prev.bankMode === 'custom' ? 'custom' : 'factory',
            bankMode: 'spill',
            spillOwnerKey: ownerKey,
            spillLayerId: 'spill-p0',
          };
        }
        return { ...prev, bankMode, prevBankMode: bankMode };
      });
    },
    [updateCurrentView, resolveSpillOwner],
  );

  useEffect(() => {
    if (selectedKey && stripsMap.has(selectedKey)) return;
    if (visibleStrips.length > 0) {
      setSelectedKey(trackKey(visibleStrips[0].id));
    } else if (masterStrip) {
      setSelectedKey(trackKey(masterStrip.id));
    } else if (allStrips.length > 0) {
      setSelectedKey(trackKey(allStrips[0].id));
    }
  }, [selectedKey, stripsMap, visibleStrips, masterStrip, allStrips, setSelectedKey]);

  const selectedStrip = useMemo(
    () => (selectedKey ? stripsMap.get(selectedKey) ?? null : null),
    [selectedKey, stripsMap],
  );

  // If URL passed ?plugin=N without ?track=, jump into Channel plugin view once first selected strip arrives
  useEffect(() => {
    if (pendingAutoPluginSlotRef.current !== null && selectedStrip) {
      const slot = pendingAutoPluginSlotRef.current;
      pendingAutoPluginSlotRef.current = null;
      setActivePage('channel');
      setChannelPluginTarget((prev) => ({
        track: selectedStrip.id,
        slot,
        seq: (prev?.seq ?? 0) + 1,
      }));
    }
  }, [selectedStrip]);

  const fxBuses = useMemo(
    () =>
      auxBuses
        .filter((b) => b.track.track_type === 2)
        .sort((a, b) => a.track.index - b.track.index),
    [auxBuses],
  );
  const monBuses = useMemo(
    () =>
      auxBuses
        .filter((b) => b.track.track_type === 25)
        .sort((a, b) => a.track.index - b.track.index),
    [auxBuses],
  );

  const flippedAux = useMemo<AuxBusInfo | null>(
    () =>
      currentView.flippedAuxIndex !== null
        ? auxBuses.find((b) => b.aux_index === currentView.flippedAuxIndex) ?? null
        : null,
    [auxBuses, currentView.flippedAuxIndex],
  );

  const pinnedRightStrip = useMemo<StripState | null>(() => {
    if (flippedAux) {
      const auxStrip = stripsMap.get(trackKey(flippedAux.track));
      if (auxStrip) return auxStrip;
    }
    return masterStrip;
  }, [flippedAux, stripsMap, masterStrip]);

  const busesForAuxMode = useCallback(
    (bay: OverviewBayMode): AuxBusInfo[] => {
      switch (bay) {
        case 'fx':
          return fxBuses.slice(0, 8);
        case 'mon1':
          return monBuses.slice(0, 8);
        case 'mon2':
          return monBuses.slice(8, 16);
        case 'mon3':
          return monBuses.slice(16, 24);
        default:
          return [];
      }
    },
    [fxBuses, monBuses],
  );

  const routeSet = useMemo(() => {
    const s = new Set<string>();
    for (const r of routes) {
      s.add(routeKey(r.src, r.dst));
    }
    return s;
  }, [routes]);

  const routeTargets = useMemo<RouteTargets>(() => {
    const mains = allStrips
      .filter((s) => s.id.track_type === 3 || s.id.track_type === 4 || s.id.track_type === 5)
      .sort((a, b) => a.id.track_type - b.id.track_type || a.id.index - b.id.index);
    const groups = allStrips
      .filter((s) => s.id.track_type === 1)
      .sort((a, b) => a.id.index - b.id.index);
    const matrices = allStrips
      .filter((s) => s.id.track_type === 6)
      .sort((a, b) => a.id.index - b.id.index);
    const dcas = allStrips
      .filter((s) => s.id.track_type === 12)
      .sort((a, b) => a.id.index - b.id.index);
    return { mains, groups, matrices, dcas };
  }, [allStrips]);

  const resolveMixBussOverride = useCallback(
    (stripKey: string): boolean | undefined => {
      if (mixBussFlips[stripKey] !== undefined) return mixBussFlips[stripKey];
      return defaultMixBussFlip ? true : undefined;
    },
    [mixBussFlips, defaultMixBussFlip],
  );

  const toggleMixBussFlip = useCallback(
    (stripKey: string) => {
      setMixBussFlips((prev) => {
        const st = stripsMap.get(stripKey);
        const curEffective =
          prev[stripKey] !== undefined
            ? prev[stripKey]
            : defaultMixBussFlip || st?.mix_buss_mode === true;
        return {
          ...prev,
          [stripKey]: !curEffective,
        };
      });
    },
    [stripsMap, defaultMixBussFlip],
  );

  // Overview 3-Bay + 8 Modes mutations (strictly web-local, persisted in URL route)
  const applyBayConfig = useCallback(
    (updater: (prev: OverviewBayConfig) => OverviewBayConfig) => {
      updateCurrentView((prev) => {
        const nextCfg = updater(prev.bayConfig);
        return {
          ...prev,
          bayConfig: nextCfg,
          lastActiveTopBay: nextCfg.top === 'off' ? prev.lastActiveTopBay : nextCfg.top,
        };
      });
    },
    [updateCurrentView],
  );

  const handleSelectModePreset = useCallback(
    (presetId: ModePresetId) => {
      const nextCfg = presetToBayConfig(getPresetDef(presetId));
      applyBayConfig(() => nextCfg);
    },
    [applyBayConfig],
  );

  const handleChangeBaySlot = useCallback(
    (slot: 'top' | 'mid' | 'low', nextMode: OverviewBayMode) => {
      applyBayConfig((prev) => {
        const updated = { ...prev, [slot]: nextMode };
        return {
          ...updated,
          activePreset: matchModePreset(updated),
        };
      });
    },
    [applyBayConfig],
  );

  const handleToggleBigFader = useCallback(() => {
    applyBayConfig((prev) => {
      const updated = { ...prev, bigFader: !prev.bigFader };
      return {
        ...updated,
        activePreset: matchModePreset(updated),
      };
    });
  }, [applyBayConfig]);

  const selectTopBayMode = useCallback(
    (nextBay: TopBayMode | OverviewBayMode) => {
      const normalized = normalizeBayMode(nextBay);
      handleChangeBaySlot('top', normalized);
    },
    [handleChangeBaySlot],
  );

  const toggleTopBay = useCallback(() => {
    updateCurrentView((prev) => {
      const nextTop: OverviewBayMode =
        prev.bayConfig.top === 'off' ? prev.lastActiveTopBay : 'off';
      const updated = { ...prev.bayConfig, top: nextTop };
      const nextCfg: OverviewBayConfig = {
        ...updated,
        activePreset: matchModePreset(updated),
      };
      return {
        ...prev,
        bayConfig: nextCfg,
      };
    });
  }, [updateCurrentView]);

  const toggleFlipAux = useCallback(
    (auxIndex: number) => {
      updateCurrentView((prev) => ({
        ...prev,
        flippedAuxIndex: prev.flippedAuxIndex === auxIndex ? null : auxIndex,
      }));
    },
    [updateCurrentView],
  );

  const clearFlipAux = useCallback(() => {
    updateCurrentView((prev) =>
      prev.flippedAuxIndex === null ? prev : { ...prev, flippedAuxIndex: null },
    );
  }, [updateCurrentView]);

  const bayConfig = currentView.bayConfig;
  const effectiveTopBayMode: OverviewBayMode = bayConfig.top;
  const effectiveShowTopBay = effectiveTopBayMode !== 'off';

  // Mirror active navigation & view state into URL via history.replaceState (zero storage).
  // Wait until initial session strips hydrate so refresh deep-links are never overwritten while loading.
  const activeMixBussFlag = selectedStrip
    ? Boolean(resolveMixBussOverride(trackKey(selectedStrip.id)))
    : defaultMixBussFlip;
  useEffect(() => {
    if (allStrips.length === 0) return;
    replaceRouteInLocation({
      page: activePage,
      track: selectedStrip?.id ?? null,
      pluginSlot: activePage === 'channel' ? activeChannelPluginSlot : null,
      layer: activeLayerId,
      mode: currentView.bankMode,
      bayConfig: currentView.bayConfig,
      sof: currentView.flippedAuxIndex,
      mixBuss: activeMixBussFlag,
    });
  }, [
    allStrips.length,
    activePage,
    selectedStrip?.id.track_type,
    selectedStrip?.id.index,
    activeChannelPluginSlot,
    activeLayerId,
    currentView.bankMode,
    currentView.bayConfig,
    currentView.flippedAuxIndex,
    activeMixBussFlag,
  ]);
  const auxBayBuses = useMemo(
    () => busesForAuxMode(effectiveTopBayMode),
    [busesForAuxMode, effectiveTopBayMode],
  );
  const activeBays = useMemo(() => getActiveBayModes(bayConfig), [bayConfig]);

  // Batch-query WMSD ONLY for visible Overview strips (<= 16 strips)
  const overviewWmsdItems = useMemo(
    () =>
      isOverviewPage
        ? getVisibleBayWmsdItems(visibleStrips, activeBays, selectedStrip?.id)
        : [],
    [isOverviewPage, visibleStrips, activeBays, selectedStrip?.id],
  );
  useWmsdBatch(wmsdStore, overviewWmsdItems, isOverviewPage ? 'overview-bays' : undefined);

  const anySoloActive = useMemo(() => allStrips.some((s) => s.solo), [allStrips]);

  const handleChannelSubscribeExtMeters = useCallback((tracks: TrackId[]) => {
    setChannelExtMeterTracks((prev) => {
      const prevSig = prev.map(trackKey).join(',');
      const nextSig = tracks.map(trackKey).join(',');
      return prevSig === nextSig ? prev : tracks;
    });
  }, []);

  // Unified Meter Subscription Manager (v1 lean meters vs v2 ext meters only when needed)
  const extMetersRequired =
    activePage === 'channel' || (isOverviewPage && bayNeedsExtMeters(activeBays));

  const meterSubPayload = useMemo(() => {
    const seen = new Set<string>();
    const ids: TrackId[] = [];
    const add = (id: TrackId, cap: number) => {
      if (ids.length >= cap) return;
      const k = trackKey(id);
      if (seen.has(k)) return;
      seen.add(k);
      ids.push(id);
    };

    if (activePage === 'channel') {
      const targets =
        channelExtMeterTracks.length > 0
          ? channelExtMeterTracks
          : selectedStrip
            ? [selectedStrip.id]
            : [];
      for (const t of targets) add(t, 16);
      return { ext: true, json: JSON.stringify(ids) };
    }

    if (activePage === 'all') {
      for (const s of allStrips) add(s.id, 128);
      return { ext: false, json: JSON.stringify(ids) };
    }

    if (extMetersRequired) {
      for (const s of visibleStrips) add(s.id, 16);
      if (pinnedRightStrip) add(pinnedRightStrip.id, 17);
      return { ext: true, json: JSON.stringify(ids) };
    }

    for (const s of visibleStrips) add(s.id, 64);
    if (pinnedRightStrip) add(pinnedRightStrip.id, 64);
    if (masterStrip) add(masterStrip.id, 64);
    for (const layer of layers) {
      for (const s of layer.strips) add(s.id, 64);
    }
    return { ext: false, json: JSON.stringify(ids) };
  }, [
    activePage,
    extMetersRequired,
    channelExtMeterTracks,
    selectedStrip,
    allStrips,
    visibleStrips,
    pinnedRightStrip,
    masterStrip,
    layers,
  ]);

  useEffect(() => {
    const tr = transportRef.current;
    if (!tr) return;
    const tracks: TrackId[] = JSON.parse(meterSubPayload.json);
    if (meterSubPayload.ext) {
      tr.sendSubscribeExtMeters(tracks);
    } else {
      tr.setSubscribedMeters(tracks);
    }
  }, [meterSubPayload]);

  const registerStripMeter = useCallback(
    (key: string, fn: ((m: MeterReading) => void) | null) => {
      if (fn) stripMeterListenersRef.current.set(key, fn);
      else stripMeterListenersRef.current.delete(key);
    },
    [],
  );

  const registerMiniMeter = useCallback(
    (key: string, id: string, fn: ((m: MeterReading) => void) | null) => {
      let bucket = miniMeterListenersRef.current.get(key);
      if (fn) {
        if (!bucket) {
          bucket = new Map();
          miniMeterListenersRef.current.set(key, bucket);
        }
        bucket.set(id, fn);
      } else if (bucket) {
        bucket.delete(id);
        if (bucket.size === 0) {
          miniMeterListenersRef.current.delete(key);
        }
      }
    },
    [],
  );

  const handleOp = useCallback((op: MixerOp) => {
    const tr = transportRef.current;
    if (!tr) return;
    const cmdId = tr.sendCommand(op);
    if (cmdId === null) return;

    if ('track' in op && op.track) {
      const tk = trackKey(op.track);
      pendingCmdMap.current.set(cmdId, tk);
      setPendingTracks((prev) => {
        const next = new Set(prev);
        next.add(tk);
        return next;
      });
    }

    if (op.op === 'set_mute_group') {
      setMuteGroups((prev) => {
        const next = [...prev];
        if (op.group >= 0 && op.group < 8) next[op.group] = op.muted;
        return next;
      });
      return;
    }
    if (op.op === 'clear_all_solos') {
      setStripsMap((prev) => {
        const next = new Map(prev);
        for (const [k, cur] of next.entries()) {
          if (cur.solo) next.set(k, { ...cur, solo: false });
        }
        return next;
      });
      return;
    }
    if (op.op === 'set_talk') {
      setGlobalControls((prev) => ({ ...prev, talk: op.active }));
      return;
    }
    if (op.op === 'set_talk_preset') {
      setGlobalControls((prev) => ({ ...prev, talk_preset: op.preset }));
      return;
    }
    if (op.op === 'set_mute_all') {
      setGlobalControls((prev) => ({ ...prev, mute_all: op.muted }));
      return;
    }
    if (op.op === 'recall_scene') {
      setScenes((prev) => ({ ...prev, current: op.index }));
      return;
    }
    if (op.op === 'store_scene') {
      return;
    }
    if (op.op === 'set_internal_route') {
      const rk = routeKey(op.src, op.dst);
      setRoutes((prev) => {
        const filtered = prev.filter((r) => routeKey(r.src, r.dst) !== rk);
        return op.assigned ? [...filtered, { src: op.src, dst: op.dst }] : filtered;
      });
      return;
    }

    const tk = trackKey(op.track);
    setStripsMap((prev) => {
      const cur = prev.get(tk);
      if (!cur) return prev;
      const updated: StripState = { ...cur, input: cur.input ? { ...cur.input } : undefined };
      switch (op.op) {
        case 'set_fader':
          updated.fader_db = op.db;
          break;
        case 'set_mute':
          updated.mute = op.muted;
          break;
        case 'set_solo':
          updated.solo = op.solo;
          break;
        case 'set_pan':
          updated.pan = op.pan;
          break;
        case 'set_pan_width':
          updated.pan_width = op.width;
          break;
        case 'set_pan_rotate':
          updated.pan_rotate = op.rotate;
          break;
        case 'set_strip_name':
          updated.name = op.name;
          break;
        case 'set_input_fader':
          updated.input_fader_db = op.db;
          break;
        case 'set_matrix_input_bypass':
        case 'set_matrix_input_gain': {
          const list = [...(cur.matrix_inputs ?? [])];
          const idx = list.findIndex((m) => m.slot === op.slot);
          const base =
            idx >= 0 ? { ...list[idx] } : { slot: op.slot, bypass: false, gain_db: -144.0 };
          if (op.op === 'set_matrix_input_bypass') base.bypass = op.bypass;
          else base.gain_db = op.db;
          if (idx >= 0) list[idx] = base;
          else list.push(base);
          updated.matrix_inputs = list;
          break;
        }
        case 'set_input_bank':
          updated.input = { ...(updated.input ?? {}), bank: op.bank };
          break;
        case 'set_preamp_gain':
          updated.input = {
            ...(updated.input ?? {}),
            ...(op.leg === 0 ? { preamp_gain_l: op.db } : { preamp_gain_r: op.db }),
          };
          break;
        case 'set_phantom':
          updated.input = {
            ...(updated.input ?? {}),
            ...(op.leg === 0 ? { phantom_l: op.enabled } : { phantom_r: op.enabled }),
          };
          break;
        case 'set_polarity':
          updated.input = {
            ...(updated.input ?? {}),
            ...(op.leg === 0 ? { polarity_l: op.inverted } : { polarity_r: op.inverted }),
          };
          break;
        case 'set_trim':
          updated.input = {
            ...(updated.input ?? {}),
            ...(op.leg === 0 ? { trim_l: op.db } : { trim_r: op.db }),
          };
          break;
        case 'set_send_on':
        case 'set_send_level':
        case 'set_send_pan': {
          const list = [...(cur.sends ?? [])];
          const idx = list.findIndex((s) => s.aux_index === op.aux_index);
          const base =
            idx >= 0
              ? { ...list[idx] }
              : { aux_index: op.aux_index, on: false, level_db: -144.0, pan: 0.0 };
          if (op.op === 'set_send_on') base.on = op.on;
          else if (op.op === 'set_send_level') base.level_db = op.db;
          else base.pan = op.pan;
          if (idx >= 0) list[idx] = base;
          else list.push(base);
          updated.sends = list;
          break;
        }
      }
      const next = new Map(prev);
      next.set(tk, updated);
      return next;
    });
  }, []);

  const stepSelectedStrip = (delta: -1 | 1) => {
    const navigable =
      activePage === 'channel' || activePage === 'all'
        ? allStrips
        : masterStrip
          ? [...visibleStrips, masterStrip]
          : visibleStrips;
    if (navigable.length === 0) return;
    const idx = navigable.findIndex((s) => trackKey(s.id) === selectedKey);
    const nextIdx = idx < 0 ? 0 : (idx + delta + navigable.length) % navigable.length;
    setSelectedKey(trackKey(navigable[nextIdx].id));
  };

  const currentSceneObj = useMemo(() => {
    if (scenes.current == null) return null;
    return scenes.list.find((s) => s.index === scenes.current) ?? null;
  }, [scenes]);

  const currentScenePos = useMemo(() => {
    if (scenes.current == null) return -1;
    return scenes.list.findIndex((s) => s.index === scenes.current);
  }, [scenes]);

  const stepScene = (delta: -1 | 1) => {
    if (scenes.list.length === 0) return;
    const targetPos =
      currentScenePos < 0
        ? 0
        : Math.max(0, Math.min(scenes.list.length - 1, currentScenePos + delta));
    const target = scenes.list[targetPos];
    if (target) {
      handleOp({ op: 'recall_scene', index: target.index });
    }
  };

  const modeLabel =
    status === 'connected'
      ? mode === 'webtransport'
        ? 'WT'
        : 'WS'
      : status === 'connecting'
        ? '连接中'
        : '重连中';

  const modeDotClass =
    status === 'connected' ? (mode === 'webtransport' ? 'ok' : 'warn') : 'err';

  const selectedBg = selectedStrip
    ? getLv1PaletteColor(selectedStrip.color_index)
    : '#0fa2ab';
  const selectedFg = getContrastText(selectedBg);

  const layout = skin.layout;
  const lowerStageH = bayConfig.bigFader
    ? layout.fader_large_h
    : layout.input_h + layout.input_h + layout.footer.h;
  const totalH =
    (effectiveShowTopBay ? layout.input_io_h + layout.input_h : 0) +
    layout.strip_panel_h +
    lowerStageH;
  const inputIoPct = (layout.input_io_h / totalH) * 100;
  const inputPct = (layout.input_h / totalH) * 100;
  const stripPanelPct = (layout.strip_panel_h / totalH) * 100;
  const compactFooterPct = (layout.footer.h / totalH) * 100;

  const bankW = layout.strip_w * 16 + STRIP_GAP_W * 15;
  const masterDockW = pinnedRightStrip ? layout.strip_w + MASTER_SEP_W : 0;
  const anyAuxBayVisible =
    isAuxBayMode(effectiveTopBayMode) ||
    (!bayConfig.bigFader && (isAuxBayMode(bayConfig.mid) || isAuxBayMode(bayConfig.low)));
  const showLeftLabels =
    (effectiveShowTopBay || !bayConfig.bigFader) && (!isNarrowPortrait || anyAuxBayVisible);
  const leftLabelsW = showLeftLabels ? LEFT_LABELS_W + LEFT_GAP_W : 0;
  const stageW = leftLabelsW + bankW + masterDockW;
  const stageH = totalH;

  const stageScale =
    viewportBox.w > 0 && viewportBox.h > 0
      ? isVerticalScrollMode
        ? Math.min(viewportBox.h / stageH, 1.05)
        : Math.min(viewportBox.w / stageW, viewportBox.h / stageH)
      : 1;
  const scaledW = Math.max(1, Math.round(stageW * stageScale));
  const scaledH = Math.max(1, Math.round(stageH * stageScale));

  const shellClasses = [
    'lv1-shell',
    rotateToLandscape ? 'rotated-landscape' : '',
    isNarrowPortrait ? 'narrow-portrait' : '',
    isCompactBar ? 'compact-bar' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const canStepPrevScene = scenes.list.length > 0 && (currentScenePos > 0 || currentScenePos < 0);
  const canStepNextScene =
    scenes.list.length > 0 && (currentScenePos < 0 || currentScenePos < scenes.list.length - 1);

  // Full-width ChFocusBay overlays whenever top, mid, or low bay selects 'ch-focus'
  const chFocusOverlays = useMemo<Array<{ slot: 'top' | 'mid' | 'low'; topPx: number }>>(() => {
    const out: Array<{ slot: 'top' | 'mid' | 'low'; topPx: number }> = [];
    const topBlockH = effectiveShowTopBay ? layout.input_io_h + layout.input_h : 0;
    if (effectiveShowTopBay && effectiveTopBayMode === 'ch-focus') {
      out.push({ slot: 'top', topPx: layout.input_io_h });
    }
    if (!bayConfig.bigFader) {
      if (bayConfig.mid === 'ch-focus') {
        out.push({ slot: 'mid', topPx: topBlockH + layout.strip_panel_h });
      }
      if (bayConfig.low === 'ch-focus') {
        out.push({ slot: 'low', topPx: topBlockH + layout.strip_panel_h + layout.input_h });
      }
    }
    return out;
  }, [
    effectiveShowTopBay,
    effectiveTopBayMode,
    bayConfig.bigFader,
    bayConfig.mid,
    bayConfig.low,
    layout.input_io_h,
    layout.input_h,
    layout.strip_panel_h,
  ]);

  const renderLeftBayGuide = (bayMode: OverviewBayMode, heightPctStr: string, slotKey: string) => {
    if (bayMode === 'input') {
      return (
        <div
          key={slotKey}
          className={`lv1-left-input-body ${skin.available ? 'has-sprite' : ''}`}
          style={{
            height: heightPctStr,
            backgroundImage: skin.available
              ? `url("${lv1SpriteUrl('OVVInfoCP', 10)}")`
              : undefined,
          }}
        >
          <span className="lv1-left-lbl" style={{ top: '3.6%' }}>
            Input Select
          </span>
          <span className="lv1-left-lbl" style={{ top: '16.5%' }}>
            Preamp/Local
          </span>
          <span className="lv1-left-lbl" style={{ top: '28.5%' }}>
            Gain
          </span>
          <span className="lv1-left-lbl" style={{ top: '53.0%' }}>
            48
          </span>
          <span className="lv1-left-lbl" style={{ top: '66.5%' }}>
            Polarity
          </span>
          <span className="lv1-left-lbl" style={{ top: '81.5%' }}>
            Trim
          </span>
        </div>
      );
    }

    if (isAuxBayMode(bayMode)) {
      const buses = busesForAuxMode(bayMode);
      return (
        <div key={slotKey} className="lv1-left-aux-cp" style={{ height: heightPctStr }}>
          {Array.from({ length: 8 }, (_, idx) => {
            const bus = buses[idx];
            if (!bus) {
              return (
                <div
                  key={`${slotKey}-cp-empty-${idx}`}
                  className="lv1-aux-cp-btn empty"
                  style={{
                    top: `${((3 + idx * 34) / 276) * 100}%`,
                    height: `${(32 / 276) * 100}%`,
                  }}
                />
              );
            }
            const isFlipped = flippedAux?.aux_index === bus.aux_index;
            return (
              <button
                key={`${slotKey}-${bus.aux_index}`}
                type="button"
                className={`lv1-aux-cp-btn ${isFlipped ? 'active' : ''} ${
                  skin.available ? 'has-sprite' : ''
                }`}
                style={{
                  top: `${((3 + idx * 34) / 276) * 100}%`,
                  height: `${(32 / 276) * 100}%`,
                  backgroundImage: skin.available
                    ? `url("${lv1SpriteUrl('OVVAuxCP', isFlipped ? 433 : 435)}")`
                    : undefined,
                }}
                onClick={() => toggleFlipAux(bus.aux_index)}
              >
                <span className="lv1-aux-cp-name">{bus.name}</span>
              </button>
            );
          })}
        </div>
      );
    }

    if (bayMode === 'group-route') {
      return (
        <div
          key={slotKey}
          className={`lv1-left-input-body ${skin.available ? 'has-sprite' : ''}`}
          style={{
            height: heightPctStr,
            backgroundImage: skin.available
              ? `url("${lv1SpriteUrl('OVVInfoCP', 10)}")`
              : undefined,
          }}
        >
          <span className="lv1-left-lbl" style={{ top: '12.0%' }}>
            Groups 1-16
          </span>
          <span className="lv1-left-lbl" style={{ top: '48.0%' }}>
            Link DCA
          </span>
          <span className="lv1-left-lbl" style={{ top: '82.0%' }}>
            Mute Grp
          </span>
        </div>
      );
    }

    if (bayMode === 'main-route') {
      return (
        <div
          key={slotKey}
          className={`lv1-left-input-body ${skin.available ? 'has-sprite' : ''}`}
          style={{
            height: heightPctStr,
            backgroundImage: skin.available
              ? `url("${lv1SpriteUrl('OVVInfoCP', 10)}")`
              : undefined,
          }}
        >
          <span className="lv1-left-lbl" style={{ top: '14.0%' }}>
            Main LR/C/M
          </span>
          <span className="lv1-left-lbl" style={{ top: '58.0%' }}>
            Matrix 1-8
          </span>
        </div>
      );
    }

    if (bayMode === 'rack') {
      return (
        <div
          key={slotKey}
          className={`lv1-left-input-body ${skin.available ? 'has-sprite' : ''}`}
          style={{
            height: heightPctStr,
            backgroundImage: skin.available
              ? `url("${lv1SpriteUrl('OVVInfoCP', 10)}")`
              : undefined,
          }}
        >
          {Array.from({ length: 8 }, (_, idx) => (
            <span
              key={idx}
              className="lv1-left-lbl"
              style={{ top: `${((10 + idx * 34) / 276) * 100}%` }}
            >
              Slot {idx + 1}
            </span>
          ))}
        </div>
      );
    }

    if (bayMode === 'dyn-eq') {
      return (
        <div
          key={slotKey}
          className={`lv1-left-input-body ${skin.available ? 'has-sprite' : ''}`}
          style={{
            height: heightPctStr,
            backgroundImage: skin.available
              ? `url("${lv1SpriteUrl('OVVInfoCP', 10)}")`
              : undefined,
          }}
        >
          <span className="lv1-left-lbl" style={{ top: '4.0%' }}>
            F2 / D5 / Q4
          </span>
          <span className="lv1-left-lbl" style={{ top: '28.0%' }}>
            EQ Curve
          </span>
          <span className="lv1-left-lbl" style={{ top: '68.0%' }}>
            Dyn / GR
          </span>
        </div>
      );
    }

    return (
      <div
        key={slotKey}
        className="lv1-left-input-body lv1-left-bay-generic"
        style={{ height: heightPctStr }}
      >
        <span className="lv1-left-lbl" style={{ top: '44%' }}>
          {bayCaptionText(bayMode)}
        </span>
      </div>
    );
  };

  return (
    <div className={shellClasses}>
      <header className="lv1-topbar">
        <div
          className="lv1-selected-pill"
          ref={channelPillRef}
          style={{ backgroundColor: selectedBg, color: selectedFg }}
        >
          <button
            type="button"
            className="lv1-nav-arrow"
            style={{ color: selectedFg }}
            onClick={() => stepSelectedStrip(-1)}
            aria-label="上一通道"
          >
            ‹
          </button>
          <button
            type="button"
            className="lv1-selected-name-btn"
            style={{ color: selectedFg }}
            onClick={() => {
              if (allStrips.length > 0) setChannelMenuOpen((v) => !v);
            }}
            aria-expanded={channelMenuOpen}
            aria-haspopup="listbox"
          >
            <span className="lv1-selected-name">
              {selectedStrip ? selectedStrip.name : 'YourRemote'}
            </span>
          </button>
          <button
            type="button"
            className="lv1-nav-arrow"
            style={{ color: selectedFg }}
            onClick={() => stepSelectedStrip(1)}
            aria-label="下一通道"
          >
            ›
          </button>
          {channelMenuOpen && allStrips.length > 0 && (
            <div className="lv1-popover-menu" role="listbox" aria-label="选择通道">
              <div className="lv1-scene-list">
                {allStrips.map((s) => {
                  const k = trackKey(s.id);
                  const isCur = k === selectedKey;
                  const swatch = getLv1PaletteColor(s.color_index);
                  return (
                    <button
                      key={k}
                      type="button"
                      role="option"
                      aria-selected={isCur}
                      className={`lv1-scene-item ${isCur ? 'active' : ''}`}
                      onClick={() => {
                        setSelectedKey(k);
                        setChannelMenuOpen(false);
                      }}
                    >
                      <span
                        className="lv1-ch-menu-swatch"
                        style={{ backgroundColor: swatch }}
                      />
                      <span className="lv1-scene-num">{stripShortNumber(s.id)}</span>
                      <span className="lv1-scene-name">{s.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Pure-WMSD Scenes Dropdown (Recall / Prev / Next / Store, never switches LV1 tabs) */}
        <div className="lv1-scene-pill" ref={scenesPillRef}>
          <button
            type="button"
            className={`lv1-scene-trigger ${scenesMenuOpen ? 'open' : ''}`}
            onClick={() => setScenesMenuOpen((v) => !v)}
          >
            <span className="lv1-scene-prefix">Scenes:</span>
            <span className="lv1-scene-cur">
              {currentSceneObj
                ? currentSceneObj.name
                : scenes.list.length > 0
                  ? `${scenes.list.length} 场`
                  : '无场景'}
            </span>
            <span className="lv1-scene-caret">▾</span>
          </button>
          {scenesMenuOpen && (
            <div className="lv1-popover-menu">
              <div className="lv1-scene-actions">
                <button
                  type="button"
                  className="lv1-scene-act-btn"
                  disabled={!canStepPrevScene}
                  onClick={() => stepScene(-1)}
                >
                  ‹ 上一场
                </button>
                <button
                  type="button"
                  className="lv1-scene-act-btn"
                  disabled={!canStepNextScene}
                  onClick={() => stepScene(1)}
                >
                  下一场 ›
                </button>
                <button
                  type="button"
                  className="lv1-scene-act-btn store"
                  disabled={scenes.current == null}
                  onClick={() => {
                    handleOp({ op: 'store_scene' });
                    setScenesMenuOpen(false);
                  }}
                >
                  Store
                </button>
              </div>
              <div className="lv1-scene-list">
                {scenes.list.length === 0 ? (
                  <div className="lv1-scene-empty">当前 LV1 会话暂无已保存场景</div>
                ) : (
                  scenes.list.map((sc) => {
                    const isCur = scenes.current === sc.index;
                    return (
                      <button
                        key={sc.index}
                        type="button"
                        className={`lv1-scene-item ${isCur ? 'active' : ''}`}
                        onClick={() => {
                          handleOp({ op: 'recall_scene', index: sc.index });
                          setScenesMenuOpen(false);
                        }}
                      >
                        <span className="lv1-scene-num">{sc.index + 1}</span>
                        <span className="lv1-scene-name">{sc.name}</span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>

        {/* Authentic 4-Tab Web-Independent LV1 Console Navigation (never switches LV1 desktop page) */}
        <div className="lv1-mixer-tabs" role="tablist" aria-label="Console Pages">
          <button
            type="button"
            role="tab"
            aria-selected={activePage === 'mixer1'}
            className={`lv1-mixer-tab ${activePage === 'mixer1' ? 'active' : ''}`}
            onClick={() => selectConsolePage('mixer1')}
          >
            Mixer 1
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activePage === 'mixer2'}
            className={`lv1-mixer-tab ${activePage === 'mixer2' ? 'active' : ''}`}
            onClick={() => selectConsolePage('mixer2')}
          >
            Mixer 2
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activePage === 'all'}
            className={`lv1-mixer-tab ${activePage === 'all' ? 'active' : ''}`}
            onClick={() => selectConsolePage('all')}
          >
            All
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activePage === 'channel'}
            className={`lv1-mixer-tab ${activePage === 'channel' ? 'active' : ''}`}
            onClick={() => selectConsolePage('channel')}
          >
            Channel
          </button>
        </div>

        <div className="lv1-status-box">
          <div className="lv1-status-line">
            <span className={`lv1-status-dot ${modeDotClass}`} />
            <span className="lv1-status-key">{modeLabel}</span>
            <span className="lv1-status-sep">|</span>
            <span className={`lv1-status-meter ${meterStale ? 'err' : meterFps > 0 ? 'ok' : ''}`}>
              {meterStale ? '表头停滞' : meterFps > 0 ? `${meterFps} Hz` : '等待表头'}
            </span>
          </div>
          <div className="lv1-status-sub">
            {rttMs !== null ? `RTT ${rttMs.toFixed(0)} ms` : 'RTT --'}
            {' | '}rev {rev}
            {droppedPackets > 0 ? ` | 丢包 ${droppedPackets}` : ''}
          </div>
        </div>

        <div className="lv1-topbar-spacer" />

        {isDevicePortrait && (
          <button
            type="button"
            className={`lv1-orient-btn ${rotateToLandscape ? 'active' : ''}`}
            onClick={() =>
              setPortraitMode((m) => (m === 'vertical' ? 'horizontal' : 'vertical'))
            }
          >
            {rotateToLandscape ? '竖屏' : '横屏'}
          </button>
        )}

        {useLayerDrawer && isOverviewPage && (
          <button
            type="button"
            className={`lv1-drawer-btn ${layerDrawerOpen ? 'active' : ''}`}
            onClick={() => setLayerDrawerOpen((v) => !v)}
          >
            {activeLayer ? activeLayer.label : '图层'}
          </button>
        )}

        <div className="lv1-topbar-break" aria-hidden="true" />

        <button
          type="button"
          className={`lv1-clr-solo-btn ${anySoloActive ? 'active' : ''}`}
          disabled={!anySoloActive}
          onClick={() => handleOp({ op: 'clear_all_solos' })}
        >
          <span>Clr</span>
          <span>Solo</span>
        </button>

        {/* Pure-WMSD Talkback Toggle + Preset Selector */}
        <div
          className={`lv1-talk-group ${globalControls.talk_preset != null ? 'has-preset' : ''}`}
          ref={talkGroupRef}
        >
          <button
            type="button"
            className={`lv1-talk-btn ${globalControls.talk ? 'active' : ''}`}
            onClick={() => handleOp({ op: 'set_talk', active: !globalControls.talk })}
          >
            Talk
          </button>
          {globalControls.talk_preset != null && (
            <button
              type="button"
              className="lv1-talk-preset-btn"
              onClick={() => setTalkPresetOpen((v) => !v)}
            >
              P{globalControls.talk_preset + 1}
            </button>
          )}
          {talkPresetOpen && (
            <div className="lv1-popover-menu align-right">
              <div className="lv1-talk-preset-grid">
                {[0, 1, 2, 3, 4, 5, 6, 7].map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={`lv1-talk-preset-opt ${
                      globalControls.talk_preset === p ? 'active' : ''
                    }`}
                    onClick={() => {
                      handleOp({ op: 'set_talk_preset', preset: p });
                      setTalkPresetOpen(false);
                    }}
                  >
                    P{p + 1}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Pure-WMSD Global Mute All Outputs */}
        <button
          type="button"
          className={`lv1-mute-all-btn ${globalControls.mute_all ? 'active' : ''}`}
          onClick={() => handleOp({ op: 'set_mute_all', muted: !globalControls.mute_all })}
        >
          <span>Mute</span>
          <span>All</span>
        </button>

        <div className="lv1-mute-groups-box" aria-label="Mute Groups">
          <div className="lv1-mg-title">Mute Groups</div>
          <div className="lv1-mg-row">
            {muteGroups.map((muted, idx) => (
              <button
                key={idx}
                type="button"
                className={`lv1-mg-btn ${muted ? 'on' : ''}`}
                onClick={() => handleOp({ op: 'set_mute_group', group: idx, muted: !muted })}
              >
                {idx + 1}
              </button>
            ))}
          </div>
        </div>

        <button
          type="button"
          className="lv1-sync-btn"
          onClick={() => transportRef.current?.requestSync()}
        >
          同步
        </button>

        <div className="lv1-clock-brand">
          <span className="lv1-clock">{clockText}</span>
          <span className="lv1-brand-tag">YourRemote</span>
        </div>
      </header>

      <main className="lv1-workspace">
        {activePage === 'all' ? (
          <AllPage
            strips={allStrips}
            auxBuses={auxBuses}
            skin={skin}
            selectedKey={selectedKey}
            stale={meterStale || status !== 'connected'}
            onSelect={setSelectedKey}
            onOp={handleOp}
            onOpenChannel={handleOpenChannel}
            registerMeter={registerStripMeter}
          />
        ) : activePage === 'channel' ? (
          <ChannelPage
            strips={allStrips}
            selectedTrack={selectedStrip?.id ?? null}
            onSelectTrack={handleSelectTrackId}
            wmsdStore={wmsdStore}
            auxBuses={auxBuses}
            routeTargets={routeTargets}
            activeRouteKeys={routeSet}
            muteGroups={muteGroups}
            onOp={handleOp}
            mixBussFlipOverride={
              selectedStrip ? resolveMixBussOverride(trackKey(selectedStrip.id)) : undefined
            }
            onToggleMixBussFlip={toggleMixBussFlip}
            onSubscribeExtMeters={handleChannelSubscribeExtMeters}
            requestedPlugin={channelPluginTarget}
            onPluginSlotChange={setActiveChannelPluginSlot}
          />
        ) : (
          <>
            <div
              className={`lv1-mixer-viewport ${isVerticalScrollMode ? 'scroll-x' : ''}`}
              ref={mixerViewportRef}
            >
              {allStrips.length === 0 ? (
                <div className="lv1-empty-stage">
                  <div className="lv1-empty-title">
                    {status === 'connected'
                      ? '正在同步 LV1 轨道状态...'
                      : '正在连接 YourRemote 引擎...'}
                  </div>
                  <div className="lv1-empty-sub">
                    主路径 WebTransport（QUIC）与实时电平表数据报就绪后自动呈现 1:1 混音台界面
                  </div>
                </div>
              ) : (
                <div
                  className="lv1-mixer-sizer"
                  style={{
                    width: `${scaledW}px`,
                    height: `${scaledH}px`,
                  }}
                >
                  <div
                    className="lv1-mixer-stage"
                    style={{
                      width: `${stageW}px`,
                      height: `${stageH}px`,
                      transform: `scale(${stageScale})`,
                    }}
                  >
                    {showLeftLabels && (
                      <aside className="lv1-left-labels" style={{ width: `${LEFT_LABELS_W}px` }}>
                        {effectiveShowTopBay && (
                          <>
                            <div
                              className="lv1-left-io-cap"
                              style={{ height: `${inputIoPct.toFixed(4)}%` }}
                            >
                              {effectiveTopBayMode === 'mon1' ||
                              effectiveTopBayMode === 'mon2' ||
                              effectiveTopBayMode === 'mon3' ? (
                                <div className="lv1-mon-page-tabs">
                                  <button
                                    type="button"
                                    className={effectiveTopBayMode === 'mon1' ? 'active' : ''}
                                    onClick={() => selectTopBayMode('mon1')}
                                  >
                                    1-8
                                  </button>
                                  {monBuses.length > 8 && (
                                    <button
                                      type="button"
                                      className={effectiveTopBayMode === 'mon2' ? 'active' : ''}
                                      onClick={() => selectTopBayMode('mon2')}
                                    >
                                      9-16
                                    </button>
                                  )}
                                  {monBuses.length > 16 && (
                                    <button
                                      type="button"
                                      className={effectiveTopBayMode === 'mon3' ? 'active' : ''}
                                      onClick={() => selectTopBayMode('mon3')}
                                    >
                                      17-24
                                    </button>
                                  )}
                                </div>
                              ) : (
                                bayCaptionText(effectiveTopBayMode)
                              )}
                            </div>

                            {renderLeftBayGuide(
                              effectiveTopBayMode,
                              `${inputPct.toFixed(4)}%`,
                              'left-top',
                            )}
                          </>
                        )}

                        {!bayConfig.bigFader ? (
                          <>
                            <div
                              className="lv1-left-strip-spacer"
                              style={{ height: `${stripPanelPct.toFixed(4)}%` }}
                            >
                              <span>{bayConfig.activePreset ? bayConfig.activePreset.toUpperCase() : '3-BAY'}</span>
                            </div>
                            {renderLeftBayGuide(
                              bayConfig.mid,
                              `${inputPct.toFixed(4)}%`,
                              'left-mid',
                            )}
                            {renderLeftBayGuide(
                              bayConfig.low,
                              `${inputPct.toFixed(4)}%`,
                              'left-low',
                            )}
                            <div
                              className="lv1-left-footer-cap"
                              style={{ height: `${compactFooterPct.toFixed(4)}%` }}
                            >
                              {flippedAux && (
                                <button
                                  type="button"
                                  className="lv1-left-sof-mini"
                                  onClick={clearFlipAux}
                                >
                                  Exit SOF
                                </button>
                              )}
                            </div>
                          </>
                        ) : (
                          <div className="lv1-left-fader-gutter">
                            {flippedAux && (
                              <button
                                type="button"
                                className="lv1-left-sof-banner"
                                onClick={clearFlipAux}
                              >
                                <span className="lv1-sof-tag">Sends On Fader</span>
                                <span className="lv1-sof-bus">{flippedAux.name}</span>
                                <span className="lv1-sof-hint">Tap to Exit</span>
                              </button>
                            )}
                          </div>
                        )}
                      </aside>
                    )}

                    <section className="lv1-bank-viewport" style={{ width: `${bankW}px` }}>
                      <div className="lv1-strip-bank">
                        {visibleSlots.map((strip, slotIdx) => {
                          if (!strip) {
                            return (
                              <EmptyChannelSlot
                                key={`empty-${activeLayer?.id ?? 'bank'}-${slotIdx}`}
                                skin={skin}
                                showTopBay={effectiveShowTopBay}
                                bigFader={bayConfig.bigFader}
                              />
                            );
                          }
                          const k = trackKey(strip.id);
                          return (
                            <ChannelStrip
                              key={k}
                              strip={strip}
                              skin={skin}
                              selected={selectedKey === k}
                              topBayMode={effectiveTopBayMode}
                              midBayMode={bayConfig.mid}
                              lowBayMode={bayConfig.low}
                              bigFader={bayConfig.bigFader}
                              wmsdStore={wmsdStore}
                              auxBayBuses={auxBayBuses}
                              allAuxBuses={auxBuses}
                              flippedAux={flippedAux}
                              mixBussFlipOverride={resolveMixBussOverride(k)}
                              routeSet={routeSet}
                              routes={routes}
                              stripsMap={stripsMap}
                              routeTargets={routeTargets}
                              rotated90={rotateToLandscape}
                              stale={meterStale || status !== 'connected'}
                              pending={pendingTracks.has(k)}
                              onSelect={setSelectedKey}
                              onOp={handleOp}
                              onOpenPlugin={handleOpenPlugin}
                              onOpenChannel={handleOpenChannel}
                              registerMeter={registerStripMeter}
                            />
                          );
                        })}
                      </div>

                      {/* Full-width ChFocusBay overlays spanning the 16-column bank when any bay selects 'ch-focus' */}
                      {chFocusOverlays.map((ov) => (
                        <div
                          key={`chfocus-${ov.slot}`}
                          className="lv1-chfocus-overlay"
                          style={{
                            top: `${ov.topPx}px`,
                            height: `${layout.input_h}px`,
                          }}
                        >
                          <ChFocusBay
                            strip={selectedStrip}
                            skin={skin}
                            wmsdStore={wmsdStore}
                            auxBuses={auxBuses}
                            routeSet={routeSet}
                            routeTargets={routeTargets}
                            onOp={handleOp}
                            onOpenPlugin={handleOpenPlugin}
                            onOpenChannel={handleOpenChannel}
                          />
                        </div>
                      ))}
                    </section>

                    {pinnedRightStrip && (
                      <section className="lv1-master-dock" style={{ width: `${masterDockW}px` }}>
                        <ChannelStrip
                          strip={pinnedRightStrip}
                          skin={skin}
                          selected={selectedKey === trackKey(pinnedRightStrip.id)}
                          isMasterPinned
                          topBayMode={effectiveTopBayMode}
                          midBayMode={bayConfig.mid}
                          lowBayMode={bayConfig.low}
                          bigFader={bayConfig.bigFader}
                          wmsdStore={wmsdStore}
                          auxBayBuses={auxBayBuses}
                          allAuxBuses={auxBuses}
                          flippedAux={flippedAux}
                          mixBussFlipOverride={resolveMixBussOverride(
                            trackKey(pinnedRightStrip.id),
                          )}
                          routeSet={routeSet}
                          routes={routes}
                          stripsMap={stripsMap}
                          routeTargets={routeTargets}
                          rotated90={rotateToLandscape}
                          stale={meterStale || status !== 'connected'}
                          pending={pendingTracks.has(trackKey(pinnedRightStrip.id))}
                          onSelect={setSelectedKey}
                          onOp={handleOp}
                          onOpenPlugin={handleOpenPlugin}
                          onOpenChannel={handleOpenChannel}
                          registerMeter={registerStripMeter}
                        />
                      </section>
                    )}
                  </div>
                </div>
              )}
            </div>

            {!useLayerDrawer && allStrips.length > 0 && (
              <LayerPanel
                bankMode={currentView.bankMode}
                layers={layers}
                skin={skin}
                activeLayerId={activeLayer?.id ?? ''}
                topBayMode={bayConfig.top}
                hasFxBuses={fxBuses.length > 0}
                hasMonBuses={monBuses.length > 0}
                flippedAux={flippedAux}
                onSelectTopBayMode={selectTopBayMode}
                onToggleTopBay={toggleTopBay}
                onClearFlip={clearFlipAux}
                onChangeBankMode={handleChangeBankMode}
                onSelectLayer={(id) => setActiveLayerId(id)}
                registerMiniMeter={registerMiniMeter}
                bayConfig={bayConfig}
                onSelectModePreset={handleSelectModePreset}
                onChangeBaySlot={handleChangeBaySlot}
                onToggleBigFader={handleToggleBigFader}
              />
            )}

            {useLayerDrawer && layerDrawerOpen && allStrips.length > 0 && (
              <div className="lv1-drawer-backdrop" onClick={() => setLayerDrawerOpen(false)}>
                <div className="lv1-drawer-sheet" onClick={(e) => e.stopPropagation()}>
                  <LayerPanel
                    bankMode={currentView.bankMode}
                    layers={layers}
                    skin={skin}
                    activeLayerId={activeLayer?.id ?? ''}
                    topBayMode={bayConfig.top}
                    hasFxBuses={fxBuses.length > 0}
                    hasMonBuses={monBuses.length > 0}
                    flippedAux={flippedAux}
                    onSelectTopBayMode={(m) => {
                      selectTopBayMode(m);
                      setLayerDrawerOpen(false);
                    }}
                    onToggleTopBay={toggleTopBay}
                    onClearFlip={clearFlipAux}
                    onChangeBankMode={handleChangeBankMode}
                    onSelectLayer={(id) => {
                      setActiveLayerId(id);
                      setLayerDrawerOpen(false);
                    }}
                    registerMiniMeter={registerMiniMeter}
                    bayConfig={bayConfig}
                    onSelectModePreset={handleSelectModePreset}
                    onChangeBaySlot={handleChangeBaySlot}
                    onToggleBigFader={handleToggleBigFader}
                  />
                </div>
              </div>
            )}
          </>
        )}
      </main>

      {preloadProgress && !preloadDone && !preloadDismissed && (
        <div className="lv1-preload-backdrop" role="status" aria-live="polite">
          <div className="lv1-preload-card">
            <div className="lv1-preload-head">
              <div className="lv1-preload-title">正在预加载现场资源</div>
              <div className="lv1-preload-pct">{preloadProgress.percent}%</div>
            </div>
            <div className="lv1-preload-track">
              <div
                className="lv1-preload-fill"
                style={{ width: `${preloadProgress.percent}%` }}
              />
            </div>
            <div className="lv1-preload-meta">
              <span className="lv1-preload-label">{preloadProgress.currentLabel}</span>
              <span className="lv1-preload-stats">
                {preloadProgress.totalBytes > 0
                  ? `${(preloadProgress.loadedBytes / (1024 * 1024)).toFixed(1)} / ${(preloadProgress.totalBytes / (1024 * 1024)).toFixed(1)} MB`
                  : `${preloadProgress.completed} / ${preloadProgress.total}`}
              </span>
            </div>
            <div className="lv1-preload-foot">
              <span className="lv1-preload-hint">
                已将首页、Channel 及会话内全部已加载插件缓存至内存
              </span>
              <button
                type="button"
                className="lv1-preload-skip"
                onClick={() => setPreloadDismissed(true)}
              >
                后台继续
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
