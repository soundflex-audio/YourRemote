import { updateSlotFlags, type CachedPluginParams, type PluginSlotState } from './pluginSlot.ts';
export type { CachedPluginParams } from './pluginSlot.ts';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { GuiDisplayFormat, GuiTreeBinding } from './guitree/widgets';
import {
  isWmsdWriteAllowed,
  type ConnectionStatus,
  type YourRemoteTransport,
} from './transport.ts';
import {
  trackKey,
  type AvailablePluginItem,
  type HostDialogPrompt,
  type MeterExtReading,
  type PluginGraphFrame,
  type PluginParamEntry,
  type PluginPresetAction,
  type PluginPresetState,
  type ServerReliableMsg,
  type TrackId,
  type WmsdAddr,
  type WmsdPropsEntry,
  type WmsdQueryItem,
  type WmsdSubscription,
  type WmsdValueEntry,
} from './types.ts';

export const MAX_WMSD_BATCH = 256;
const DEFAULT_RPC_TIMEOUT_MS = 4000;

export interface WmsdNormalizedAddr {
  tt: number;
  track: number;
  group: number;
  sec_type: number;
  sec_idx: number;
  cid: number;
}

export interface WmsdCachedValue {
  addr: WmsdNormalizedAddr;
  mode: number;
  ok: boolean;
  value: number;
  text: string;
  updatedAt: number;
}

export function normalizeWmsdAddr(addr: WmsdAddr): WmsdNormalizedAddr {
  return {
    tt: addr.tt,
    track: addr.track,
    group: addr.group,
    sec_type: addr.sec_type ?? -1,
    sec_idx: addr.sec_idx ?? -1,
    cid: addr.cid ?? -1,
  };
}

export function wmsdKey(addr: WmsdAddr): string {
  const n = normalizeWmsdAddr(addr);
  return `${n.tt}:${n.track}:${n.group}:${n.sec_type}:${n.sec_idx}:${n.cid}`;
}

export function pluginSlotKey(track: TrackId, slot: number): string {
  return `${track.track_type}:${track.index}:${slot}`;
}

function slotOf(addr: WmsdAddr): string {
  return pluginSlotKey({ track_type: addr.tt, index: addr.track }, addr.sec_type ?? -1);
}

