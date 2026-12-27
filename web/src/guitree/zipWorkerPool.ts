import type { SpriteDims, SpriteZipSource } from './zipStore';

export interface WorkerSpriteMeta {
  key: string;
  kind: SpriteZipSource;
  mime: string;
  dims: SpriteDims | null;
  offset: number;
  length: number;
}

export interface WorkerUnpackResult {
  packed: ArrayBuffer;
  entries: WorkerSpriteMeta[];
}

interface WorkerArchiveInput {
  buf: ArrayBuffer;
  kind: SpriteZipSource;
}

type WorkerResponse =
  | { id: number; ok: true; packed: ArrayBuffer; entries: WorkerSpriteMeta[] }
  | { id: number; ok: false; fallback: true; archives: WorkerArchiveInput[] }
  | { id: number; ok: false; fallback?: false; error: string };

const WORKER_SOURCE = `
'use strict';
const decoder = new TextDecoder('utf-8');

function parseImageHeaderDims(bytes) {
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const w = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    const h = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    if (w > 0 && h > 0) return { w, h };
    return null;
  }
  if (
    bytes.length >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const c0 = bytes[12];
    const c1 = bytes[13];
    const c2 = bytes[14];
    const c3 = bytes[15];
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38) {
      if (c3 === 0x20 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        const w = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
        const h = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
        if (w > 0 && h > 0) return { w, h };
      } else if (c3 === 0x4c && bytes[20] === 0x2f) {
        const b0 = bytes[21];
        const b1 = bytes[22];
        const b2 = bytes[23];
        const b3 = bytes[24];
        const w = 1 + (b0 | ((b1 & 0x3f) << 8));
        const h = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
        if (w > 0 && h > 0) return { w, h };
      } else if (c3 === 0x58) {
        const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        if (w > 0 && h > 0) return { w, h };
      }
    }
  }
  return null;
}

function findEocd(u8, dv) {
  const minPos = Math.max(0, u8.length - 65557);
  for (let pos = u8.length - 22; pos >= minPos; pos--) {
    if (
      u8[pos] === 0x50 &&
      u8[pos + 1] === 0x4b &&
      u8[pos + 2] === 0x05 &&
      u8[pos + 3] === 0x06
    ) {
      const commentLen = dv.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === u8.length) {
        return pos;
      }
    }
  }
  return -1;
}

function collectCentralDir(buf, kind, winners) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  const eocd = findEocd(u8, dv);
  if (eocd < 0) return false;

  const entryCount = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return false;
  }
  if (cdOffset + cdSize > u8.length) return false;

  let p = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) {
      return false;
    }
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const uncompSize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localHeaderOffset = dv.getUint32(p + 42, true);

    if (
      (flags & 1) !== 0 ||
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      return false;
    }

    const relPath = decoder.decode(u8.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;

    if (!relPath || relPath.endsWith('/') || relPath.includes('__MACOSX')) continue;
    const slash = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\\\'));
    const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
    if (!base || base.startsWith('._')) continue;

    const lower = base.toLowerCase();
    let mime = null;
    let stem = base;
    if (lower.endsWith('.webp')) {
      mime = 'image/webp';
      stem = base.slice(0, -5);
    } else if (lower.endsWith('.png')) {
      mime = 'image/png';
      stem = base.slice(0, -4);
    } else {
      continue;
    }

    const key = stem.trim();
    if (!key) continue;
    if (method !== 0 && method !== 8) return false;

    winners.set(key, {
      u8,
      dv,
      method,
      compSize,
      localHeaderOffset,
      mime,
      kind,
    });
  }
  return true;
}

async function inflateRaw(slice) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([slice]).stream().pipeThrough(ds);
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

self.onmessage = async (ev) => {
  const { id, archives } = ev.data;
  try {
    const winners = new Map();
    for (const arch of archives) {
      if (!collectCentralDir(arch.buf, arch.kind, winners)) {
        const transfer = archives.map((a) => a.buf);
        self.postMessage({ id, ok: false, fallback: true, archives }, transfer);
        return;
      }
    }

    const items = Array.from(winners.entries());
    const decoded = new Array(items.length);
    let cursor = 0;
    const WORKERS = 16;

    const run = async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        const [key, item] = items[idx];
        const lho = item.localHeaderOffset;
        if (lho + 30 > item.u8.length || item.dv.getUint32(lho, true) !== 0x04034b50) {
          throw new Error('Bad local header');
        }
        const lhNameLen = item.dv.getUint16(lho + 26, true);
        const lhExtraLen = item.dv.getUint16(lho + 28, true);
        const dataStart = lho + 30 + lhNameLen + lhExtraLen;
        const dataEnd = dataStart + item.compSize;
        if (dataEnd > item.u8.length) {
          throw new Error('Truncated zip entry');
        }
        const rawSlice = item.u8.subarray(dataStart, dataEnd);
        const bytes = item.method === 0 ? rawSlice : await inflateRaw(rawSlice);
        const dims = parseImageHeaderDims(bytes);
        decoded[idx] = { key, kind: item.kind, mime: item.mime, dims, bytes };
      }
    };

    const runners = [];
    const n = Math.min(WORKERS, items.length);
    for (let i = 0; i < n; i++) runners.push(run());
    await Promise.all(runners);

    // Pack all sprite bytes into a single contiguous ArrayBuffer so postMessage transfers
    // exactly 1 object with zero per-sprite Mojo Blob IPC overhead on the main thread.
    let totalLen = 0;
    for (let i = 0; i < decoded.length; i++) {
      totalLen += decoded[i].bytes.byteLength;
    }
    const packed = new Uint8Array(totalLen);
    const entries = new Array(decoded.length);
    let offset = 0;
    for (let i = 0; i < decoded.length; i++) {
      const d = decoded[i];
      packed.set(d.bytes, offset);
      entries[i] = {
        key: d.key,
        kind: d.kind,
        mime: d.mime,
        dims: d.dims,
        offset,
        length: d.bytes.byteLength,
      };
      offset += d.bytes.byteLength;
    }

    self.postMessage({ id, ok: true, packed: packed.buffer, entries }, [packed.buffer]);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
`;

