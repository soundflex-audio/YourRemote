import type {
  ClientReliableMsg,
  MeterExtSample,
  MeterSample,
  MixerOp,
  PluginGraphFrame,
  PluginGraphPrimitive,
  ServerReliableMsg,
  TrackId,
  TransportMeta,
  WmsdAddr,
  WmsdQueryItem,
  WmsdSubscription,
} from './types';

export type TransportMode = 'webtransport' | 'websocket' | 'disconnected';
export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting';

export type WmsdServerMsg = Extract<
  ServerReliableMsg,
  | { type: 'wmsd_batch_result' }
  | { type: 'wmsd_props_result' }
  | { type: 'wmsd_plugin_params' }
  | { type: 'wmsd_set_result' }
  | { type: 'wmsd_changed' }
>;

export interface TransportCallbacks {
  onStatusChange: (status: ConnectionStatus, mode: TransportMode) => void;
  onReliableMsg: (msg: ServerReliableMsg) => void;
  onMeterPacket: (samples: MeterSample[], seq: number, droppedTotal: number) => void;
  onExtMeters?: (samples: MeterExtSample[], seq: number, droppedTotal: number) => void;
  onWmsdMsg?: (msg: WmsdServerMsg) => void;
  onRtt: (rttMs: number) => void;
}

const DGRAM_TAG_METERS_V1 = 0x01;
const DGRAM_TAG_METERS_V2 = 0x03;
const DGRAM_TAG_PLUGIN_GRAPH = 0x04;
const METER_V1_ENTRY_BYTES = 8;
const METER_V2_ENTRY_BYTES = 22;

export function decodePluginGraphBinary(u8: Uint8Array): PluginGraphFrame | null {
  if (u8.byteLength < 18 || u8[0] !== DGRAM_TAG_PLUGIN_GRAPH) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const seq = dv.getUint32(1, true);
  const track: TrackId = {
    track_type: dv.getUint8(5),
    index: dv.getUint16(6, true),
  };
  const slot = dv.getUint8(8);
  const frameX = dv.getInt16(9, true);
  const frameY = dv.getInt16(11, true);
  const frameW = dv.getUint16(13, true);
  const frameH = dv.getUint16(15, true);
  const primCount = dv.getUint8(17);
  const fw = Math.max(1, frameW);
  const fh = Math.max(1, frameH);

  let off = 18;
  const primitives: PluginGraphPrimitive[] = [];
  for (let i = 0; i < primCount && off + 8 <= u8.byteLength; i++) {
    const flags = dv.getUint8(off);
    const rgba: [number, number, number, number] = [
      dv.getUint8(off + 1),
      dv.getUint8(off + 2),
      dv.getUint8(off + 3),
      dv.getUint8(off + 4),
    ];
    const strokeWidth = dv.getUint8(off + 5) / 4;
    const ptCount = dv.getUint16(off + 6, true);
    off += 8;
    if (off + ptCount * 4 > u8.byteLength) break;
    const points: Array<[number, number]> = new Array(ptCount);
    for (let j = 0; j < ptCount; j++) {
      const nx = dv.getUint16(off, true) / 65535;
      const ny = dv.getUint16(off + 2, true) / 65535;
      points[j] = [nx * fw, ny * fh];
      off += 4;
    }
    primitives.push({
      isFill: (flags & 1) !== 0,
      strokeWidth,
      rgba,
      points,
    });
  }
  return { seq, track, slot, frameX, frameY, frameW, frameH, primitives };
}

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/**
 * Hard client-side write guard mirroring Rust `is_wmsd_write_allowed`.
 * NEVER allows Mix Buss (`group=0, cid=21`), UI/window groups (`6, 9, 19`),
 * read-only groups (`10, 18`), or plugin UI selection/window (`group=4, cid=9/10`).
 */
export function isWmsdWriteAllowed(addr: WmsdAddr): boolean {
  const secType = addr.sec_type ?? -1;
  const secIdx = addr.sec_idx ?? -1;
  const cid = addr.cid ?? -1;
  switch (addr.group) {
    case 0:
      return cid !== 21;
    case 1:
    case 2:
    case 3:
    case 7:
    case 8:
    case 11:
    case 12:
    case 14:
    case 15:
    case 21:
      return true;
    case 4:
      if (secType < 0 || secType >= 8) return false;
      if (cid === 3 || cid === 4) return secIdx === -1;
      if (cid === 11) return secIdx >= 0;
      return false;
    case 5:
      return secType >= 0;
    case 13:
      return secType === -1 || (secType >= 0 && secType < 12);
    default:
      return false;
  }
}