interface PendingRpc<T> {
  slotKey?: string;
  revision: number;
  resolve: (val: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SetWaiter {
  resolve: (val: WmsdValueEntry) => void;
  reject: (err: Error) => void;
}

interface InFlightSetState {
  reqId: number;
  key: string;
  norm: WmsdNormalizedAddr;
  sentValue: number | null;
  basePrev: WmsdCachedValue | undefined;
  waiters: SetWaiter[];
  timer: ReturnType<typeof setTimeout>;
}

interface QueuedSetState {
  norm: WmsdNormalizedAddr;
  mode: number;
  value: number | null;
  text: string | null;
  waiters: SetWaiter[];
}

// LV1 applies plugin param writes (group=4 cid=11 and built-in channel DSP plugins group=1/2/3:
// eMo F2, eMo D5, eMo Q4) asynchronously on ~42ms ticks; wait one settle window after the final
// write before reading back authoritative values.
const PLUGIN_RECONCILE_DELAY_MS = 120;

function isAsyncPluginParamAddr(addr: WmsdNormalizedAddr): boolean {
  return (
    (addr.group === 4 && addr.cid === 11) ||
    addr.group === 1 ||
    addr.group === 2 ||
    addr.group === 3
  );
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// Rack metadata belongs to the strip. Parameter values belong to an individual plugin.
function valueScope(addr: WmsdAddr): string {
  return addr.group === 4 && addr.cid === 11
    ? slotOf(addr)
    : trackKey({ track_type: addr.tt, index: addr.track });
}

function mergeSubscriptions(bySubId: Map<string, WmsdSubscription[]>): WmsdSubscription[] {
  // Union each group independently. An empty track list covers every track.
  const byGroup = new Map<number, Map<string, TrackId> | null>();
  for (const subs of bySubId.values()) {
    for (const { groups, tracks } of subs) {
      for (const group of groups) {
        if (!Number.isInteger(group) || byGroup.get(group) === null) continue;
        if (!tracks.length) {
          byGroup.set(group, null);
          continue;
        }
        const union = byGroup.get(group) ?? new Map<string, TrackId>();
        for (const track of tracks) union.set(trackKey(track), track);
        byGroup.set(group, union);
      }
    }
  }

  const merged = new Map<string, WmsdSubscription>();
  for (const group of [...byGroup.keys()].sort((a, b) => a - b)) {
    const tracks = [...(byGroup.get(group)?.values() ?? [])].sort(
      (a, b) => a.track_type - b.track_type || a.index - b.index,
    );
    const key = tracks.map(trackKey).join(',');
    const bucket = merged.get(key);
    if (bucket) bucket.groups.push(group);
    else merged.set(key, { tracks, groups: [group] });
  }
  return [...merged.values()].slice(0, 64);
}

function subscriptionSignature(subs: WmsdSubscription[]): string {
  return subs
    .map(
      (s) =>
        `${s.groups.join(',')}@${s.tracks.map((t) => `${t.track_type}:${t.index}`).join(',')}`,
    )
    .sort()
    .join('|');
}

/**
 * Stateful Partial WMSD v6 client store over `YourRemoteTransport`.
 * Handles req_id RPC correlation with timeout/disconnect cleanup, optimistic writes,
 * live `wmsd_changed` cache updates, reference-counted subscriptions, and v2 extended meters.
 */
export class WmsdClientStore {
  private nextReqId = 1;
  private readonly versions = new Map<string, number>();
  private destroyed = false;

  private readonly values = new Map<string, WmsdCachedValue>();
  private readonly props = new Map<string, WmsdPropsEntry>();
  private readonly slots = new Map<string, PluginSlotState>();
  private slotRevision = 0;
  private readonly changingSlots = new Set<string>();
  /** Learned numeric format (suffix + decimals) per continuous WMSD key */
  private readonly displayFormats = new Map<string, GuiDisplayFormat>();
  private readonly extMeters = new Map<string, MeterExtReading>();

  private readonly pendingBatch = new Map<number, PendingRpc<WmsdValueEntry[]>>();
  private readonly pendingProps = new Map<number, PendingRpc<WmsdPropsEntry[]>>();
  private readonly pendingPluginParams = new Map<number, PendingRpc<CachedPluginParams>>();
  private readonly pendingPluginPresets = new Map<number, PendingRpc<PluginPresetState>>();
  private readonly pendingPresetAction = new Map<number, PendingRpc<PluginPresetState>>();
  private readonly pendingDisabledParams = new Map<number, PendingRpc<string[]>>();
  private readonly pendingAvailablePlugins = new Map<number, PendingRpc<AvailablePluginItem[]>>();
  private readonly pendingRackOp = new Map<number, PendingRpc<void>>();
  private readonly inFlightSetByKey = new Map<string, InFlightSetState>();
  private readonly inFlightKeyByReqId = new Map<number, string>();
  private readonly queuedSetByKey = new Map<string, QueuedSetState>();
  private readonly activeGestureKeys = new Set<string>();
  private readonly pendingReconcileAddrs = new Map<string, WmsdNormalizedAddr>();
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private activeDialog: HostDialogPrompt | null = null;

  private readonly subsByOwner = new Map<string, WmsdSubscription[]>();
  private lastMergedSubSig = '';

  private readonly versionListeners = new Map<string, Set<() => void>>();
  private readonly reconnectListeners = new Set<() => void>();

  private readonly unsubReliable: () => void;
  private readonly unsubStatus: () => void;
  private readonly unsubExtMeters: () => void;

  private readonly transport: YourRemoteTransport;
  private readonly rpcTimeoutMs: number;

  constructor(transport: YourRemoteTransport, rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    this.transport = transport;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.unsubReliable = transport.addReliableListener((msg) => this.handleServerMsg(msg));
    this.unsubStatus = transport.addStatusListener((status) => this.handleStatus(status));
    this.unsubExtMeters = transport.addExtMeterListener((samples) => {
      for (const s of samples) {
        this.extMeters.set(trackKey(s.track), {
          dbL: s.dbL,
          dbR: s.dbR,
          clipL: s.clipL,
          clipR: s.clipR,
          inL: s.inL,
          inR: s.inR,
          inClipL: s.inClipL,
          inClipR: s.inClipR,
          gateGr: s.gateGr,
          compGr: s.compGr,
          limGr: s.limGr,
          combGr: s.combGr,
          automixGr: s.automixGr,
        });
      }
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubReliable();
    this.unsubStatus();
    this.unsubExtMeters();
    this.rejectAllPending('WmsdClientStore destroyed');
    this.subsByOwner.clear();
    this.versionListeners.clear();
    this.reconnectListeners.clear();
  }

  getVersion(scope: string): number {
    return this.versions.get(scope) ?? 0;
  }

  subscribeVersion(scope: string, listener: () => void): () => void {
    const listeners = this.versionListeners.get(scope) ?? new Set<() => void>();
    this.versionListeners.set(scope, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.versionListeners.delete(scope);
    };
  }

  onReconnect(listener: () => void): () => void {
    this.reconnectListeners.add(listener);
    return () => {
      this.reconnectListeners.delete(listener);
    };
  }

  getCachedValue(addr: WmsdAddr): WmsdCachedValue | undefined {
    return this.values.get(wmsdKey(addr));
  }

  getCachedProps(addr: WmsdAddr): WmsdPropsEntry | undefined {
    return this.props.get(wmsdKey(addr));
  }

  private slotState(key: string): PluginSlotState {
    let state = this.slots.get(key);
    if (!state) {
      state = { revision: 0 };
      this.slots.set(key, state);
    }
    return state;
  }

  /** Null while replacing the slot. Mounted views reload once the operation settles. */
  getSlotRevision(track: TrackId, slot: number): number | null {
    const key = pluginSlotKey(track, slot);
    return this.changingSlots.has(key) ? null : this.slots.get(key)?.revision ?? 0;
  }

  getCachedPluginParams(track: TrackId, slot: number): CachedPluginParams | undefined {
    return this.slots.get(pluginSlotKey(track, slot))?.snapshot;
  }

  getActiveDialog(): HostDialogPrompt | null {
    return this.activeDialog;
  }

  replyDialog(dialogId: number, result: number): void {
    this.transport.sendDialogReply(dialogId, result);
    if (this.activeDialog?.dialog_id === dialogId) {
      this.activeDialog = null;
      this.notify('dialog');
    }
    for (const flight of this.inFlightSetByKey.values()) {
      if (flight.norm.group === 4 && flight.norm.cid === 11 && flight.norm.sec_type >= 0) {
        this.scheduleDisabledParamsRefresh(
          { track_type: flight.norm.tt, index: flight.norm.track },
          flight.norm.sec_type,
          120,
        );
      }
    }
  }

  getCachedDisabledParams(track: TrackId, slot: number): ReadonlySet<string> | undefined {
    return this.slots.get(pluginSlotKey(track, slot))?.disabled;
  }

  getCachedParamSubSeq(track: TrackId, slot: number): ReadonlyMap<string, number> | undefined {
    return this.slots.get(pluginSlotKey(track, slot))?.subSeq;
  }

  getCachedParamAlgStates(track: TrackId, slot: number): ReadonlyMap<string, number> | undefined {
    return this.slots.get(pluginSlotKey(track, slot))?.algStates;
  }

  getCachedParamImageIdx(track: TrackId, slot: number): ReadonlyMap<string, number> | undefined {
    return this.slots.get(pluginSlotKey(track, slot))?.imageIdx;
  }

  setPluginAlgParam(
    track: TrackId,
    slot: number,
    paramName: string,
    realWorld: number,
    optimisticNorm?: number,
  ): Promise<string[]> {
    if (slot < 0 || slot >= 8) {
      return Promise.reject(new Error(`Invalid plugin rack slot: ${slot}`));
    }
    if (this.changingSlots.has(pluginSlotKey(track, slot))) {
      return Promise.reject(new Error('Rack slot is changing'));
    }
    if (optimisticNorm !== undefined && Number.isFinite(optimisticNorm)) {
      const slotKey = pluginSlotKey(track, slot);
      const state = this.slotState(slotKey);
      state.algStates ??= new Map();
      state.algStates.set(paramName, clamp01(optimisticNorm));
      this.notify(slotKey);
    }
    return this.request(this.pendingDisabledParams, 'wmsd_set_plugin_alg_param',
      reqId => this.transport.sendWmsdSetPluginAlgParam(reqId, track, slot, paramName, realWorld),
      this.rpcTimeoutMs, pluginSlotKey(track, slot));
  }

  getPluginDisabledParams(track: TrackId, slot: number): Promise<string[]> {
    if (slot < 0 || slot >= 8) {
      return Promise.reject(new Error(`Invalid plugin rack slot: ${slot}`));
    }
    return this.request(this.pendingDisabledParams, 'wmsd_get_plugin_disabled_params',
      reqId => this.transport.sendWmsdGetPluginDisabledParams(reqId, track, slot),
      this.rpcTimeoutMs, pluginSlotKey(track, slot));
  }

  scheduleDisabledParamsRefresh(track: TrackId, slot: number, delayMs = 65): void {
    if (slot < 0 || slot >= 8) return;
    const key = pluginSlotKey(track, slot);
    const state = this.slots.get(key);
    if (!state?.snapshot) return;
    clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = undefined;
      void this.getPluginDisabledParams(track, slot).catch(() => {});
    }, delayMs);
  }

  getDisplayFormat(addr: WmsdAddr): GuiDisplayFormat | undefined {
    return this.displayFormats.get(wmsdKey(addr));
  }

  private lookupOptionLabel(addr: WmsdNormalizedAddr, value: number): string {
    if (addr.group !== 4 || addr.cid !== 11 || addr.sec_type < 0 || addr.sec_idx < 0) return '';
    const slotKey = pluginSlotKey({ track_type: addr.tt, index: addr.track }, addr.sec_type);
    const entry = this.slots.get(slotKey)?.snapshot?.params.find((p) => p.param_idx === addr.sec_idx);
    if (!entry?.options || entry.options.length === 0) return '';
    const found = entry.options.find((o) => Math.abs(o.value - value) < 0.5);
    return found ? found.label : '';
  }

  private recordDisplayFormat(addr: WmsdNormalizedAddr, text: string): void {
    const clean = text.trim();
    if (!clean) return;
    const m = clean.match(/^([+-]?)(\d+)(?:\.(\d+))?(.*)$/);
    if (!m) return;
    const decimals = m[3] ? m[3].length : 0;
    const suffix = m[4] ?? '';
    const plusSign = m[1] === '+';
    const k = wmsdKey(addr);
    const prev = this.displayFormats.get(k);
    this.displayFormats.set(k, {
      suffix: suffix || prev?.suffix || '',
      decimals: prev ? Math.max(prev.decimals, decimals) : decimals,
      plusSign: plusSign || Boolean(prev?.plusSign),
    });
  }

  getExtMeter(track: TrackId): MeterExtReading | undefined {
    return this.extMeters.get(trackKey(track));
  }

  isConnected(): boolean {
    return this.transport.isConnected();
  }

  /**
   * Reference-counted live WMSD subscription. Merges all active callers' subscriptions
   * and emits deduplicated `wmsd_subscribe` updates (auto-replayed on reconnect).
   */
  subscribe(subId: string, subs: WmsdSubscription[]): () => void {
    if (subs.length === 0) {
      this.subsByOwner.delete(subId);
    } else {
      this.subsByOwner.set(subId, subs);
    }
    this.syncSubscriptions(false);
    return () => {
      if (this.subsByOwner.get(subId) === subs && this.subsByOwner.delete(subId)) {
        // React cleans up the old effect immediately before installing its
        // replacement. Avoid a transient unsubscribe/resubscribe on the wire.
        queueMicrotask(() => this.syncSubscriptions(false));
      }
    };
  }

  async batchGet(items: WmsdQueryItem[]): Promise<WmsdValueEntry[]> {
    if (items.length === 0) return [];
    const results: WmsdValueEntry[] = [];
    for (let i = 0; i < items.length; i += MAX_WMSD_BATCH) {
      const chunk = items.slice(i, i + MAX_WMSD_BATCH).map((it) => ({
        ...normalizeWmsdAddr(it),
        mode: it.mode ?? 0,
      }));
      const entries = await this.sendBatchGetChunk(chunk);
      results.push(...entries);
    }
    return results;
  }

  async batchGetProps(addrs: WmsdAddr[]): Promise<WmsdPropsEntry[]> {
    if (addrs.length === 0) return [];
    const results: WmsdPropsEntry[] = [];
    for (let i = 0; i < addrs.length; i += MAX_WMSD_BATCH) {
      const chunk = addrs.slice(i, i + MAX_WMSD_BATCH).map(normalizeWmsdAddr);
      const entries = await this.sendBatchPropsChunk(chunk);
      results.push(...entries);
    }
    return results;
  }

  enumPluginParams(track: TrackId, slot: number): Promise<CachedPluginParams> {
    if (slot < 0 || slot >= 8) {
      return Promise.reject(new Error(`Invalid plugin rack slot: ${slot}`));
    }
    return this.request(this.pendingPluginParams, 'wmsd_enum_plugin_params',
      reqId => this.transport.sendWmsdEnumPluginParams(reqId, track, slot),
      this.rpcTimeoutMs, pluginSlotKey(track, slot));
  }

  getPluginPresets(track: TrackId, slot: number): Promise<PluginPresetState> {
    if (slot < 0 || slot >= 8) {
      return Promise.reject(new Error(`Invalid plugin rack slot: ${slot}`));
    }
    return this.request(this.pendingPluginPresets, 'wmsd_get_plugin_presets',
      reqId => this.transport.sendWmsdGetPluginPresets(reqId, track, slot),
      this.rpcTimeoutMs, pluginSlotKey(track, slot));
  }

  runPluginPresetAction(
    track: TrackId,
    slot: number,
    action: PluginPresetAction,
  ): Promise<PluginPresetState> {
    if (slot < 0 || slot >= 8) {
      return Promise.reject(new Error(`Invalid plugin rack slot: ${slot}`));
    }
    return this.request(this.pendingPresetAction, 'wmsd_plugin_preset_action',
      reqId => this.transport.sendWmsdPluginPresetAction(reqId, track, slot, action),
      this.rpcTimeoutMs, pluginSlotKey(track, slot));
  }

  listAvailablePlugins(track: TrackId, slot: number): Promise<AvailablePluginItem[]> {
    return this.request(this.pendingAvailablePlugins, 'wmsd_list_available_plugins',
      reqId => this.transport.sendWmsdListAvailablePlugins(reqId, track, slot));
  }

  loadPlugin(
    track: TrackId,
    slot: number,
    pluginIndex: number,
    pluginName: string,
  ): Promise<void> {
    return this.changeSlot(track, slot, 'wmsd_load_plugin', 6500,
      id => this.transport.sendWmsdLoadPlugin(id, track, slot, pluginIndex, pluginName));
  }

  removePlugin(track: TrackId, slot: number): Promise<void> {
    return this.changeSlot(track, slot, 'wmsd_remove_plugin', 4500,
      id => this.transport.sendWmsdRemovePlugin(id, track, slot));
  }

  private async changeSlot(
    track: TrackId, slot: number, name: string, timeout: number, send: (id: number) => boolean,
  ): Promise<void> {
    const key = pluginSlotKey(track, slot);
    if (this.changingSlots.has(key)) throw new Error('Rack slot is already changing');
    this.changingSlots.add(key);
    this.invalidateSlotCache(track, slot);
    this.notify(trackKey(track), key);
    try {
      await this.request(this.pendingRackOp, name, send, Math.max(this.rpcTimeoutMs, timeout));
    } finally {
      // Even a failed replacement may have removed the old plugin.
      this.changingSlots.delete(key);
      this.invalidateSlotCache(track, slot);
      if (!this.destroyed && this.transport.isConnected()) this.refreshRackMetadata(track, slot);
      this.notify(trackKey(track), key);
    }
  }

  private invalidateSlotCache(track: TrackId, slot: number): void {
    const key = pluginSlotKey(track, slot);
    clearTimeout(this.slots.get(key)?.refreshTimer);
    this.slots.set(key, { revision: ++this.slotRevision });

    const error = new Error('Rack slot changed');
    for (const pending of [this.pendingPluginParams, this.pendingDisabledParams,
      this.pendingPluginPresets, this.pendingPresetAction]) {
      for (const [id, rpc] of pending) {
        if (rpc.slotKey !== key) continue;
        clearTimeout(rpc.timer);
        pending.delete(id);
        rpc.reject(error);
      }
    }

    // Group 4 addresses are reused by every plugin loaded into the same slot.
    const prefix = [track.track_type, track.index, 4, slot, ''].join(':');
    for (const cache of [this.values, this.props, this.displayFormats,
      this.pendingReconcileAddrs, this.activeGestureKeys]) {
      for (const k of cache.keys()) if (k.startsWith(prefix)) cache.delete(k);
    }
    for (const [k, flight] of this.inFlightSetByKey) {
      if (!k.startsWith(prefix)) continue;
      clearTimeout(flight.timer);
      this.inFlightSetByKey.delete(k);
      this.inFlightKeyByReqId.delete(flight.reqId);
      const queued = this.queuedSetByKey.get(k);
      this.queuedSetByKey.delete(k);
      for (const waiter of [...flight.waiters, ...(queued?.waiters ?? [])]) waiter.reject(error);
    }
  }

  private refreshRackMetadata(track: TrackId, slot: number): void {
    const metaItems: WmsdQueryItem[] = [0, 1, 3, 4, 6, 21].map((cid) => ({
      tt: track.track_type,
      track: track.index,
      group: 4,
      sec_type: slot,
      sec_idx: -1,
      cid,
      mode: 0,
    }));
    void this.batchGet(metaItems).catch(() => {});
  }

  setSubscribedPluginGraph(track: TrackId | null, slot: number | null): void {
    this.transport.setSubscribedPluginGraph(track, slot);
  }

  addPluginGraphListener(fn: (frame: PluginGraphFrame) => void): () => void {
    return this.transport.addPluginGraphListener(fn);
  }

  setValue(addr: WmsdAddr, value: number, mode = 0): Promise<WmsdValueEntry> {
    const norm = normalizeWmsdAddr(addr);
    if (norm.group === 4 && this.changingSlots.has(slotOf(norm))) {
      return Promise.reject(new Error('Rack slot is changing'));
    }
    if (!isWmsdWriteAllowed(norm)) {
      return Promise.reject(
        new Error(`WMSD write blocked by client guard (group=${norm.group}, cid=${norm.cid})`),
      );
    }
    if (!Number.isFinite(value)) {
      return Promise.reject(new Error('WMSD write rejected: non-finite value'));
    }

    const key = wmsdKey(norm);
    const prev = this.values.get(key);
    this.pendingReconcileAddrs.delete(key);
    const optionLabel = this.lookupOptionLabel(norm, value);
    const sameValue = Boolean(prev?.text) && Math.abs(prev!.value - value) < 1e-6;
    const optimisticText = optionLabel || (sameValue ? prev!.text : '');
    const optimistic: WmsdCachedValue = {
      addr: norm,
      mode,
      ok: true,
      value,
      text: optimisticText,
      updatedAt: Date.now(),
    };
    this.values.set(key, optimistic);
    this.syncPluginParamEntry(norm, value, optimisticText);
    if (norm.group === 4 && norm.cid === 11 && norm.sec_type >= 0 && norm.sec_type < 8) {
      this.scheduleDisabledParamsRefresh(
        { track_type: norm.tt, index: norm.track },
        norm.sec_type,
        130,
      );
    }
    this.notify(valueScope(norm));

    return this.dispatchSet(norm, mode, value, null, prev);
  }

  /** Lock keys during an active pointer drag so mid-drag network responses never overwrite UI. */
  beginGesture(addrs: WmsdAddr[]): void {
    for (const a of addrs) {
      const key = wmsdKey(a);
      this.activeGestureKeys.add(key);
      this.pendingReconcileAddrs.delete(key);
    }
  }

  /** Unlock keys when pointer drag finishes and schedule an authoritative LV1 readback once settled. */
  endGesture(addrs: WmsdAddr[]): void {
    for (const a of addrs) {
      const norm = normalizeWmsdAddr(a);
      const key = wmsdKey(norm);
      this.activeGestureKeys.delete(key);
      this.pendingReconcileAddrs.set(key, norm);
    }
    this.bumpReconcileTimer();
  }

  /** Optimistically mirror a linked peer locally without sending a duplicate WMSD write to LV1. */
  previewLocalValue(addr: WmsdAddr, value: number): void {
    if (!Number.isFinite(value)) return;
    const norm = normalizeWmsdAddr(addr);
    if (!this.currentAddress(norm, this.slotRevision)) return;
    const key = wmsdKey(norm);
    this.pendingReconcileAddrs.delete(key);
    const optionLabel = this.lookupOptionLabel(norm, value);
    this.values.set(key, {
      addr: norm,
      mode: 0,
      ok: true,
      value,
      text: optionLabel,
      updatedAt: Date.now(),
    });
    this.syncPluginParamEntry(norm, value, optionLabel);
    this.notify(valueScope(norm));
  }

  /** Schedule a debounced authoritative batchGet readback for async LV1 parameters. */
  scheduleReconcile(addrs: WmsdAddr[]): void {
    for (const a of addrs) {
      const norm = normalizeWmsdAddr(a);
      this.pendingReconcileAddrs.set(wmsdKey(norm), norm);
    }
    this.bumpReconcileTimer();
  }

  private hasMultiOptions(norm: WmsdNormalizedAddr): boolean {
    if (norm.group !== 4 || norm.cid !== 11 || norm.sec_type < 0 || norm.sec_idx < 0) {
      return false;
    }
    const slotKey = pluginSlotKey({ track_type: norm.tt, index: norm.track }, norm.sec_type);
    const entry = this.slots.get(slotKey)?.snapshot?.params.find((p) => p.param_idx === norm.sec_idx);
    return Boolean(entry?.options && entry.options.length > 2);
  }

  private bumpReconcileTimer(): void {
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.pendingReconcileAddrs.size === 0) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      this.flushReconcile();
    }, PLUGIN_RECONCILE_DELAY_MS);
  }

