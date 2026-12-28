import { create } from 'zustand';
import { dbToNorm } from '../faderCurve.ts';
import { defaultOverviewBayConfig, type OverviewBayConfig, type OverviewBayMode } from '../pages/overview/modes.ts';
import type { PatchOverwriteRequest, PatchTabId } from '../patch/contract.ts';
import { readRouteFromLocation, type ConsolePageId, type ConsoleRouteState } from '../router.ts';
import {
  trackKey,
  type BankMode,
  type MixerViewId,
  type SpillGroup,
  type StripState,
  type TrackId,
} from '../types.ts';

export interface ChannelPluginRequest {
  track: TrackId;
  slot: number;
  seq: number;
}

export interface MixerViewState {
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

type StateUpdate<T> = T | ((prev: T) => T);

export interface UiStoreState {
  activePage: ConsolePageId;
  activePatchTab: PatchTabId;
  patchTopDevs: number[];
  patchLeftDevs: number[];
  patchOverwriteWarning: boolean;
  pendingPatchOverwrite: PatchOverwriteRequest | null;
  lastMixerView: MixerViewId;
  /** Strictly web-local Mix Buss overrides per trackKey (never written to LV1). */
  mixBussFlips: Record<string, boolean>;
  defaultMixBussFlip: boolean;
  mixerViews: [MixerViewState, MixerViewState];
  channelPluginTarget: ChannelPluginRequest | null;
  activeChannelPluginSlot: number | null;
  pendingAutoPluginSlot: number | null;
  portraitMode: 'vertical' | 'horizontal';
  layerDrawerOpen: boolean;
  ctrlHeld: boolean;
  altHeld: boolean;
  latchModifiers: boolean;

