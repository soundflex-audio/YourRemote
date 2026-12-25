import React, { useEffect, useMemo, useState } from 'react';
import {
  WavesGUITreeRenderer,
  ensureBundleSprites,
  getCachedBundleXml,
  loadBundleXml,
  parseGuiXml,
  parseParamXml,
  type CustomWidgetRegistry,
  type GuiTreeBinding,
  type ParsedGuiTree,
  type ParsedParamTable,
} from '../../guitree';

const ovvTreeCache = new Map<string, ParsedGuiTree>();
const ovvParamCache = new Map<string, ParsedParamTable | null>();

function getSyncParsedOvv(
  bundle: string,
  subComp?: string,
): { tree: ParsedGuiTree | null; params: ParsedParamTable | null } {
  const cacheKey = `${bundle}/${subComp ?? '*'}`;
  let tree = ovvTreeCache.get(cacheKey) ?? null;
  let params = ovvParamCache.get(cacheKey) ?? null;
  if (!tree) {
    const rawGui = getCachedBundleXml('overview', bundle, 'GUIXML.xml');
    if (rawGui) {
      tree = parseGuiXml(rawGui, { subComp, preferredOs: 'Win' });
      ovvTreeCache.set(cacheKey, tree);
    }
  }
  if (!ovvParamCache.has(cacheKey)) {
    const rawParam = getCachedBundleXml('overview', bundle, 'ParamXML.xml');
    if (rawParam) {
      params = parseParamXml(rawParam, subComp);
      ovvParamCache.set(cacheKey, params);
    }
  }
  return { tree, params };
}

export interface OvvXmlModuleProps {
  bundle: string;
  subComp?: string;
  binding: GuiTreeBinding;
  customWidgets?: CustomWidgetRegistry;
  /** Render mode: 'fit' scales inside parent box; 'native' uses explicit scale */
  scaleMode?: 'native' | 'fit' | 'width';
  scale?: number;
  /** Optional post-transform over cached ParsedGuiTree (e.g. mono/stereo hiding) */
  transformTree?: (base: ParsedGuiTree) => ParsedGuiTree;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * High-performance shared wrapper for official LV1 `Overview.bundle/Contents/PlugIns/OVV*.bundle`
 * XML views. Shares parsed `ParsedGuiTree` and `ParsedParamTable` across all 16+ strips with
 * synchronous preloaded cache hit (zero flash, zero redundant XML parsing).
 */
export const OvvXmlModule: React.FC<OvvXmlModuleProps> = React.memo(function OvvXmlModule({
  bundle,
  subComp,
  binding,
  customWidgets,
  scaleMode = 'native',
  scale = 1,
  transformTree,
  className,
  style,
}) {
  const [docs, setDocs] = useState<{
    key: string;
    tree: ParsedGuiTree | null;
    params: ParsedParamTable | null;
  }>(() => {
    const sync = getSyncParsedOvv(bundle, subComp);
    return { key: `${bundle}/${subComp ?? '*'}`, ...sync };
  });

  const targetKey = `${bundle}/${subComp ?? '*'}`;

  useEffect(() => {
    void ensureBundleSprites('overview', bundle);
    const sync = getSyncParsedOvv(bundle, subComp);
    if (sync.tree) {
      setDocs({ key: targetKey, tree: sync.tree, params: sync.params });
      return;
    }
    let cancelled = false;
    void (async () => {
      const [guiXml, paramXml] = await Promise.all([
        loadBundleXml('overview', bundle, 'GUIXML.xml'),
        loadBundleXml('overview', bundle, 'ParamXML.xml'),
      ]);
      if (cancelled || !guiXml) return;
      const tree = parseGuiXml(guiXml, { subComp, preferredOs: 'Win' });
      const params = paramXml ? parseParamXml(paramXml, subComp) : null;
      ovvTreeCache.set(targetKey, tree);
      ovvParamCache.set(targetKey, params);
      setDocs({ key: targetKey, tree, params });
    })();
    return () => {
      cancelled = true;
    };
  }, [bundle, subComp, targetKey]);

  const effectiveBase = docs.key === targetKey ? docs.tree : getSyncParsedOvv(bundle, subComp).tree;
  const effectiveParams =
    docs.key === targetKey ? docs.params : getSyncParsedOvv(bundle, subComp).params;

  const finalTree = useMemo(() => {
    if (!effectiveBase) return null;
    return transformTree ? transformTree(effectiveBase) : effectiveBase;
  }, [effectiveBase, transformTree]);

  if (!finalTree) {
    return <div className={className} style={style} />;
  }

  return (
    <WavesGUITreeRenderer
      scope="overview"
      bundle={bundle}
      subComp={subComp}
      parsedTree={finalTree}
      parsedParams={effectiveParams ?? undefined}
      binding={binding}
      customWidgets={customWidgets}
      scaleMode={scaleMode}
      scale={scale}
      className={className}
      style={style}
    />
  );
});
