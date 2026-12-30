import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CommandCoalescer } from './commandAck';
import { resolveTalkPointerDown } from './pages/channel/channelGuiTreeBinding';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  preloadAdditionalPlugins,
  runSessionAssetPreload,
  type PreloadProgress,
} from './assetPreloader';
import { ChannelMenu } from './components/ChannelMenu';
import { ChannelStrip, EmptyChannelSlot } from './components/ChannelStrip';
import { HostDialogModal } from './components/HostDialogModal';
import { LayerPanel } from './components/LayerPanel';
import { NewSceneDialog } from './components/NewSceneDialog';
import { Lv1SplashScreen } from './components/Lv1SplashScreen';
import { PresetMenu } from './components/PresetMenu';
import { StripColorDialog } from './components/StripColorPicker';
import { TopbarStatusClock } from './components/SystemHealthPill';
import { TapTempoControl } from './components/TapTempoControl';
import { getContrastText, getLv1PaletteColor } from './faderCurve';
import {
  DEFAULT_SKIN_MANIFEST,
  fetchLv1Skin,
  useZipAssetsVersion,
} from './lv1Skin';
import {
  useMixerStore,
  useUiStore,
  type MixerViewState,
} from './stores';
import { AllPage } from './pages/all';
import { ChannelPage } from './pages/channel';
import { PatchPage } from './pages/patch';
import { SetupPage } from './pages/setup';
import { ShowPage } from './pages/show';
import {
  PatchOverwriteModal,
  type PatchChangeRequest,
  type PatchOverwriteRequest,
} from './patch';
import {
  ChFocusBay,
  OverviewLeftSidebar,
  bayNeedsExtMeters,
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
import { replaceRouteInLocation } from './router';
import { YourRemoteTransport } from './transport';
import {
  buildCustomLayers,
  buildLv1Layers,
  buildSpillLayers,
  routeKey,
  stripShortNumber,
  trackKey,
  type AuxBusInfo,
  type BankMode,
  type MeterReading,
  type MixerOp,
  type MixerViewId,
  type RouteTargets,
  type StripState,
  type TopBayMode,
  type TrackId,
} from './types';
import { WmsdClientStore, useWmsdSubscription } from './wmsdClient';

const LEFT_LABELS_W = 128;
const LEFT_GAP_W = 2;
const STRIP_GAP_W = 1;
const MASTER_SEP_W = 4;

function readWindowSize(): { w: number; h: number } {
  const w = window.visualViewport?.width ?? window.innerWidth;
  const h = window.visualViewport?.height ?? window.innerHeight;
  return { w: Math.max(1, w), h: Math.max(1, h) };
}

function isAuxBayMode(mode: OverviewBayMode): boolean {
  return mode === 'fx' || mode === 'mon1' || mode === 'mon2' || mode === 'mon3';
}

// Isolated so 1s clock ticks and RTT pings never re-render the full App shell.
const TopbarGearIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" className="lv1-topbar-gear-svg" aria-hidden="true">
    <path
      fill="currentColor"
      fillRule="evenodd"
      clipRule="evenodd"
      d="M10.4 2.5h3.2l.55 2.45a7.5 7.5 0 0 1 1.72.71l2.13-1.34 2.26 2.26-1.34 2.13c.29.54.53 1.12.71 1.72l2.45.55v3.2l-2.45.55a7.5 7.5 0 0 1-.71 1.72l1.34 2.13-2.26 2.26-2.13-1.34a7.5 7.5 0 0 1-1.72.71l-.55 2.45h-3.2l-.55-2.45a7.5 7.5 0 0 1-1.72-.71l-2.13 1.34-2.26-2.26 1.34-2.13a7.5 7.5 0 0 1-.71-1.72l-2.45-.55v-3.2l2.45-.55c.18-.6.42-1.18.71-1.72L3.74 6.58 6 4.32l2.13 1.34c.54-.29 1.12-.53 1.72-.71l.55-2.45ZM12 8.75a3.25 3.25 0 1 0 0 6.5 3.25 3.25 0 0 0 0-6.5Z"
    />
  </svg>
);

const CommandErrorBanner = React.memo(function CommandErrorBanner() {
  const commandError = useMixerStore((s) => s.commandError);
  const setCommandError = useMixerStore((s) => s.setCommandError);
  if (!commandError) return null;
  return (
    <div className="lv1-command-error" role="alert">
      <span>{commandError}</span>
      <button type="button" onClick={() => setCommandError(null)}>
        Dismiss
      </button>
    </div>
  );
});

