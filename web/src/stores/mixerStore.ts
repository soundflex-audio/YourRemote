import { create } from 'zustand';
import type { Lv1SkinManifest } from '../lv1Skin';
import { EMPTY_PATCH_SNAPSHOT } from '../patch/contract.ts';
import type { ConnectionStatus, TransportMode } from '../transport';
import {
  routeKey,
  trackKey,
  type AuxBusInfo,
  type CustomLayoutsState,
  type GlobalControlsState,
  type InternalRoute,
  type MixerOp,
  type MixerSettingsState,
  type PatchEndpoint,
  type PatchSnapshot,
  type ScenesState,
  type ServerReliableMsg,
  type SessionInfoState,
  type SessionPluginInfo,
  type ShowFiltersState,
  type SpillGroup,
  type StatePatch,
  type StripState,
  type SystemHealthState,
  type TrackId,
  type UserKeysState,
} from '../types.ts';

type SnapshotMsg = Extract<ServerReliableMsg, { type: 'snapshot' }>;

export interface MixerStoreState {
  skin: Lv1SkinManifest | null;
  status: ConnectionStatus;
  mode: TransportMode;
  lv1Ready: boolean;
  rttMs: number | null;
  meterStale: boolean;
  commandError: string | null;
  pendingTracks: Set<string>;
  stripsMap: Map<string, StripState>;
  muteGroups: boolean[];
  globalControls: GlobalControlsState;
  scenes: ScenesState;
  customLayouts: CustomLayoutsState;
  spillGroups: SpillGroup[];
  auxBuses: AuxBusInfo[];
  routes: InternalRoute[];
  patchSnapshot: PatchSnapshot;
  sessionPlugins: SessionPluginInfo[];
  showFilters: ShowFiltersState;
  sessionInfo: SessionInfoState;
  systemHealth: SystemHealthState;
  mixerSettings: MixerSettingsState;
  userKeys: UserKeysState;

  setSkin: (skin: Lv1SkinManifest) => void;
  setConnectionStatus: (status: ConnectionStatus, mode: TransportMode) => void;
  setRttMs: (rttMs: number | null) => void;
  setMeterStale: (stale: boolean) => void;
  setCommandError: (error: string | null) => void;
  setPendingTracks: (tracks: Set<string>) => void;
  addPendingTrack: (trackKeyStr: string) => void;
  applySnapshot: (msg: SnapshotMsg, filterStrip?: (strip: StripState) => StripState) => void;
  applyDelta: (patch: StatePatch, filterStrip?: (strip: StripState) => StripState) => void;
  applyOptimisticOp: (op: MixerOp) => void;
  reset: () => void;
}

const ROUTE_SETTLE_MS = 300;

interface PendingRouteGuard {
  src: TrackId;
  dst: TrackId;
  assigned: boolean;
  expiresAt: number;
}

const pendingRouteGuards = new Map<string, PendingRouteGuard>();

function mergePendingRoutes(serverRoutes: InternalRoute[]): InternalRoute[] {
  if (pendingRouteGuards.size === 0) return serverRoutes;
  const now = Date.now();
  let merged: InternalRoute[] | null = null;
  for (const [rk, guard] of pendingRouteGuards) {
    if (now >= guard.expiresAt) {
      pendingRouteGuards.delete(rk);
      continue;
    }
    const list = merged ?? serverRoutes;
    const hasInServer = list.some((r) => routeKey(r.src, r.dst) === rk);
    if (hasInServer === guard.assigned) {
      // Keep guard alive through ROUTE_SETTLE_MS because LV1's same-tick refresh_spill_groups
      // can emit a stale pre-commit RoutesUpdated right after the optimistic store echo.
      continue;
    }
    if (!merged) merged = [...serverRoutes];
    if (guard.assigned) {
      merged.push({ src: guard.src, dst: guard.dst });
    } else {
      merged = merged.filter((r) => routeKey(r.src, r.dst) !== rk);
    }
  }
  return merged ?? serverRoutes;
}

function sameEndpoint(a: PatchEndpoint, b: PatchEndpoint): boolean {
  return (
    a.track_type === b.track_type &&
    a.track_idx === b.track_idx &&
    a.group === b.group &&
    a.sec_type === b.sec_type &&
    a.sec_idx === b.sec_idx &&
    a.cid === b.cid &&
    a.extra === b.extra
  );
}

