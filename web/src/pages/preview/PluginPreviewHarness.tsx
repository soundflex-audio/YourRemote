import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  WavesGUITreeRenderer,
  ensureBundleSprites,
  fetchAssetCatalog,
  findPluginBundleByName,
  formatParamDisplay,
  getNormalizedParamDefault,
  type AssetCatalog,
  type BundleAssetEntry,
  type GuiTreeBinding,
  type ParsedGuiTree,
  type ParsedParam,
  type ParsedParamTable,
} from '../../guitree';
import { BUILTIN_CUSTOM_WIDGETS } from '../../guitree/custom';

export interface PreviewReadyPayload {
  token: number;
  status: 'ok' | 'empty' | 'not_found' | 'error';
  query: string;
  bundle: string;
  subComp: string;
  width: number;
  height: number;
  controllers: number;
  picts: number;
  brokenImgs: number;
  totalImgs: number;
  error?: string;
}

declare global {
  interface Window {
    __YR_PREVIEW_READY?: PreviewReadyPayload;
    __YR_SET_PREVIEW?: (query: string, subComp?: string) => number;
    __YR_PREVIEW_CATALOG?: BundleAssetEntry[];
  }
}

function stripChannelSuffix(name: string): { base: string; channelHint: 'mono' | 'stereo' | null } {
  const trimmed = name.trim();
  if (/\s+Mono\/Stereo$/i.test(trimmed)) {
    return { base: trimmed.replace(/\s+Mono\/Stereo$/i, '').trim(), channelHint: 'stereo' };
  }
  if (/\s+Stereo$/i.test(trimmed)) {
    return { base: trimmed.replace(/\s+Stereo$/i, '').trim(), channelHint: 'stereo' };
  }
  if (/\s+Mono$/i.test(trimmed)) {
    return { base: trimmed.replace(/\s+Mono$/i, '').trim(), channelHint: 'mono' };
  }
  if (/\s+(5\.0|5\.1|Stereo\/5\.0|Stereo\/5\.1|Mono\/5\.0|Mono\/5\.1)$/i.test(trimmed)) {
    return {
      base: trimmed
        .replace(/\s+(5\.0|5\.1|Stereo\/5\.0|Stereo\/5\.1|Mono\/5\.0|Mono\/5\.1)$/i, '')
        .trim(),
      channelHint: 'stereo',
    };
  }
  return { base: trimmed, channelHint: null };
}

function pickDefaultSubComp(
  entry: BundleAssetEntry,
  explicitSubComp: string,
  channelHint: 'mono' | 'stereo' | null,
): string | undefined {
  const subs = entry.subcomps ?? [];
  const trimmed = explicitSubComp.trim().toUpperCase();
  if (trimmed) return trimmed;
  if (subs.length === 0) return undefined;
  if (channelHint === 'mono') {
    const mono = subs.find((s) => s.toUpperCase().endsWith('M'));
    if (mono) return mono;
  }
  const stereo = subs.find((s) => s.toUpperCase().endsWith('S'));
  if (stereo) return stereo;
  return subs[0];
}

function createOfflineBinding(
  tree: ParsedGuiTree | null,
  params: ParsedParamTable | null,
  overrides: Record<string, number>,
  onChange: (key: string, value: number) => void,
): GuiTreeBinding {
  const ctrlByName = new Map<string, ParsedParam>();
  if (tree && params) {
    for (const c of tree.controllers) {
      if (c.primaryParam) {
        const p = params.byName.get(c.primaryParam);
        if (p) ctrlByName.set(c.name, p);
      }
    }
  }

  const resolveParam = (name: string): ParsedParam | undefined => {
    if (!params) return undefined;
    return params.byName.get(name) ?? ctrlByName.get(name);
  };

  const hiddenOverlayNames = new Set<string>();
  if (tree) {
    for (const c of tree.controllers) {
      if (
        c.flags.HideWhenDisabled &&
        /(demo|not\s*activ|missing|error|alert|warning|tooltip|help|info\s*box|popup\s*msg|no\s*anchor)/i.test(
          `${c.name} ${c.primaryParam ?? ''}`,
        )
      ) {
        hiddenOverlayNames.add(c.name);
        if (c.primaryParam) hiddenOverlayNames.add(c.primaryParam);
      }
    }
  }

  return {
    hasParam(name: string): boolean {
      return resolveParam(name) !== undefined;
    },
    getValue(name: string): number {
      const p = resolveParam(name);
      const key = p ? p.name : name;
      if (key in overrides) return overrides[key];
      if (name in overrides) return overrides[name];
      if (p) return getNormalizedParamDefault(p);
      return 0;
    },
    setValue(name: string, normalized: number): void {
      const p = resolveParam(name);
      const key = p ? p.name : name;
      onChange(key, normalized);
    },
    getDefaultValue(name: string): number | undefined {
      const p = resolveParam(name);
      return p ? getNormalizedParamDefault(p) : undefined;
    },
    getDisplay(name: string): string {
      const p = resolveParam(name);
      if (!p) return '';
      const key = p.name;
      const val = key in overrides ? overrides[key] : getNormalizedParamDefault(p);
      return formatParamDisplay(p, val);
    },
    getParamOptions(name: string) {
      const p = resolveParam(name);
      if (!p) return undefined;
      const entries = Object.entries(p.discreteLabels);
      if (entries.length === 0) return undefined;
      return entries.map(([k, label]) => ({
        value: Number(k),
        label,
      }));
    },
    getMeter(): number {
      return 0;
    },
    isDisabled(name: string): boolean {
      return hiddenOverlayNames.has(name);
    },
    isVisible(): boolean {
      return true;
    },
  };
}

