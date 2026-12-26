import { useCallback, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import type { GuiDisplayFormat, GuiTreeBinding } from './guitree/widgets';
import {
  isWmsdWriteAllowed,
  type ConnectionStatus,
  type YourRemoteTransport,
} from './transport';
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
} from './types';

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

export interface CachedPluginParams {
  track: TrackId;
  slot: number;
  pluginName: string;
  subcomp: string;
  params: PluginParamEntry[];
  disabledParams: Set<string>;
  paramSubSeq: Map<string, number>;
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

interface PendingRpc<T> {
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

function mergeSubscriptions(bySubId: Map<string, WmsdSubscription[]>): WmsdSubscription[] {
  // Group tracks by sorted unique group list so duplicate component subscriptions collapse cleanly.
  const groupKeyToTracks = new Map<string, { groups: number[]; allTracks: boolean; tracks: Map<string, TrackId> }>();

  for (const list of bySubId.values()) {
    for (const sub of list) {
      const uniqueGroups = Array.from(new Set(sub.groups.filter((g) => Number.isInteger(g)))).sort(
        (a, b) => a - b,
      );
      if (uniqueGroups.length === 0) continue;
      const gKey = uniqueGroups.join(',');
      let bucket = groupKeyToTracks.get(gKey);
      if (!bucket) {
        bucket = { groups: uniqueGroups, allTracks: false, tracks: new Map() };
        groupKeyToTracks.set(gKey, bucket);
      }
      if (sub.tracks.length === 0) {
        bucket.allTracks = true;
        bucket.tracks.clear();
      } else if (!bucket.allTracks) {
        for (const t of sub.tracks) {
          bucket.tracks.set(trackKey(t), t);
        }
      }
    }
  }

  const merged: WmsdSubscription[] = [];
  for (const bucket of groupKeyToTracks.values()) {
    const tracks = bucket.allTracks
      ? []
      : Array.from(bucket.tracks.values()).sort((a, b) =>
          a.track_type !== b.track_type ? a.track_type - b.track_type : a.index - b.index,
        );
    merged.push({ tracks, groups: bucket.groups });
    if (merged.length >= 64) break;
  }
  return merged;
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
  private version = 0;
  private destroyed = false;

  private readonly values = new Map<string, WmsdCachedValue>();
  private readonly props = new Map<string, WmsdPropsEntry>();
  private readonly pluginParams = new Map<string, CachedPluginParams>();
  private readonly pluginDisabledParams = new Map<string, Set<string>>();
  private readonly pluginParamSubSeq = new Map<string, Map<string, number>>();
  private readonly pluginParamAlgStates = new Map<string, Map<string, number>>();
  private readonly pluginParamImageIdx = new Map<string, Map<string, number>>();
  private readonly disabledRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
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

  private readonly versionListeners = new Set<() => void>();
  private readonly reconnectListeners = new Set<() => void>();

  private readonly unsubReliable: () => void;
  private readonly unsubStatus: () => void;
  private readonly unsubExtMeters: () => void;

  constructor(
    private readonly transport: YourRemoteTransport,
    private readonly rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ) {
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

  getVersion(): number {
    return this.version;
  }

  subscribeVersion(listener: () => void): () => void {
    this.versionListeners.add(listener);
    return () => {
      this.versionListeners.delete(listener);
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

  getCachedPluginParams(track: TrackId, slot: number): CachedPluginParams | undefined {
    return this.pluginParams.get(pluginSlotKey(track, slot));
  }

  getActiveDialog(): HostDialogPrompt | null {
    return this.activeDialog;
  }

  replyDialog(dialogId: number, result: number): void {
    this.transport.sendDialogReply(dialogId, result);
    if (this.activeDialog?.dialog_id === dialogId) {
      this.activeDialog = null;
      this.bumpVersion();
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
    return this.pluginDisabledParams.get(pluginSlotKey(track, slot));
  }

  getCachedParamSubSeq(track: TrackId, slot: number): ReadonlyMap<string, number> | undefined {
    return this.pluginParamSubSeq.get(pluginSlotKey(track, slot));
  }

  getCachedParamAlgStates(track: TrackId, slot: number): ReadonlyMap<string, number> | undefined {
    return this.pluginParamAlgStates.get(pluginSlotKey(track, slot));
  }

  getCachedParamImageIdx(track: TrackId, slot: number): ReadonlyMap<string, number> | undefined {
    return this.pluginParamImageIdx.get(pluginSlotKey(track, slot));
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
    if (optimisticNorm !== undefined && Number.isFinite(optimisticNorm)) {
      const slotKey = pluginSlotKey(track, slot);
      let algMap = this.pluginParamAlgStates.get(slotKey);
      if (!algMap) {
        algMap = new Map<string, number>();
        this.pluginParamAlgStates.set(slotKey, algMap);
      }
      algMap.set(paramName, clamp01(optimisticNorm));
      this.bumpVersion();
    }
    const reqId = this.allocReqId();
    return new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDisabledParams.delete(reqId);
        reject(new Error(`wmsd_set_plugin_alg_param timed out (req_id=${reqId})`));
      }, this.rpcTimeoutMs);
      this.pendingDisabledParams.set(reqId, { resolve, reject, timer });
      const sent = this.transport.sendWmsdSetPluginAlgParam(
        reqId,
        track,
        slot,
        paramName,
        realWorld,
      );
      if (!sent) {
        clearTimeout(timer);
        this.pendingDisabledParams.delete(reqId);
        reject(new Error('Transport disconnected'));
      }
    });
  }

  getPluginDisabledParams(track: TrackId, slot: number): Promise<string[]> {
    if (slot < 0 || slot >= 8) {
      return Promise.reject(new Error(`Invalid plugin rack slot: ${slot}`));
    }
    const reqId = this.allocReqId();
    return new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDisabledParams.delete(reqId);
        reject(new Error(`wmsd_get_plugin_disabled_params timed out (req_id=${reqId})`));
      }, this.rpcTimeoutMs);
      this.pendingDisabledParams.set(reqId, { resolve, reject, timer });
      const sent = this.transport.sendWmsdGetPluginDisabledParams(reqId, track, slot);
      if (!sent) {
        clearTimeout(timer);
        this.pendingDisabledParams.delete(reqId);
        reject(new Error('Transport disconnected'));
      }
    });
  }

  scheduleDisabledParamsRefresh(track: TrackId, slot: number, delayMs = 65): void {
    if (slot < 0 || slot >= 8) return;
    const key = pluginSlotKey(track, slot);
    if (!this.pluginParams.has(key)) return;
    const prev = this.disabledRefreshTimers.get(key);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.disabledRefreshTimers.delete(key);
      void this.getPluginDisabledParams(track, slot).catch(() => {});
    }, delayMs);
    this.disabledRefreshTimers.set(key, t);
  }

  getDisplayFormat(addr: WmsdAddr): GuiDisplayFormat | undefined {
    return this.displayFormats.get(wmsdKey(addr));
  }

  private lookupOptionLabel(addr: WmsdNormalizedAddr, value: number): string {
    if (addr.group !== 4 || addr.cid !== 11 || addr.sec_type < 0 || addr.sec_idx < 0) return '';
    const slotKey = pluginSlotKey({ track_type: addr.tt, index: addr.track }, addr.sec_type);
    const entry = this.pluginParams.get(slotKey)?.params.find((p) => p.param_idx === addr.sec_idx);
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
      if (this.subsByOwner.delete(subId)) {
        this.syncSubscriptions(false);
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
    const reqId = this.allocReqId();
    return new Promise<CachedPluginParams>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPluginParams.delete(reqId);
        reject(new Error(`wmsd_enum_plugin_params timed out (req_id=${reqId})`));
      }, this.rpcTimeoutMs);
      this.pendingPluginParams.set(reqId, { resolve, reject, timer });
      const sent = this.transport.sendWmsdEnumPluginParams(reqId, track, slot);
      if (!sent) {
        clearTimeout(timer);
        this.pendingPluginParams.delete(reqId);
        reject(new Error('Transport disconnected'));
      }
    });
  }

  getPluginPresets(track: TrackId, slot: number): Promise<PluginPresetState> {
    if (slot < 0 || slot >= 8) {
      return Promise.reject(new Error(`Invalid plugin rack slot: ${slot}`));
    }
    const reqId = this.allocReqId();
    return new Promise<PluginPresetState>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPluginPresets.delete(reqId);
        reject(new Error(`wmsd_get_plugin_presets timed out (req_id=${reqId})`));
      }, this.rpcTimeoutMs);
      this.pendingPluginPresets.set(reqId, { resolve, reject, timer });
      const sent = this.transport.sendWmsdGetPluginPresets(reqId, track, slot);
      if (!sent) {
        clearTimeout(timer);
        this.pendingPluginPresets.delete(reqId);
        reject(new Error('Transport disconnected'));
      }
    });
  }

  runPluginPresetAction(
    track: TrackId,
    slot: number,
    action: PluginPresetAction,
  ): Promise<PluginPresetState> {
    if (slot < 0 || slot >= 8) {
      return Promise.reject(new Error(`Invalid plugin rack slot: ${slot}`));
    }
    const reqId = this.allocReqId();
    return new Promise<PluginPresetState>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPresetAction.delete(reqId);
        reject(new Error(`wmsd_plugin_preset_action timed out (req_id=${reqId})`));
      }, this.rpcTimeoutMs);
      this.pendingPresetAction.set(reqId, { resolve, reject, timer });
      const sent = this.transport.sendWmsdPluginPresetAction(reqId, track, slot, action);
      if (!sent) {
        clearTimeout(timer);
        this.pendingPresetAction.delete(reqId);
        reject(new Error('Transport disconnected'));
      }
    });
  }

  listAvailablePlugins(track: TrackId, slot: number): Promise<AvailablePluginItem[]> {
    const reqId = this.nextReqId++;
    return new Promise<AvailablePluginItem[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAvailablePlugins.delete(reqId);
        reject(new Error(`wmsd_list_available_plugins timed out (req_id=${reqId})`));
      }, this.rpcTimeoutMs);
      this.pendingAvailablePlugins.set(reqId, { resolve, reject, timer });
      const sent = this.transport.sendWmsdListAvailablePlugins(reqId, track, slot);
      if (!sent) {
        clearTimeout(timer);
        this.pendingAvailablePlugins.delete(reqId);
        reject(new Error('Transport disconnected'));
      }
    });
  }

  async loadPlugin(
    track: TrackId,
    slot: number,
    pluginIndex: number,
    pluginName: string,
  ): Promise<void> {
    const reqId = this.nextReqId++;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRackOp.delete(reqId);
        reject(new Error(`wmsd_load_plugin timed out (req_id=${reqId})`));
      }, Math.max(this.rpcTimeoutMs, 6500));
      this.pendingRackOp.set(reqId, { resolve, reject, timer });
      const sent = this.transport.sendWmsdLoadPlugin(reqId, track, slot, pluginIndex, pluginName);
      if (!sent) {
        clearTimeout(timer);
        this.pendingRackOp.delete(reqId);
        reject(new Error('Transport disconnected'));
      }
    });
    this.invalidateSlotCache(track, slot);
  }

  async removePlugin(track: TrackId, slot: number): Promise<void> {
    const reqId = this.nextReqId++;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRackOp.delete(reqId);
        reject(new Error(`wmsd_remove_plugin timed out (req_id=${reqId})`));
      }, Math.max(this.rpcTimeoutMs, 4500));
      this.pendingRackOp.set(reqId, { resolve, reject, timer });
      const sent = this.transport.sendWmsdRemovePlugin(reqId, track, slot);
      if (!sent) {
        clearTimeout(timer);
        this.pendingRackOp.delete(reqId);
        reject(new Error('Transport disconnected'));
      }
    });
    this.invalidateSlotCache(track, slot);
  }

  private invalidateSlotCache(track: TrackId, slot: number): void {
    const sk = pluginSlotKey(track, slot);
    this.pluginParams.delete(sk);
    this.pluginDisabledParams.delete(sk);
    this.pluginParamSubSeq.delete(sk);
    this.pluginParamAlgStates.delete(sk);
    const metaItems: WmsdQueryItem[] = [0, 1, 3, 4, 6].map((cid) => ({
      tt: track.track_type,
      track: track.index,
      group: 4,
      sec_type: slot,
      sec_idx: -1,
      cid,
      mode: 0,
    }));
    this.batchGet(metaItems).catch(() => {});
    this.bumpVersion();
  }

  setSubscribedPluginGraph(track: TrackId | null, slot: number | null): void {
    this.transport.setSubscribedPluginGraph(track, slot);
  }

  addPluginGraphListener(fn: (frame: PluginGraphFrame) => void): () => void {
    return this.transport.addPluginGraphListener(fn);
  }

  setValue(addr: WmsdAddr, value: number, mode = 0): Promise<WmsdValueEntry> {
    const norm = normalizeWmsdAddr(addr);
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
    this.bumpVersion();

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
    this.bumpVersion();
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
    const entry = this.pluginParams.get(slotKey)?.params.find((p) => p.param_idx === norm.sec_idx);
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
    this.bumpVersion();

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
    this.bumpVersion();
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
      if (isAsyncPluginParamAddr(flight.norm)) {
        // LV1 synchronous readback inside exec_wmsd_set lags by 1 plugin tick (~42ms).
        // Never overwrite the newly accepted value with the stale pre-write readback;
        // instead reconcile authoritatively once gesture + settle window complete.
        this.pendingReconcileAddrs.set(key, flight.norm);
        if (!this.activeGestureKeys.has(key)) {
          this.bumpReconcileTimer();
        }
      } else if (!this.activeGestureKeys.has(key)) {
        const changed = this.ingestValueEntries([entry]);
        if (changed) this.bumpVersion();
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
    const reqId = this.allocReqId();
    return new Promise<WmsdValueEntry[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBatch.delete(reqId);
        reject(new Error(`wmsd_batch_get timed out (req_id=${reqId})`));
      }, this.rpcTimeoutMs);
      this.pendingBatch.set(reqId, { resolve, reject, timer });
      const sent = this.transport.sendWmsdBatchGet(reqId, items);
      if (!sent) {
        clearTimeout(timer);
        this.pendingBatch.delete(reqId);
        reject(new Error('Transport disconnected'));
      }
    });
  }

  private sendBatchPropsChunk(addrs: WmsdNormalizedAddr[]): Promise<WmsdPropsEntry[]> {
    const reqId = this.allocReqId();
    return new Promise<WmsdPropsEntry[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingProps.delete(reqId);
        reject(new Error(`wmsd_batch_get_props timed out (req_id=${reqId})`));
      }, this.rpcTimeoutMs);
      this.pendingProps.set(reqId, { resolve, reject, timer });
      const sent = this.transport.sendWmsdBatchGetProps(reqId, addrs);
      if (!sent) {
        clearTimeout(timer);
        this.pendingProps.delete(reqId);
        reject(new Error('Transport disconnected'));
      }
    });
  }

  private allocReqId(): number {
    const id = this.nextReqId;
    this.nextReqId = (this.nextReqId + 1) >>> 0 || 1;
    return id;
  }

  private bumpVersion(): void {
    this.version += 1;
    for (const fn of this.versionListeners) {
      fn();
    }
  }

  private syncSubscriptions(force: boolean): void {
    const merged = mergeSubscriptions(this.subsByOwner);
    const sig = subscriptionSignature(merged);
    if (!force && sig === this.lastMergedSubSig) return;
    this.lastMergedSubSig = sig;
    this.transport.sendWmsdSubscribe(merged);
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
    for (const [id, p] of this.pendingBatch) {
      clearTimeout(p.timer);
      this.pendingBatch.delete(id);
      p.reject(err);
    }
    for (const [id, p] of this.pendingProps) {
      clearTimeout(p.timer);
      this.pendingProps.delete(id);
      p.reject(err);
    }
    for (const [id, p] of this.pendingPluginParams) {
      clearTimeout(p.timer);
      this.pendingPluginParams.delete(id);
      p.reject(err);
    }
    for (const [id, p] of this.pendingPluginPresets) {
      clearTimeout(p.timer);
      this.pendingPluginPresets.delete(id);
      p.reject(err);
    }
    for (const [id, p] of this.pendingPresetAction) {
      clearTimeout(p.timer);
      this.pendingPresetAction.delete(id);
      p.reject(err);
    }
    for (const [id, p] of this.pendingDisabledParams) {
      clearTimeout(p.timer);
      this.pendingDisabledParams.delete(id);
      p.reject(err);
    }
    for (const [id, p] of this.pendingAvailablePlugins) {
      clearTimeout(p.timer);
      this.pendingAvailablePlugins.delete(id);
      p.reject(err);
    }
    for (const [id, p] of this.pendingRackOp) {
      clearTimeout(p.timer);
      this.pendingRackOp.delete(id);
      p.reject(err);
    }
    for (const [k, t] of this.disabledRefreshTimers) {
      clearTimeout(t);
      this.disabledRefreshTimers.delete(k);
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
      this.bumpVersion();
    }
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  private ingestValueEntries(entries: WmsdValueEntry[]): boolean {
    let changed = false;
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
        changed = true;
      }
    }
    return changed;
  }

  private syncPluginParamEntry(addr: WmsdNormalizedAddr, value: number, text: string): void {
    if (addr.group !== 4 || addr.cid !== 11 || addr.sec_type < 0 || addr.sec_idx < 0) return;
    const slotKey = pluginSlotKey({ track_type: addr.tt, index: addr.track }, addr.sec_type);
    const cached = this.pluginParams.get(slotKey);
    if (!cached) return;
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
    this.pluginParams.set(slotKey, {
      ...cached,
      params: nextParams,
      updatedAt: Date.now(),
    });
  }

  private handleServerMsg(msg: ServerReliableMsg): void {
    if (this.destroyed) return;
    switch (msg.type) {
      case 'wmsd_batch_result': {
        const safeEntries = msg.entries.filter((e) => {
          const k = wmsdKey(e);
          return (
            !this.activeGestureKeys.has(k) &&
            !this.inFlightSetByKey.has(k) &&
            !this.queuedSetByKey.has(k)
          );
        });
        const changed = safeEntries.length > 0 && this.ingestValueEntries(safeEntries);
        if (changed) this.bumpVersion();
        const p = this.pendingBatch.get(msg.req_id);
        if (p) {
          clearTimeout(p.timer);
          this.pendingBatch.delete(msg.req_id);
          p.resolve(msg.entries);
        }
        break;
      }
      case 'wmsd_props_result': {
        let changed = false;
        for (const e of msg.entries) {
          const key = wmsdKey(e);
          this.props.set(key, e);
          changed = true;
        }
        if (changed) this.bumpVersion();
        const p = this.pendingProps.get(msg.req_id);
        if (p) {
          clearTimeout(p.timer);
          this.pendingProps.delete(msg.req_id);
          p.resolve(msg.entries);
        }
        break;
      }
      case 'wmsd_plugin_params': {
        const now = Date.now();
        const disabledSet = new Set<string>(msg.disabled_params ?? []);
        const subSeqMap = new Map<string, number>(
          Object.entries(msg.param_sub_seq ?? {}),
        );
        const algStatesMap = new Map<string, number>(
          Object.entries(msg.param_alg_states ?? {}),
        );
        const imageIdxMap = new Map<string, number>(
          Object.entries(msg.param_image_idx ?? {}),
        );
        const slotKey = pluginSlotKey(msg.track, msg.slot);
        const snap: CachedPluginParams = {
          track: msg.track,
          slot: msg.slot,
          pluginName: msg.plugin_name,
          subcomp: msg.subcomp,
          params: msg.params,
          disabledParams: disabledSet,
          paramSubSeq: subSeqMap,
          updatedAt: now,
        };
        this.pluginParams.set(slotKey, snap);
        this.pluginDisabledParams.set(slotKey, disabledSet);
        this.pluginParamSubSeq.set(slotKey, subSeqMap);
        this.pluginParamAlgStates.set(slotKey, algStatesMap);
        this.pluginParamImageIdx.set(slotKey, imageIdxMap);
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
        this.bumpVersion();
        const p = this.pendingPluginParams.get(msg.req_id);
        if (p) {
          clearTimeout(p.timer);
          this.pendingPluginParams.delete(msg.req_id);
          p.resolve(snap);
        }
        break;
      }
      case 'wmsd_plugin_disabled_params': {
        if (msg.supported) {
          const slotKey = pluginSlotKey(msg.track, msg.slot);
          const nextSet = new Set<string>(msg.disabled_params);
          const prevSet = this.pluginDisabledParams.get(slotKey);
          let changed = !prevSet || prevSet.size !== nextSet.size;
          if (!changed && prevSet) {
            for (const nm of nextSet) {
              if (!prevSet.has(nm)) {
                changed = true;
                break;
              }
            }
          }
          const nextSubSeq = new Map<string, number>(
            Object.entries(msg.param_sub_seq ?? {}),
          );
          const prevSubSeq = this.pluginParamSubSeq.get(slotKey);
          if (!changed) {
            if (!prevSubSeq || prevSubSeq.size !== nextSubSeq.size) {
              changed = true;
            } else {
              for (const [k, v] of nextSubSeq) {
                if (prevSubSeq.get(k) !== v) {
                  changed = true;
                  break;
                }
              }
            }
          }
          const nextAlgStates = new Map<string, number>(
            Object.entries(msg.param_alg_states ?? {}),
          );
          const prevAlgStates = this.pluginParamAlgStates.get(slotKey);
          if (!changed) {
            if (!prevAlgStates || prevAlgStates.size !== nextAlgStates.size) {
              changed = true;
            } else {
              for (const [k, v] of nextAlgStates) {
                const pv = prevAlgStates.get(k);
                if (pv === undefined || Math.abs(pv - v) > 1e-4) {
                  changed = true;
                  break;
                }
              }
            }
          }
          const nextImageIdx = new Map<string, number>(
            Object.entries(msg.param_image_idx ?? {}),
          );
          const prevImageIdx = this.pluginParamImageIdx.get(slotKey);
          if (!changed) {
            if (!prevImageIdx || prevImageIdx.size !== nextImageIdx.size) {
              changed = true;
            } else {
              for (const [k, v] of nextImageIdx) {
                if (prevImageIdx.get(k) !== v) {
                  changed = true;
                  break;
                }
              }
            }
          }
          this.pluginDisabledParams.set(slotKey, nextSet);
          this.pluginParamSubSeq.set(slotKey, nextSubSeq);
          this.pluginParamAlgStates.set(slotKey, nextAlgStates);
          this.pluginParamImageIdx.set(slotKey, nextImageIdx);
          const cached = this.pluginParams.get(slotKey);
          if (cached) {
            cached.disabledParams = nextSet;
            cached.paramSubSeq = nextSubSeq;
          }
          if (changed) this.bumpVersion();
        }
        const p = this.pendingDisabledParams.get(msg.req_id);
        if (p) {
          clearTimeout(p.timer);
          this.pendingDisabledParams.delete(msg.req_id);
          p.resolve(msg.disabled_params);
        }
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
        if (msg.ok) {
          this.scheduleDisabledParamsRefresh(msg.track, msg.slot, 120);
        }
        const p = this.pendingPresetAction.get(msg.req_id);
        if (p) {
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
        for (const flight of this.inFlightSetByKey.values()) {
          clearTimeout(flight.timer);
          const reqId = flight.reqId;
          flight.timer = setTimeout(() => {
            this.finishInFlightSet(reqId, false, null, `wmsd_set timed out (req_id=${reqId})`);
          }, 65_000);
        }
        this.bumpVersion();
        break;
      }
      case 'dialog_dismiss': {
        if (this.activeDialog && this.activeDialog.dialog_id === msg.dialog_id) {
          this.activeDialog = null;
          this.bumpVersion();
        }
        break;
      }
      case 'wmsd_set_result': {
        this.finishInFlightSet(msg.req_id, msg.ok, msg.entry, msg.error);
        break;
      }
      case 'wmsd_changed': {
        const filtered = msg.events.filter((e) => {
          const k = wmsdKey(e);
          return (
            !this.activeGestureKeys.has(k) &&
            !this.inFlightSetByKey.has(k) &&
            !this.queuedSetByKey.has(k) &&
            !this.pendingReconcileAddrs.has(k)
          );
        });
        if (filtered.length > 0) {
          const changed = this.ingestValueEntries(filtered);
          for (const e of filtered) {
            if (e.group === 4 && e.cid === 11 && e.sec_type >= 0 && e.sec_type < 8) {
              this.scheduleDisabledParamsRefresh(
                { track_type: e.tt, index: e.track },
                e.sec_type,
                65,
              );
            }
          }
          if (changed) this.bumpVersion();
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

/** Re-render whenever `WmsdClientStore` cache changes. */
export function useWmsdStoreVersion(store: WmsdClientStore | null): number {
  return useSyncExternalStore(
    useCallback(
      (onStoreChange) => (store ? store.subscribeVersion(onStoreChange) : NOOP_UNSUB),
      [store],
    ),
    useCallback(() => (store ? store.getVersion() : 0), [store]),
    () => 0,
  );
}

export interface UseWmsdBatchResult {
  values: Map<string, WmsdCachedValue>;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

/**
 * Fetch a batch of WMSD addresses on mount/change/reconnect, optionally subscribing
 * to live `wmsd_changed` updates under `subKey` (reference-counted).
 */
export function useWmsdBatch(
  store: WmsdClientStore | null,
  items: WmsdQueryItem[],
  subKey?: string,
): UseWmsdBatchResult {
  const hookId = useId();
  const version = useWmsdStoreVersion(store);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const itemsSig = useMemo(
    () => items.map((it) => `${wmsdKey(it)}@${it.mode ?? 0}`).join('|'),
    [items],
  );

  const stableItems = useMemo(
    () => items.map((it) => ({ ...normalizeWmsdAddr(it), mode: it.mode ?? 0 })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [itemsSig],
  );

  // Reference-counted live subscription derived from queried items
  useEffect(() => {
    if (!store || !subKey || stableItems.length === 0) return;
    const tracksMap = new Map<string, TrackId>();
    const groupSet = new Set<number>();
    for (const it of stableItems) {
      const t: TrackId = { track_type: it.tt, index: it.track };
      tracksMap.set(trackKey(t), t);
      groupSet.add(it.group);
    }
    return store.subscribe(`${subKey}:${hookId}`, [
      {
        tracks: Array.from(tracksMap.values()),
        groups: Array.from(groupSet),
      },
    ]);
  }, [store, subKey, hookId, stableItems]);

  // Initial fetch + reconnect re-fetch
  useEffect(() => {
    if (!store || stableItems.length === 0) return;
    let cancelled = false;
    const run = () => {
      if (!store.isConnected()) return;
      setLoading(true);
      store
        .batchGet(stableItems)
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
  }, [store, stableItems, refreshTick]);

  const values = useMemo(() => {
    const out = new Map<string, WmsdCachedValue>();
    if (!store) return out;
    for (const it of stableItems) {
      const k = wmsdKey(it);
      const cached = store.getCachedValue(it);
      if (cached) out.set(k, cached);
    }
    return out;
    // version intentionally triggers recompute when cache updates
  }, [store, stableItems, version]);

  const refresh = useCallback(() => setRefreshTick((n) => n + 1), []);

  return { values, loading, error, refresh };
}

export interface UsePluginParamsResult {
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
  const version = useWmsdStoreVersion(store);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const tt = track?.track_type ?? -1;
  const idx = track?.index ?? -1;
  const valid = store !== null && tt >= 0 && idx >= 0 && slot !== null && slot >= 0 && slot < 8;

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
  }, [valid, store, tt, idx, slot, refreshTick]);

  const data = useMemo(() => {
    if (!valid || !store || slot === null) return null;
    return store.getCachedPluginParams({ track_type: tt, index: idx }, slot) ?? null;
  }, [valid, store, tt, idx, slot, version]);

  const refresh = useCallback(() => setRefreshTick((n) => n + 1), []);

  return { data, loading, error, refresh };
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