function createInitialData() {
  return {
    skin: null as Lv1SkinManifest | null,
    status: 'connecting' as ConnectionStatus,
    mode: 'disconnected' as TransportMode,
    lv1Ready: false,
    rttMs: null as number | null,
    meterStale: false,
    commandError: null as string | null,
    pendingTracks: new Set<string>(),
    stripsMap: new Map<string, StripState>(),
    muteGroups: Array<boolean>(8).fill(false),
    globalControls: {
      talk: false,
      talk_preset: null,
      mute_all: false,
    } as GlobalControlsState,
    scenes: { list: [], current: null } as ScenesState,
    customLayouts: { mixer1: [], mixer2: [] } as CustomLayoutsState,
    spillGroups: [] as SpillGroup[],
    auxBuses: [] as AuxBusInfo[],
    routes: [] as InternalRoute[],
    patchSnapshot: EMPTY_PATCH_SNAPSHOT,
    sessionPlugins: [] as SessionPluginInfo[],
    showFilters: {
      recall_safe_global: [],
      recall_safe_tracks: [],
      scope_scene_index: null,
      scope_global: [],
      scope_tracks: [],
    } as ShowFiltersState,
    sessionInfo: { name: '', notes: '', dirty: false, history: [] } as SessionInfoState,
    systemHealth: {
      sample_rate_hz: 0,
      clock_master: '',
      soundgrid_status: 0,
      host_locked: false,
      servers: [],
      offline_devices: [],
    } as SystemHealthState,
    mixerSettings: {
      tempo_bpm: 120,
      sync_tempo: false,
      plugin_delay_comp: true,
      delay_group_scheme: 0,
      mute_mode: 0,
      mute_pos: 0,
      auto_save_on_snapshot_edit: false,
    } as MixerSettingsState,
    userKeys: { keys: [] } as UserKeysState,
  };
}