  private flushReconcile(): void {
    if (this.destroyed || !this.transport.isConnected()) return;
    const ready: WmsdQueryItem[] = [];
    const slotsToRefreshOptions = new Map<string, { track: TrackId; slot: number }>();
    let stillBusy = false;
    for (const [k, addr] of this.pendingReconcileAddrs) {
      if (this.activeGestureKeys.has(k) || this.inFlightSetByKey.has(k) || this.queuedSetByKey.has(k)) {
        stillBusy = true;
        continue;
      }
      ready.push({ ...addr, mode: 0 });
      if (this.hasMultiOptions(addr)) {
        const track: TrackId = { track_type: addr.tt, index: addr.track };
        slotsToRefreshOptions.set(pluginSlotKey(track, addr.sec_type), {
          track,
          slot: addr.sec_type,
        });
      }
      this.pendingReconcileAddrs.delete(k);
    }
    if (stillBusy) {
      this.bumpReconcileTimer();
    }
    if (ready.length > 0) {
      void this.batchGet(ready).catch(() => {});
    }
    // When a multi-option dynamic dropdown changes (e.g. GTRAmp Cabinet 1), dependent menus
    // (e.g. Microphone 1) can change their valid option list; re-enumerate the slot cleanly.
    for (const { track, slot } of slotsToRefreshOptions.values()) {
      void this.enumPluginParams(track, slot).catch(() => {});
    }
  }

