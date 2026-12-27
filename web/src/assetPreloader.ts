import {
  ensureBundleSprites,
  fetchAssetCatalog,
  findPluginBundleByName,
  isBundleLoaded,
  loadBundleXml,
  pinBundle,
  type BundleAssetEntry,
} from './guitree/zipStore';
import { preloadLv1Fonts } from './lv1Skin';
import type { SessionPluginInfo, StripState, WmsdQueryItem } from './types';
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
    sessionPlugins: ReadonlyArray<SessionPluginInfo>;
  };
  onProgress: (p: PreloadProgress) => void;
  isCancelled?: () => boolean;
}

const PRELOAD_CONCURRENCY = 6;
const SESSION_WAIT_TIMEOUT_MS = 2500;

function estimateBundleBytes(entry: BundleAssetEntry): number {
  const zipBytes =
    (entry.has_webp_zip ? entry.webp_bytes : 0) +
    (entry.has_png_zip ? entry.png_bytes : 0);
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

function resolvePluginBundles(plugins: ReadonlyArray<SessionPluginInfo>): BundleAssetEntry[] {
  const seen = new Set<string>();
  const resolved: BundleAssetEntry[] = [];
  for (const p of plugins) {
    if (!p.name && !p.subcomp) continue;
    const bundle = findPluginBundleByName(p.name, p.subcomp || undefined);
    if (!bundle) continue;
    const k = `${bundle.scope}/${bundle.name}`;
    if (seen.has(k)) continue;
    seen.add(k);
    resolved.push(bundle);
  }
  return resolved;
}

async function waitForLiveSession(
  getLiveSession: SessionPreloadOptions['getLiveSession'],
  isCancelled?: () => boolean,
): Promise<{
  store: WmsdClientStore;
  strips: ReadonlyArray<StripState>;
  sessionPlugins: ReadonlyArray<SessionPluginInfo>;
} | null> {
  const deadline = Date.now() + SESSION_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (isCancelled?.()) return null;
    const live = getLiveSession();
    if (live.store && live.store.isConnected() && live.strips.length > 0) {
      return {
        store: live.store,
        strips: live.strips,
        sessionPlugins: live.sessionPlugins,
      };
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 60));
  }
  const live = getLiveSession();
  if (live.store && live.store.isConnected() && live.strips.length > 0) {
    return {
      store: live.store,
      strips: live.strips,
      sessionPlugins: live.sessionPlugins,
    };
  }
  return null;
}

