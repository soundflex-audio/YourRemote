import {
  ensureBundleSprites,
  fetchAssetCatalog,
  findPluginBundleByName,
  loadBundleXml,
  pinBundle,
  type BundleAssetEntry,
} from './guitree/zipStore';
import { preloadLv1Fonts } from './lv1Skin';
import type { StripState, WmsdQueryItem } from './types';
import type { WmsdClientStore } from './wmsdClient';

export type PreloadPhase = 'init' | 'base' | 'scanning' | 'plugins' | 'done';

export interface PreloadProgress {
  phase: PreloadPhase;
  percent: number;
  completed: number;
  total: number;
  loadedBytes: number;
  totalBytes: number;
  currentLabel: string;
  pluginCount: number;
  loadedPlugins: number;
}

export interface SessionPreloadOptions {
  fontsAvailable: boolean;
  getLiveSession: () => {
    store: WmsdClientStore | null;
    strips: ReadonlyArray<StripState>;
  };
  onProgress: (p: PreloadProgress) => void;
  isCancelled?: () => boolean;
}

const PRELOAD_CONCURRENCY = 4;
const SESSION_WAIT_TIMEOUT_MS = 3000;

function estimateBundleBytes(entry: BundleAssetEntry): number {
  const zipBytes =
    (entry.has_webp_zip ? entry.webp_bytes : 0) +
    (entry.has_png_zip ? entry.png_bytes : 0);
  // Add a small baseline so XML-only bundles still advance weighted progress smoothly
  return Math.max(zipBytes, 32 * 1024);
}

async function runPool<T>(
  items: ReadonlyArray<T>,
  concurrency: number,
  worker: (item: T) => Promise<void>,
  isCancelled?: () => boolean,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const runWorker = async () => {
    while (nextIdx < items.length) {
      if (isCancelled?.()) return;
      const idx = nextIdx++;
      await worker(items[idx]);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker());
  await Promise.all(workers);
}

async function preloadSingleBundle(entry: BundleAssetEntry): Promise<void> {
  const tasks: Promise<unknown>[] = [];

  if (entry.has_webp_zip || entry.has_png_zip) {
    tasks.push(ensureBundleSprites(entry.scope, entry.name));
  }
  if (entry.has_gui_xml) {
    tasks.push(loadBundleXml(entry.scope, entry.name, 'GUIXML.xml'));
  }
  if (entry.has_param_xml) {
    tasks.push(loadBundleXml(entry.scope, entry.name, 'ParamXML.xml'));
  }
  if (entry.has_skin_xml) {
    tasks.push(loadBundleXml(entry.scope, entry.name, 'Skin.xml'));
  }
  if (entry.scope === 'plugins' && entry.page_tables.length > 0) {
    const pt = entry.page_tables.includes('PageTable-3950.xml')
      ? 'PageTable-3950.xml'
      : entry.page_tables.includes('PageTable-1000.xml')
        ? 'PageTable-1000.xml'
        : null;
    if (pt) {
      tasks.push(loadBundleXml(entry.scope, entry.name, pt));
    }
  }

  if (entry.scope === 'plugins') {
    pinBundle(entry.scope, entry.name);
  }

  await Promise.allSettled(tasks);
}

async function waitForLiveSession(
  getLiveSession: SessionPreloadOptions['getLiveSession'],
  isCancelled?: () => boolean,
): Promise<{ store: WmsdClientStore; strips: ReadonlyArray<StripState> } | null> {
  const deadline = Date.now() + SESSION_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (isCancelled?.()) return null;
    const { store, strips } = getLiveSession();
    if (store && store.isConnected() && strips.length > 0) {
      return { store, strips };
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 80));
  }
  const { store, strips } = getLiveSession();
  if (store && store.isConnected() && strips.length > 0) {
    return { store, strips };
  }
  return null;
}

async function discoverLoadedPluginBundles(
  store: WmsdClientStore,
  strips: ReadonlyArray<StripState>,
): Promise<BundleAssetEntry[]> {
  // Query all non-DCA tracks' 8 Rack slots (cid=6 plugin name, cid=0 fallback name, cid=1 subcomp)
  const items: WmsdQueryItem[] = [];
  for (const s of strips) {
    if (s.id.track_type === 12) continue; // DCA / Link strips have no plugin rack
    for (let slot = 0; slot < 8; slot++) {
      items.push({
        tt: s.id.track_type,
        track: s.id.index,
        group: 4,
        sec_type: slot,
        sec_idx: -1,
        cid: 6,
        mode: 0,
      });
      items.push({
        tt: s.id.track_type,
        track: s.id.index,
        group: 4,
        sec_type: slot,
        sec_idx: -1,
        cid: 0,
        mode: 0,
      });
      items.push({
        tt: s.id.track_type,
        track: s.id.index,
        group: 4,
        sec_type: slot,
        sec_idx: -1,
        cid: 1,
        mode: 0,
      });
    }
  }
  if (items.length === 0) return [];

  const entries = await store.batchGet(items).catch(() => []);
  const slotsByKey = new Map<string, { name6: string; name0: string; subcomp: string }>();

  for (const e of entries) {
    if (!e.ok) continue;
    const text = e.text.trim();
    if (!text) continue;
    const slotKey = `${e.tt}:${e.track}:${e.sec_type}`;
    let slotInfo = slotsByKey.get(slotKey);
    if (!slotInfo) {
      slotInfo = { name6: '', name0: '', subcomp: '' };
      slotsByKey.set(slotKey, slotInfo);
    }
    if (e.cid === 6) {
      slotInfo.name6 = text;
    } else if (e.cid === 0) {
      slotInfo.name0 = text;
    } else if (e.cid === 1) {
      slotInfo.subcomp = text;
    }
  }

  const seenBundleKeys = new Set<string>();
  const resolved: BundleAssetEntry[] = [];

  for (const slotInfo of slotsByKey.values()) {
    const name = slotInfo.name6 || slotInfo.name0;
    const subcomp = slotInfo.subcomp;
    if (!name && !subcomp) continue;
    const bundle = findPluginBundleByName(name, subcomp || undefined);
    if (!bundle) continue;
    const k = `${bundle.scope}/${bundle.name}`;
    if (seenBundleKeys.has(k)) continue;
    seenBundleKeys.add(k);
    resolved.push(bundle);
  }

  return resolved;
}