  setText(addr: WmsdAddr, text: string, mode = 0): Promise<WmsdValueEntry> {
    const norm = normalizeWmsdAddr(addr);
    if (norm.group === 4 && this.changingSlots.has(slotOf(norm))) {
      return Promise.reject(new Error('Rack slot is changing'));
    }
    if (!isWmsdWriteAllowed(norm)) {
      return Promise.reject(
        new Error(`WMSD write blocked by client guard (group=${norm.group}, cid=${norm.cid})`),
      );
    }

    const key = wmsdKey(norm);
    const prev = this.values.get(key);
    const optimistic: WmsdCachedValue = {
      addr: norm,
      mode,
      ok: true,
      value: prev?.value ?? 0,
      text,
      updatedAt: Date.now(),
    };
    this.values.set(key, optimistic);
    this.notify(valueScope(norm));

    return this.dispatchSet(norm, mode, null, text, prev);
  }

  private rollbackKey(
    key: string,
    norm: WmsdNormalizedAddr,
    prev: WmsdCachedValue | undefined,
  ): void {
    if (prev) {
      this.values.set(key, prev);
      this.syncPluginParamEntry(norm, prev.value, prev.text);
    } else {
      this.values.delete(key);
    }
    this.notify(valueScope(norm));
  }

  private dispatchSet(
    norm: WmsdNormalizedAddr,
    mode: number,
    value: number | null,
    text: string | null,
    prev: WmsdCachedValue | undefined,
  ): Promise<WmsdValueEntry> {
    const key = wmsdKey(norm);
    return new Promise<WmsdValueEntry>((resolve, reject) => {
      const waiter: SetWaiter = { resolve, reject };
      if (this.inFlightSetByKey.has(key)) {
        const existing = this.queuedSetByKey.get(key);
        if (existing) {
          existing.mode = mode;
          existing.value = value;
          existing.text = text;
          existing.waiters.push(waiter);
        } else {
          this.queuedSetByKey.set(key, {
            norm,
            mode,
            value,
            text,
            waiters: [waiter],
          });
        }
        return;
      }
      this.sendOneSet(key, norm, mode, value, text, prev, [waiter]);
    });
  }

