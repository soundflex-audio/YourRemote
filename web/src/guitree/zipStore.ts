import JSZip from 'jszip';
import { unpackMergedZipsInWorker } from './zipWorkerPool';

export type AssetScope = 'overview' | 'emo-track' | 'plugins';

export interface BundleAssetEntry {
  scope: AssetScope;
  name: string;
  has_webp_zip: boolean;
  has_png_zip: boolean;
  has_gui_xml: boolean;
  has_param_xml: boolean;
  has_skin_xml?: boolean;
  page_tables: string[];
  has_info_xml: boolean;
  webp_bytes: number;
  png_bytes: number;
  subcomps?: string[];
  aliases?: string[];
}

export interface AssetCatalog {
  overview_available: boolean;
  emo_track_available: boolean;
  plugins_available: boolean;
  bundles: BundleAssetEntry[];
}

export type SpriteZipSource = 'png' | 'webp';

interface RawSpriteSlice {
  bytes: Uint8Array;
  mime: string;
  dims: SpriteDims | null;
}

export interface UnpackedBundle {
  scope: AssetScope;
  name: string;
  /** Lazily populated map from trimmed ResID stem (e.g. "14207") -> Blob object URL */
  sprites: Map<string, string>;
  /** Raw decompressed sprite bytes waiting for lazy Blob URL creation on first render */
  rawSprites: Map<string, RawSpriteSlice>;
  /** Source ZIP kind per ResID ("png" = typically 1x, "webp" = typically 2x Retina) */
  spriteSources: Map<string, SpriteZipSource>;
  /** Total raw zip bytes fetched for this bundle */
  rawBytes: number;
  lastUsedAt: number;
}

const MAX_CACHED_PLUGIN_BUNDLES = 64;

const catalogPromiseRef: { current: Promise<AssetCatalog | null> | null } = { current: null };
let catalogSnapshot: AssetCatalog | null = null;
const entryIndex = new Map<string, BundleAssetEntry>();
const subcompIndex = new Map<string, BundleAssetEntry>();

const unpackedBundles = new Map<string, UnpackedBundle>();
const pinnedBundles = new Set<string>();

export interface SpriteDims {
  w: number;
  h: number;
}

/** Synchronous natural-pixel dimension cache keyed by sprite URL (populated from raw ZIP headers before first render). */
const spriteDimsByUrl = new Map<string, SpriteDims>();

function parseImageHeaderDims(bytes: Uint8Array): SpriteDims | null {
  // PNG: 8-byte signature + IHDR chunk (width u32be @16, height u32be @20)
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
  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X chunk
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
        // Lossy VP8
        const w = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
        const h = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
        if (w > 0 && h > 0) return { w, h };
      } else if (c3 === 0x4c && bytes[20] === 0x2f) {
        // Lossless VP8L
        const b0 = bytes[21];
        const b1 = bytes[22];
        const b2 = bytes[23];
        const b3 = bytes[24];
        const w = 1 + (b0 | ((b1 & 0x3f) << 8));
        const h = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
        if (w > 0 && h > 0) return { w, h };
      } else if (c3 === 0x58) {
        // Extended VP8X
        const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        if (w > 0 && h > 0) return { w, h };
      }
    }
  }
  return null;
}

export function getSpriteDimsByUrl(url: string | undefined): SpriteDims | null {
  if (!url) return null;
  return spriteDimsByUrl.get(url) ?? null;
}

export function rememberSpriteDims(url: string | undefined, w: number, h: number): void {
  if (!url || w <= 0 || h <= 0) return;
  const prev = spriteDimsByUrl.get(url);
  if (!prev || prev.w !== w || prev.h !== h) {
    spriteDimsByUrl.set(url, { w, h });
  }
}
const inFlightBundles = new Map<string, Promise<UnpackedBundle | null>>();
const xmlCache = new Map<string, string>();
const inFlightXml = new Map<string, Promise<string | null>>();

type StoreListener = () => void;
const listeners = new Set<StoreListener>();
const demandedBundles = new Set<string>();
let storeVersion = 0;

function bundleKey(scope: AssetScope, name: string): string {
  return `${scope}/${name}`;
}

function notifyListeners(): void {
  storeVersion += 1;
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Ignore individual subscriber errors
    }
  }
}