/**
 * Full startup preloader for tablet/roaming use:
 * 1. Preloads Montserrat fonts + ALL Overview bundles + EMO-Track Channel bundle into browser memory.
 * 2. Scans every track's Rack slots in the active LV1 session to discover all loaded plugins.
 * 3. Preloads, unpacks, and pins every active session plugin's sprites & XMLs into memory.
 */
export async function runSessionAssetPreload(opts: SessionPreloadOptions): Promise<void> {
  const { fontsAvailable, getLiveSession, onProgress, isCancelled } = opts;
  let maxPercent = 0;
  let loadedBytes = 0;
  let totalBytes = 0;
  let completed = 0;
  let total = 1;
  let pluginCount = 0;
  let loadedPlugins = 0;

  const emit = (phase: PreloadPhase, rawPercent: number, currentLabel: string) => {
    if (isCancelled?.()) return;
    const clamped = Math.max(maxPercent, Math.min(100, Math.round(rawPercent)));
    maxPercent = clamped;
    onProgress({
      phase,
      percent: clamped,
      completed,
      total,
      loadedBytes,
      totalBytes,
      currentLabel,
      pluginCount,
      loadedPlugins,
    });
  };

  emit('init', 2, '读取资源目录');

  const [catalog] = await Promise.all([
    fetchAssetCatalog(),
    fontsAvailable ? preloadLv1Fonts() : Promise.resolve(),
  ]);
  if (isCancelled?.()) return;

  if (!catalog) {
    emit('done', 100, '就绪');
    return;
  }

  // Stage 1 (5% -> 45%): All Overview bundles + EMO-Track Channel bundle
  const baseBundles = catalog.bundles.filter(
    (b) => b.scope === 'overview' || b.scope === 'emo-track',
  );
  const baseBytesTotal = baseBundles.reduce((sum, b) => sum + estimateBundleBytes(b), 0);
  total = Math.max(1, baseBundles.length);
  totalBytes = baseBytesTotal;

  emit('base', 5, '首页与 Channel 资源');

  let baseBytesDone = 0;
  await runPool(
    baseBundles,
    PRELOAD_CONCURRENCY,
    async (entry) => {
      const est = estimateBundleBytes(entry);
      const label =
        entry.scope === 'emo-track' ? 'Channel 界面 (EMO-Track)' : `首页模块 ${entry.name}`;
      await preloadSingleBundle(entry);
      baseBytesDone += est;
      loadedBytes += est;
      completed += 1;
      const ratio = baseBytesTotal > 0 ? baseBytesDone / baseBytesTotal : 1;
      emit('base', 5 + ratio * 40, label);
    },
    isCancelled,
  );
  if (isCancelled?.()) return;

  // Stage 2 (45% -> 50%): Discover every plugin currently loaded across the live LV1 session
  emit('scanning', 47, '扫描当前会话已加载插件');
  const live = await waitForLiveSession(getLiveSession, isCancelled);
  if (isCancelled?.()) return;

  let pluginBundles: BundleAssetEntry[] = [];
  if (live) {
    pluginBundles = await discoverLoadedPluginBundles(live.store, live.strips);
  }
  if (isCancelled?.()) return;

  pluginCount = pluginBundles.length;
  if (pluginBundles.length === 0) {
    emit('done', 100, '全部资源已就绪');
    return;
  }

  // Stage 3 (50% -> 100%): Preload & pin all active session plugins
  const pluginBytesTotal = pluginBundles.reduce((sum, b) => sum + estimateBundleBytes(b), 0);
  total = baseBundles.length + pluginBundles.length;
  totalBytes = baseBytesTotal + pluginBytesTotal;

  emit('plugins', 50, `准备加载 ${pluginBundles.length} 个已启用插件`);

  let pluginBytesDone = 0;
  await runPool(
    pluginBundles,
    PRELOAD_CONCURRENCY,
    async (entry) => {
      const est = estimateBundleBytes(entry);
      await preloadSingleBundle(entry);
      pluginBytesDone += est;
      loadedBytes += est;
      completed += 1;
      loadedPlugins += 1;
      const ratio = pluginBytesTotal > 0 ? pluginBytesDone / pluginBytesTotal : 1;
      emit('plugins', 50 + ratio * 50, `插件 ${entry.name}`);
    },
    isCancelled,
  );
  if (isCancelled?.()) return;

  emit('done', 100, `已缓存首页、Channel 与 ${loadedPlugins} 个插件`);
}