export function App() {
  useZipAssetsVersion();

  // Authoritative console mirror state (zustand mixerStore)
  const skin = useMixerStore((s) => s.skin) ?? DEFAULT_SKIN_MANIFEST;
  const status = useMixerStore((s) => s.status);
  const transportMode = useMixerStore((s) => s.mode);
  const rttMs = useMixerStore((s) => s.rttMs);
  const lv1Ready = useMixerStore((s) => s.lv1Ready);
  const meterStale = useMixerStore((s) => s.meterStale);
  const stripsMap = useMixerStore((s) => s.stripsMap);
  const sessionPlugins = useMixerStore((s) => s.sessionPlugins);
  const muteGroups = useMixerStore((s) => s.muteGroups);
  const globalControls = useMixerStore((s) => s.globalControls);
  const scenes = useMixerStore((s) => s.scenes);
  const showFilters = useMixerStore((s) => s.showFilters);
  const sessionInfo = useMixerStore((s) => s.sessionInfo);
  const systemHealth = useMixerStore((s) => s.systemHealth);
  const mixerSettings = useMixerStore((s) => s.mixerSettings);
  const userKeys = useMixerStore((s) => s.userKeys);
  const customLayouts = useMixerStore((s) => s.customLayouts);
  const spillGroups = useMixerStore((s) => s.spillGroups);
  const auxBuses = useMixerStore((s) => s.auxBuses);
  const routes = useMixerStore((s) => s.routes);
  const patchSnapshot = useMixerStore((s) => s.patchSnapshot);
  const pendingTracks = useMixerStore((s) => s.pendingTracks);

  // Strictly web-local navigation & view state (zustand uiStore, seeded from URL)
  const activePage = useUiStore((s) => s.activePage);
  const activePatchTab = useUiStore((s) => s.activePatchTab);
  const patchTopDevs = useUiStore((s) => s.patchTopDevs);
  const patchLeftDevs = useUiStore((s) => s.patchLeftDevs);
  const patchOverwriteWarning = useUiStore((s) => s.patchOverwriteWarning);
  const setPatchOverwriteWarning = useUiStore((s) => s.setPatchOverwriteWarning);
  const pendingPatchOverwrite = useUiStore((s) => s.pendingPatchOverwrite);
  const lastMixerView = useUiStore((s) => s.lastMixerView);
  const mixBussFlips = useUiStore((s) => s.mixBussFlips);
  const defaultMixBussFlip = useUiStore((s) => s.defaultMixBussFlip);
  const mixerViews = useUiStore((s) => s.mixerViews);
  const channelPluginTarget = useUiStore((s) => s.channelPluginTarget);
  const activeChannelPluginSlot = useUiStore((s) => s.activeChannelPluginSlot);
  const portraitMode = useUiStore((s) => s.portraitMode);
  const layerDrawerOpen = useUiStore((s) => s.layerDrawerOpen);
  const ctrlHeld = useUiStore((s) => s.ctrlHeld);
  const altHeld = useUiStore((s) => s.altHeld);
  const latchModifiers = useUiStore((s) => s.latchModifiers);

  const selectConsolePage = useUiStore((s) => s.selectConsolePage);
  const setActivePatchTab = useUiStore((s) => s.setActivePatchTab);
  const setAltHeld = useUiStore((s) => s.setAltHeld);
  const setPendingPatchOverwrite = useUiStore((s) => s.setPendingPatchOverwrite);
  const setActiveChannelPluginSlot = useUiStore((s) => s.setActiveChannelPluginSlot);
  const setPortraitMode = useUiStore((s) => s.setPortraitMode);
  const setLayerDrawerOpen = useUiStore((s) => s.setLayerDrawerOpen);
  const setCtrlHeld = useUiStore((s) => s.setCtrlHeld);
  const updateCurrentView = useUiStore((s) => s.updateCurrentView);
  const setActiveLayerId = useUiStore((s) => s.setActiveLayerId);
  const handleOpenChannel = useUiStore((s) => s.openChannel);
  const handleOpenPlugin = useUiStore((s) => s.openPlugin);
  const handleOpenPatchTab = useUiStore((s) => s.openPatchTab);
  const handlePatchDeviceSelectionChange = useUiStore((s) => s.setPatchDeviceSelection);

  const [wmsdStore, setWmsdStore] = useState<WmsdClientStore | null>(null);
  const [colorDialogOpen, setColorDialogOpen] = useState(false);
  const [newSceneDialogOpen, setNewSceneDialogOpen] = useState(false);
  const [channelExtMeterTracks, setChannelExtMeterTracks] = useState<TrackId[]>([]);
  const [winSize, setWinSize] = useState<{ w: number; h: number }>(readWindowSize);
  const [viewportBox, setViewportBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [shellEl, setShellEl] = useState<HTMLDivElement | null>(null);

  const mixerViewportRef = useRef<HTMLDivElement | null>(null);
  const transportRef = useRef<YourRemoteTransport | null>(null);
  const commandCoalescerRef = useRef<CommandCoalescer>(new CommandCoalescer());
  const stripMeterListenersRef = useRef<Map<string, (m: MeterReading) => void>>(new Map());
  const miniMeterListenersRef = useRef<Map<string, Map<string, (m: MeterReading) => void>>>(
    new Map(),
  );
  const lastMeterAtRef = useRef<number>(0);
  const touchCtrlPointersRef = useRef<Set<number>>(new Set());
  const keyCtrlHeldRef = useRef<boolean>(false);
  const touchAltPointersRef = useRef<Set<number>>(new Set());
  const keyAltHeldRef = useRef<boolean>(false);
  const talkPttPointerRef = useRef<number | null>(null);
  const handleOpRef = useRef<(op: MixerOp) => void>(() => {});

  const activeMixer: MixerViewId =
    activePage === 'mixer2' ? 1 : activePage === 'mixer1' ? 0 : lastMixerView;
  const isOverviewPage = activePage === 'mixer1' || activePage === 'mixer2';
  const currentView: MixerViewState = mixerViews[activeMixer];

  const [preloadProgress, setPreloadProgress] = useState<PreloadProgress | null>(null);
  const [preloadDone, setPreloadDone] = useState<boolean>(false);
  const liveSessionRef = useRef<{
    store: WmsdClientStore | null;
    strips: ReadonlyArray<StripState>;
    sessionPlugins: ReadonlyArray<import('./types').SessionPluginInfo>;
  }>({ store: null, strips: [], sessionPlugins: [] });

  // Discover runtime LV1 native assets and run parallel startup preload into browser memory
  // (fonts + Overview bundles + EMO-Track Channel + all plugins currently loaded in the session)
  useEffect(() => {
    let active = true;
    let hideTimer: number | null = null;
    fetchLv1Skin().then((manifest) => {
      if (!active) return;
      useMixerStore.getState().setSkin(manifest);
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
            }, 350);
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

  const syncCtrlHeld = useCallback(() => {
    setCtrlHeld(touchCtrlPointersRef.current.size > 0 || keyCtrlHeldRef.current);
  }, [setCtrlHeld]);

  const syncAltHeld = useCallback(() => {
    setAltHeld(touchAltPointersRef.current.size > 0 || keyAltHeldRef.current);
  }, [setAltHeld]);

  const releaseTalkPtt = useCallback((pointerId?: number) => {
    if (talkPttPointerRef.current === null) return;
    if (pointerId !== undefined && talkPttPointerRef.current !== pointerId) return;
    talkPttPointerRef.current = null;
    handleOpRef.current({ op: 'set_talk', active: false });
  }, []);

  // Sync physical keyboard Ctrl/Meta and Alt modifiers with touch modifier states and
  // ensure PTT Talk releases cleanly if the browser window loses focus or is hidden.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Control' || e.key === 'Meta') {
        keyCtrlHeldRef.current = true;
        syncCtrlHeld();
      } else if (e.key === 'Alt') {
        keyAltHeldRef.current = true;
        syncAltHeld();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control' || e.key === 'Meta') {
        keyCtrlHeldRef.current = e.ctrlKey || e.metaKey;
        syncCtrlHeld();
      } else if (e.key === 'Alt') {
        keyAltHeldRef.current = e.altKey;
        syncAltHeld();
      }
    };
    const clearHeldModifiersAndPtt = () => {
      touchCtrlPointersRef.current.clear();
      keyCtrlHeldRef.current = false;
      syncCtrlHeld();
      touchAltPointersRef.current.clear();
      keyAltHeldRef.current = false;
      syncAltHeld();
      releaseTalkPtt();
    };
    const onVisChange = () => {
      if (document.hidden) clearHeldModifiersAndPtt();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', clearHeldModifiersAndPtt);
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', clearHeldModifiersAndPtt);
      document.removeEventListener('visibilitychange', onVisChange);
      clearHeldModifiersAndPtt();
    };
  }, [syncCtrlHeld, syncAltHeld, releaseTalkPtt]);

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
  const isCompactBar = !isNarrowPortrait && (shellH < 520 || shellW < 1180);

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

  // Initialize WebTransport-first + automatic WSS fallback transport and WmsdClientStore once
  useEffect(() => {
    const tr = new YourRemoteTransport({
      onStatusChange: (st, m) => {
        const mixer = useMixerStore.getState();
        if (st === 'reconnecting') {
          if (commandCoalescerRef.current.hasPending()) {
            mixer.setCommandError('Connection lost. Reconnecting...');
          }
          mixer.setPendingTracks(commandCoalescerRef.current.resetOnDisconnect());
        }
        mixer.setConnectionStatus(st, m);
      },
      onReliableMsg: (msg) => {
        const mixer = useMixerStore.getState();
        const coalescer = commandCoalescerRef.current;
        if (msg.type === 'snapshot') {
          mixer.applySnapshot(msg, (strip) => coalescer.filterIncomingStrip(strip, msg.rev));
        } else if (msg.type === 'delta') {
          mixer.applyDelta(msg.patch, (strip) => coalescer.filterIncomingStrip(strip, msg.rev));
        } else if (msg.type === 'ack') {
          mixer.setPendingTracks(
            coalescer.onAck(
              msg,
              (nextOp) => tr.sendCommand(nextOp),
              mixer.setCommandError,
              () => tr.requestSync(),
            ),
          );
        }
      },
      onMeterPacket: (samples) => {
        lastMeterAtRef.current = performance.now();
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
      onRtt: (rtt) => useMixerStore.getState().setRttMs(rtt),
    });
    const store = new WmsdClientStore(tr);
    transportRef.current = tr;
    setWmsdStore(store);
    tr.start();

    const meterMonitor = window.setInterval(() => {
      const elapsed = performance.now() - lastMeterAtRef.current;
      useMixerStore.getState().setMeterStale(lastMeterAtRef.current > 0 && elapsed > 1200);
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
  liveSessionRef.current = { store: wmsdStore, strips: allStrips, sessionPlugins };
  const masterStrip = useMemo(() => stripsMap.get('3:0') ?? null, [stripsMap]);

  // Incrementally pre-warm newly loaded plugins whenever LV1 updates session_plugins
  // (e.g. local or remote plugin insert/remove, or Scene recall).
  useEffect(() => {
    if (!preloadDone || sessionPlugins.length === 0) return;
    void preloadAdditionalPlugins(sessionPlugins);
  }, [preloadDone, sessionPlugins]);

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



  useEffect(() => {
    if (!lv1Ready || layers.length === 0) return;
    if (!layers.some((l) => l.id === activeLayerId)) {
      setActiveLayerId(layers[0].id);
    }
  }, [lv1Ready, layers, activeLayerId, setActiveLayerId]);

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
  const setSelectedKey = useCallback((key: string) => {
    useUiStore.getState().setSelectedKey(key, useMixerStore.getState().stripsMap);
  }, []);

  const handleSelectTrackId = useCallback(
    (track: TrackId) => {
      setSelectedKey(trackKey(track));
    },
    [setSelectedKey],
  );

  const handleChangeBankMode = useCallback((bankMode: BankMode) => {
    const { stripsMap: strips, spillGroups: spills } = useMixerStore.getState();
    useUiStore.getState().changeBankMode(bankMode, strips, spills);
  }, []);

  useEffect(() => {
    if (!lv1Ready) return;
    if (selectedKey && stripsMap.has(selectedKey)) return;
    if (visibleStrips.length > 0) {
      setSelectedKey(trackKey(visibleStrips[0].id));
    } else if (masterStrip) {
      setSelectedKey(trackKey(masterStrip.id));
    } else if (allStrips.length > 0) {
      setSelectedKey(trackKey(allStrips[0].id));
    }
  }, [lv1Ready, selectedKey, stripsMap, visibleStrips, masterStrip, allStrips, setSelectedKey]);

  const selectedStrip = useMemo(
    () => (selectedKey ? stripsMap.get(selectedKey) ?? null : null),
    [selectedKey, stripsMap],
  );

  // If URL passed ?plugin=N without ?track=, jump into Channel plugin view once first selected strip arrives
  useEffect(() => {
    if (selectedStrip) {
      useUiStore.getState().consumePendingAutoPluginSlot(selectedStrip.id);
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

  const toggleMixBussFlip = useCallback((stripKey: string) => {
    useUiStore.getState().toggleMixBussFlip(stripKey, useMixerStore.getState().stripsMap);
  }, []);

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
      patchTab: activePatchTab,
      patchTopDevs: activePage === 'patch' ? patchTopDevs : [],
      patchLeftDevs: activePage === 'patch' ? patchLeftDevs : [],
      layer: activeLayerId,
      mode: currentView.bankMode,
      bayConfig: currentView.bayConfig,
      sof: currentView.flippedAuxIndex,
      mixBuss: activeMixBussFlag,
    });
  }, [
    allStrips.length,
    activePage,
    activePatchTab,
    patchTopDevs,
    patchLeftDevs,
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

  // Query once for the bank. Individual strips observe their own cache updates.
  const overviewWmsdItems = useMemo(
    () =>
      isOverviewPage
        ? getVisibleBayWmsdItems(
            visibleStrips,
            activeBays,
            selectedStrip?.id,
            pinnedRightStrip,
            flippedAux?.aux_index ?? null,
          )
        : [],
    [
      isOverviewPage,
      visibleStrips,
      activeBays,
      selectedStrip?.id,
      pinnedRightStrip,
      flippedAux?.aux_index,
    ],
  );
  useWmsdSubscription(wmsdStore, overviewWmsdItems);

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

    if (activePage === 'patch') {
      return { ext: false, json: '[]' };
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
    const mixer = useMixerStore.getState();
    const res = commandCoalescerRef.current.submit(op, (nextOp) => tr.sendCommand(nextOp));
    if (!res.ok) {
      mixer.setCommandError('Not connected.');
      return;
    }
    mixer.setPendingTracks(res.pendingTracks);
    mixer.applyOptimisticOp(op);
  }, []);
  handleOpRef.current = handleOp;

  const handleRequestPatchChange = useCallback(
    (req: PatchChangeRequest) => {
      if (req.unassign.length === 0 && req.assign.length === 0) return;
      if (patchOverwriteWarning && req.conflicts && req.conflicts.length > 0) {
        setPendingPatchOverwrite({
          title: req.title ?? 'Confirm Patch Reassignment',
          conflicts: req.conflicts,
          unassign: req.unassign,
          assign: req.assign,
        });
        return;
      }
      handleOp({
        op: 'apply_patch_changes',
        unassign: req.unassign,
        assign: req.assign,
      });
    },
    [patchOverwriteWarning, handleOp],
  );

  const handleConfirmPatchOverwrite = useCallback(
    (req: PatchOverwriteRequest) => {
      setPendingPatchOverwrite(null);
      handleOp({
        op: 'apply_patch_changes',
        unassign: req.unassign,
        assign: req.assign,
      });
    },
    [handleOp],
  );



  const stepSelectedStrip = (delta: -1 | 1) => {
    const navigable =
      activePage === 'channel' || activePage === 'all' || activePage === 'patch'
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

  // Official LV1 left sidebar (`OVVLinkCP` + `OVVAuxCP` / `OVVDuganCP` / `OVVInfoCP`) lives in OverviewLeftSidebar.tsx

  return (
    <div className={shellClasses} ref={setShellEl}>
      <header className="lv1-topbar">
        <div
          className="lv1-selected-pill"
          style={{ backgroundColor: selectedBg, color: selectedFg }}
        >
          <button
            type="button"
            className="lv1-nav-arrow"
            style={{ color: selectedFg }}
            onClick={() => stepSelectedStrip(-1)}
            aria-label="Previous Channel"
          >
            ‹
          </button>
          <ChannelMenu
            strips={allStrips}
            selectedKey={selectedKey}
            selectedLabel={selectedStrip ? selectedStrip.name : 'YourRemote'}
            selectedFg={selectedFg}
            portalContainer={shellEl}
            onSelectTrackKey={setSelectedKey}
          />
          <button
            type="button"
            className="lv1-nav-arrow"
            style={{ color: selectedFg }}
            onClick={() => stepSelectedStrip(1)}
            aria-label="Next Channel"
          >
            ›
          </button>
        </div>

        <PresetMenu
          selectedStrip={selectedStrip}
          showFilters={showFilters}
          sessionInfo={sessionInfo}
          portalContainer={shellEl}
          onOpenColorDialog={() => setColorDialogOpen(true)}
          onOp={handleOp}
        />

        {/* Pure-WMSD Scenes Dropdown (Recall / Prev / Next / Store, never switches LV1 tabs) */}
        <div className="lv1-scene-pill">
          <DropdownMenu.Root modal={false}>
            <DropdownMenu.Trigger asChild>
              <button type="button" className="lv1-scene-trigger">
                <span className="lv1-scene-label-row">
                  {currentSceneObj ? (
                    <span className="lv1-scene-cur">
                      {`${currentSceneObj.index + 1}:${currentSceneObj.name}`}
                    </span>
                  ) : (
                    <>
                      <span className="lv1-scene-prefix">Scenes:</span>
                      {scenes.list.length > 0 ? (
                        <span className="lv1-scene-cur">{scenes.list.length}</span>
                      ) : null}
                    </>
                  )}
                </span>
                <span className="lv1-pill-caret" aria-hidden="true">⌄</span>
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal container={shellEl ?? undefined}>
              <DropdownMenu.Content
                className="lv1-menu-content lv1-scene-menu"
                align="start"
                sideOffset={2}
                collisionPadding={8}
              >
                <DropdownMenu.Item
                  className="lv1-menu-item"
                  disabled={!canStepPrevScene}
                  onSelect={() => stepScene(-1)}
                >
                  Previous Scene
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="lv1-menu-item"
                  disabled={!canStepNextScene}
                  onSelect={() => stepScene(1)}
                >
                  Next Scene
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="lv1-menu-item"
                  disabled={scenes.current == null}
                  onSelect={() => handleOp({ op: 'store_scene' })}
                >
                  Store Scene
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="lv1-menu-item"
                  onSelect={() => setNewSceneDialogOpen(true)}
                >
                  Store New Scene
                </DropdownMenu.Item>
                <DropdownMenu.Separator className="lv1-menu-sep" />
                <div className="lv1-scene-list">
                  {scenes.list.length === 0 ? (
                    <div className="lv1-scene-empty">No scenes saved</div>
                  ) : (
                    scenes.list.map((sc) => {
                      const isCur = scenes.current === sc.index;
                      return (
                        <DropdownMenu.Item
                          key={sc.index}
                          className={`lv1-menu-item${isCur ? ' is-current' : ''}`}
                          onSelect={() => handleOp({ op: 'recall_scene', index: sc.index })}
                        >
                          <span className="lv1-menu-item-label">{`${sc.index + 1}: ${sc.name}`}</span>
                        </DropdownMenu.Item>
                      );
                    })
                  )}
                </div>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>

        {/* Full 7-Tab Web-Independent LV1 Console Navigation */}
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
          <button
            type="button"
            role="tab"
            aria-selected={activePage === 'show'}
            className={`lv1-mixer-tab ${activePage === 'show' ? 'active' : ''}`}
            onClick={() => selectConsolePage('show')}
          >
            Show
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activePage === 'patch'}
            className={`lv1-mixer-tab ${activePage === 'patch' ? 'active' : ''}`}
            onClick={() => selectConsolePage('patch')}
          >
            Patch
          </button>
        </div>

        <div className="lv1-topbar-spacer" />

        {preloadProgress && !preloadDone && (
          <div
            className="lv1-topbar-preload"
            role="status"
            aria-live="polite"
            aria-label={`${preloadProgress.currentLabel} ${preloadProgress.percent}%`}
          >
            <div className="lv1-topbar-preload-row">
              <span className="lv1-topbar-preload-label">
                {preloadProgress.phase === 'plugins' ? 'Plugins' : 'Assets'}
              </span>
              <span className="lv1-topbar-preload-pct">{preloadProgress.percent}%</span>
            </div>
            <span className="lv1-topbar-preload-track" aria-hidden="true">
              <span
                className="lv1-topbar-preload-fill"
                style={{ width: `${preloadProgress.percent}%` }}
              />
            </span>
          </div>
        )}

        {isDevicePortrait && (
          <button
            type="button"
            className={`lv1-orient-btn ${rotateToLandscape ? 'active' : ''}`}
            onClick={() =>
              setPortraitMode((m) => (m === 'vertical' ? 'horizontal' : 'vertical'))
            }
          >
            {rotateToLandscape ? 'Portrait' : 'Landscape'}
          </button>
        )}

        {useLayerDrawer && isOverviewPage && (
          <button
            type="button"
            className={`lv1-drawer-btn ${layerDrawerOpen ? 'active' : ''}`}
            onClick={() => setLayerDrawerOpen((v) => !v)}
          >
            {activeLayer ? activeLayer.label : 'Layers'}
          </button>
        )}

        <div className="lv1-topbar-break" aria-hidden="true" />

        <button
          type="button"
          className={`lv1-ctrl-btn ${ctrlHeld ? 'active' : ''}`}
          aria-pressed={ctrlHeld}
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={(e) => {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            e.preventDefault();
            if (latchModifiers) {
              setCtrlHeld(!ctrlHeld);
              return;
            }
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {}
            touchCtrlPointersRef.current.add(e.pointerId);
            syncCtrlHeld();
          }}
          onPointerUp={(e) => {
            if (latchModifiers) return;
            touchCtrlPointersRef.current.delete(e.pointerId);
            syncCtrlHeld();
          }}
          onPointerCancel={(e) => {
            if (latchModifiers) return;
            touchCtrlPointersRef.current.delete(e.pointerId);
            syncCtrlHeld();
          }}
          onLostPointerCapture={(e) => {
            if (latchModifiers) return;
            touchCtrlPointersRef.current.delete(e.pointerId);
            syncCtrlHeld();
          }}
        >
          Ctrl
        </button>

        <button
          type="button"
          className={`lv1-alt-btn ${altHeld ? 'active' : ''}`}
          aria-pressed={altHeld}
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={(e) => {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            e.preventDefault();
            if (latchModifiers) {
              setAltHeld(!altHeld);
              return;
            }
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {}
            touchAltPointersRef.current.add(e.pointerId);
            syncAltHeld();
          }}
          onPointerUp={(e) => {
            if (latchModifiers) return;
            touchAltPointersRef.current.delete(e.pointerId);
            syncAltHeld();
          }}
          onPointerCancel={(e) => {
            if (latchModifiers) return;
            touchAltPointersRef.current.delete(e.pointerId);
            syncAltHeld();
          }}
          onLostPointerCapture={(e) => {
            if (latchModifiers) return;
            touchAltPointersRef.current.delete(e.pointerId);
            syncAltHeld();
          }}
        >
          Alt
        </button>

        <div className="lv1-clr-solo-group">
          <button
            type="button"
            className={`lv1-clr-solo-btn ${anySoloActive ? 'active' : ''}`}
            disabled={!anySoloActive}
            onClick={() => handleOp({ op: 'clear_all_solos' })}
          >
            <span>Clr</span>
            <span>Solo</span>
          </button>
          <button
            type="button"
            className={`lv1-topbar-gear-btn${activePage === 'channel' && selectedStrip?.id.track_type === 7 ? ' active' : ''}`}
            aria-label="Cue Channel Settings"
            onClick={() => {
              const cue =
                stripsMap.get('7:0') ?? allStrips.find((s) => s.id.track_type === 7) ?? null;
              if (cue) setSelectedKey(trackKey(cue.id));
              selectConsolePage('channel');
            }}
          >
            <TopbarGearIcon />
          </button>
        </div>

        <div className="lv1-talk-group">
          <button
            type="button"
            className={`lv1-talk-btn ${globalControls.talk ? 'active' : ''}`}
            aria-pressed={globalControls.talk}
            onContextMenu={(e) => e.preventDefault()}
            onPointerDown={(e) => {
              if (e.pointerType === 'mouse' && e.button !== 0) return;
              e.preventDefault();
              const isCtrl = e.ctrlKey || e.metaKey || useUiStore.getState().ctrlHeld;
              const action = resolveTalkPointerDown(globalControls.talk, isCtrl);
              if (action.armPtt) {
                talkPttPointerRef.current = e.pointerId;
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {}
              } else {
                talkPttPointerRef.current = null;
              }
              handleOp({ op: 'set_talk', active: action.nextActive });
            }}
            onPointerUp={(e) => releaseTalkPtt(e.pointerId)}
            onPointerCancel={(e) => releaseTalkPtt(e.pointerId)}
            onLostPointerCapture={(e) => releaseTalkPtt(e.pointerId)}
            onClick={(e) => {
              // Keyboard activation (Space/Enter) toggles Talkback; pointer presses use PTT/Ctrl-latch above.
              if (e.detail === 0) {
                handleOp({ op: 'set_talk', active: !globalControls.talk });
              }
            }}
          >
            Talk
          </button>
          <button
            type="button"
            className={`lv1-topbar-gear-btn${activePage === 'channel' && selectedStrip?.id.track_type === 8 ? ' active' : ''}`}
            aria-label="Talkback Channel Settings"
            onClick={() => {
              const tb =
                stripsMap.get('8:0') ?? allStrips.find((s) => s.id.track_type === 8) ?? null;
              if (tb) setSelectedKey(trackKey(tb.id));
              selectConsolePage('channel');
            }}
          >
            <TopbarGearIcon />
          </button>
        </div>

        <TapTempoControl
          bpm={mixerSettings.tempo_bpm}
          onSetTempo={(bpm) => handleOp({ op: 'set_tempo', bpm })}
          syncTempo={mixerSettings.sync_tempo}
        />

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

        <TopbarStatusClock
          isSetupActive={activePage === 'setup'}
          onOpenSetup={() => selectConsolePage('setup')}
        />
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
        ) : activePage === 'show' ? (
          <ShowPage
            strips={allStrips}
            scenes={scenes}
            showFilters={showFilters}
            sessionInfo={sessionInfo}
            onOp={handleOp}
          />
        ) : activePage === 'setup' ? (
          <SetupPage
            strips={allStrips}
            health={systemHealth}
            mixerSettings={mixerSettings}
            patch={patchSnapshot}
            userKeys={userKeys}
            connectionStatus={status}
            transportMode={transportMode}
            rttMs={rttMs}
            onOp={handleOp}
          />
        ) : activePage === 'patch' ? (
          <PatchPage
            strips={allStrips}
            patch={patchSnapshot}
            selectedTrack={selectedStrip?.id ?? null}
            onSelectTrack={handleSelectTrackId}
            activeTab={activePatchTab}
            onSelectTab={setActivePatchTab}
            initialTopDevs={patchTopDevs}
            initialLeftDevs={patchLeftDevs}
            onDeviceSelectionChange={handlePatchDeviceSelectionChange}
            overwriteWarning={patchOverwriteWarning}
            onToggleOverwriteWarning={setPatchOverwriteWarning}
            onRequestPatchChange={handleRequestPatchChange}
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
            patch={patchSnapshot}
            onRequestPatchChange={handleRequestPatchChange}
            onOpenPatchTab={handleOpenPatchTab}
          />
        ) : (
          <>
            <div
              className={`lv1-mixer-viewport ${isVerticalScrollMode ? 'scroll-x' : ''}`}
              ref={mixerViewportRef}
            >
              {allStrips.length === 0 ? (
                <div className="lv1-empty-stage">
                  <div className="lv1-empty-title">Loading mixer session...</div>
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
                      <OverviewLeftSidebar
                        widthPx={LEFT_LABELS_W}
                        showTopBay={effectiveShowTopBay}
                        bayConfig={bayConfig}
                        effectiveTopBayMode={effectiveTopBayMode}
                        inputIoPct={inputIoPct}
                        inputPct={inputPct}
                        stripPanelPct={stripPanelPct}
                        compactFooterPct={compactFooterPct}
                        fxBuses={fxBuses}
                        monBuses={monBuses}
                        flippedAux={flippedAux}
                        userKeys={userKeys}
                        onTriggerUserKey={(index) => handleOp({ op: 'trigger_user_key', index })}
                        onSelectTopBayMode={selectTopBayMode}
                        onToggleFlipAux={toggleFlipAux}
                        onClearFlipAux={clearFlipAux}
                      />
                    )}

                    <section className="lv1-bank-viewport" style={{ width: `${bankW}px` }}>
                      <div className="lv1-strip-bank">
                        {visibleSlots.map((strip, slotIdx) => {
                          const customMatch =
                            currentView.bankMode === 'custom'
                              ? activeLayer?.id.match(/^custom-m[12]-(\d+)$/)
                              : null;
                          const customPageIdx = customMatch
                            ? Math.max(0, Math.min(7, Number.parseInt(customMatch[1], 10)))
                            : null;
                          const customPageSlots =
                            customPageIdx !== null
                              ? (activeMixer === 0
                                  ? customLayouts.mixer1[customPageIdx]?.slots
                                  : customLayouts.mixer2[customPageIdx]?.slots) ?? []
                              : [];
                          const customSlotCtx =
                            customPageIdx !== null
                              ? {
                                  view: activeMixer,
                                  page: customPageIdx,
                                  slot: slotIdx,
                                  currentSlots: customPageSlots,
                                  allStrips,
                                  factoryLayers,
                                  customLayouts,
                                  onOp: handleOp,
                                }
                              : null;

                          if (!strip) {
                            return (
                              <EmptyChannelSlot
                                key={`empty-${activeLayer?.id ?? 'bank'}-${slotIdx}`}
                                skin={skin}
                                showTopBay={effectiveShowTopBay}
                                bigFader={bayConfig.bigFader}
                                customSlot={customSlotCtx}
                              />
                            );
                          }
                          const k = trackKey(strip.id);
                          return (
                            <ChannelStrip
                              key={`${k}-${slotIdx}`}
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
                              patch={patchSnapshot}
                              onRequestPatchChange={handleRequestPatchChange}
                              onOpenPatchTab={handleOpenPatchTab}
                              customSlot={customSlotCtx}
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
                          patch={patchSnapshot}
                          onRequestPatchChange={handleRequestPatchChange}
                          onOpenPatchTab={handleOpenPatchTab}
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
                onRenameCustomLayer={(pageIdx, name) =>
                  handleOp({
                    op: 'rename_custom_layer',
                    view: activeMixer,
                    page: pageIdx,
                    name,
                  })
                }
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
                    onRenameCustomLayer={(pageIdx, name) =>
                      handleOp({
                        op: 'rename_custom_layer',
                        view: activeMixer,
                        page: pageIdx,
                        name,
                      })
                    }
                  />
                </div>
              </div>
            )}
          </>
        )}
      </main>

      {(status !== 'connected' || !lv1Ready || allStrips.length === 0) && (
        <Lv1SplashScreen
          statusText={
            status !== 'connected'
              ? 'Connecting to eMotion LV1...'
              : !lv1Ready
                ? 'Waiting for eMotion LV1 initialization...'
                : 'Loading mixer session...'
          }
        />
      )}

      <StripColorDialog
        open={colorDialogOpen}
        strip={selectedStrip}
        portalContainer={shellEl}
        onSelectColor={(colorIndex) => {
          if (selectedStrip) {
            handleOp({
              op: 'set_strip_color',
              track: selectedStrip.id,
              color_index: colorIndex,
            });
          }
        }}
        onStepStrip={stepSelectedStrip}
        onClose={() => setColorDialogOpen(false)}
      />
      <CommandErrorBanner />
      <NewSceneDialog
        open={newSceneDialogOpen}
        defaultName={`Scene ${scenes.list.length + 1}`}
        onCancel={() => setNewSceneDialogOpen(false)}
        onConfirm={(name) => {
          setNewSceneDialogOpen(false);
          handleOp({
            op: 'new_scene',
            after_index: scenes.current ?? null,
            name,
          });
        }}
      />
      <HostDialogModal store={wmsdStore} />
      <PatchOverwriteModal
        request={pendingPatchOverwrite}
        onCancel={() => setPendingPatchOverwrite(null)}
        onConfirm={handleConfirmPatchOverwrite}
      />
    </div>
  );
}