export function subscribeZipStore(listener: StoreListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getZipStoreVersion(): number {
  return storeVersion;
}

export function getCachedCatalog(): AssetCatalog | null {
  return catalogSnapshot;
}

export async function fetchAssetCatalog(): Promise<AssetCatalog | null> {
  if (catalogSnapshot) return catalogSnapshot;
  if (catalogPromiseRef.current) return catalogPromiseRef.current;
  catalogPromiseRef.current = (async () => {
    try {
      const res = await fetch('/lv1-assets/catalog', { cache: 'no-store' });
      if (!res.ok) return null;
      const cat = (await res.json()) as AssetCatalog;
      catalogSnapshot = cat;
      entryIndex.clear();
      subcompIndex.clear();
      for (const b of cat.bundles) {
        entryIndex.set(bundleKey(b.scope, b.name), b);
        if (b.scope === 'plugins' && Array.isArray(b.subcomps)) {
          for (const rawCode of b.subcomps) {
            const code = rawCode.trim().toUpperCase();
            if (code.length === 4) {
              subcompIndex.set(code, b);
            }
          }
        }
      }
      notifyListeners();
      return cat;
    } catch {
      catalogPromiseRef.current = null;
      return null;
    }
  })();
  return catalogPromiseRef.current;
}

export function getBundleEntry(scope: AssetScope, name: string): BundleAssetEntry | undefined {
  return entryIndex.get(bundleKey(scope, name));
}

function compactPluginName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function tokenizePluginName(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length > 0);
}

export function findPluginBundleByName(
  pluginName: string,
  subcomp?: string,
): BundleAssetEntry | undefined {
  if (!catalogSnapshot) return undefined;

  // 1) Direct global unique 4-char SubComp lookup (e.g. "QDZS" -> F6, "WLPM" -> TRACT SPL Meter)
  const normSubcomp = subcomp?.trim().toUpperCase();
  if (normSubcomp) {
    const bySubcomp = subcompIndex.get(normSubcomp);
    if (bySubcomp) return bySubcomp;
  }

  const norm = pluginName.trim().toLowerCase();
  if (!norm) return undefined;

  const pluginBundles = catalogSnapshot.bundles.filter((b) => b.scope === 'plugins');

  // 2) Exact case-insensitive match against bundle name, then ProcessXML aliases
  for (const b of pluginBundles) {
    if (b.name.trim().toLowerCase() === norm) {
      return b;
    }
  }
  for (const b of pluginBundles) {
    if (b.aliases?.some((a) => a.trim().toLowerCase() === norm)) {
      return b;
    }
  }

  // 3) Normalized alphanumeric match against bundle name, then aliases
  const compact = compactPluginName(norm);
  if (compact) {
    for (const b of pluginBundles) {
      if (compactPluginName(b.name) === compact) {
        return b;
      }
    }
    for (const b of pluginBundles) {
      if (b.aliases?.some((a) => compactPluginName(a) === compact)) {
        return b;
      }
    }
  }

  // 4) Unique token-prefix match for truncated names (e.g. "TRACT SPL" -> "TRACT SPL Meter")
  const queryTokens = tokenizePluginName(norm);
  if (queryTokens.length > 0) {
    let uniqueHit: BundleAssetEntry | undefined;
    for (const b of pluginBundles) {
      const candidates = b.aliases ? [b.name, ...b.aliases] : [b.name];
      const matched = candidates.some((cand) => {
        const candTokens = tokenizePluginName(cand);
        return (
          candTokens.length >= queryTokens.length &&
          queryTokens.every((tok, idx) => candTokens[idx] === tok)
        );
      });
      if (matched) {
        if (uniqueHit && uniqueHit !== b) {
          return undefined;
        }
        uniqueHit = b;
      }
    }
    if (uniqueHit) return uniqueHit;
  }

  return undefined;
}

export function rawAssetUrl(scope: AssetScope, bundle: string, file: string): string {
  return `/lv1-assets/raw/${encodeURIComponent(scope)}/${encodeURIComponent(bundle)}/${encodeURIComponent(file)}`;
}

async function unpackMergedZipsIntoMap(
  archives: ReadonlyArray<{ buf: ArrayBuffer; kind: SpriteZipSource }>,
  rawOut: Map<string, RawSpriteSlice>,
  sourcesOut: Map<string, SpriteZipSource>,
): Promise<void> {
  if (archives.length === 0) return;

  const workerResult = await unpackMergedZipsInWorker(archives);
  if (workerResult) {
    const packed = new Uint8Array(workerResult.packed);
    for (const entry of workerResult.entries) {
      rawOut.set(entry.key, {
        bytes: packed.subarray(entry.offset, entry.offset + entry.length),
        mime: entry.mime,
        dims: entry.dims,
      });
      sourcesOut.set(entry.key, entry.kind);
    }
    return;
  }

  await unpackMergedZipsMainThread(archives, rawOut, sourcesOut);
}