export interface DecodedMeterPacket {
  version: 1 | 2;
  seq: number;
  samples: MeterSample[];
  extSamples: MeterExtSample[];
}

export function decodeMeterBinary(u8: Uint8Array): DecodedMeterPacket | null {
  if (u8.byteLength < 7) return null;
  const tag = u8[0];
  if (tag !== DGRAM_TAG_METERS_V1 && tag !== DGRAM_TAG_METERS_V2) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const seq = dv.getUint32(1, true);
  const count = dv.getUint16(5, true);
  const samples: MeterSample[] = [];
  const extSamples: MeterExtSample[] = [];
  let off = 7;

  if (tag === DGRAM_TAG_METERS_V1) {
    for (let i = 0; i < count && off + METER_V1_ENTRY_BYTES <= u8.byteLength; i++) {
      const track_type = dv.getUint8(off);
      const index = dv.getUint16(off + 1, true);
      const dbL = dv.getInt16(off + 3, true) / 10;
      const dbR = dv.getInt16(off + 5, true) / 10;
      const flags = dv.getUint8(off + 7);
      off += METER_V1_ENTRY_BYTES;
      const clipL = (flags & 1) !== 0;
      const clipR = (flags & 2) !== 0;
      const track: TrackId = { track_type, index };
      samples.push({ track, dbL, dbR, clipL, clipR });
      extSamples.push({
        track,
        dbL,
        dbR,
        clipL,
        clipR,
        inL: -144,
        inR: -144,
        inClipL: false,
        inClipR: false,
        gateGr: 0,
        compGr: 0,
        limGr: 0,
        combGr: 0,
        automixGr: 0,
      });
    }
    return { version: 1, seq, samples, extSamples };
  }

  for (let i = 0; i < count && off + METER_V2_ENTRY_BYTES <= u8.byteLength; i++) {
    const track_type = dv.getUint8(off);
    const index = dv.getUint16(off + 1, true);
    const dbL = dv.getInt16(off + 3, true) / 10;
    const dbR = dv.getInt16(off + 5, true) / 10;
    const inL = dv.getInt16(off + 7, true) / 10;
    const inR = dv.getInt16(off + 9, true) / 10;
    const gateGr = dv.getInt16(off + 11, true) / 10;
    const compGr = dv.getInt16(off + 13, true) / 10;
    const limGr = dv.getInt16(off + 15, true) / 10;
    const combGr = dv.getInt16(off + 17, true) / 10;
    const automixGr = dv.getInt16(off + 19, true) / 10;
    const flags = dv.getUint8(off + 21);
    off += METER_V2_ENTRY_BYTES;
    const clipL = (flags & 1) !== 0;
    const clipR = (flags & 2) !== 0;
    const inClipL = (flags & 4) !== 0;
    const inClipR = (flags & 8) !== 0;
    const track: TrackId = { track_type, index };
    samples.push({ track, dbL, dbR, clipL, clipR });
    extSamples.push({
      track,
      dbL,
      dbR,
      clipL,
      clipR,
      inL,
      inR,
      inClipL,
      inClipR,
      gateGr,
      compGr,
      limGr,
      combGr,
      automixGr,
    });
  }
  return { version: 2, seq, samples, extSamples };
}

function isWmsdServerMsg(msg: ServerReliableMsg): msg is WmsdServerMsg {
  return (
    msg.type === 'wmsd_batch_result' ||
    msg.type === 'wmsd_props_result' ||
    msg.type === 'wmsd_plugin_params' ||
    msg.type === 'wmsd_set_result' ||
    msg.type === 'wmsd_changed'
  );
}

export class YourRemoteTransport {
  private destroyed = false;
  private cmdSeq = 1;
  private lastSeq = 0;
  private droppedTotal = 0;
  private reconnectDelayMs = 500;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private activeClose: (() => void) | null = null;
  private sendRaw: ((msg: ClientReliableMsg) => void) | null = null;
  private subscribedMeters: TrackId[] = [];
  private useExtMeters = false;
  private wmsdSubs: WmsdSubscription[] = [];
  private pluginGraphSub: { track: TrackId; slot: number } | null = null;
  private generation = 0;
  private statusListeners = new Set<(status: ConnectionStatus, mode: TransportMode) => void>();
  private reliableListeners = new Set<(msg: ServerReliableMsg) => void>();
  private extMeterListeners = new Set<
    (samples: MeterExtSample[], seq: number, droppedTotal: number) => void
  >();
  private pluginGraphListeners = new Set<(frame: PluginGraphFrame) => void>();