  private sendOneSet(
    key: string,
    norm: WmsdNormalizedAddr,
    mode: number,
    value: number | null,
    text: string | null,
    basePrev: WmsdCachedValue | undefined,
    waiters: SetWaiter[],
  ): void {
    const reqId = this.allocReqId();
    const timer = setTimeout(() => {
      this.finishInFlightSet(reqId, false, null, `wmsd_set timed out (req_id=${reqId})`);
    }, this.rpcTimeoutMs);

    const flight: InFlightSetState = {
      reqId,
      key,
      norm,
      sentValue: value,
      basePrev,
      waiters,
      timer,
    };
    this.inFlightSetByKey.set(key, flight);
    this.inFlightKeyByReqId.set(reqId, key);

    const sent = this.transport.sendWmsdSet(reqId, norm, value, text, mode);
    if (!sent) {
      this.finishInFlightSet(reqId, false, null, 'Transport disconnected or write blocked');
    }
  }

  private finishInFlightSet(
    reqId: number,
    ok: boolean,
    entry: WmsdValueEntry | null | undefined,
    errorMsg?: string | null,
  ): void {
    const key = this.inFlightKeyByReqId.get(reqId);
    if (!key) return;
    this.inFlightKeyByReqId.delete(reqId);
    const flight = this.inFlightSetByKey.get(key);
    if (!flight || flight.reqId !== reqId) return;

    clearTimeout(flight.timer);
    this.inFlightSetByKey.delete(key);

    const queued = this.queuedSetByKey.get(key);
    if (queued) {
      // Newer local drag value exists: never overwrite optimistic value or rollback from stale echo
      this.queuedSetByKey.delete(key);
      if (ok && entry) {
        for (const w of flight.waiters) w.resolve(entry);
      } else {
        const err = new Error(errorMsg ?? 'wmsd_set superseded');
        for (const w of flight.waiters) w.reject(err);
      }
      this.sendOneSet(
        key,
        queued.norm,
        queued.mode,
        queued.value,
        queued.text,
        flight.basePrev,
        queued.waiters,
      );
      return;
    }

    if (ok && entry) {
      const staleReadback =
        flight.sentValue !== null &&
        flight.basePrev !== undefined &&
        Math.abs(entry.value - flight.sentValue) > 1e-4 &&
        Math.abs(entry.value - flight.basePrev.value) < 1e-4;
      if (isAsyncPluginParamAddr(flight.norm) || staleReadback) {
        // LV1 synchronous readback inside exec_wmsd_set lags by 1 engine tick (~43ms).
        // Never overwrite the newly accepted value with the stale pre-write readback;
        // instead reconcile authoritatively once gesture + settle window complete.
        this.pendingReconcileAddrs.set(key, flight.norm);
        if (!this.activeGestureKeys.has(key)) {
          this.bumpReconcileTimer();
        }
      } else if (!this.activeGestureKeys.has(key)) {
        this.ingestValueEntries([entry]);
      }
      for (const w of flight.waiters) w.resolve(entry);
    } else {
      if (!this.activeGestureKeys.has(key)) {
        this.rollbackKey(key, flight.norm, flight.basePrev);
      }
      const err = new Error(errorMsg ?? 'wmsd_set rejected by server');
      for (const w of flight.waiters) w.reject(err);
    }
  }

  private sendBatchGetChunk(items: WmsdQueryItem[]): Promise<WmsdValueEntry[]> {
    return this.request(this.pendingBatch, 'wmsd_batch_get',
      reqId => this.transport.sendWmsdBatchGet(reqId, items));
  }

  private sendBatchPropsChunk(addrs: WmsdNormalizedAddr[]): Promise<WmsdPropsEntry[]> {
    return this.request(this.pendingProps, 'wmsd_batch_get_props',
      reqId => this.transport.sendWmsdBatchGetProps(reqId, addrs));
  }