async function unpackMergedZipsMainThread(
  archives: ReadonlyArray<{ buf: ArrayBuffer; kind: SpriteZipSource }>,
  rawOut: Map<string, RawSpriteSlice>,
  sourcesOut: Map<string, SpriteZipSource>,
): Promise<void> {
  if (archives.length === 0) return;
  const zips = await Promise.all(
    archives.map(async ({ buf, kind }) => ({ zip: await JSZip.loadAsync(buf), kind })),
  );

  // Merge entries in base->override order BEFORE decompressing so overridden PNGs are skipped.
  const winners = new Map<
    string,
    { file: JSZip.JSZipObject; mime: string; kind: SpriteZipSource }
  >();
  for (const { zip, kind } of zips) {
    zip.forEach((relPath, file) => {
      if (file.dir) return;
      const base = relPath.split(/[/\\]/).pop() ?? relPath;
      if (!base || base.startsWith('._') || relPath.includes('__MACOSX')) return;

      const lower = base.toLowerCase();
      let mime: string | null = null;
      let stem = base;
      if (lower.endsWith('.webp')) {
        mime = 'image/webp';
        stem = base.slice(0, -5);
      } else if (lower.endsWith('.png')) {
        mime = 'image/png';
        stem = base.slice(0, -4);
      } else {
        return;
      }

      const key = stem.trim();
      if (!key) return;
      winners.set(key, { file, mime, kind });
    });
  }

  const tasks: Promise<void>[] = [];
  for (const [key, { file, mime, kind }] of winners.entries()) {
    tasks.push(
      file.async('uint8array').then((bytes) => {
        const dims = parseImageHeaderDims(bytes);
        rawOut.set(key, { bytes, mime, dims });
        sourcesOut.set(key, kind);
      }),
    );
  }

  await Promise.all(tasks);
}

/** Pin a bundle in browser memory so LRU eviction never revokes preloaded session plugins. */
export function pinBundle(scope: AssetScope, name: string): void {
  pinnedBundles.add(bundleKey(scope, name));
}

function evictPluginsLruIfNeeded(keepKey: string): void {
  const pluginEntries = Array.from(unpackedBundles.entries()).filter(
    ([k, v]) => v.scope === 'plugins' && k !== keepKey && !pinnedBundles.has(k),
  );
  if (pluginEntries.length < MAX_CACHED_PLUGIN_BUNDLES) return;
  pluginEntries.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
  const toDrop = pluginEntries.length - MAX_CACHED_PLUGIN_BUNDLES + 1;
  for (let i = 0; i < toDrop; i++) {
    const [k, bundle] = pluginEntries[i];
    for (const url of bundle.sprites.values()) {
      spriteDimsByUrl.delete(url);
      URL.revokeObjectURL(url);
    }
    bundle.sprites.clear();
    bundle.rawSprites.clear();
    unpackedBundles.delete(k);
  }
}

/**
 * Lazily fetch untouched raw `.zip` file(s) for a single LV1 / Waves bundle and unpack
 * them in browser memory via Web Worker + `DecompressionStream` (with `JSZip` fallback).
 * When a plugin bundle contains both `PNG_.zip` and `Webp.zip` (e.g. `F6`, `MaxxBass`),
 * `PNG_.zip` is applied first as base and `Webp.zip` overrides matching ResIDs client-side.
 */
export async function ensureBundleSprites(
  scope: AssetScope,
  name: string,
): Promise<UnpackedBundle | null> {
  const key = bundleKey(scope, name);
  const cached = unpackedBundles.get(key);
  if (cached) {
    cached.lastUsedAt = Date.now();
    return cached;
  }
  const existing = inFlightBundles.get(key);
  if (existing) return existing;

  const task = (async (): Promise<UnpackedBundle | null> => {
    const cat = await fetchAssetCatalog();
    const entry = entryIndex.get(key);
    const wantPng = entry ? entry.has_png_zip : false;
    const wantWebp = entry ? entry.has_webp_zip : true;

    if (cat && !entry) {
      return null;
    }

    const zipFiles: Array<{ fname: string; kind: SpriteZipSource }> = [];
    // Order matters: PNG_.zip base first, Webp.zip override second
    if (wantPng) zipFiles.push({ fname: 'PNG_.zip', kind: 'png' });
    if (wantWebp) zipFiles.push({ fname: 'Webp.zip', kind: 'webp' });
    if (zipFiles.length === 0) {
      return null;
    }

    const sprites = new Map<string, string>();
    const rawSprites = new Map<string, RawSpriteSlice>();
    const spriteSources = new Map<string, SpriteZipSource>();
    let totalBytes = 0;

    try {
      // Fetch raw untouched ZIP files in parallel, merge directories before decompressing
      // so Webp.zip overrides PNG_.zip without wasting CPU or Blob URL allocations.
      const buffers = await Promise.all(
        zipFiles.map(async ({ fname, kind }) => {
          const res = await fetch(rawAssetUrl(scope, name, fname));
          if (!res.ok) return null;
          return { buf: await res.arrayBuffer(), kind };
        }),
      );

      const loadedArchives = buffers.filter(
        (item): item is { buf: ArrayBuffer; kind: SpriteZipSource } => item !== null,
      );
      for (const item of loadedArchives) {
        totalBytes += item.buf.byteLength;
      }
      await unpackMergedZipsIntoMap(loadedArchives, rawSprites, spriteSources);

      if (rawSprites.size === 0) {
        return null;
      }

      if (scope === 'plugins') {
        evictPluginsLruIfNeeded(key);
      }

      const bundle: UnpackedBundle = {
        scope,
        name,
        sprites,
        rawSprites,
        spriteSources,
        rawBytes: totalBytes,
        lastUsedAt: Date.now(),
      };
      unpackedBundles.set(key, bundle);
      if (scope !== 'plugins' || demandedBundles.has(key)) {
        notifyListeners();
      }
      return bundle;
    } catch {
      for (const url of sprites.values()) {
        URL.revokeObjectURL(url);
      }
      return null;
    } finally {
      inFlightBundles.delete(key);
    }
  })();

  inFlightBundles.set(key, task);
  return task;
}