  private readonly cb: TransportCallbacks;

  constructor(cb: TransportCallbacks) { this.cb = cb; }

  isConnected(): boolean {
    return this.sendRaw !== null;
  }

  addStatusListener(fn: (status: ConnectionStatus, mode: TransportMode) => void): () => void {
    this.statusListeners.add(fn);
    return () => {
      this.statusListeners.delete(fn);
    };
  }

  addReliableListener(fn: (msg: ServerReliableMsg) => void): () => void {
    this.reliableListeners.add(fn);
    return () => {
      this.reliableListeners.delete(fn);
    };
  }

  addExtMeterListener(
    fn: (samples: MeterExtSample[], seq: number, droppedTotal: number) => void,
  ): () => void {
    this.extMeterListeners.add(fn);
    return () => {
      this.extMeterListeners.delete(fn);
    };
  }

  addPluginGraphListener(fn: (frame: PluginGraphFrame) => void): () => void {
    this.pluginGraphListeners.add(fn);
    return () => {
      this.pluginGraphListeners.delete(fn);
    };
  }

  setSubscribedPluginGraph(track: TrackId | null, slot: number | null): void {
    this.pluginGraphSub = track && slot !== null && slot >= 0 && slot < 8 ? { track, slot } : null;
    if (this.sendRaw) {
      this.sendRaw({
        type: 'subscribe_plugin_graph',
        track: this.pluginGraphSub?.track ?? null,
        slot: this.pluginGraphSub?.slot ?? null,
      });
    }
  }