interface PendingJob {
  id: number;
  archives: WorkerArchiveInput[];
  resolve: (res: WorkerUnpackResult | null) => void;
}

class ZipWorkerPool {
  private readonly workers: Worker[] = [];
  private readonly busy = new Set<Worker>();
  private readonly activeJobs = new Map<Worker, PendingJob>();
  private readonly queue: PendingJob[] = [];
  private nextId = 1;
  private workerUrl: string | null = null;
  private disabled = false;

  private ensureInitialized(): boolean {
    if (this.disabled) return false;
    if (this.workers.length > 0) return true;
    if (
      typeof Worker === 'undefined' ||
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof DecompressionStream === 'undefined'
    ) {
      this.disabled = true;
      return false;
    }

    try {
      const blob = new Blob([WORKER_SOURCE], { type: 'text/javascript' });
      this.workerUrl = URL.createObjectURL(blob);
      const count = Math.min(
        4,
        Math.max(2, typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2),
      );
      for (let i = 0; i < count; i++) {
        const w = new Worker(this.workerUrl);
        w.onmessage = (ev: MessageEvent<WorkerResponse>) => this.onWorkerMessage(w, ev.data);
        w.onerror = () => this.onWorkerError(w);
        this.workers.push(w);
      }
      return true;
    } catch {
      this.disabled = true;
      return false;
    }
  }

  private onWorkerMessage(w: Worker, msg: WorkerResponse): void {
    const job = this.activeJobs.get(w);
    this.activeJobs.delete(w);
    this.busy.delete(w);

    if (job) {
      if (msg.ok) {
        job.resolve({ packed: msg.packed, entries: msg.entries });
      } else if (msg.fallback && Array.isArray(msg.archives)) {
        for (let i = 0; i < Math.min(job.archives.length, msg.archives.length); i++) {
          job.archives[i].buf = msg.archives[i].buf;
        }
        job.resolve(null);
      } else {
        job.resolve(null);
      }
    }

    this.pump();
  }

  private onWorkerError(w: Worker): void {
    const job = this.activeJobs.get(w);
    this.activeJobs.delete(w);
    this.busy.delete(w);
    const idx = this.workers.indexOf(w);
    if (idx >= 0) this.workers.splice(idx, 1);
    try {
      w.terminate();
    } catch {
      // ignore
    }
    if (this.workers.length === 0) {
      this.disabled = true;
    }
    if (job) {
      job.resolve(null);
    }
    this.pump();
  }

  private pump(): void {
    while (this.queue.length > 0) {
      const idle = this.workers.find((w) => !this.busy.has(w));
      if (!idle) return;
      const job = this.queue.shift()!;
      this.busy.add(idle);
      this.activeJobs.set(idle, job);
      const transfer = job.archives.map((a) => a.buf);
      idle.postMessage({ id: job.id, archives: job.archives }, transfer);
    }
  }

  unpack(archives: ReadonlyArray<WorkerArchiveInput>): Promise<WorkerUnpackResult | null> {
    if (!this.ensureInitialized()) {
      return Promise.resolve(null);
    }
    const mutable = archives.map((a) => ({ buf: a.buf, kind: a.kind }));
    return new Promise<WorkerUnpackResult | null>((resolve) => {
      this.queue.push({
        id: this.nextId++,
        archives: mutable,
        resolve: (res) => {
          if (!res) {
            for (let i = 0; i < archives.length; i++) {
              (archives[i] as WorkerArchiveInput).buf = mutable[i].buf;
            }
          }
          resolve(res);
        },
      });
      this.pump();
    });
  }
}

const pool = new ZipWorkerPool();

/**
 * Unpack one or more raw ZIP archives (in base->override order) off the main thread
 * using a persistent inline Blob Web Worker pool + native `DecompressionStream`.
 * Returns all decompressed sprite bytes packed into a single transferable `ArrayBuffer`
 * so the main thread incurs zero per-sprite Blob IPC overhead during background preloading.
 */
export function unpackMergedZipsInWorker(
  archives: ReadonlyArray<{ buf: ArrayBuffer; kind: SpriteZipSource }>,
): Promise<WorkerUnpackResult | null> {
  return pool.unpack(archives);
}