export const PluginPreviewHarness: React.FC = () => {
  const initialParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const bareMode = initialParams.get('bare') === '1';

  const [catalog, setCatalog] = useState<AssetCatalog | null>(null);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [query, setQuery] = useState<string>(() => initialParams.get('preview_plugin') ?? '');
  const [explicitSubComp, setExplicitSubComp] = useState<string>(
    () => initialParams.get('subcomp') ?? '',
  );
  const [searchFilter, setSearchFilter] = useState('');
  const [overrides, setOverrides] = useState<Record<string, number>>({});
  const [loadedTree, setLoadedTree] = useState<ParsedGuiTree | null>(null);
  const [loadedParams, setLoadedParams] = useState<ParsedParamTable | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [renderToken, setRenderToken] = useState(1);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const tokenRef = useRef(1);

  useEffect(() => {
    let cancelled = false;
    fetchAssetCatalog()
      .then((cat) => {
        if (cancelled) return;
        setCatalog(cat);
        if (cat) {
          window.__YR_PREVIEW_CATALOG = cat.bundles.filter(
            (b) => b.scope === 'plugins' && b.has_gui_xml,
          );
        }
        setCatalogLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setCatalogLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const pluginBundles = useMemo(() => {
    if (!catalog) return [];
    return catalog.bundles
      .filter((b) => b.scope === 'plugins' && b.has_gui_xml)
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [catalog]);

  // Expose fast in-page switch API for automated headless capture without full page reloads.
  useEffect(() => {
    window.__YR_SET_PREVIEW = (nextQuery: string, nextSubComp?: string) => {
      const nextToken = tokenRef.current + 1;
      tokenRef.current = nextToken;
      window.__YR_PREVIEW_READY = undefined;
      setOverrides({});
      setLoadedTree(null);
      setLoadedParams(null);
      setLoadFailed(false);
      setQuery(nextQuery);
      setExplicitSubComp(nextSubComp ?? '');
      setRenderToken(nextToken);
      return nextToken;
    };
    return () => {
      delete window.__YR_SET_PREVIEW;
    };
  }, []);

  // Resolve target bundle & SubComp from query
  const resolved = useMemo(() => {
    if (!catalogLoaded) return { entry: null as BundleAssetEntry | null, subComp: undefined as string | undefined };
    const effectiveQuery = query.trim();
    if (!effectiveQuery) {
      const first = !bareMode ? (pluginBundles[0] ?? null) : null;
      return {
        entry: first,
        subComp: first ? pickDefaultSubComp(first, '', null) : undefined,
      };
    }
    const { base, channelHint } = stripChannelSuffix(effectiveQuery);
    const entry =
      findPluginBundleByName(effectiveQuery, explicitSubComp || undefined) ??
      findPluginBundleByName(base, explicitSubComp || undefined) ??
      null;
    if (!entry) return { entry: null, subComp: undefined };
    return {
      entry,
      subComp: pickDefaultSubComp(entry, explicitSubComp, channelHint),
    };
  }, [catalogLoaded, query, explicitSubComp, bareMode, pluginBundles]);

  const handleOverrideChange = useCallback((key: string, value: number) => {
    setOverrides((prev) => ({ ...prev, [key]: value }));
  }, []);

  const binding = useMemo(
    () => createOfflineBinding(loadedTree, loadedParams, overrides, handleOverrideChange),
    [loadedTree, loadedParams, overrides, handleOverrideChange],
  );

  // Sync URL cleanly using replaceState when interactively switching plugins
  const selectInteractive = useCallback((bundleName: string, subComp = '') => {
    const nextToken = tokenRef.current + 1;
    tokenRef.current = nextToken;
    window.__YR_PREVIEW_READY = undefined;
    setOverrides({});
    setLoadedTree(null);
    setLoadedParams(null);
    setLoadFailed(false);
    setQuery(bundleName);
    setExplicitSubComp(subComp);
    setRenderToken(nextToken);
    const url = new URL(window.location.href);
    url.searchParams.set('preview_plugin', bundleName);
    if (subComp) url.searchParams.set('subcomp', subComp);
    else url.searchParams.delete('subcomp');
    window.history.replaceState(null, '', url.toString());
  }, []);

  // Wait for ZIP unpack + XML tree + all <img> elements to decode, then signal __YR_PREVIEW_READY.
  useEffect(() => {
    if (!catalogLoaded) return;
    const activeToken = renderToken;
    let cancelled = false;

    if (!resolved.entry) {
      if (query.trim()) {
        window.__YR_PREVIEW_READY = {
          token: activeToken,
          status: 'not_found',
          query,
          bundle: '',
          subComp: explicitSubComp,
          width: 0,
          height: 0,
          controllers: 0,
          picts: 0,
          brokenImgs: 0,
          totalImgs: 0,
        };
      }
      return;
    }

    if (loadFailed) {
      window.__YR_PREVIEW_READY = {
        token: activeToken,
        status: 'empty',
        query,
        bundle: resolved.entry.name,
        subComp: resolved.subComp ?? '',
        width: 0,
        height: 0,
        controllers: 0,
        picts: 0,
        brokenImgs: 0,
        totalImgs: 0,
      };
      return;
    }

    if (!loadedTree) return;

    const entry = resolved.entry;
    const activeSubComp = resolved.subComp ?? '';

    (async () => {
      try {
        await ensureBundleSprites('plugins', entry.name);
      } catch {
        // Proceed even if sprite unpack returned null
      }
      if (cancelled || tokenRef.current !== activeToken) return;

      // Allow React to flush updated blob URLs into DOM
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      if (cancelled || tokenRef.current !== activeToken) return;

      const stage = stageRef.current;
      const imgs = stage ? Array.from(stage.querySelectorAll('img')) : [];
      await Promise.all(
        imgs.map(
          (img) =>
            new Promise<void>((resolve) => {
              if (img.complete) {
                resolve();
                return;
              }
              const timer = window.setTimeout(resolve, 1500);
              const done = () => {
                window.clearTimeout(timer);
                resolve();
              };
              img.addEventListener('load', done, { once: true });
              img.addEventListener('error', done, { once: true });
            }),
        ),
      );
      if (cancelled || tokenRef.current !== activeToken) return;

      // Final paint settle frame
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      if (cancelled || tokenRef.current !== activeToken) return;

      const finalImgs = stage ? Array.from(stage.querySelectorAll('img')) : [];
      const brokenImgs = finalImgs.filter((img) => !img.complete || img.naturalWidth === 0).length;
      const isEmpty = loadedTree.controllers.length === 0 && loadedTree.picts.length === 0;
      const stageRect = stage ? stage.getBoundingClientRect() : null;
      const actualW =
        stageRect && stageRect.width > 0 ? Math.round(stageRect.width) : loadedTree.viewRect.w;
      const actualH =
        stageRect && stageRect.height > 0 ? Math.round(stageRect.height) : loadedTree.viewRect.h;

      window.__YR_PREVIEW_READY = {
        token: activeToken,
        status: isEmpty ? 'empty' : 'ok',
        query,
        bundle: entry.name,
        subComp: activeSubComp,
        width: actualW,
        height: actualH,
        controllers: loadedTree.controllers.length,
        picts: loadedTree.picts.length,
        brokenImgs,
        totalImgs: finalImgs.length,
      };
    })();

    return () => {
      cancelled = true;
    };
  }, [catalogLoaded, resolved.entry, resolved.subComp, loadedTree, loadFailed, query, explicitSubComp, renderToken]);

  const rendererNode = resolved.entry ? (
    <div
      id="yr-preview-stage"
      ref={stageRef}
      style={{
        position: 'relative',
        display: 'inline-block',
        lineHeight: 0,
        background: '#000',
      }}
    >
      <WavesGUITreeRenderer
        key={`${resolved.entry.name}::${resolved.subComp ?? '*'}::${renderToken}`}
        scope="plugins"
        bundle={resolved.entry.name}
        subComp={resolved.subComp}
        binding={binding}
        customWidgets={BUILTIN_CUSTOM_WIDGETS}
        scaleMode="native"
        scale={1}
        onLoaded={(tree, params) => {
          setLoadedTree(tree);
          setLoadedParams(params);
          if (tree.controllers.length === 0 && tree.picts.length === 0) {
            setLoadFailed(true);
          }
        }}
        fallback={
          <div style={{ padding: '24px', color: '#9ca3af', fontSize: '13px' }}>
            Loading {resolved.entry.name}...
          </div>
        }
      />
    </div>
  ) : (
    <div style={{ padding: '24px', color: '#9ca3af', fontSize: '13px' }}>
      {catalogLoaded ? `Plugin not found: ${query || '(none selected)'}` : 'Loading asset catalog...'}
    </div>
  );

  if (bareMode) {
    return (
      <div
        style={{
          margin: 0,
          padding: 0,
          minWidth: '100vw',
          minHeight: '100vh',
          background: '#000',
          overflow: 'auto',
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'flex-start',
        }}
      >
        {rendererNode}
      </div>
    );
  }

  const filteredBundles = useMemo(() => {
    const q = searchFilter.trim().toLowerCase();
    if (!q) return pluginBundles;
    return pluginBundles.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        (b.aliases ?? []).some((a) => a.toLowerCase().includes(q)),
    );
  }, [pluginBundles, searchFilter]);

  return (
    <div
      style={{
        display: 'flex',
        width: '100vw',
        height: '100vh',
        background: '#161616',
        color: '#e5e5e5',
        fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif',
        overflow: 'hidden',
      }}
    >
      {/* Left plugin catalog sidebar */}
      <aside
        style={{
          width: '260px',
          flexShrink: 0,
          background: '#222222',
          borderRight: '1px solid #3c3c3c',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div style={{ padding: '10px', borderBottom: '1px solid #3c3c3c' }}>
          <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '6px', color: '#38c9ff' }}>
            Offline Plugin Preview ({pluginBundles.length})
          </div>
          <input
            type="text"
            value={searchFilter}
            onChange={(e) => setSearchFilter(e.target.value)}
            placeholder="Search bundle..."
            style={{
              width: '100%',
              boxSizing: 'border-box',
              background: '#141414',
              color: '#f0f0f0',
              border: '1px solid #555',
              padding: '5px 8px',
              fontSize: '12px',
              outline: 'none',
            }}
          />
        </div>
        <div style={{ flex: 1, overflowY: 'auto' }}>
          {filteredBundles.map((b) => {
            const active = resolved.entry?.name === b.name;
            return (
              <div
                key={b.name}
                onClick={() => selectInteractive(b.name, '')}
                style={{
                  padding: '6px 10px',
                  fontSize: '12px',
                  cursor: 'pointer',
                  background: active ? '#38c9ff' : 'transparent',
                  color: active ? '#111' : '#e0e0e0',
                  fontWeight: active ? 700 : 400,
                  borderBottom: '1px solid #2d2d2d',
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: '6px',
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {b.name}
                </span>
                <span style={{ opacity: 0.7, fontSize: '11px', flexShrink: 0 }}>
                  {b.subcomps?.length ?? 0}
                </span>
              </div>
            );
          })}
        </div>
      </aside>

      {/* Main preview canvas */}
      <main
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <header
          style={{
            height: '42px',
            flexShrink: 0,
            background: '#2b2b2b',
            borderBottom: '1px solid #444',
            padding: '0 14px',
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            fontSize: '12px',
          }}
        >
          <span style={{ fontWeight: 700, color: '#fff' }}>
            {resolved.entry ? resolved.entry.name : 'Select a plugin'}
          </span>
          {loadedTree && (
            <span style={{ color: '#9ca3af' }}>
              {loadedTree.viewRect.w}x{loadedTree.viewRect.h} ({loadedTree.controllers.length} ctrls,{' '}
              {loadedTree.picts.length} picts)
            </span>
          )}
          {resolved.entry?.subcomps && resolved.entry.subcomps.length > 0 && (
            <div style={{ display: 'flex', gap: '4px', marginLeft: 'auto', flexWrap: 'wrap' }}>
              {resolved.entry.subcomps.slice(0, 10).map((sc) => {
                const isCur = resolved.subComp === sc;
                return (
                  <button
                    key={sc}
                    type="button"
                    onClick={() => selectInteractive(resolved.entry!.name, sc)}
                    style={{
                      background: isCur ? '#38c9ff' : '#1a1a1a',
                      color: isCur ? '#111' : '#ddd',
                      border: '1px solid #555',
                      padding: '2px 7px',
                      fontSize: '11px',
                      fontWeight: isCur ? 700 : 500,
                      cursor: 'pointer',
                    }}
                  >
                    {sc}
                  </button>
                );
              })}
            </div>
          )}
        </header>
        <div
          style={{
            flex: 1,
            overflow: 'auto',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '20px',
            background: '#111',
          }}
        >
          {rendererNode}
        </div>
      </main>
    </div>
  );
};