  sendWmsdListAvailablePlugins(req_id: number, track: TrackId, slot: number): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'wmsd_list_available_plugins', req_id, track, slot });
    return true;
  }

  sendWmsdLoadPlugin(
    req_id: number,
    track: TrackId,
    slot: number,
    plugin_index: number,
    plugin_name: string,
  ): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({
      type: 'wmsd_load_plugin',
      req_id,
      track,
      slot,
      plugin_index,
      plugin_name,
    });
    return true;
  }

  sendWmsdRemovePlugin(req_id: number, track: TrackId, slot: number): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'wmsd_remove_plugin', req_id, track, slot });
    return true;
  }

  sendDialogReply(dialog_id: number, result: number): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'dialog_reply', dialog_id, result });
    return true;
  }

  start(): void {
    this.destroyed = false;
    this.connect();
    this.pingTimer = window.setInterval(() => {
      if (this.sendRaw) {
        this.sendRaw({ type: 'ping', ts_ms: Math.round(performance.now()) });
      }
    }, 2000);
  }

  destroy(): void {
    this.destroyed = true;
    this.generation++;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.closeActive();
  }

  setSubscribedMeters(tracks: TrackId[]): void {
    this.subscribedMeters = tracks;
    this.useExtMeters = false;
    if (this.sendRaw) {
      this.sendRaw({ type: 'subscribe_meters', tracks });
    }
  }

  sendSubscribeExtMeters(tracks: TrackId[]): void {
    this.subscribedMeters = tracks;
    this.useExtMeters = true;
    if (this.sendRaw) {
      this.sendRaw({ type: 'subscribe_ext_meters', tracks });
    }
  }

  sendWmsdBatchGet(req_id: number, items: WmsdQueryItem[]): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'wmsd_batch_get', req_id, items });
    return true;
  }

  sendWmsdBatchGetProps(req_id: number, addrs: WmsdAddr[]): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'wmsd_batch_get_props', req_id, addrs });
    return true;
  }

  sendWmsdEnumPluginParams(req_id: number, track: TrackId, slot: number): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'wmsd_enum_plugin_params', req_id, track, slot });
    return true;
  }

  sendWmsdGetPluginPresets(req_id: number, track: TrackId, slot: number): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'wmsd_get_plugin_presets', req_id, track, slot });
    return true;
  }

  sendWmsdGetPluginDisabledParams(req_id: number, track: TrackId, slot: number): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'wmsd_get_plugin_disabled_params', req_id, track, slot });
    return true;
  }

  sendWmsdSetPluginAlgParam(
    req_id: number,
    track: TrackId,
    slot: number,
    param_name: string,
    real_world: number,
  ): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({
      type: 'wmsd_set_plugin_alg_param',
      req_id,
      track,
      slot,
      param_name,
      real_world,
    });
    return true;
  }

  sendWmsdGetPluginGraphData(req_id: number, track: TrackId, slot: number): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'wmsd_get_plugin_graph_data', req_id, track, slot });
    return true;
  }

  sendWmsdPluginPresetAction(
    req_id: number,
    track: TrackId,
    slot: number,
    action: import('./types').PluginPresetAction,
  ): boolean {
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'wmsd_plugin_preset_action', req_id, track, slot, ...action });
    return true;
  }

  sendWmsdSet(
    req_id: number,
    addr: WmsdAddr,
    value?: number | null,
    text?: string | null,
    mode = 0,
  ): boolean {
    if (!isWmsdWriteAllowed(addr)) {
      return false;
    }
    if (value !== undefined && value !== null && !Number.isFinite(value)) {
      return false;
    }
    if ((value === undefined || value === null) && (text === undefined || text === null)) {
      return false;
    }
    if (!this.sendRaw) return false;
    this.sendRaw({
      type: 'wmsd_set',
      req_id,
      addr: {
        tt: addr.tt,
        track: addr.track,
        group: addr.group,
        sec_type: addr.sec_type ?? -1,
        sec_idx: addr.sec_idx ?? -1,
        cid: addr.cid ?? -1,
      },
      mode,
      value: value ?? null,
      text: text ?? null,
    });
    return true;
  }

  sendWmsdSubscribe(subs: WmsdSubscription[]): boolean {
    this.wmsdSubs = subs;
    if (!this.sendRaw) return false;
    this.sendRaw({ type: 'wmsd_subscribe', subs });
    return true;
  }

  sendCommand(op: MixerOp): number | null {
    if (!this.sendRaw) return null;
    const cmd_id = this.cmdSeq++;
    this.sendRaw({ type: 'command', cmd_id, op });
    return cmd_id;
  }

  requestSync(): void {
    if (this.sendRaw) {
      this.sendRaw({ type: 'sync', last_rev: null });
    }
  }

  private closeActive(): void {
    this.sendRaw = null;
    if (this.activeClose) {
      try {
        this.activeClose();
      } catch {
        // ignore close errors
      }
      this.activeClose = null;
    }
  }

  private emitStatus(status: ConnectionStatus, mode: TransportMode): void {
    this.cb.onStatusChange(status, mode);
    for (const fn of this.statusListeners) {
      fn(status, mode);
    }
  }

  private replaySubscriptions(): void {
    if (!this.sendRaw) return;
    if (this.subscribedMeters.length > 0) {
      if (this.useExtMeters) {
        this.sendRaw({ type: 'subscribe_ext_meters', tracks: this.subscribedMeters });
      } else {
        this.sendRaw({ type: 'subscribe_meters', tracks: this.subscribedMeters });
      }
    }
    if (this.wmsdSubs.length > 0) {
      this.sendRaw({ type: 'wmsd_subscribe', subs: this.wmsdSubs });
    }
    if (this.pluginGraphSub) {
      this.sendRaw({
        type: 'subscribe_plugin_graph',
        track: this.pluginGraphSub.track,
        slot: this.pluginGraphSub.slot,
      });
    }
  }

  private scheduleReconnect(gen: number): void {
    if (this.destroyed || gen !== this.generation) return;
    this.closeActive();
    this.emitStatus('reconnecting', 'disconnected');
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(3000, Math.round(this.reconnectDelayMs * 1.6));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.destroyed && gen === this.generation) {
        this.connect();
      }
    }, delay);
  }

  private handleMeterBytes(u8: Uint8Array): void {
    if (u8.byteLength >= 18 && u8[0] === DGRAM_TAG_PLUGIN_GRAPH) {
      const frame = decodePluginGraphBinary(u8);
      if (frame) {
        for (const fn of this.pluginGraphListeners) {
          fn(frame);
        }
      }
      return;
    }
    const decoded = decodeMeterBinary(u8);
    if (!decoded) return;
    if (this.lastSeq > 0 && decoded.seq > this.lastSeq + 1) {
      this.droppedTotal += decoded.seq - this.lastSeq - 1;
    }
    if (decoded.seq > this.lastSeq || this.lastSeq - decoded.seq > 1000) {
      this.lastSeq = decoded.seq;
    }
    this.cb.onMeterPacket(decoded.samples, decoded.seq, this.droppedTotal);
    if (this.cb.onExtMeters) {
      this.cb.onExtMeters(decoded.extSamples, decoded.seq, this.droppedTotal);
    }
    for (const fn of this.extMeterListeners) {
      fn(decoded.extSamples, decoded.seq, this.droppedTotal);
    }
  }

  private handleReliable(msg: ServerReliableMsg): void {
    if (msg.type === 'pong') {
      const rtt = Math.max(0, performance.now() - msg.ts_ms);
      this.cb.onRtt(rtt);
    }
    this.cb.onReliableMsg(msg);
    if (this.cb.onWmsdMsg && isWmsdServerMsg(msg)) {
      this.cb.onWmsdMsg(msg);
    }
    for (const fn of this.reliableListeners) {
      fn(msg);
    }
  }

  private async connect(): Promise<void> {
    const gen = ++this.generation;
    this.emitStatus('connecting', 'disconnected');

    let meta: TransportMeta;
    try {
      const res = await fetch('/api/transport', { cache: 'no-store' });
      meta = (await res.json()) as TransportMeta;
    } catch {
      this.scheduleReconnect(gen);
      return;
    }

    if (this.destroyed || gen !== this.generation) return;

    // Always prefer WebTransport (QUIC reliable stream + unreliable datagrams); fall back to WSS automatically.
    if (
      typeof (window as unknown as { WebTransport?: unknown }).WebTransport === 'function' &&
      window.isSecureContext
    ) {
      const ok = await this.tryWebTransport(meta, gen);
      if (ok) return;
    }
    if (this.destroyed || gen !== this.generation) return;
    this.connectWebSocket(meta, gen);
  }

  private async tryWebTransport(meta: TransportMeta, gen: number): Promise<boolean> {
    try {
      const WtCtor = (window as unknown as {
        WebTransport: new (
          url: string,
          opts: { serverCertificateHashes: { algorithm: string; value: Uint8Array }[] },
        ) => {
          ready: Promise<void>;
          closed: Promise<unknown>;
          close: () => void;
          createBidirectionalStream: () => Promise<{
            readable: ReadableStream<Uint8Array>;
            writable: WritableStream<Uint8Array>;
          }>;
          datagrams: { readable: ReadableStream<Uint8Array> };
        };
      }).WebTransport;

      const wtHost =
        meta.port && Number(location.port) !== meta.port
          ? `${location.hostname}:${meta.port}`
          : location.host;
      const wt = new WtCtor(`https://${wtHost}${meta.wt_path}`, {
        serverCertificateHashes: [
          {
            algorithm: 'sha-256',
            value: base64ToUint8Array(meta.cert_sha256_b64),
          },
        ],
      });
      await wt.ready;
      if (this.destroyed || gen !== this.generation) {
        wt.close();
        return true;
      }

      const bi = await wt.createBidirectionalStream();
      const writer = bi.writable.getWriter();
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();

      this.reconnectDelayMs = 500;
      this.activeClose = () => wt.close();
      this.sendRaw = (msg) => {
        writer.write(encoder.encode(JSON.stringify(msg) + '\n')).catch(() => {});
      };
      this.emitStatus('connected', 'webtransport');
      this.replaySubscriptions();

      (async () => {
        const reader = bi.readable.getReader();
        let buf = '';
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line) {
                this.handleReliable(JSON.parse(line) as ServerReliableMsg);
              }
            }
          }
        } catch {
          // stream ended
        }
        this.scheduleReconnect(gen);
      })();

      (async () => {
        const dReader = wt.datagrams.readable.getReader();
        try {
          while (true) {
            const { value, done } = await dReader.read();
            if (done) break;
            this.handleMeterBytes(value);
          }
        } catch {
          // datagram reader closed
        }
      })();

      wt.closed.then(() => this.scheduleReconnect(gen)).catch(() => this.scheduleReconnect(gen));
      return true;
    } catch {
      return false;
    }
  }

  private connectWebSocket(meta: TransportMeta, gen: number): void {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}${meta.ws_path}`);
    ws.binaryType = 'arraybuffer';
    this.activeClose = () => ws.close();

    ws.onopen = () => {
      if (this.destroyed || gen !== this.generation) {
        ws.close();
        return;
      }
      this.reconnectDelayMs = 500;
      this.sendRaw = (msg) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(msg));
        }
      };
      this.emitStatus('connected', 'websocket');
      this.replaySubscriptions();
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          this.handleReliable(JSON.parse(ev.data) as ServerReliableMsg);
        } catch {
          // ignore malformed json
        }
      } else if (ev.data instanceof ArrayBuffer) {
        this.handleMeterBytes(new Uint8Array(ev.data));
      }
    };

    ws.onerror = () => {
      // onclose will trigger reconnect
    };

    ws.onclose = () => {
      this.scheduleReconnect(gen);
    };
  }
}