export const useMixerStore = create<MixerStoreState>()((set) => ({
  ...createInitialData(),

  setSkin: (skin) => set({ skin }),

  setConnectionStatus: (status, mode) =>
    set((prev) => (prev.status === status && prev.mode === mode ? prev : { status, mode })),

  setRttMs: (rttMs) => set((prev) => (prev.rttMs === rttMs ? prev : { rttMs })),

  setMeterStale: (meterStale) =>
    set((prev) => (prev.meterStale === meterStale ? prev : { meterStale })),

  setCommandError: (commandError) =>
    set((prev) => (prev.commandError === commandError ? prev : { commandError })),

  setPendingTracks: (pendingTracks) => set({ pendingTracks }),

  addPendingTrack: (tk) =>
    set((prev) => {
      if (prev.pendingTracks.has(tk)) return prev;
      const next = new Set(prev.pendingTracks);
      next.add(tk);
      return { pendingTracks: next };
    }),

  applySnapshot: (msg, filterStrip) =>
    set((prev) => {
      const stripsMap = new Map<string, StripState>();
      for (const s of msg.strips) {
        const nextStrip = filterStrip ? filterStrip(s) : s;
        stripsMap.set(trackKey(nextStrip.id), nextStrip);
      }
      return {
        lv1Ready: msg.lv1_ready ?? true,
        stripsMap,
        muteGroups:
          msg.mute_groups && msg.mute_groups.length === 8
            ? [...msg.mute_groups]
            : prev.muteGroups,
        globalControls: msg.global ?? prev.globalControls,
        scenes: msg.scenes ?? prev.scenes,
        customLayouts: msg.custom_layouts ?? prev.customLayouts,
        spillGroups: msg.spill_groups ?? prev.spillGroups,
        auxBuses: msg.aux_buses ?? prev.auxBuses,
        routes: (() => {
          pendingRouteGuards.clear();
          return msg.routes ?? prev.routes;
        })(),
        patchSnapshot: msg.patch ?? prev.patchSnapshot,
        sessionPlugins: msg.session_plugins ?? prev.sessionPlugins,
        showFilters: msg.show_filters ?? prev.showFilters,
        sessionInfo: msg.session_info ?? prev.sessionInfo,
        systemHealth: msg.system_health ?? prev.systemHealth,
        mixerSettings: msg.mixer_settings ?? prev.mixerSettings,
        userKeys: msg.user_keys ?? prev.userKeys,
      };
    }),

  applyDelta: (patch, filterStrip) =>
    set((prev) => {
      switch (patch.kind) {
        case 'strip_updated': {
          const nextStrip = filterStrip ? filterStrip(patch.strip) : patch.strip;
          const next = new Map(prev.stripsMap);
          next.set(trackKey(nextStrip.id), nextStrip);
          return { stripsMap: next };
        }
        case 'mute_group_updated': {
          const { group, muted } = patch;
          if (group < 0 || group >= 8 || prev.muteGroups[group] === muted) return prev;
          const next = [...prev.muteGroups];
          next[group] = muted;
          return { muteGroups: next };
        }
        case 'global_updated':
          return { globalControls: patch.global };
        case 'scenes_updated':
          return { scenes: patch.scenes };
        case 'custom_layouts_updated':
          return { customLayouts: patch.custom_layouts };
        case 'spill_groups_updated':
          return { spillGroups: patch.spill_groups };
        case 'aux_buses_updated':
          return { auxBuses: patch.aux_buses };
        case 'routes_updated':
          return { routes: mergePendingRoutes(patch.routes) };
        case 'patch_updated':
          return { patchSnapshot: patch.patch };
        case 'lv1_ready_updated':
          return { lv1Ready: patch.ready };
        case 'session_plugins_updated':
          return { sessionPlugins: patch.session_plugins };
        case 'show_filters_updated':
          return { showFilters: patch.show_filters };
        case 'session_info_updated':
          return { sessionInfo: patch.session_info };
        case 'system_health_updated':
          return { systemHealth: patch.system_health };
        case 'mixer_settings_updated':
          return { mixerSettings: patch.mixer_settings };
        case 'user_keys_updated':
          return { userKeys: patch.user_keys };
        default:
          return prev;
      }
    }),

  applyOptimisticOp: (op) =>
    set((prev) => {
      if (op.op === 'set_mute_group') {
        if (op.group < 0 || op.group >= 8 || prev.muteGroups[op.group] === op.muted) return prev;
        const next = [...prev.muteGroups];
        next[op.group] = op.muted;
        return { muteGroups: next };
      }
      if (op.op === 'clear_all_solos') {
        let changed = false;
        const next = new Map(prev.stripsMap);
        for (const [k, cur] of next.entries()) {
          if (cur.solo) {
            next.set(k, { ...cur, solo: false });
            changed = true;
          }
        }
        return changed ? { stripsMap: next } : prev;
      }
      if (op.op === 'set_talk') {
        return { globalControls: { ...prev.globalControls, talk: op.active } };
      }
      if (op.op === 'set_talk_preset') {
        return { globalControls: { ...prev.globalControls, talk_preset: op.preset } };
      }
      if (op.op === 'set_mute_all') {
        return { globalControls: { ...prev.globalControls, mute_all: op.muted } };
      }
      if (
        op.op === 'set_cue_operation_mode' ||
        op.op === 'set_cue_source_by_category' ||
        op.op === 'set_cue_alternate_source' ||
        op.op === 'set_cue_alternate_track'
      ) {
        const curCue = prev.globalControls.cue ?? {
          operation_mode: 0,
          solo_behavior: 0,
          source_inputs: 0,
          source_groups: 0,
          source_fx: 0,
          source_mon: 0,
          source_mains: 0,
          source_matrix: 0,
          source_alternate: 0,
          alternate_track: null,
        };
        const nextCue = { ...curCue };
        if (op.op === 'set_cue_operation_mode') {
          nextCue.operation_mode = op.mode ? 1 : 0;
        } else if (op.op === 'set_cue_alternate_source') {
          nextCue.source_alternate = Math.max(0, Math.min(3, Math.round(op.tap)));
        } else if (op.op === 'set_cue_alternate_track') {
          nextCue.alternate_track = op.track;
        } else {
          const t = Math.max(0, Math.min(3, Math.round(op.tap)));
          switch (op.category) {
            case 'inputs':
              nextCue.source_inputs = t;
              break;
            case 'groups':
              nextCue.source_groups = t;
              break;
            case 'fx':
              nextCue.source_fx = t;
              break;
            case 'mon':
              nextCue.source_mon = t;
              break;
            case 'mains':
              nextCue.source_mains = t;
              break;
            case 'matrix':
              nextCue.source_matrix = t;
              break;
          }
        }
        return { globalControls: { ...prev.globalControls, cue: nextCue } };
      }
      if (op.op === 'recall_scene') {
        return { scenes: { ...prev.scenes, current: op.index } };
      }
      if (op.op === 'store_scene') {
        return { scenes: { ...prev.scenes, dirty: false } };
      }
      if (op.op === 'set_tempo') {
        const bpm = Math.round(Math.max(20, Math.min(300, op.bpm)) * 10) / 10;
        return { mixerSettings: { ...prev.mixerSettings, tempo_bpm: bpm } };
      }
      if (op.op === 'set_sync_tempo') {
        return { mixerSettings: { ...prev.mixerSettings, sync_tempo: op.enabled } };
      }
      if (op.op === 'set_mixer_setting') {
        const next = { ...prev.mixerSettings };
        if (op.key === 'plugin_delay_comp') next.plugin_delay_comp = op.value !== 0;
        else if (op.key === 'delay_group_scheme') next.delay_group_scheme = op.value;
        else if (op.key === 'mute_mode') next.mute_mode = op.value;
        else if (op.key === 'mute_pos') next.mute_pos = op.value;
        else if (op.key === 'auto_save_on_snapshot_edit') next.auto_save_on_snapshot_edit = op.value !== 0;
        return { mixerSettings: next };
      }
      if (op.op === 'set_scene_lock') {
        return {
          scenes: {
            ...prev.scenes,
            list: prev.scenes.list.map((s) =>
              s.index === op.index ? { ...s, locked: op.locked } : s,
            ),
          },
        };
      }
      if (op.op === 'rename_scene') {
        return {
          scenes: {
            ...prev.scenes,
            list: prev.scenes.list.map((s) =>
              s.index === op.index ? { ...s, name: op.name } : s,
            ),
          },
        };
      }
      if (op.op === 'set_scene_notes') {
        return {
          scenes: {
            ...prev.scenes,
            list: prev.scenes.list.map((s) =>
              s.index === op.index ? { ...s, notes: op.notes } : s,
            ),
          },
        };
      }
      if (op.op === 'set_session_notes') {
        return { sessionInfo: { ...prev.sessionInfo, notes: op.notes, dirty: true } };
      }
      if (op.op === 'save_session') {
        return { sessionInfo: { ...prev.sessionInfo, dirty: false } };
      }
      if (
        op.op === 'identify_device' ||
        op.op === 'new_scene' ||
        op.op === 'duplicate_scene' ||
        op.op === 'delete_scene' ||
        op.op === 'undo_scene' ||
        op.op === 'set_recall_safe_filter' ||
        op.op === 'set_recall_safe_track' ||
        op.op === 'set_scene_scope_filter' ||
        op.op === 'set_scene_scope_track' ||
        op.op === 'load_scene_scope' ||
        op.op === 'trigger_user_key'
      ) {
        return prev;
      }
      if (
        op.op === 'set_custom_layer_slot' ||
        op.op === 'swap_custom_layer_slots' ||
        op.op === 'rename_custom_layer' ||
        op.op === 'clear_custom_layer'
      ) {
        const key = op.view === 1 ? 'mixer2' : 'mixer1';
        const layers = prev.customLayouts[key].map((l) => ({
          name: l.name,
          slots: [...l.slots],
        }));
        while (layers.length <= op.page) {
          layers.push({ name: `Page-${layers.length + 1}`, slots: Array(16).fill(null) });
        }
        const target = layers[op.page];
        while (target.slots.length < 16) target.slots.push(null);
        if (op.op === 'set_custom_layer_slot' && op.slot >= 0 && op.slot < 16) {
          target.slots[op.slot] = op.track;
        } else if (
          op.op === 'swap_custom_layer_slots' &&
          op.slot_a >= 0 &&
          op.slot_a < 16 &&
          op.slot_b >= 0 &&
          op.slot_b < 16
        ) {
          const tmp = target.slots[op.slot_a];
          target.slots[op.slot_a] = target.slots[op.slot_b];
          target.slots[op.slot_b] = tmp;
        } else if (op.op === 'rename_custom_layer') {
          const trimmed = op.name.trim();
          target.name = trimmed ? trimmed.slice(0, 63) : `Page-${op.page + 1}`;
        } else if (op.op === 'clear_custom_layer') {
          target.slots = Array(16).fill(null);
        }
        return {
          customLayouts: {
            ...prev.customLayouts,
            [key]: layers,
          },
        };
      }
      if (op.op === 'set_internal_route') {
        const rk = routeKey(op.src, op.dst);
        pendingRouteGuards.set(rk, {
          src: op.src,
          dst: op.dst,
          assigned: op.assigned,
          expiresAt: Date.now() + ROUTE_SETTLE_MS,
        });
        const filtered = prev.routes.filter((r) => routeKey(r.src, r.dst) !== rk);
        return {
          routes: op.assigned ? [...filtered, { src: op.src, dst: op.dst }] : filtered,
        };
      }
      if (op.op === 'apply_patch_changes') {
        const nextAssignments = prev.patchSnapshot.assignments.filter(
          (a) => !op.unassign.some((rm) => sameEndpoint(a.src, rm.src) && sameEndpoint(a.dst, rm.dst)),
        );
        for (const add of op.assign) {
          const idx = nextAssignments.findIndex(
            (a) => sameEndpoint(a.src, add.src) && sameEndpoint(a.dst, add.dst),
          );
          if (idx >= 0) {
            nextAssignments[idx] = add;
          } else {
            nextAssignments.push(add);
          }
        }
        return { patchSnapshot: { ...prev.patchSnapshot, assignments: nextAssignments } };
      }

      const tk = trackKey(op.track);
      const cur = prev.stripsMap.get(tk);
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
        case 'set_strip_color':
          updated.color_index = Math.max(0, Math.min(31, Math.round(op.color_index)));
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
      const next = new Map(prev.stripsMap);
      next.set(tk, updated);
      return { stripsMap: next };
    }),

  reset: () => set(createInitialData()),
}));