export function isBundleLoaded(scope: AssetScope, name: string): boolean {
  return unpackedBundles.has(bundleKey(scope, name));
}

export function getSpriteBlobUrl(
  scope: AssetScope,
  bundle: string,
  resid: number | string,
): string | undefined {
  const key = bundleKey(scope, bundle);
  const b = unpackedBundles.get(key);
  if (!b) {
    demandedBundles.add(key);
    return undefined;
  }
  b.lastUsedAt = Date.now();
  const id = String(resid).trim();
  const existing = b.sprites.get(id);
  if (existing) return existing;
  const raw = b.rawSprites.get(id);
  if (!raw) return undefined;
  const blob = new Blob([raw.bytes as BlobPart], { type: raw.mime });
  const url = URL.createObjectURL(blob);
  if (raw.dims) {
    spriteDimsByUrl.set(url, raw.dims);
  }
  b.sprites.set(id, url);
  b.rawSprites.delete(id);
  return url;
}

export function getSpriteZipSource(
  scope: AssetScope,
  bundle: string,
  resid: number | string,
): SpriteZipSource | undefined {
  const b = unpackedBundles.get(bundleKey(scope, bundle));
  if (!b) return undefined;
  return b.spriteSources.get(String(resid).trim());
}

/**
 * Trigger lazy unpack for a bundle if not yet loaded, and synchronously return the Blob URL
 * if already unpacked in browser memory.
 */
export function requestSpriteBlobUrl(
  scope: AssetScope,
  bundle: string,
  resid: number | string,
): string | undefined {
  const hit = getSpriteBlobUrl(scope, bundle, resid);
  if (hit) return hit;
  const key = bundleKey(scope, bundle);
  if (!inFlightBundles.has(key)) {
    void ensureBundleSprites(scope, bundle);
  }
  return undefined;
}

export function getCachedBundleXml(
  scope: AssetScope,
  name: string,
  file:
    | 'GUIXML.xml'
    | 'ParamXML.xml'
    | 'Skin.xml'
    | 'PageTable-3950.xml'
    | 'PageTable-1000.xml'
    | 'Info.xml',
): string | undefined {
  return xmlCache.get(`${scope}/${name}/${file}`);
}

export async function loadBundleXml(
  scope: AssetScope,
  name: string,
  file:
    | 'GUIXML.xml'
    | 'ParamXML.xml'
    | 'Skin.xml'
    | 'PageTable-3950.xml'
    | 'PageTable-1000.xml'
    | 'Info.xml',
): Promise<string | null> {
  const key = `${scope}/${name}/${file}`;
  const cached = xmlCache.get(key);
  if (cached !== undefined) return cached;
  const pending = inFlightXml.get(key);
  if (pending) return pending;

  const task = (async () => {
    try {
      const res = await fetch(rawAssetUrl(scope, name, file));
      if (!res.ok) return null;
      const text = await res.text();
      xmlCache.set(key, text);
      return text;
    } catch {
      return null;
    } finally {
      inFlightXml.delete(key);
    }
  })();
  inFlightXml.set(key, task);
  return task;
}

export function preloadBundles(items: Array<[AssetScope, string]>): Promise<void> {
  return Promise.all(items.map(([scope, name]) => ensureBundleSprites(scope, name))).then(
    () => undefined,
  );
}