  private request<T>(
    pending: Map<number, PendingRpc<T>>,
    name: string,
    send: (id: number) => boolean,
    timeout = this.rpcTimeoutMs,
    slotKey?: string,
  ): Promise<T> {
    if (slotKey && this.changingSlots.has(slotKey)) return Promise.reject(new Error('Rack slot is changing'));
    const id = this.allocReqId();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(name + ' timed out (req_id=' + id + ')'));
      }, timeout);
      pending.set(id, { resolve, reject, timer, slotKey, revision: this.slotRevision });
      try {
        if (!send(id)) throw new Error('Transport disconnected');
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  private allocReqId(): number {
    const id = this.nextReqId;
    this.nextReqId = (this.nextReqId + 1) >>> 0 || 1;
    return id;
  }

  private notify(...scopes: string[]): void {
    for (const scope of scopes) {
      this.versions.set(scope, this.getVersion(scope) + 1);
      this.versionListeners.get(scope)?.forEach(listener => listener());
    }
  }

  private syncSubscriptions(force: boolean): void {
    if (this.destroyed || !this.transport.isConnected()) return;
    const merged = mergeSubscriptions(this.subsByOwner);
    const sig = subscriptionSignature(merged);
    if (!force && sig === this.lastMergedSubSig) return;
    this.lastMergedSubSig = sig;
    if (!force || merged.length) this.transport.sendWmsdSubscribe(merged);
  }

  private handleStatus(status: ConnectionStatus): void {
    if (this.destroyed) return;
    if (status === 'connected') {
      this.syncSubscriptions(true);
      for (const fn of this.reconnectListeners) {
        fn();
      }
    } else if (status === 'reconnecting') {
      this.rejectAllPending('Transport reconnecting');
    }
  }

  private rejectAllPending(reason: string): void {
    const err = new Error(reason);
    for (const pending of [
      this.pendingBatch, this.pendingProps, this.pendingPluginParams,
      this.pendingPluginPresets, this.pendingPresetAction, this.pendingDisabledParams,
      this.pendingAvailablePlugins, this.pendingRackOp,
    ]) {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      pending.clear();
    }
    for (const state of this.slots.values()) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = undefined;
    }
    for (const [key, flight] of this.inFlightSetByKey) {
      clearTimeout(flight.timer);
      this.inFlightSetByKey.delete(key);
      this.inFlightKeyByReqId.delete(flight.reqId);
      for (const w of flight.waiters) w.reject(err);
    }
    for (const [key, queued] of this.queuedSetByKey) {
      this.queuedSetByKey.delete(key);
      for (const w of queued.waiters) w.reject(err);
    }
    this.activeGestureKeys.clear();
    this.pendingReconcileAddrs.clear();
    if (this.activeDialog !== null) {
      this.activeDialog = null;
      this.notify('dialog');
    }
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  private ingestValueEntries(entries: WmsdValueEntry[]): void {
    const scopes = new Set<string>();
    // A change made on LV1 or another client can reuse the same slot.
    // Compare metadata before writing the packet so field order does not matter.
    for (const entry of entries) {
      if (!entry.ok || entry.group !== 4 || entry.sec_idx !== -1 ||
          (entry.cid !== 6 && entry.cid !== 1 && entry.cid !== 0)) continue;
      const prev = this.getCachedValue(entry);
      const snapshot = this.slots.get(slotOf(entry))?.snapshot;
      if (!prev?.ok && !snapshot) continue;
      const oldText = prev?.ok ? prev.text : entry.cid === 6 ? snapshot?.pluginName : snapshot?.subcomp;
      const changed = entry.cid === 0
        ? (prev?.ok ? prev.value >= 0.5 : Boolean(snapshot?.pluginName)) !== (entry.value >= 0.5)
        : oldText?.trim() !== entry.text.trim();
      if (changed) {
        const track = { track_type: entry.tt, index: entry.track };
        const slot = entry.sec_type ?? -1;
        if (slot < 0 || slot >= 8) continue;
        this.invalidateSlotCache(track, slot);
        scopes.add(pluginSlotKey(track, slot));
        this.refreshRackMetadata(track, slot);
      }
    }
    const now = Date.now();
    for (const e of entries) {
      const addr = normalizeWmsdAddr(e);
      const key = wmsdKey(addr);
      const prev = this.values.get(key);
      if (
        !prev ||
        prev.ok !== e.ok ||
        prev.value !== e.value ||
        prev.text !== e.text ||
        prev.mode !== e.mode
      ) {
        this.values.set(key, {
          addr,
          mode: e.mode,
          ok: e.ok,
          value: e.value,
          text: e.text,
          updatedAt: now,
        });
        if (e.ok) {
          this.syncPluginParamEntry(addr, e.value, e.text);
          this.recordDisplayFormat(addr, e.text);
        }
        scopes.add(valueScope(addr));
      }
    }
    this.notify(...scopes);
  }

  private syncPluginParamEntry(addr: WmsdNormalizedAddr, value: number, text: string): void {
    if (addr.group !== 4 || addr.cid !== 11 || addr.sec_type < 0 || addr.sec_idx < 0) return;
    const slotKey = pluginSlotKey({ track_type: addr.tt, index: addr.track }, addr.sec_type);
    const state = this.slots.get(slotKey);
    if (!state?.snapshot) return;
    const cached = state.snapshot;
    const idx = cached.params.findIndex((p) => p.param_idx === addr.sec_idx);
    if (idx < 0) return;
    const cur = cached.params[idx];
    const discreteStepChanged =
      cur.num_steps > 1 && Math.round(cur.value) !== Math.round(value);
    const nextDisplay = text !== '' ? text : discreteStepChanged ? '' : cur.display;
    if (cur.value === value && cur.display === nextDisplay) return;
    const nextParams = cached.params.slice();
    nextParams[idx] = {
      ...cur,
      value,
      display: nextDisplay,
    };
    state.snapshot = { ...cached, params: nextParams, updatedAt: Date.now() };
  }

  private currentAddress(addr: WmsdAddr, revision: number): boolean {
    if (addr.group !== 4) return true;
    const key = slotOf(addr);
    return !this.changingSlots.has(key) && (this.slots.get(key)?.revision ?? 0) <= revision;
  }

  private handleServerMsg(msg: ServerReliableMsg): void {
    if (this.destroyed) return;
    switch (msg.type) {
      case 'wmsd_batch_result': {
        const p = this.pendingBatch.get(msg.req_id);
        if (!p) break;
        clearTimeout(p.timer);
        this.pendingBatch.delete(msg.req_id);
        const entries = msg.entries.filter(e => this.currentAddress(e, p.revision));
        const safeEntries = entries.filter(e => {
          const k = wmsdKey(e);
          return !this.activeGestureKeys.has(k) && !this.inFlightSetByKey.has(k) && !this.queuedSetByKey.has(k);
        });
        this.ingestValueEntries(safeEntries);
        p.resolve(entries);
        break;
      }
      case 'wmsd_props_result': {
        const p = this.pendingProps.get(msg.req_id);
        if (!p) break;
        clearTimeout(p.timer);
        this.pendingProps.delete(msg.req_id);
        const entries = msg.entries.filter(e => this.currentAddress(e, p.revision));
        for (const e of entries) this.props.set(wmsdKey(e), e);
        this.notify(...new Set(entries.map(valueScope)));
        p.resolve(entries);
        break;
      }
      case 'wmsd_plugin_params': {
        const p = this.pendingPluginParams.get(msg.req_id);
        const key = pluginSlotKey(msg.track, msg.slot);
        if (!p || p.slotKey !== key) break;
        clearTimeout(p.timer);
        this.pendingPluginParams.delete(msg.req_id);
        const old = this.slots.get(key)?.snapshot;
        const replaced = old && (old.pluginName !== msg.plugin_name || old.subcomp !== msg.subcomp);
        if (replaced) {
          this.invalidateSlotCache(msg.track, msg.slot);
          this.refreshRackMetadata(msg.track, msg.slot);
        }
        const state = this.slotState(key);
        const now = Date.now();
        updateSlotFlags(state, msg);
        const snap: CachedPluginParams = {
          track: msg.track,
          slot: msg.slot,
          pluginName: msg.plugin_name,
          subcomp: msg.subcomp,
          params: msg.params,
          disabledParams: state.disabled ?? new Set(),
          paramSubSeq: state.subSeq ?? new Map(),
          updatedAt: now,
        };
        state.snapshot = snap;
        for (const param of msg.params) {
          const addr: WmsdNormalizedAddr = {
            tt: msg.track.track_type,
            track: msg.track.index,
            group: 4,
            sec_type: msg.slot,
            sec_idx: param.param_idx,
            cid: 11,
          };
          this.values.set(wmsdKey(addr), {
            addr,
            mode: 0,
            ok: true,
            value: param.value,
            text: param.display,
            updatedAt: now,
          });
          this.recordDisplayFormat(addr, param.display);
        }
        if (replaced) this.notify(trackKey(msg.track));
        this.notify(key);
        p.resolve(snap);
        break;
      }
      case 'wmsd_plugin_disabled_params': {
        const p = this.pendingDisabledParams.get(msg.req_id);
        const key = pluginSlotKey(msg.track, msg.slot);
        if (!p || p.slotKey !== key) break;
        clearTimeout(p.timer);
        this.pendingDisabledParams.delete(msg.req_id);
        if (msg.supported && updateSlotFlags(this.slotState(key), msg)) this.notify(key);
        p.resolve(msg.disabled_params);
        break;
      }
      case 'wmsd_plugin_presets': {
        const p = this.pendingPluginPresets.get(msg.req_id);
        if (p) {
          clearTimeout(p.timer);
          this.pendingPluginPresets.delete(msg.req_id);
          p.resolve(msg.state);
        }
        break;
      }
      case 'wmsd_plugin_preset_action_result': {
        const p = this.pendingPresetAction.get(msg.req_id);
        if (p) {
          if (msg.ok) this.scheduleDisabledParamsRefresh(msg.track, msg.slot, 120);
          clearTimeout(p.timer);
          this.pendingPresetAction.delete(msg.req_id);
          if (msg.ok && msg.state) {
            p.resolve(msg.state);
          } else {
            p.reject(new Error(msg.error ?? 'plugin preset action failed'));
          }
        }
        break;
      }
      case 'wmsd_available_plugins': {
        const p = this.pendingAvailablePlugins.get(msg.req_id);
        if (p) {
          clearTimeout(p.timer);
          this.pendingAvailablePlugins.delete(msg.req_id);
          p.resolve(msg.plugins);
        }
        break;
      }
      case 'wmsd_rack_op_result': {
        const p = this.pendingRackOp.get(msg.req_id);
        if (p) {
          clearTimeout(p.timer);
          this.pendingRackOp.delete(msg.req_id);
          if (msg.ok) {
            p.resolve();
          } else {
            p.reject(new Error(msg.error ?? 'rack plugin operation failed'));
          }
        }
        break;
      }
      case 'dialog_prompt': {
        this.activeDialog = {
          dialog_id: msg.dialog_id,
          caption: msg.caption,
          text: msg.text,
          style: msg.style,
        };
        for (const [id, p] of this.pendingPresetAction) {
          clearTimeout(p.timer);
          p.timer = setTimeout(() => {
            this.pendingPresetAction.delete(id);
            p.reject(new Error('Preset dialog timed out'));
          }, 65_000);
        }
        for (const flight of this.inFlightSetByKey.values()) {
          clearTimeout(flight.timer);
          const reqId = flight.reqId;
          flight.timer = setTimeout(() => {
            this.finishInFlightSet(reqId, false, null, `wmsd_set timed out (req_id=${reqId})`);
          }, 65_000);
        }
        this.notify('dialog');
        break;
      }
      case 'dialog_dismiss': {
        if (this.activeDialog && this.activeDialog.dialog_id === msg.dialog_id) {
          this.activeDialog = null;
          this.notify('dialog');
        }
        break;
      }
      case 'wmsd_set_result': {
        this.finishInFlightSet(msg.req_id, msg.ok, msg.entry, msg.error);
        break;
      }
      case 'wmsd_changed': {
        const filtered = msg.events.filter((e) => {
          if (!this.currentAddress(e, this.slotRevision)) return false;
          const k = wmsdKey(e);
          return (
            !this.activeGestureKeys.has(k) &&
            !this.inFlightSetByKey.has(k) &&
            !this.queuedSetByKey.has(k) &&
            !this.pendingReconcileAddrs.has(k)
          );
        });
        if (filtered.length > 0) {
          this.ingestValueEntries(filtered);
          for (const e of filtered) {
            if (e.group === 4 && e.cid === 11 && e.sec_type >= 0 && e.sec_type < 8) {
              this.scheduleDisabledParamsRefresh(
                { track_type: e.tt, index: e.track },
                e.sec_type,
                65,
              );
            }
          }
        }
        break;
      }
      default:
        break;
    }
  }
}