async function discoverLoadedPluginBundlesFallback(
  store: WmsdClientStore,
  strips: ReadonlyArray<StripState>,
): Promise<BundleAssetEntry[]> {
  const items: WmsdQueryItem[] = [];
  for (const s of strips) {
    if (s.id.track_type === 12) continue;
    for (let slot = 0; slot < 8; slot++) {
      items.push(
        { tt: s.id.track_type, track: s.id.index, group: 4, sec_type: slot, sec_idx: -1, cid: 6, mode: 0 },
        { tt: s.id.track_type, track: s.id.index, group: 4, sec_type: slot, sec_idx: -1, cid: 0, mode: 0 },
        { tt: s.id.track_type, track: s.id.index, group: 4, sec_type: slot, sec_idx: -1, cid: 1, mode: 0 },
      );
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
    if (e.cid === 6) slotInfo.name6 = text;
    else if (e.cid === 0) slotInfo.name0 = text;
    else if (e.cid === 1) slotInfo.subcomp = text;
  }

  const list: SessionPluginInfo[] = [];
  for (const slotInfo of slotsByKey.values()) {
    list.push({ name: slotInfo.name6 || slotInfo.name0, subcomp: slotInfo.subcomp });
  }
  return resolvePluginBundles(list);
}

/**
 * Quietly pre-warm and pin any newly loaded session plugins discovered after startup
 * (e.g., local/remote rack insert or Scene recall).
 */
export async function preloadAdditionalPlugins(
  plugins: ReadonlyArray<SessionPluginInfo>,
): Promise<void> {
  if (plugins.length === 0) return;
  const catalog = await fetchAssetCatalog();
  if (!catalog) return;
  const bundles = resolvePluginBundles(plugins).filter(
    (b) => !isBundleLoaded(b.scope, b.name),
  );
  if (bundles.length === 0) return;
  await runPool(bundles, PRELOAD_CONCURRENCY, preloadSingleBundle);
}

/**
 * Priority-ordered parallel preloader:
 * 1. Runs font preload, catalog fetch, and session plugin discovery concurrently.
 * 2. Loads Overview bundles first (for instant Mixer 1 paint), then EMO-Track, then active session plugins.
 */
export async function runSessionAssetPreload(opts: SessionPreloadOptions): Promise<void> {
  const { fontsAvailable, getLiveSession, onProgress, isCancelled } = opts;

  let completed = 0;
  let total = 1;
  let loadedBytes = 0;
  let totalBytes = 0;
  let pluginCount = 0;
  let loadedPlugins = 0;

  const emit = (phase: PreloadPhase, percent: number, currentLabel: string) => {
    if (isCancelled?.()) return;
    onProgress({
      phase,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      completed,
      total,
      loadedBytes,
      totalBytes,
      currentLabel,
      pluginCount,
      loadedPlugins,
    });
  };

  emit('init', 2, 'Loading catalog');

  // Kick off catalog, fonts, and live session check concurrently (no waterfall).
  const livePromise = waitForLiveSession(getLiveSession, isCancelled);
  const [catalog] = await Promise.all([
    fetchAssetCatalog(),
    fontsAvailable ? preloadLv1Fonts() : Promise.resolve(),
  ]);
  if (isCancelled?.()) return;

  if (!catalog) {
    emit('done', 100, 'Ready');
    return;
  }

  // Priority order: Overview modules first, then EMO-Track Channel view.
  const overviewBundles = catalog.bundles.filter((b) => b.scope === 'overview');
  const channelBundles = catalog.bundles.filter((b) => b.scope === 'emo-track');
  const baseBundles = [...overviewBundles, ...channelBundles];

  // Start resolving session plugins in parallel with base bundle preloading!
  const pluginDiscoveryPromise = (async (): Promise<BundleAssetEntry[]> => {
    const live = await livePromise;
    if (!live || isCancelled?.()) return [];
    const latestPlugins = getLiveSession().sessionPlugins;
    const serverPlugins = latestPlugins.length > 0 ? latestPlugins : live.sessionPlugins;
    if (serverPlugins.length > 0) {
      return resolvePluginBundles(serverPlugins);
    }
    return discoverLoadedPluginBundlesFallback(live.store, live.strips);
  })();

  const baseBytesTotal = baseBundles.reduce((sum, b) => sum + estimateBundleBytes(b), 0);
  total = Math.max(1, baseBundles.length);
  totalBytes = baseBytesTotal;

  emit('base', 5, 'Loading console assets');

  let baseBytesDone = 0;
  await runPool(
    baseBundles,
    PRELOAD_CONCURRENCY,
    async (entry) => {
      const est = estimateBundleBytes(entry);
      const label =
        entry.scope === 'emo-track' ? 'Channel view' : entry.name;
      await preloadSingleBundle(entry);
      baseBytesDone += est;
      loadedBytes += est;
      completed += 1;
      const ratio = baseBytesTotal > 0 ? baseBytesDone / baseBytesTotal : 1;
      emit('base', 5 + ratio * 45, label);
    },
    isCancelled,
  );
  if (isCancelled?.()) return;

  // Prefer the latest server-pushed sessionPlugins if they arrived while base bundles loaded.
  const latestSessionPlugins = getLiveSession().sessionPlugins;
  const pluginBundles =
    latestSessionPlugins.length > 0
      ? resolvePluginBundles(latestSessionPlugins)
      : await pluginDiscoveryPromise;
  if (isCancelled?.()) return;

  const remainingPlugins = pluginBundles.filter((b) => !isBundleLoaded(b.scope, b.name));
  pluginCount = remainingPlugins.length;
  if (remainingPlugins.length === 0) {
    emit('done', 100, 'Ready');
    return;
  }

  const pluginBytesTotal = remainingPlugins.reduce((sum, b) => sum + estimateBundleBytes(b), 0);
  total = baseBundles.length + remainingPlugins.length;
  totalBytes = baseBytesTotal + pluginBytesTotal;

  emit('plugins', 50, 'Loading plugins');

  let pluginBytesDone = 0;
  await runPool(
    remainingPlugins,
    PRELOAD_CONCURRENCY,
    async (entry) => {
      const est = estimateBundleBytes(entry);
      await preloadSingleBundle(entry);
      pluginBytesDone += est;
      loadedBytes += est;
      completed += 1;
      loadedPlugins += 1;
      const ratio = pluginBytesTotal > 0 ? pluginBytesDone / pluginBytesTotal : 1;
      emit('plugins', 50 + ratio * 50, entry.name);
    },
    isCancelled,
  );
  if (isCancelled?.()) return;

  emit('done', 100, 'Ready');
}