  selectConsolePage: (page: ConsolePageId) => void;
  setActivePatchTab: (tab: PatchTabId) => void;
  setPatchDeviceSelection: (top: number[], left: number[]) => void;
  setPatchOverwriteWarning: (enabled: boolean) => void;
  setPendingPatchOverwrite: (req: PatchOverwriteRequest | null) => void;
  setActiveChannelPluginSlot: (slot: number | null) => void;
  setPortraitMode: (next: StateUpdate<'vertical' | 'horizontal'>) => void;
  setLayerDrawerOpen: (next: StateUpdate<boolean>) => void;
  setCtrlHeld: (held: boolean) => void;
  setAltHeld: (held: boolean) => void;
  setLatchModifiers: (latch: boolean) => void;
  updateCurrentView: (updater: (prev: MixerViewState) => MixerViewState) => void;
  setActiveLayerId: (id: string) => void;
  setSelectedKey: (key: string, stripsMap: ReadonlyMap<string, StripState>) => void;
  changeBankMode: (
    bankMode: BankMode,
    stripsMap: ReadonlyMap<string, StripState>,
    spillGroups: ReadonlyArray<SpillGroup>,
  ) => void;
  openChannel: (track: TrackId) => void;
  openPlugin: (track: TrackId, slot: number) => void;
  openPatchTab: (tab: PatchTabId) => void;
  consumePendingAutoPluginSlot: (track: TrackId) => void;
  toggleMixBussFlip: (stripKey: string, stripsMap: ReadonlyMap<string, StripState>) => void;
  resetWithRoute: (route?: ConsoleRouteState) => void;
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

function defaultRouteState(): ConsoleRouteState {
  return {
    page: 'mixer1',
    layer: 'ch1',
    mode: 'factory',
    sof: null,
    track: null,
    pluginSlot: null,
    mixBuss: false,
    patchTab: 'inputA',
    patchTopDevs: [],
    patchLeftDevs: [],
    bayConfig: null,
  };
}

function readStartupRoute(): ConsoleRouteState {
  if (typeof window === 'undefined') return defaultRouteState();
  return readRouteFromLocation();
}

function activeMixerOf(state: Pick<UiStoreState, 'activePage' | 'lastMixerView'>): MixerViewId {
  return state.activePage === 'mixer2'
    ? 1
    : state.activePage === 'mixer1'
      ? 0
      : state.lastMixerView;
}

function resolveSpillOwner(
  candidateKey: string,
  fallbackOwner: string,
  stripsMap: ReadonlyMap<string, StripState>,
  spillGroups: ReadonlyArray<SpillGroup>,
): string {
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
}

function buildInitialUiData(route: ConsoleRouteState) {
  const buildConfig = (idx: MixerViewId): OverviewBayConfig => {
    const isInitialTarget =
      (idx === 0 && route.page !== 'mixer2') || (idx === 1 && route.page === 'mixer2');
    if (isInitialTarget && route.bayConfig) {
      return route.bayConfig;
    }
    return defaultOverviewBayConfig();
  };
  const initialSelKey = route.track ? trackKey(route.track) : '';
  return {
    activePage: route.page,
    activePatchTab: route.patchTab,
    patchTopDevs: route.patchTopDevs,
    patchLeftDevs: route.patchLeftDevs,
    patchOverwriteWarning: true,
    pendingPatchOverwrite: null as PatchOverwriteRequest | null,
    lastMixerView: (route.page === 'mixer2' ? 1 : 0) as MixerViewId,
    mixBussFlips: {} as Record<string, boolean>,
    defaultMixBussFlip: route.mixBuss,
    mixerViews: [
      makeInitialView(
        route.layer,
        route.mode,
        buildConfig(0),
        route.page === 'mixer2' ? null : route.sof,
        initialSelKey,
        0,
      ),
      makeInitialView(
        route.layer,
        route.mode,
        buildConfig(1),
        route.page === 'mixer2' ? route.sof : null,
        initialSelKey,
        1,
      ),
    ] as [MixerViewState, MixerViewState],
    channelPluginTarget:
      route.pluginSlot !== null && route.track
        ? ({ track: route.track, slot: route.pluginSlot, seq: 1 } as ChannelPluginRequest)
        : null,
    activeChannelPluginSlot: route.page === 'channel' ? route.pluginSlot : null,
    pendingAutoPluginSlot: route.pluginSlot !== null && !route.track ? route.pluginSlot : null,
    portraitMode: 'vertical' as const,
    layerDrawerOpen: false,
    ctrlHeld: false,
    altHeld: false,
    latchModifiers: false,
  };
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export const useUiStore = create<UiStoreState>()((set) => ({
  ...buildInitialUiData(readStartupRoute()),

  selectConsolePage: (page) =>
    set((prev) => ({
      activePage: page,
      lastMixerView: page === 'mixer1' ? 0 : page === 'mixer2' ? 1 : prev.lastMixerView,
      layerDrawerOpen: false,
    })),

  setActivePatchTab: (activePatchTab) =>
    set((prev) => (prev.activePatchTab === activePatchTab ? prev : { activePatchTab })),

  setPatchDeviceSelection: (top, left) =>
    set((prev) => {
      const nextTop = sameNumbers(prev.patchTopDevs, top) ? prev.patchTopDevs : top;
      const nextLeft = sameNumbers(prev.patchLeftDevs, left) ? prev.patchLeftDevs : left;
      if (nextTop === prev.patchTopDevs && nextLeft === prev.patchLeftDevs) return prev;
      return { patchTopDevs: nextTop, patchLeftDevs: nextLeft };
    }),

  setPatchOverwriteWarning: (patchOverwriteWarning) =>
    set((prev) =>
      prev.patchOverwriteWarning === patchOverwriteWarning ? prev : { patchOverwriteWarning },
    ),

  setPendingPatchOverwrite: (pendingPatchOverwrite) => set({ pendingPatchOverwrite }),

  setActiveChannelPluginSlot: (activeChannelPluginSlot) =>
    set((prev) =>
      prev.activeChannelPluginSlot === activeChannelPluginSlot
        ? prev
        : { activeChannelPluginSlot },
    ),

  setPortraitMode: (next) =>
    set((prev) => {
      const val = typeof next === 'function' ? next(prev.portraitMode) : next;
      return prev.portraitMode === val ? prev : { portraitMode: val };
    }),

  setLayerDrawerOpen: (next) =>
    set((prev) => {
      const val = typeof next === 'function' ? next(prev.layerDrawerOpen) : next;
      return prev.layerDrawerOpen === val ? prev : { layerDrawerOpen: val };
    }),

  setCtrlHeld: (ctrlHeld) =>
    set((prev) => (prev.ctrlHeld === ctrlHeld ? prev : { ctrlHeld })),

  setAltHeld: (altHeld) =>
    set((prev) => (prev.altHeld === altHeld ? prev : { altHeld })),

  setLatchModifiers: (latchModifiers) =>
    set((prev) => (prev.latchModifiers === latchModifiers ? prev : { latchModifiers })),

  updateCurrentView: (updater) =>
    set((prev) => {
      const idx = activeMixerOf(prev);
      const nextView = updater(prev.mixerViews[idx]);
      if (nextView === prev.mixerViews[idx]) return prev;
      return {
        mixerViews: idx === 0 ? [nextView, prev.mixerViews[1]] : [prev.mixerViews[0], nextView],
      };
    }),

  setActiveLayerId: (id) =>
    set((prev) => {
      const idx = activeMixerOf(prev);
      const cur = prev.mixerViews[idx];
      let nextView = cur;
      if (cur.bankMode === 'factory') {
        if (cur.factoryLayerId !== id) nextView = { ...cur, factoryLayerId: id };
      } else if (cur.bankMode === 'custom') {
        if (cur.customLayerId !== id) nextView = { ...cur, customLayerId: id };
      } else if (cur.spillLayerId !== id) {
        nextView = { ...cur, spillLayerId: id };
      }
      if (nextView === cur) return prev;
      return {
        mixerViews: idx === 0 ? [nextView, prev.mixerViews[1]] : [prev.mixerViews[0], nextView],
      };
    }),

  setSelectedKey: (key, stripsMap) =>
    set((prev) => {
      const idx = activeMixerOf(prev);
      const cur = prev.mixerViews[idx];
      const st = key ? stripsMap.get(key) : undefined;
      const nextOwner =
        cur.bankMode === 'spill' && st && (st.id.track_type === 12 || st.id.track_type === 1)
          ? key
          : cur.spillOwnerKey;
      if (cur.selectedKey === key && cur.spillOwnerKey === nextOwner) return prev;
      const nextView: MixerViewState = {
        ...cur,
        selectedKey: key,
        spillOwnerKey: nextOwner,
        spillLayerId: nextOwner !== cur.spillOwnerKey ? 'spill-p0' : cur.spillLayerId,
      };
      return {
        mixerViews: idx === 0 ? [nextView, prev.mixerViews[1]] : [prev.mixerViews[0], nextView],
      };
    }),

  changeBankMode: (bankMode, stripsMap, spillGroups) =>
    set((prev) => {
      const idx = activeMixerOf(prev);
      const cur = prev.mixerViews[idx];
      let nextView: MixerViewState;
      if (bankMode === 'spill') {
        if (cur.bankMode === 'spill') {
          nextView = { ...cur, bankMode: cur.prevBankMode };
        } else {
          const ownerKey = resolveSpillOwner(
            cur.selectedKey,
            cur.spillOwnerKey,
            stripsMap,
            spillGroups,
          );
          nextView = {
            ...cur,
            prevBankMode: cur.bankMode === 'custom' ? 'custom' : 'factory',
            bankMode: 'spill',
            spillOwnerKey: ownerKey,
            spillLayerId: 'spill-p0',
          };
        }
      } else {
        nextView = { ...cur, bankMode, prevBankMode: bankMode };
      }
      return {
        mixerViews: idx === 0 ? [nextView, prev.mixerViews[1]] : [prev.mixerViews[0], nextView],
      };
    }),

  openChannel: (track) =>
    set((prev) => {
      const idx = activeMixerOf(prev);
      const cur = prev.mixerViews[idx];
      const key = trackKey(track);
      const nextView = cur.selectedKey === key ? cur : { ...cur, selectedKey: key };
      return {
        activePage: 'channel',
        channelPluginTarget: null,
        activeChannelPluginSlot: null,
        layerDrawerOpen: false,
        mixerViews:
          nextView === cur
            ? prev.mixerViews
            : idx === 0
              ? [nextView, prev.mixerViews[1]]
              : [prev.mixerViews[0], nextView],
      };
    }),

  openPlugin: (track, slot) =>
    set((prev) => {
      const idx = activeMixerOf(prev);
      const cur = prev.mixerViews[idx];
      const key = trackKey(track);
      const nextView = cur.selectedKey === key ? cur : { ...cur, selectedKey: key };
      return {
        activePage: 'channel',
        activeChannelPluginSlot: slot,
        layerDrawerOpen: false,
        channelPluginTarget: {
          track,
          slot,
          seq: (prev.channelPluginTarget?.seq ?? 0) + 1,
        },
        mixerViews:
          nextView === cur
            ? prev.mixerViews
            : idx === 0
              ? [nextView, prev.mixerViews[1]]
              : [prev.mixerViews[0], nextView],
      };
    }),

  openPatchTab: (tab) =>
    set({
      activePatchTab: tab,
      activePage: 'patch',
      layerDrawerOpen: false,
    }),

  consumePendingAutoPluginSlot: (track) =>
    set((prev) => {
      if (prev.pendingAutoPluginSlot === null) return prev;
      const slot = prev.pendingAutoPluginSlot;
      return {
        pendingAutoPluginSlot: null,
        activePage: 'channel',
        activeChannelPluginSlot: slot,
        channelPluginTarget: {
          track,
          slot,
          seq: (prev.channelPluginTarget?.seq ?? 0) + 1,
        },
      };
    }),

  toggleMixBussFlip: (stripKey, stripsMap) =>
    set((prev) => {
      const st = stripsMap.get(stripKey);
      const curEffective =
        prev.mixBussFlips[stripKey] !== undefined
          ? prev.mixBussFlips[stripKey]
          : prev.defaultMixBussFlip || st?.mix_buss_mode === true;
      return {
        mixBussFlips: {
          ...prev.mixBussFlips,
          [stripKey]: !curEffective,
        },
      };
    }),

  resetWithRoute: (route) => set(buildInitialUiData(route ?? defaultRouteState())),
}));

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Returns true when physical Alt key or touch Alt modifier is active. */
export function isAltResetActive(
  event?: { altKey?: boolean } | null,
  altHeldOverride?: boolean,
): boolean {
  const held = altHeldOverride !== undefined ? altHeldOverride : useUiStore.getState().altHeld;
  return Boolean(event?.altKey || held);
}

/** Resolves normalized [0..1] reset target for Alt+click and double-click resets. */
export function resolveAltResetValue(
  bindKey: string,
  bindingDefault: number | null | undefined,
  paramDefault?: number | null,
): number {
  if (typeof bindingDefault === 'number' && Number.isFinite(bindingDefault)) {
    return clamp01(bindingDefault);
  }
  if (typeof paramDefault === 'number' && Number.isFinite(paramDefault)) {
    return clamp01(paramDefault);
  }
  const lower = bindKey.toLowerCase();
  if (lower.includes('pan')) return 0.5;
  if (lower.includes('fader') || lower.includes('trim') || lower.includes('send')) {
    return dbToNorm(0);
  }
  if (lower.includes('preamp') || (lower.includes('input') && lower.includes('gain'))) {
    return 0;
  }
  if (lower.includes('gain')) return 0.5;
  return 0.5;
}