// ---------------------------------------------------------------------------
// React Hooks
// ---------------------------------------------------------------------------

const NOOP_UNSUB = () => {};

export function useWmsdStoreVersion(
  store: WmsdClientStore | null,
  target: TrackId | 'dialog' | null,
  slot?: number | null,
): number {
  const scope = target === 'dialog' || !target ? target
    : slot == null ? trackKey(target) : pluginSlotKey(target, slot);
  return useSyncExternalStore(
    useCallback(
      listener => (store && scope ? store.subscribeVersion(scope, listener) : NOOP_UNSUB),
      [store, scope],
    ),
    useCallback(() => (store && scope ? store.getVersion(scope) : 0), [store, scope]),
    () => 0,
  );
}

/** Page-owned initial reads and live subscriptions. Only consumers observe cache updates. */
export function useWmsdSubscription(
  store: WmsdClientStore | null,
  items: WmsdQueryItem[],
): void {
  const owner = useId();
  const previous = useRef<{ store: WmsdClientStore; keys: Set<string> } | null>(null);
  const keys = useMemo(() => items.map(it => wmsdKey(it) + '@' + (it.mode ?? 0)), [items]);
  const signature = keys.join('|');
  useEffect(() => {
    if (!store || !items.length) {
      previous.current = null;
      return;
    }
    const byTrack = new Map<string, WmsdSubscription>();
    for (const item of items) {
      const track = { track_type: item.tt, index: item.track };
      const key = trackKey(track);
      const sub = byTrack.get(key) ?? { tracks: [track], groups: [] as number[] };
      if (!sub.groups.includes(item.group)) sub.groups.push(item.group);
      byTrack.set(key, sub);
    }
    const unsubscribe = store.subscribe(owner, [...byTrack.values()]);
    // A focus change should not re-read every strip that stayed subscribed.
    const prev = previous.current;
    const added = prev?.store === store
      ? items.filter((item, i) => !prev.keys.has(keys[i]) || !store.getCachedValue(item)?.ok)
      : items;
    previous.current = { store, keys: new Set(keys) };
    const read = (list: WmsdQueryItem[]) => {
      if (list.length && store.isConnected()) void store.batchGet(list).catch(() => {});
    };
    read(added);
    const offReconnect = store.onReconnect(() => read(items));
    return () => {
      offReconnect();
      unsubscribe();
    };
    // The signature includes every address and mode. Strip value changes do not require a read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, owner, signature]);
}

export interface UsePluginParamsResult {
  version: number;
  data: CachedPluginParams | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

/**
 * Enumerate all active automated parameters (`group=4, sec_type=slot, cid=11`) for a plugin
 * rack slot and subscribe to live `group=4` changes for that track.
 */
export function usePluginParams(
  store: WmsdClientStore | null,
  track: TrackId | null,
  slot: number | null,
): UsePluginParamsResult {
  const hookId = useId();
  const version = useWmsdStoreVersion(store, slot === null ? null : track, slot);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const tt = track?.track_type ?? -1;
  const idx = track?.index ?? -1;
  const slotRevision = store && track && slot !== null ? store.getSlotRevision(track, slot) : 0;
  const valid = slotRevision !== null && store !== null && tt >= 0 && idx >= 0 && slot !== null && slot >= 0 && slot < 8;

  useEffect(() => {
    if (!valid || !store || slot === null) return;
    const t: TrackId = { track_type: tt, index: idx };
    const subId = `plugin-params:${hookId}:${tt}:${idx}:${slot}`;
    return store.subscribe(subId, [{ tracks: [t], groups: [4] }]);
  }, [valid, store, hookId, tt, idx, slot]);

  useEffect(() => {
    if (!valid || !store || slot === null) return;
    let cancelled = false;
    const t: TrackId = { track_type: tt, index: idx };
    const run = () => {
      if (!store.isConnected()) return;
      setLoading(true);
      store
        .enumPluginParams(t, slot)
        .then(() => {
          if (!cancelled) {
            setError(null);
            setLoading(false);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : String(err));
            setLoading(false);
          }
        });
    };
    run();
    const unsubReconnect = store.onReconnect(run);
    return () => {
      cancelled = true;
      unsubReconnect();
    };
  }, [valid, store, tt, idx, slot, slotRevision, refreshTick]);

  const data = useMemo(() => {
    if (!valid || !store || slot === null) return null;
    return store.getCachedPluginParams({ track_type: tt, index: idx }, slot) ?? null;
  }, [valid, store, tt, idx, slot, version]);

  const refresh = useCallback(() => setRefreshTick((n) => n + 1), []);

  return { data, loading, error, refresh, version };
}

// ---------------------------------------------------------------------------
// Universal WavesGUITree Binding Bridge
// ---------------------------------------------------------------------------

export interface PluginBindingOptions {
  disabled?: boolean;
  onAction?: (name: string, payload?: unknown) => void;
}

function dbToMeterNorm(db: number): number {
  if (!Number.isFinite(db) || db <= -60) return 0;
  if (db >= 0) return 1;
  return (db + 60) / 60;
}

function grDbToNorm(grDb: number): number {
  if (!Number.isFinite(grDb) || grDb >= 0) return 0;
  return clamp01(-grDb / 30);
}

/**
 * Create a `GuiTreeBinding` mapping Waves GUIXML controller `Name` directly onto
 * enumerated `PluginParamEntry` (`group=4, sec_type=slot, sec_idx=param_idx, cid=11`):
 * - Continuous params (`num_steps <= 0`): LV1 `0..1000` <-> `[0..1]` normalized.
 * - Discrete params (`num_steps > 0`): LV1 `0..(num_steps - 1)` <-> `[0..1]` normalized.
 */
export function createPluginGuiTreeBinding(
  store: WmsdClientStore,
  track: TrackId,
  slot: number,
  params: PluginParamEntry[],
  options?: PluginBindingOptions,
): GuiTreeBinding {
  const exactMap = new Map<string, PluginParamEntry>();
  const lowerMap = new Map<string, PluginParamEntry>();
  const baseMap = new Map<string, PluginParamEntry>();

  for (const p of params) {
    const trimmed = p.name.trim();
    if (!trimmed) continue;
    exactMap.set(trimmed, p);
    const low = trimmed.toLowerCase();
    if (!lowerMap.has(low)) lowerMap.set(low, p);
    const stripped = low.replace(/[-_\s]?[lr]$/i, '');
    if (stripped && !baseMap.has(stripped)) baseMap.set(stripped, p);
  }

  const resolveParam = (name: string): PluginParamEntry | undefined => {
    const trimmed = name.trim();
    if (!trimmed) return undefined;
    const direct = exactMap.get(trimmed);
    if (direct) return direct;
    const low = trimmed.toLowerCase();
    const ci = lowerMap.get(low);
    if (ci) return ci;
    const hasChannelSuffix = /[-_\s][lr]$/i.test(low);
    if (!hasChannelSuffix) {
      const withL = lowerMap.get(`${low}-l`);
      if (withL) return withL;
      return baseMap.get(low);
    }
    return undefined;
  };

  const paramAddr = (p: PluginParamEntry): WmsdNormalizedAddr => ({
    tt: track.track_type,
    track: track.index,
    group: 4,
    sec_type: slot,
    sec_idx: p.param_idx,
    cid: 11,
  });

  const algStates = store.getCachedParamAlgStates(track, slot);
  const resolveAlgState = (name: string): number | undefined => {
    if (!algStates || algStates.size === 0) return undefined;
    const direct = algStates.get(name);
    if (direct !== undefined) return direct;
    const trimmed = name.trim();
    if (trimmed !== name) {
      const td = algStates.get(trimmed);
      if (td !== undefined) return td;
    }
    const low = trimmed.toLowerCase();
    for (const [k, v] of algStates) {
      if (k.toLowerCase() === low) return v;
    }
    return undefined;
  };

  return {
    hasParam(name: string): boolean {
      return Boolean(resolveParam(name)) || resolveAlgState(name) !== undefined;
    },

    getValue(name: string): number {
      const p = resolveParam(name);
      if (!p) {
        const algVal = resolveAlgState(name);
        return algVal !== undefined ? clamp01(algVal) : 0;
      }
      const cached = store.getCachedValue(paramAddr(p));
      const raw = cached?.ok ? cached.value : p.value;
      if (p.options && p.options.length > 1) {
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < p.options.length; i++) {
          const d = Math.abs(p.options[i].value - raw);
          if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }
        return clamp01(bestIdx / (p.options.length - 1));
      }
      if (p.num_steps > 0) {
        const maxIdx = Math.max(1, p.num_steps - 1);
        return clamp01(raw / maxIdx);
      }
      return clamp01(raw / 1000);
    },

    getDisplay(name: string): string {
      const p = resolveParam(name);
      if (!p) return '';
      const cached = store.getCachedValue(paramAddr(p));
      if (cached?.ok && cached.text) return cached.text;
      if (p.options && p.options.length > 0) {
        const raw = cached?.ok ? cached.value : p.value;
        const hit = p.options.find((o) => Math.abs(o.value - raw) < 0.5);
        if (hit) return hit.label;
      }
      return cached?.ok ? cached.text : p.display;
    },

    getDisplayFormat(name: string): GuiDisplayFormat | undefined {
      const p = resolveParam(name);
      if (!p) return undefined;
      return store.getDisplayFormat(paramAddr(p));
    },

    getStepCount(name: string): number {
      const p = resolveParam(name);
      if (!p) return 0;
      if (p.options && p.options.length > 0) return p.options.length;
      return p.num_steps > 0 ? p.num_steps : 0;
    },

    getParamOptions(name: string) {
      const p = resolveParam(name);
      return p?.options && p.options.length > 0 ? p.options : undefined;
    },

    setValue(name: string, val: number): void {
      const p = resolveParam(name);
      if (!p) return;
      const norm = clamp01(val);
      let raw: number;
      if (p.options && p.options.length > 1) {
        const idx = Math.max(
          0,
          Math.min(p.options.length - 1, Math.round(norm * (p.options.length - 1))),
        );
        raw = p.options[idx].value;
      } else if (p.num_steps > 0) {
        raw = Math.round(norm * Math.max(1, p.num_steps - 1));
      } else {
        raw = norm * 1000;
      }
      void store.setValue(paramAddr(p), raw, 0).catch(() => {
        // Optimistic rollback already handled by WmsdClientStore
      });
    },

    beginGesture(names: string[]): void {
      const addrs = names
        .map((n) => resolveParam(n))
        .filter((p): p is PluginParamEntry => Boolean(p))
        .map(paramAddr);
      if (addrs.length > 0) store.beginGesture(addrs);
    },

    endGesture(names: string[]): void {
      const addrs = names
        .map((n) => resolveParam(n))
        .filter((p): p is PluginParamEntry => Boolean(p))
        .map(paramAddr);
      if (addrs.length > 0) store.endGesture(addrs);
    },

    previewLinkedValue(name: string, val: number): void {
      const p = resolveParam(name);
      if (!p) return;
      const norm = clamp01(val);
      let raw: number;
      if (p.options && p.options.length > 1) {
        const idx = Math.max(
          0,
          Math.min(p.options.length - 1, Math.round(norm * (p.options.length - 1))),
        );
        raw = p.options[idx].value;
      } else if (p.num_steps > 0) {
        raw = Math.round(norm * Math.max(1, p.num_steps - 1));
      } else {
        raw = norm * 1000;
      }
      store.previewLocalValue(paramAddr(p), raw);
    },

    scheduleReconcile(names: string[]): void {
      const addrs = names
        .map((n) => resolveParam(n))
        .filter((p): p is PluginParamEntry => Boolean(p))
        .map(paramAddr);
      if (addrs.length > 0) store.scheduleReconcile(addrs);
    },

    isDisabled(): boolean {
      return Boolean(options?.disabled);
    },

    isParamDisabled(paramName: string): boolean {
      const set = store.getCachedDisabledParams(track, slot);
      if (!set || set.size === 0) return false;
      return set.has(paramName);
    },

    getParamSubSeq(paramName: string): number {
      const map = store.getCachedParamSubSeq(track, slot);
      if (!map || map.size === 0) return 0;
      return map.get(paramName) ?? 0;
    },

    getParamImageIdx(paramName: string): number | undefined {
      const map = store.getCachedParamImageIdx(track, slot);
      if (!map || map.size === 0) return undefined;
      return map.get(paramName);
    },

    setAlgParam(paramName: string, realWorld: number, optimisticNorm?: number): void {
      void store
        .setPluginAlgParam(track, slot, paramName, realWorld, optimisticNorm)
        .catch(() => {});
    },

    getMeter(name: string): number {
      const m = store.getExtMeter(track);
      if (!m) return 0;
      const low = name.trim().toLowerCase();
      if (low.includes('gate')) return grDbToNorm(m.gateGr);
      if (low.includes('comp')) return grDbToNorm(m.compGr);
      if (low.includes('lim')) return grDbToNorm(m.limGr);
      if (low.includes('dugan') || low.includes('automix')) return grDbToNorm(m.automixGr);
      if (low.includes('gr') || low.includes('att')) return grDbToNorm(m.combGr);
      if (low.includes('in')) {
        if (low.endsWith('r') || low.includes('right')) return dbToMeterNorm(m.inR);
        return dbToMeterNorm(m.inL);
      }
      if (low.endsWith('r') || low.includes('right')) return dbToMeterNorm(m.dbR);
      return dbToMeterNorm(m.dbL);
    },

    onAction(name: string, payload?: unknown): void {
      options?.onAction?.(name, payload);
    },
  };
}
