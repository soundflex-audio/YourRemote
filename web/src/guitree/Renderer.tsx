import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ensureBundleSprites,
  getBundleEntry,
  getCachedBundleXml,
  getSpriteBlobUrl,
  getSpriteDimsByUrl,
  getSpriteZipSource,
  getZipStoreVersion,
  loadBundleXml,
  subscribeZipStore,
  type AssetScope,
  type SpriteZipSource,
} from './zipStore';
import {
  applySkinToTree,
  getNormalizedParamDefault,
  normalizedToRealWorld,
  parseGuiXml,
  parseParamXml,
  parseSkinXml,
  realWorldToNormalized,
  type GuiController,
  type ParsedGuiTree,
  type ParsedParamTable,
  type ParsedSkinTable,
} from './parser';
import {
  ExternalBitmapWinOverlay,
  ExternalTextWinOverlay,
  STANDARD_WIDGETS,
  StaticPictureWidget,
  getExternalBitmapWins,
  getExternalTextWins,
  type CustomWidgetRegistry,
  type GuiTreeBinding,
} from './widgets';

export interface WavesGUITreeRendererProps {
  scope: AssetScope;
  bundle: string;
  /** Optional SubComp filter (e.g. "MQ4S", "CFLS", "CDYS", "MCAU", "MCMO", "OVLA") */
  subComp?: string;
  /** Whether the hosting plugin/module is currently bypassed */
  bypassed?: boolean;
  /** Effective host/session sample rate in Hz (defaults to 48000 when unavailable) */
  sampleRate?: number;
  binding: GuiTreeBinding;
  /** Pluggable overrides keyed by exact controller Name or `<Class Type="...">` */
  customWidgets?: CustomWidgetRegistry;
  /** Optional pre-parsed GUI tree (skips XML fetch/parse when supplied) */
  parsedTree?: ParsedGuiTree;
  /** Optional pre-parsed ParamXML table */
  parsedParams?: ParsedParamTable;
  /** Key passed into GuiTreeBinding methods: controller name (default) or primary param name */
  bindBy?: 'controller' | 'param';
  /** Canvas fit strategy */
  scaleMode?: 'native' | 'fit' | 'width';
  /** Manual scale multiplier (used when scaleMode === 'native') */
  scale?: number;
  className?: string;
  style?: React.CSSProperties;
  onLoaded?: (tree: ParsedGuiTree, params: ParsedParamTable | null) => void;
  fallback?: React.ReactNode;
  /** Optional native-coordinate overlay (e.g. real-time GraphicStream RTA canvas) */
  overlay?: React.ReactNode;
}

interface LoadedBundleDocs {
  key: string;
  tree: ParsedGuiTree | null;
  params: ParsedParamTable | null;
  skins: ParsedSkinTable | null;
  error: boolean;
}

const parsedTreeCache = new Map<string, ParsedGuiTree>();
const parsedParamCache = new Map<string, ParsedParamTable>();
const parsedSkinCache = new Map<string, ParsedSkinTable | null>();

interface AlphaMaskSample {
  w: number;
  h: number;
  alpha: Uint8Array;
  bbox: { x0: number; y0: number; x1: number; y1: number } | null;
}
const alphaMaskCache = new Map<string, AlphaMaskSample | null>();
const alphaMaskListeners = new Set<() => void>();

function ensureAlphaMaskLoaded(url: string): AlphaMaskSample | null {
  const cached = alphaMaskCache.get(url);
  if (cached !== undefined) return cached;
  alphaMaskCache.set(url, null);
  const img = new Image();
  img.onload = () => {
    try {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (w <= 0 || h <= 0) return;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, w, h).data;
      const alpha = new Uint8Array(w * h);
      let minX = w;
      let minY = h;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          const a = data[i * 4 + 3];
          alpha[i] = a;
          if (a > 16) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      const bbox =
        maxX >= minX && maxY >= minY
          ? {
              x0: minX / w,
              y0: minY / h,
              x1: (maxX + 1) / w,
              y1: (maxY + 1) / h,
            }
          : null;
      alphaMaskCache.set(url, { w, h, alpha, bbox });
      for (const fn of alphaMaskListeners) fn();
    } catch {
      // Ignore canvas read errors
    }
  };
  img.src = url;
  return null;
}

function isAlphaMaskHit(url: string, normX: number, normY: number): boolean {
  const sample = ensureAlphaMaskLoaded(url);
  if (!sample) return false;
  const x = Math.max(0, Math.min(sample.w - 1, Math.floor(normX * sample.w)));
  const y = Math.max(0, Math.min(sample.h - 1, Math.floor(normY * sample.h)));
  return sample.alpha[y * sample.w + x] > 16;
}

export const WavesGUITreeRenderer: React.FC<WavesGUITreeRendererProps> = ({
  scope,
  bundle,
  subComp,
  bypassed = false,
  sampleRate = 48000,
  binding,
  customWidgets,
  parsedTree,
  parsedParams,
  bindBy = 'controller',
  scaleMode = 'native',
  scale: explicitScale = 1,
  className,
  style,
  onLoaded,
  fallback,
  overlay,
}) => {
  // Re-render automatically once the bundle's sprite ZIP(s) finish unpacking
  const zipVersion = useSyncExternalStore(
    subscribeZipStore,
    getZipStoreVersion,
    getZipStoreVersion,
  );

  const cacheKey = `${scope}/${bundle}/${subComp ?? '*'}`;
  const resolveSyncDocs = (): LoadedBundleDocs => {
    if (parsedTree) {
      return {
        key: cacheKey,
        tree: parsedTree,
        params: parsedParams ?? null,
        skins: null,
        error: false,
      };
    }
    let tree = parsedTreeCache.get(cacheKey) ?? null;
    let params = parsedParamCache.get(cacheKey) ?? null;
    let skins = parsedSkinCache.get(cacheKey) ?? null;
    if (!tree) {
      const cachedGui = getCachedBundleXml(scope, bundle, 'GUIXML.xml');
      if (cachedGui) {
        tree = parseGuiXml(cachedGui, { subComp, preferredOs: 'Win' });
        parsedTreeCache.set(cacheKey, tree);
      }
    }
    if (!params) {
      const cachedParam = getCachedBundleXml(scope, bundle, 'ParamXML.xml');
      if (cachedParam) {
        params = parseParamXml(cachedParam, subComp);
        parsedParamCache.set(cacheKey, params);
      }
    }
    if (!parsedSkinCache.has(cacheKey)) {
      const cachedSkin = getCachedBundleXml(scope, bundle, 'Skin.xml');
      if (cachedSkin) {
        skins = parseSkinXml(cachedSkin, { subComp, preferredOs: 'Win' });
        parsedSkinCache.set(cacheKey, skins);
      }
    }
    return { key: cacheKey, tree, params, skins, error: false };
  };
  const [loaded, setLoaded] = useState<LoadedBundleDocs>(resolveSyncDocs);

  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  // Lazily fetch & parse GUIXML + ParamXML + optional Skin.xml and trigger raw ZIP unpack
  useEffect(() => {
    void ensureBundleSprites(scope, bundle);

    if (parsedTree) {
      setLoaded({
        key: cacheKey,
        tree: parsedTree,
        params: parsedParams ?? null,
        skins: null,
        error: false,
      });
      onLoadedRef.current?.(parsedTree, parsedParams ?? null);
      return;
    }

    const bundleEntry = getBundleEntry(scope, bundle);
    const expectSkinXml = Boolean(bundleEntry?.has_skin_xml);
    const cachedTree = parsedTreeCache.get(cacheKey);
    const cachedParams = parsedParamCache.get(cacheKey) ?? null;
    const hasSkinCached = parsedSkinCache.has(cacheKey);
    if (cachedTree && (!expectSkinXml || hasSkinCached)) {
      setLoaded({
        key: cacheKey,
        tree: cachedTree,
        params: cachedParams,
        skins: parsedSkinCache.get(cacheKey) ?? null,
        error: false,
      });
      onLoadedRef.current?.(cachedTree, cachedParams);
      return;
    }

    let cancelled = false;
    void (async () => {
      const [guiXml, paramXml, skinXml] = await Promise.all([
        cachedTree ? Promise.resolve(null) : loadBundleXml(scope, bundle, 'GUIXML.xml'),
        cachedParams ? Promise.resolve(null) : loadBundleXml(scope, bundle, 'ParamXML.xml'),
        expectSkinXml && !hasSkinCached
          ? loadBundleXml(scope, bundle, 'Skin.xml')
          : Promise.resolve(null),
      ]);
      if (cancelled) return;
      const tree =
        cachedTree ?? (guiXml ? parseGuiXml(guiXml, { subComp, preferredOs: 'Win' }) : null);
      if (!tree) {
        setLoaded({ key: cacheKey, tree: null, params: null, skins: null, error: true });
        return;
      }
      const params = cachedParams ?? (paramXml ? parseParamXml(paramXml, subComp) : null);
      let skins = parsedSkinCache.get(cacheKey) ?? null;
      if (expectSkinXml && !hasSkinCached) {
        skins = skinXml ? parseSkinXml(skinXml, { subComp, preferredOs: 'Win' }) : null;
        parsedSkinCache.set(cacheKey, skins);
      }
      parsedTreeCache.set(cacheKey, tree);
      if (params) parsedParamCache.set(cacheKey, params);
      setLoaded({ key: cacheKey, tree, params, skins, error: false });
      onLoadedRef.current?.(tree, params);
    })();

    return () => {
      cancelled = true;
    };
  }, [scope, bundle, subComp, cacheKey, parsedTree, parsedParams]);

  // Responsive container measurement for 'fit' / 'width' scale modes (useLayoutEffect avoids 1-frame unscaled flash)
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerSize, setContainerSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  useLayoutEffect(() => {
    if (scaleMode === 'native') return;
    const el = containerRef.current;
    if (!el) return;
    const measureNow = () => {
      const cs = window.getComputedStyle(el);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const w = el.clientWidth - padX;
      const h = el.clientHeight - padY;
      if (w > 0 && h > 0) {
        setContainerSize((prev) =>
          Math.abs(prev.w - w) < 0.5 && Math.abs(prev.h - h) < 0.5 ? prev : { w, h },
        );
      }
    };
    measureNow();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measureNow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [scaleMode]);

  // Track focused/active/hovered controller key for <TextWin><ShowOnHover /></TextWin>
  // In Waves plugins, ShowOnHover text boxes open on press/focus (and stay while selected),
  // rather than popping up on passive mouse hover (unless SetOnHover flag is set).
  const [focusedCtrlKey, setFocusedCtrlKey] = useState<string | null>(null);
  const [hoveredCtrlKey, setHoveredCtrlKey] = useState<string | null>(null);
  const [activeCtrlKey, setActiveCtrlKey] = useState<string | null>(null);
  // Local state for non-automated GUI-only parameters (e.g. Tab selection PARAM_SCREEN_TAB)
  const [localParamValues, setLocalParamValues] = useState<Record<string, number>>({});
  const ctrlPointerDownRef = useRef(false);

  useEffect(() => {
    setFocusedCtrlKey(null);
    setHoveredCtrlKey(null);
    setActiveCtrlKey(null);
    setLocalParamValues({});
  }, [scope, bundle, subComp]);

  useEffect(() => {
    if (!activeCtrlKey) return;
    const clearActive = () => setActiveCtrlKey(null);
    window.addEventListener('pointerup', clearActive);
    window.addEventListener('pointercancel', clearActive);
    return () => {
      window.removeEventListener('pointerup', clearActive);
      window.removeEventListener('pointercancel', clearActive);
    };
  }, [activeCtrlKey]);

  const activeDocs = loaded.key === cacheKey && loaded.tree ? loaded : resolveSyncDocs();
  const baseTree = activeDocs.tree;
  const activeParams = activeDocs.params;
  const activeSkins = activeDocs.skins;

  // Unified bidirectional bridge between GUIXML controller names, <Param Name="PARAM_*">,
  // sibling controllers sharing the same PARAM_* (e.g. IncDec / FixedState), and ParamXML Labels.
  const paramBridge = useMemo(() => {
    const paramToCandidates = new Map<string, string[]>();
    const ctrlToPrimaryParam = new Map<string, string>();
    const pushCand = (paramName: string, cand: string | undefined) => {
      const clean = cand?.trim();
      if (!clean) return;
      const list = paramToCandidates.get(paramName) ?? [];
      if (!list.includes(clean)) {
        list.push(clean);
        paramToCandidates.set(paramName, list);
      }
    };

    if (baseTree) {
      // Pass 1: single-parameter primary controls (knobs, sliders, toggles, radios, popups)
      for (const ctrl of baseTree.controllers) {
        if (ctrl.primaryParam && ctrl.params.length === 1 && !ctrlToPrimaryParam.has(ctrl.name)) {
          ctrlToPrimaryParam.set(ctrl.name, ctrl.primaryParam);
        }
        if (
          ctrl.primitive === 'NoGUI' ||
          ctrl.primitive === 'Marker' ||
          ctrl.primitive === 'Custom' ||
          ctrl.primitive === 'IncDec'
        ) {
          continue;
        }
        if (ctrl.primaryParam && ctrl.params.length === 1) {
          pushCand(ctrl.primaryParam, ctrl.name);
        }
      }
      // Pass 2: remaining controllers (including IncDec / multi-param controls)
      for (const ctrl of baseTree.controllers) {
        if (ctrl.primaryParam && !ctrlToPrimaryParam.has(ctrl.name)) {
          ctrlToPrimaryParam.set(ctrl.name, ctrl.primaryParam);
        }
        if (ctrl.primitive === 'NoGUI' || ctrl.primitive === 'Marker') continue;
        if (ctrl.primaryParam) {
          pushCand(ctrl.primaryParam, ctrl.name);
        }
      }
    }

    // Pass 3: ParamXML Labels & raw PARAM_* names
    if (activeParams) {
      for (const p of activeParams.params) {
        if (p.label) pushCand(p.name, p.label);
        pushCand(p.name, p.name);
      }
    }

    // Also allow resolving by ParamXML Label -> primary controller
    const labelToParam = new Map<string, string>();
    if (activeParams) {
      for (const p of activeParams.params) {
        if (p.label && !labelToParam.has(p.label)) {
          labelToParam.set(p.label, p.name);
        }
      }
    }

    return { paramToCandidates, ctrlToPrimaryParam, labelToParam };
  }, [baseTree, activeParams]);

  // Build ParamXML LinkGroups rules so stereo/linked controls mirror smoothly
  // on the very same frame without sending conflicting dual writes.
  const linkEngine = useMemo(() => {
    const membersByGroup = new Map<number, string[]>();
    const rulesByGroup = new Map<
      number,
      Array<{
        controllerParam: string;
        enabledValue: number;
        linkFunction: 'relative' | 'absolute';
      }>
    >();

    if (activeParams) {
      for (const p of activeParams.params) {
        if (p.linkGroups) {
          for (const g of p.linkGroups) {
            const list = membersByGroup.get(g) ?? [];
            if (!list.includes(p.name)) list.push(p.name);
            membersByGroup.set(g, list);
          }
        }
        if (p.linkControls) {
          for (const rule of p.linkControls) {
            for (const g of rule.groupNumbers) {
              const list = rulesByGroup.get(g) ?? [];
              list.push({
                controllerParam: p.name,
                enabledValue: rule.enabledValue,
                linkFunction: rule.linkFunction,
              });
              rulesByGroup.set(g, list);
            }
          }
        }
      }
    }

    return { membersByGroup, rulesByGroup };
  }, [activeParams]);

  const gestureRef = useRef<{
    allKeys: string[];
    startByKey: Map<string, number>;
    siblingsByPrimary: Map<string, string[]>;
    peersByPrimary: Map<string, Array<{ peerKey: string; linkFunction: 'relative' | 'absolute' }>>;
  } | null>(null);

  const effectiveBinding = useMemo<GuiTreeBinding>(() => {
    const resolveKey = (name: string): string => {
      if (bindBy === 'param' || paramBridge.paramToCandidates.size === 0) return name;
      if (binding.hasParam) {
        // When a caller passes a raw ParamXML name (e.g. PARAM_SELECTED_1_STATE), prefer a
        // matching automated controller candidate (e.g. "Band 1 On/Off") before falling back to
        // raw param_alg_states (which may hold inverted AlgBitmap current_image_idx values).
        if (paramBridge.paramToCandidates.has(name)) {
          const candidates = paramBridge.paramToCandidates.get(name)!;
          for (const cand of candidates) {
            if (cand !== name && binding.hasParam(cand)) return cand;
          }
          if (binding.hasParam(name)) return name;
          if (candidates.length > 0) return candidates[0];
          return name;
        }
        if (binding.hasParam(name)) return name;
        const paramName =
          paramBridge.ctrlToPrimaryParam.get(name) ?? paramBridge.labelToParam.get(name);
        if (paramName) {
          const candidates = paramBridge.paramToCandidates.get(paramName);
          if (candidates) {
            for (const cand of candidates) {
              if (binding.hasParam(cand)) return cand;
            }
            if (candidates.length > 0) return candidates[0];
          }
        }
        return name;
      }
      return paramBridge.paramToCandidates.get(name)?.[0] ?? name;
    };

    const resolveParamName = (name: string): string | undefined => {
      if (activeParams?.byName.has(name)) return name;
      return paramBridge.ctrlToPrimaryParam.get(name) ?? paramBridge.labelToParam.get(name);
    };

    const collectSameParamSiblings = (name: string, targetKey: string): string[] => {
      if (bindBy === 'param' || !binding.hasParam) return [];
      const selfParamName = resolveParamName(name);
      if (!selfParamName) return [];
      const candidates = paramBridge.paramToCandidates.get(selfParamName);
      if (!candidates || candidates.length < 2) return [];
      const out: string[] = [];
      for (const cand of candidates) {
        if (cand === targetKey || out.includes(cand)) continue;
        if (binding.hasParam(cand)) {
          out.push(cand);
        }
      }
      return out;
    };

    const collectActivePeers = (
      name: string,
    ): Array<{ peerKey: string; linkFunction: 'relative' | 'absolute' }> => {
      if (!activeParams || linkEngine.rulesByGroup.size === 0) return [];
      const selfParamName = resolveParamName(name);
      if (!selfParamName) return [];
      const selfDef = activeParams.byName.get(selfParamName);
      if (!selfDef?.linkGroups || selfDef.linkGroups.length === 0) return [];

      const out: Array<{ peerKey: string; linkFunction: 'relative' | 'absolute' }> = [];
      const visited = new Set<string>([selfParamName]);

      for (const groupId of selfDef.linkGroups) {
        const rules = linkEngine.rulesByGroup.get(groupId);
        const members = linkEngine.membersByGroup.get(groupId);
        if (!rules || !members || members.length < 2) continue;

        let activeFn: 'relative' | 'absolute' | null = null;
        for (const rule of rules) {
          const ctrlDef = activeParams.byName.get(rule.controllerParam);
          const ctrlNorm = binding.getValue(resolveKey(rule.controllerParam));
          const ctrlRw = ctrlDef ? normalizedToRealWorld(ctrlDef, ctrlNorm) : ctrlNorm;
          if (Math.abs(ctrlRw - rule.enabledValue) < 0.5) {
            activeFn = rule.linkFunction;
            break;
          }
        }
        if (!activeFn) continue;

        for (const peerParam of members) {
          if (visited.has(peerParam)) continue;
          visited.add(peerParam);
          const peerKey = resolveKey(peerParam);
          if (binding.hasParam && !binding.hasParam(peerKey)) continue;
          out.push({ peerKey, linkFunction: activeFn });
        }
      }
      return out;
    };

    return {
      hasParam: binding.hasParam
        ? (name: string) => {
            if (binding.hasParam!(name)) return true;
            const resolved = resolveKey(name);
            return resolved !== name && binding.hasParam!(resolved);
          }
        : undefined,
      getValue: (name: string) => {
        const targetKey = resolveKey(name);
        if (binding.hasParam && !binding.hasParam(targetKey)) {
          const pName = resolveParamName(name) ?? name;
          if (Object.prototype.hasOwnProperty.call(localParamValues, pName)) {
            return localParamValues[pName];
          }
          const pDef = activeParams?.byName.get(pName);
          return pDef ? getNormalizedParamDefault(pDef) : 0;
        }
        return binding.getValue(targetKey);
      },
      getDisplay: (name: string) => binding.getDisplay(resolveKey(name)),
      getDisplayFormat: binding.getDisplayFormat
        ? (name: string) => binding.getDisplayFormat!(resolveKey(name))
        : undefined,
      getStepCount: binding.getStepCount
        ? (name: string) => binding.getStepCount!(resolveKey(name))
        : undefined,
      getParamOptions: binding.getParamOptions
        ? (name: string) => binding.getParamOptions!(resolveKey(name))
        : undefined,
      beginGesture: (names: string[]) => {
        const startByKey = new Map<string, number>();
        const siblingsByPrimary = new Map<string, string[]>();
        const peersByPrimary = new Map<
          string,
          Array<{ peerKey: string; linkFunction: 'relative' | 'absolute' }>
        >();
        const keySet = new Set<string>();
        for (const n of names) {
          const pk = resolveKey(n);
          keySet.add(pk);
          startByKey.set(pk, binding.getValue(pk));
          const siblings = collectSameParamSiblings(n, pk);
          if (siblings.length > 0) {
            siblingsByPrimary.set(pk, siblings);
            for (const sib of siblings) {
              keySet.add(sib);
            }
          }
          const peers = collectActivePeers(n);
          if (peers.length > 0) {
            peersByPrimary.set(pk, peers);
            for (const p of peers) {
              keySet.add(p.peerKey);
              if (!startByKey.has(p.peerKey)) {
                startByKey.set(p.peerKey, binding.getValue(p.peerKey));
              }
            }
          }
        }
        const allKeys = Array.from(keySet);
        gestureRef.current = { allKeys, startByKey, siblingsByPrimary, peersByPrimary };
        binding.beginGesture?.(allKeys);
      },
      endGesture: (names: string[]) => {
        const snap = gestureRef.current;
        gestureRef.current = null;
        const allKeys = snap ? snap.allKeys : names.map(resolveKey);
        binding.endGesture?.(allKeys);
      },
      setValue: (name: string, val: number) => {
        const targetKey = resolveKey(name);
        if (binding.hasParam && !binding.hasParam(targetKey)) {
          const pName = resolveParamName(name) ?? name;
          setLocalParamValues((prev) => (prev[pName] === val ? prev : { ...prev, [pName]: val }));
          return;
        }
        const snap = gestureRef.current;
        if (snap && snap.startByKey.has(targetKey)) {
          binding.setValue(targetKey, val);
          const siblings = snap.siblingsByPrimary.get(targetKey);
          if (siblings && binding.previewLinkedValue) {
            for (const sib of siblings) {
              binding.previewLinkedValue(sib, val);
            }
          }
          const peers = snap.peersByPrimary.get(targetKey);
          if (peers && binding.previewLinkedValue) {
            const startPrimary = snap.startByKey.get(targetKey) ?? val;
            const totalDelta = val - startPrimary;
            for (const p of peers) {
              const startPeer = snap.startByKey.get(p.peerKey) ?? val;
              const peerNext =
                p.linkFunction === 'absolute'
                  ? val
                  : Math.max(0, Math.min(1, startPeer + totalDelta));
              binding.previewLinkedValue(p.peerKey, peerNext);
            }
          }
          return;
        }

        // Single-shot write (toggle click, popup selection, double-click reset, keyboard entry)
        const prevVal = binding.getValue(targetKey);
        binding.setValue(targetKey, val);
        const sameParamSiblings = collectSameParamSiblings(name, targetKey);
        const peers = collectActivePeers(name);
        const reconcileKeys: string[] = [targetKey];

        if (sameParamSiblings.length > 0) {
          for (const sib of sameParamSiblings) {
            binding.previewLinkedValue?.(sib, val);
            if (!reconcileKeys.includes(sib)) reconcileKeys.push(sib);
          }
        }
        if (peers.length > 0 && binding.previewLinkedValue) {
          const delta = val - prevVal;
          for (const p of peers) {
            const peerNext =
              p.linkFunction === 'absolute'
                ? val
                : Math.max(0, Math.min(1, binding.getValue(p.peerKey) + delta));
            binding.previewLinkedValue(p.peerKey, peerNext);
            if (!reconcileKeys.includes(p.peerKey)) reconcileKeys.push(p.peerKey);
          }
        }
        if (reconcileKeys.length > 1) {
          binding.scheduleReconcile?.(reconcileKeys);
        }
      },
      previewLinkedValue: binding.previewLinkedValue
        ? (name: string, val: number) => binding.previewLinkedValue!(resolveKey(name), val)
        : undefined,
      scheduleReconcile: binding.scheduleReconcile
        ? (names: string[]) => binding.scheduleReconcile!(names.map(resolveKey))
        : undefined,
      isVisible: binding.isVisible ? (name: string) => binding.isVisible!(resolveKey(name)) : undefined,
      isDisabled: binding.isDisabled ? (name: string) => binding.isDisabled!(resolveKey(name)) : undefined,
      isParamDisabled: binding.isParamDisabled,
      getParamSubSeq: binding.getParamSubSeq,
      getParamImageIdx: binding.getParamImageIdx,
      setAlgParam: binding.setAlgParam,
      getMeter: binding.getMeter ? (name: string) => binding.getMeter!(resolveKey(name)) : undefined,
      subscribeMeter: binding.subscribeMeter
        ? (name: string, listener: (norm: number, clip?: boolean) => void) =>
            binding.subscribeMeter!(resolveKey(name), listener)
        : undefined,
      getControlColor: binding.getControlColor
        ? (name: string) => binding.getControlColor!(resolveKey(name))
        : undefined,
      getControlTextColor: binding.getControlTextColor
        ? (name: string) => binding.getControlTextColor!(resolveKey(name))
        : undefined,
      getDefaultValue: binding.getDefaultValue
        ? (name: string) => binding.getDefaultValue!(resolveKey(name))
        : undefined,
      onAction: binding.onAction
        ? (name: string, payload?: unknown) => binding.onAction!(resolveKey(name), payload)
        : undefined,
      getMenuItems: binding.getMenuItems
        ? (name: string) => binding.getMenuItems!(resolveKey(name))
        : undefined,
    };
  }, [binding, paramBridge, bindBy, activeParams, linkEngine, localParamValues]);

  // Resolve active Waves `<Skin>` (Resources/Skin/1001) driven by collapse/expand parameters
  // across all Waves collapsible plugins (H-Reverb, DPR-402, Saphira, Scheps 73, dbx-160,
  // WLM, WLM Plus, TRACT SPL Meter, Curves Resolve).
  const activeSkinName = useMemo<string | null>(() => {
    if (!activeSkins || activeSkins.skins.length === 0 || !activeParams) return null;
    if (activeSkins.byName.has('Collapsed')) {
      for (const pName of ['PARAM_COLLAPSE', 'PARAM_USER_COLLAPSE', 'PARAM_COLLAPSED']) {
        if (activeParams.byName.has(pName)) {
          const isCollapsed = effectiveBinding.getValue(pName) >= 0.5;
          if (isCollapsed) return 'Collapsed';
          return 'Default';
        }
      }
    }
    if (activeSkins.byName.has('Simple') && activeParams.byName.has('PARAM_COLLAPSE')) {
      return effectiveBinding.getValue('PARAM_COLLAPSE') >= 0.5 ? 'Simple' : 'Default';
    }
    if (activeSkins.byName.has('Main') && activeParams.byName.has('PARAM_SKIN')) {
      return effectiveBinding.getValue('PARAM_SKIN') >= 0.5 ? 'Main' : 'Default';
    }
    if (activeSkins.byName.has('open') && activeParams.byName.has('PARAM_EXPAND_TAB')) {
      return effectiveBinding.getValue('PARAM_EXPAND_TAB') >= 0.5 ? 'open' : 'Default';
    }
    if (activeParams.byName.has('PARAM_SKIN_TYPE')) {
      const pDef = activeParams.byName.get('PARAM_SKIN_TYPE')!;
      const idx = Math.round(normalizedToRealWorld(pDef, effectiveBinding.getValue('PARAM_SKIN_TYPE')));
      if (idx === 1 && activeSkins.byName.has('Dark-Mode')) return 'Dark-Mode';
      if (idx === 2 && activeSkins.byName.has('Legacy')) return 'Legacy';
      return 'Default';
    }
    if (activeSkins.byName.has('Classic') && activeParams.byName.has('PARAM_MODERN_CLASSIC_SKIN')) {
      return effectiveBinding.getValue('PARAM_MODERN_CLASSIC_SKIN') >= 0.5 ? 'Classic' : 'Default';
    }
    if (activeSkins.byName.has('BigGraph') && activeParams.byName.has('PARAM_GRAPH_SIZE_SKIN')) {
      return effectiveBinding.getValue('PARAM_GRAPH_SIZE_SKIN') >= 0.5 ? 'BigGraph' : 'Default';
    }
    if (activeParams.byName.has('PARAM_RESIZE')) {
      const pDef = activeParams.byName.get('PARAM_RESIZE')!;
      const idx = Math.round(normalizedToRealWorld(pDef, effectiveBinding.getValue('PARAM_RESIZE')));
      if (idx === 0 && activeSkins.byName.has('SmallMeterSkin')) return 'SmallMeterSkin';
      if (idx === 2 && activeSkins.byName.has('LargeMeterSkin')) return 'LargeMeterSkin';
      return 'Default';
    }
    return null;
  }, [activeSkins, activeParams, effectiveBinding]);

  const activeTree = useMemo(
    () => (baseTree ? applySkinToTree(baseTree, activeSkins, activeSkinName) : null),
    [baseTree, activeSkins, activeSkinName],
  );

  const resolveSprite = useMemo(() => {
    // zipVersion dependency guarantees fresh lookups once JSZip unpacks blobs
    void zipVersion;
    return (resId: string) => getSpriteBlobUrl(scope, bundle, resId);
  }, [scope, bundle, zipVersion]);

  // Measured HiDPI pixel density per ZIP source (PNG_.zip defaults 1x, Webp.zip defaults 2x
  // and is calibrated from the actual Base picture naturalWidth / logical width once loaded).
  const [measuredScaleBySource, setMeasuredScaleBySource] = useState<
    Partial<Record<SpriteZipSource, number>>
  >({});

  useEffect(() => {
    setMeasuredScaleBySource({});
  }, [scope, bundle, subComp]);

  const handleBasePictureMeasure = useMemo(
    () => (resId: string, naturalW: number, expectedW: number) => {
      if (naturalW <= 0 || expectedW <= 0) return;
      const srcKind = getSpriteZipSource(scope, bundle, resId);
      if (!srcKind) return;
      const ratio = naturalW / expectedW;
      // Only snap clean 1x / 2x ratios (avoid distorted legacy fallback picts like 520 vs 800)
      const snapped = ratio >= 1.75 && ratio <= 2.25 ? 2 : ratio >= 0.85 && ratio <= 1.15 ? 1 : 0;
      if (snapped === 0) return;
      setMeasuredScaleBySource((prev) =>
        prev[srcKind] === snapped ? prev : { ...prev, [srcKind]: snapped },
      );
    },
    [scope, bundle],
  );

  // Synchronous Base picture HiDPI scale calibration from parsed ZIP header dimensions
  // (avoids frame-1 default-scale -> frame-2 onLoad snap on bundles with 1x WebP or 2x PNG).
  const syncScaleBySource = useMemo(() => {
    void zipVersion;
    const out: Partial<Record<SpriteZipSource, number>> = {};
    if (!activeTree) return out;
    const expectedViewW = activeTree.viewRect.w;
    for (const pic of activeTree.picts) {
      if (pic.type && pic.type.toLowerCase() !== 'base') continue;
      if (subComp && pic.subComp && pic.subComp.length > 0 && !pic.subComp.includes(subComp)) {
        continue;
      }
      const srcKind = getSpriteZipSource(scope, bundle, pic.resId);
      if (!srcKind || out[srcKind] !== undefined) continue;
      const dims = getSpriteDimsByUrl(resolveSprite(pic.resId));
      const expectedW = pic.rect?.w || expectedViewW;
      if (!dims || expectedW <= 0) continue;
      const ratio = dims.w / expectedW;
      const snapped = ratio >= 1.75 && ratio <= 2.25 ? 2 : ratio >= 0.85 && ratio <= 1.15 ? 1 : 0;
      if (snapped > 0) out[srcKind] = snapped;
    }
    return out;
  }, [activeTree, scope, bundle, subComp, zipVersion, resolveSprite]);

  const resolveSpriteScale = useMemo(() => {
    void zipVersion;
    return (resId: string): number => {
      const srcKind = getSpriteZipSource(scope, bundle, resId);
      if (!srcKind) return 1;
      const measured = measuredScaleBySource[srcKind] ?? syncScaleBySource[srcKind];
      if (measured && measured > 0) return measured;
      // Waves Webp.zip assets are 2x Retina across all scopes (plugins, emo-track, overview);
      // PNG_.zip assets are 1x.
      return srcKind === 'webp' ? 2 : 1;
    };
  }, [scope, bundle, zipVersion, measuredScaleBySource, syncScaleBySource]);

  const isControllerDisabled = (ctrl: GuiController, bindKey: string): boolean => {
    if (effectiveBinding.isDisabled?.(bindKey)) return true;
    // Waves <IgnoreDisableMode /> controls (e.g. F6 Band 1..8 Markers & marker 1..8 onoff tabs)
    // stay enabled and interactive regardless of parameter disabled notifications.
    if (ctrl.flags.IgnoreDisableMode === true) return false;
    if (effectiveBinding.isParamDisabled && ctrl.params.length > 0) {
      // Only UpdateGraphics="true" params register via cALGORITHM::AddParamController
      // to receive UpdateDisabledMode notifications (verified in WCBaseControl::Register).
      const subscribed = ctrl.params.filter((p) => p.updateGraphics);
      const candidates = subscribed.length > 0 ? subscribed : ctrl.params;
      if (ctrl.disableMode === 'whenAllDisabled') {
        return candidates.every((p) => effectiveBinding.isParamDisabled!(p.name));
      }
      // In WhenRequested mode, when a multi-param control registers dedicated DisplayOnlyParam
      // visibility gates (e.g. H-Delay PARAM_BPM_DUAL, PARAM_DELAY_TIME_*_MAIN_DISPLAY,
      // CLA MixHub PARAM_UPDATE_DISABLE_*, InPhase PARAM_SHOW_*_SCOPE), those gate params
      // drive ShowControl/HideControl directly rather than shared interactive params.
      if (candidates.length > 1 && activeParams) {
        const gateParams = candidates.filter((p) => {
          const def = activeParams.byName.get(p.name);
          if (!def?.displayOnly) return false;
          return (
            p.registerTypes.length === 0 ||
            p.registerTypes.every((r) => {
              const rt = r.type.toLowerCase();
              return rt === 'displayonly' || rt === 'none';
            })
          );
        });
        if (gateParams.length > 0) {
          return gateParams.some((p) => effectiveBinding.isParamDisabled!(p.name));
        }
      }
      return candidates.some((p) => effectiveBinding.isParamDisabled!(p.name));
    }
    return false;
  };

  // Deduplicate mutually exclusive same-primitive, same-rect stand-in controls
  // (e.g. Sub Align ms/ft/m speakers & delay knobs, AudioTrack 4-band shared knobs,
  // H-Reverb LFO Free/Sync). Excludes Marker, NoGUI, VU/PolygonVU which legitimately stack,
  // and excludes controls currently hidden by HideWhenDisabled so active controls win.
  // Must stay above any early return to preserve React hook ordering.
  const overlapWinnerBySlot = useMemo(() => {
    const winners = new Map<string, string>();
    if (!activeTree) return winners;
    const bySlot = new Map<
      string,
      Array<{ key: string; param: string; score: number }>
    >();
    for (const ctrl of activeTree.controllers) {
      if (
        ctrl.flags.Hidden === true ||
        ctrl.masterAlpha === 0 ||
        ctrl.primitive === 'NoGUI' ||
        ctrl.primitive === 'Tab' ||
        ctrl.primitive === 'Marker' ||
        ctrl.primitive === 'VU' ||
        ctrl.primitive === 'PolygonVU'
      ) {
        continue;
      }
      if (ctrl.rect.w <= 0 || ctrl.rect.h <= 0 || !ctrl.primaryParam) continue;
      const bindKey = bindBy === 'param' ? ctrl.primaryParam : ctrl.name;
      if (effectiveBinding.isVisible && !effectiveBinding.isVisible(bindKey)) {
        continue;
      }
      const ctrlDisabled = isControllerDisabled(ctrl, bindKey);
      if (ctrl.flags.HideWhenDisabled === true && ctrlDisabled) {
        continue;
      }
      const hasParam = effectiveBinding.hasParam ? effectiveBinding.hasParam(bindKey) : true;
      const automatable = ctrl.flags.Automatable === true;
      const allRegs = ctrl.params.flatMap((p) => p.registerTypes.map((r) => r.type.toLowerCase()));
      const displayOnly =
        allRegs.length > 0 && allRegs.every((r) => r === 'displayonly' || r === 'none');
      // Strongly prefer non-disabled controls even when HideWhenDisabled is omitted on stacked
      // unit-specific controls (e.g. Sub Align's SubDelay Speaker / Meters / Feet & +/- buttons).
      const score =
        (!ctrlDisabled ? 8 : 0) + (hasParam ? 4 : 0) + (automatable ? 2 : 0) + (!displayOnly ? 1 : 0);
      const slotKey = `${ctrl.primitive}:${ctrl.rect.l},${ctrl.rect.t},${ctrl.rect.w},${ctrl.rect.h}`;
      const list = bySlot.get(slotKey) ?? [];
      list.push({
        key: `${ctrl.zIndex}_${ctrl.name}`,
        param: ctrl.primaryParam,
        score,
      });
      bySlot.set(slotKey, list);
    }
    for (const [slotKey, list] of bySlot) {
      const distinctParams = new Set(list.map((it) => it.param));
      if (distinctParams.size < 2) continue;
      let best = list[0];
      for (let i = 1; i < list.length; i++) {
        if (list[i].score > best.score) {
          best = list[i];
        }
      }
      winners.set(slotKey, best.key);
    }
    return winners;
  }, [activeTree, effectiveBinding, bindBy]);

  // Compute TabGroup visibility: any control whose <Group Name="..."> or <Control Name="...">
  // is governed by a <Class Type="Tab" TabGroup="..."> is shown only while its controlling Tab
  // is active. Also resolves dynamic `<ViewRect w="..." h="..." />` declared on active Tabs
  // (e.g. Silk Vocal Settings On/Off, Curves Resolve, COSMOS, InTrigger, Vocal Bender, Waves Harmony).
  const [, setAlphaMaskTick] = useState(0);
  useEffect(() => {
    const bump = () => setAlphaMaskTick((n) => n + 1);
    alphaMaskListeners.add(bump);
    return () => {
      alphaMaskListeners.delete(bump);
    };
  }, []);

  const tabEngine = useMemo(() => {
    const controlledGroupSet = new Set<string>();
    const activeGroupSet = new Set<string>();
    const controlledControlSet = new Set<string>();
    const activeControlSet = new Set<string>();
    let activeTabViewRect: { l: number; t: number; w: number; h: number } | undefined;
    const alphaTabBuckets = new Map<
      string,
      { rect: { l: number; t: number; w: number; h: number }; zIndex: number; tabs: GuiController[] }
    >();
    const resolveControlledGroup = (group: string | undefined): string | undefined => {
      if (!group) return undefined;
      if (controlledGroupSet.has(group)) return group;
      // Match subgroup prefixes separated by '-' or space (e.g. RVerb "Damp-Low" -> "Damp",
      // Atlas Reverb "EQ Wide Hover" -> "EQ Wide"), intentionally excluding '_' so permanent
      // channel strips like CLA Epic "DLYSLAP_CHAN" remain unaffected.
      for (const tg of controlledGroupSet) {
        if (group.startsWith(`${tg}-`) || group.startsWith(`${tg} `)) {
          return tg;
        }
      }
      return undefined;
    };

    if (!activeTree) {
      return {
        controlledGroupSet,
        activeGroupSet,
        controlledControlSet,
        activeControlSet,
        activeTabViewRect,
        resolveControlledGroup,
        alphaTabOverlays: [] as Array<{
          key: string;
          rect: { l: number; t: number; w: number; h: number };
          zIndex: number;
          tabs: GuiController[];
        }>,
      };
    }

    const byTabGroup = new Map<string, GuiController[]>();
    for (const ctrl of activeTree.controllers) {
      if (ctrl.flags.Hidden === true || ctrl.masterAlpha === 0) continue;
      if (ctrl.primitive !== 'Tab' || !ctrl.tabGroup) continue;
      const list = byTabGroup.get(ctrl.tabGroup) ?? [];
      list.push(ctrl);
      byTabGroup.set(ctrl.tabGroup, list);
    }

    const isTabActive = (tab: GuiController): boolean => {
      const bindKey = bindBy === 'param' && tab.primaryParam ? tab.primaryParam : tab.name;
      const rawVal = effectiveBinding.getValue(bindKey);
      const fixedReg = tab.params
        .flatMap((p) => p.registerTypes)
        .find((r) => r.type.toLowerCase() === 'fixedstate' && r.state !== undefined);
      if (fixedReg?.state !== undefined) {
        const pDef = tab.primaryParam ? activeParams?.byName.get(tab.primaryParam) : undefined;
        const curRw = pDef
          ? Math.round(normalizedToRealWorld(pDef, Math.max(0, Math.min(1, rawVal))))
          : Math.round(rawVal);
        return curRw === fixedReg.state;
      }
      return rawVal >= 0.5;
    };

    const activateTabTargets = (tb: GuiController) => {
      for (const g of tb.controlledGroups ?? []) activeGroupSet.add(g);
      for (const c of tb.controlledControls ?? []) activeControlSet.add(c);
      if (tb.tabViewRect && tb.tabViewRect.w > 0 && tb.tabViewRect.h > 0) {
        activeTabViewRect = tb.tabViewRect;
      }
    };

    for (const tabs of byTabGroup.values()) {
      const hasTargets = tabs.some(
        (tb) =>
          (tb.controlledGroups?.length ?? 0) > 0 ||
          (tb.controlledControls?.length ?? 0) > 0 ||
          Boolean(tb.tabViewRect),
      );
      if (!hasTargets) continue;
      for (const tb of tabs) {
        for (const g of tb.controlledGroups ?? []) controlledGroupSet.add(g);
        for (const c of tb.controlledControls ?? []) controlledControlSet.add(c);
      }
      let anyActive = false;
      for (const tb of tabs) {
        if (isTabActive(tb)) {
          anyActive = true;
          activateTabTargets(tb);
        }
      }
      if (!anyActive && tabs.length > 1) {
        const hasFixed = tabs.some((tb) =>
          tb.params.some((p) => p.registerTypes.some((r) => r.type.toLowerCase() === 'fixedstate')),
        );
        if (hasFixed) {
          const fallbackTab =
            tabs.find((tb) =>
              tb.params.some((p) =>
                p.registerTypes.some(
                  (r) => r.type.toLowerCase() === 'fixedstate' && r.state === 0,
                ),
              ),
            ) ?? tabs[0];
          activateTabTargets(fallbackTab);
        }
      }
    }

    // Build alpha-masked hit overlays only for currently visible Tab controls
    for (const ctrl of activeTree.controllers) {
      if (ctrl.flags.Hidden === true || ctrl.masterAlpha === 0) continue;
      if (ctrl.primitive !== 'Tab' || !ctrl.tabGroup) continue;
      if (controlledControlSet.has(ctrl.name) && !activeControlSet.has(ctrl.name)) continue;
      const matchedTabGrp = resolveControlledGroup(ctrl.group);
      if (matchedTabGrp && !activeGroupSet.has(matchedTabGrp)) {
        continue;
      }
      const bindKey = bindBy === 'param' && ctrl.primaryParam ? ctrl.primaryParam : ctrl.name;
      if (ctrl.flags.HideWhenDisabled === true && isControllerDisabled(ctrl, bindKey)) {
        continue;
      }
      if (ctrl.selectionImages.AlphaSelection && ctrl.rect.w > 0 && ctrl.rect.h > 0) {
        const bKey = `${ctrl.tabGroup}:${ctrl.rect.l},${ctrl.rect.t},${ctrl.rect.w},${ctrl.rect.h}`;
        const bucket = alphaTabBuckets.get(bKey) ?? {
          rect: ctrl.rect,
          zIndex: ctrl.zIndex,
          tabs: [],
        };
        bucket.tabs.push(ctrl);
        if (ctrl.zIndex > bucket.zIndex) bucket.zIndex = ctrl.zIndex;
        alphaTabBuckets.set(bKey, bucket);
      }
    }

    const alphaTabOverlays = Array.from(alphaTabBuckets.entries()).map(([key, bucket]) => ({
      key,
      ...bucket,
    }));
    return {
      controlledGroupSet,
      activeGroupSet,
      controlledControlSet,
      activeControlSet,
      activeTabViewRect,
      resolveControlledGroup,
      alphaTabOverlays,
    };
  }, [activeTree, activeParams, effectiveBinding, bindBy]);

  useEffect(() => {
    for (const ov of tabEngine.alphaTabOverlays) {
      for (const tb of ov.tabs) {
        const maskId = tb.selectionImages.AlphaSelection;
        const url = maskId ? resolveSprite(maskId) : undefined;
        if (url) ensureAlphaMaskLoaded(url);
      }
    }
  }, [tabEngine.alphaTabOverlays, resolveSprite]);

  const effectiveViewRect = tabEngine.activeTabViewRect ?? activeTree?.viewRect ?? { l: 0, t: 0, w: 1, h: 1 };
  const viewW = Math.max(1, effectiveViewRect.w || 1);
  const viewH = Math.max(1, effectiveViewRect.h || 1);

  let effectiveScale = explicitScale;
  if (scaleMode === 'width' && containerSize.w > 0) {
    effectiveScale = containerSize.w / viewW;
  } else if (scaleMode === 'fit' && containerSize.w > 0 && containerSize.h > 0) {
    // Never upscale small plugins past 1:1 native pixel size (matches LV1);
    // only scale down when the plugin exceeds the available viewport.
    effectiveScale = Math.min(1, containerSize.w / viewW, containerSize.h / viewH);
  }
  if (!Number.isFinite(effectiveScale) || effectiveScale <= 0) {
    effectiveScale = 1;
  }

  if (!activeTree) {
    return (
      <div ref={containerRef} className={className} style={style}>
        {fallback ?? null}
      </div>
    );
  }

  // Filter & deduplicate Base static pictures from <Pict_List>:
  // 1) For full-canvas Base picts (no PositionRect), prefer an explicit SubComp match over
  //    generic legacy fallback picts (e.g. EMO-Q4 15000 over 14401) and render at most one.
  // 2) For positioned Base patches, deduplicate identical PositionRects (mutually exclusive
  //    state-switched patches such as TRACT 19000..19005) keeping the primary base entry.
  // Select active <Pict_List> vs <AdditionalImageList> vector (mirrors CStandardGUI_X::SetCurrentBasePictVec)
  // e.g. Sub Align switches ms (0) / ft (1) / m (2) scale overlay bitmaps via PARAM_UNITS_SELECT.
  let activePictVec = activeTree.picts;
  if (
    activeTree.additionalPictLists &&
    activeTree.additionalPictLists.length > 0 &&
    activeParams?.byName.has('PARAM_UNITS_SELECT')
  ) {
    const unitsDef = activeParams.byName.get('PARAM_UNITS_SELECT');
    const unitsVal = effectiveBinding.getValue('PARAM_UNITS_SELECT');
    const vecIdx = Math.round(unitsDef ? normalizedToRealWorld(unitsDef, unitsVal) : unitsVal);
    if (vecIdx >= 1 && activeTree.additionalPictLists[vecIdx - 1]?.length) {
      activePictVec = activeTree.additionalPictLists[vecIdx - 1];
    }
  }

  const rawBasePicts = activePictVec.filter(
    (p) => !p.type || p.type.toLowerCase() === 'base',
  );
  // Treat full-width origin Base images (l=0, t=0, w==viewW, e.g. WLM Plus 489x590 vs 489x426)
  // as mutually exclusive full-canvas backgrounds and pick the one matching active viewH.
  const isOriginFullWidthBase = (p: (typeof rawBasePicts)[number]) =>
    !p.rect || (p.rect.l === 0 && p.rect.t === 0 && p.rect.w === viewW && p.rect.h >= viewH * 0.5);
  const fullBasePicts = rawBasePicts.filter(isOriginFullWidthBase);
  const patchBasePicts = rawBasePicts.filter((p) => !isOriginFullWidthBase(p));
  const selectedFullBase =
    fullBasePicts.find(
      (p) => p.rect && p.rect.h === viewH && (!subComp || Boolean(p.subComp && p.subComp.length > 0)),
    ) ??
    fullBasePicts.find((p) => p.rect && p.rect.h === viewH) ??
    (subComp ? fullBasePicts.find((p) => !p.rect && Boolean(p.subComp && p.subComp.length > 0)) : undefined) ??
    fullBasePicts.find((p) => !p.rect) ??
    fullBasePicts[0];
  const seenPatchRects = new Map<string, typeof patchBasePicts[number]>();
  for (const pic of patchBasePicts) {
    const r = pic.rect!;
    const rectKey = `${r.l},${r.t},${r.w},${r.h}`;
    const existing = seenPatchRects.get(rectKey);
    if (!existing) {
      seenPatchRects.set(rectKey, pic);
    } else if (
      subComp &&
      pic.subComp &&
      pic.subComp.length > 0 &&
      (!existing.subComp || existing.subComp.length === 0)
    ) {
      seenPatchRects.set(rectKey, pic);
    }
  }
  const basePicts = [
    ...(selectedFullBase ? [selectedFullBase] : []),
    ...Array.from(seenPatchRects.values()),
  ];

  const scaledW = Math.max(1, Math.round(viewW * effectiveScale));
  const scaledH = Math.max(1, Math.round(viewH * effectiveScale));

  const outerStyle: React.CSSProperties =
    scaleMode === 'native'
      ? {
          position: 'relative',
          width: `${scaledW}px`,
          height: `${scaledH}px`,
          overflow: 'hidden',
          ...style,
        }
      : scaleMode === 'fit'
        ? {
            position: 'relative',
            width: '100%',
            height: '100%',
            minWidth: 0,
            minHeight: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
            ...style,
          }
        : {
            position: 'relative',
            width: '100%',
            height: `${scaledH}px`,
            overflow: 'hidden',
            ...style,
          };

  const canvasInner = (
    <div
      onPointerDown={() => {
        if (ctrlPointerDownRef.current) {
          ctrlPointerDownRef.current = false;
          return;
        }
        setFocusedCtrlKey(null);
      }}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width: `${viewW}px`,
        height: `${viewH}px`,
        transform: effectiveScale === 1 ? undefined : `scale(${effectiveScale})`,
        transformOrigin: 'top left',
      }}
    >
      {/* Static Base Pictures from <Pict_List> */}
      {basePicts.map((pic, idx) => (
        <StaticPictureWidget
          key={`pict_${pic.resId}_${idx}`}
          image={pic}
          viewRect={effectiveViewRect}
          resolveSprite={resolveSprite}
          resolveSpriteScale={resolveSpriteScale}
          onMeasure={handleBasePictureMeasure}
          zIndex={0}
        />
      ))}

      {/* Expanded <cCONTROLLER> tree in exact z-order */}
      {activeTree.controllers.map((ctrl) => {
        if (ctrl.flags.Hidden === true || ctrl.masterAlpha === 0) return null;
        // Skip rect-less <ChildControl /> helpers (e.g. MaxxVolume "Leveler On") that are
        // positioned and rendered by their owning parent controller (e.g. SliderToggle ToggleRect).
        if (ctrl.flags.ChildControl === true && ctrl.rect.w <= 0 && ctrl.rect.h <= 0) return null;
        // Skip Waves internal debug-only <DefaultDraw /> controls that have no artwork sprites
        // (e.g. Vocal Bender CorrectionTc*, Waves Harmony DBG_TP*, TrueVerb DSPSGain, PuigTec resH/L).
        if (
          ctrl.flags.DefaultDraw === true &&
          Object.keys(ctrl.selectionImages).length === 0 &&
          ctrl.backgroundImages.length === 0 &&
          ctrl.classImages.length === 0 &&
          ctrl.bitmapFrames.length === 0 &&
          !ctrl.sequenceResId
        ) {
          return null;
        }
        const matchedTabGrp = tabEngine.resolveControlledGroup(ctrl.group);
        if (matchedTabGrp && !tabEngine.activeGroupSet.has(matchedTabGrp)) {
          return null;
        }
        if (
          tabEngine.controlledControlSet.has(ctrl.name) &&
          !tabEngine.activeControlSet.has(ctrl.name)
        ) {
          return null;
        }

        const bindKey =
          bindBy === 'param' && ctrl.primaryParam ? ctrl.primaryParam : ctrl.name;
        const key = `${ctrl.zIndex}_${ctrl.name}`;

        const matchedCustomWidget =
          customWidgets?.[`${bundle}::${ctrl.name}`] ??
          customWidgets?.[`${bundle}::${ctrl.classType}`] ??
          customWidgets?.[ctrl.name] ??
          customWidgets?.[ctrl.classType];

        if (!matchedCustomWidget && ctrl.primaryParam && ctrl.rect.w > 0 && ctrl.rect.h > 0) {
          const slotKey = `${ctrl.primitive}:${ctrl.rect.l},${ctrl.rect.t},${ctrl.rect.w},${ctrl.rect.h}`;
          const winner = overlapWinnerBySlot.get(slotKey);
          if (winner && winner !== key) {
            return null;
          }
        }

        const visible = effectiveBinding.isVisible ? effectiveBinding.isVisible(bindKey) : true;
        if (!visible) return null;

        const disabled = isControllerDisabled(ctrl, bindKey);
        if (disabled && ctrl.flags.HideWhenDisabled === true) {
          return null;
        }

        const param = ctrl.primaryParam
          ? activeParams?.byName.get(ctrl.primaryParam)
          : undefined;
        const WidgetComp = matchedCustomWidget ?? STANDARD_WIDGETS[ctrl.primitive];

        const isFocused = focusedCtrlKey === key;
        const allowHover = Boolean(ctrl.flags.SetOnHover);
        const isInteracting =
          isFocused || activeCtrlKey === key || (allowHover && hoveredCtrlKey === key);
        const hasHostParam = effectiveBinding.hasParam
          ? effectiveBinding.hasParam(bindKey)
          : true;
        const allowExternalText =
          ctrl.primitive !== 'NoGUI' &&
          !(ctrl.primitive === 'Custom' && !hasHostParam) &&
          !(disabled && ctrl.flags.HideTextWhenDisabled === true) &&
          !matchedCustomWidget;
        const externalTextWins = allowExternalText
          ? getExternalTextWins(ctrl).filter((tw) => {
              if (tw.hidden || (tw.showOnHover && !isInteracting)) return false;
              // Graph / Custom widgets declare hover-only cursor readouts (e.g. F6/EMO-Q4/REQ
              // PARAM_FREQUENCY_CURSOR / PARAM_MAGNITUDE_CURSOR) and dynamic status readouts
              // (TRACT Status Message) as external TextWins; hide unless static Free text or
              // backed by a live non-cursor host display string.
              if (ctrl.primitive === 'Custom') {
                const twType = tw.type?.toLowerCase() ?? '';
                if (twType === 'free') return true;
                const twKey = tw.paramName || bindKey;
                if (/cursor/i.test(tw.paramName ?? '')) return false;
                const liveDisp = effectiveBinding.getDisplay(twKey);
                return Boolean(liveDisp && liveDisp.trim().length > 0);
              }
              return true;
            })
          : [];
        const externalBitmapWins = !matchedCustomWidget ? getExternalBitmapWins(ctrl) : [];

        const widgetEl = (
          <WidgetComp
            controller={ctrl}
            bindKey={bindKey}
            param={param}
            paramTable={activeParams}
            binding={effectiveBinding}
            resolveSprite={resolveSprite}
            resolveSpriteScale={resolveSpriteScale}
            viewRect={activeTree.viewRect}
            disabled={disabled}
            isFocused={isFocused}
            scale={effectiveScale}
            subComp={subComp}
            bypassed={bypassed}
            sampleRate={sampleRate}
            controllersByName={activeTree.controllersByName}
          />
        );

        const wrapInteractive =
          ctrl.primitive !== 'NoGUI' &&
          ctrl.primitive !== 'Custom' &&
          !(ctrl.primitive === 'Tab' && Boolean(ctrl.selectionImages.AlphaSelection));

        return (
          <React.Fragment key={key}>
            {wrapInteractive ? (
              <div
                style={{ display: 'contents' }}
                onPointerEnter={allowHover ? () => setHoveredCtrlKey(key) : undefined}
                onPointerLeave={
                  allowHover
                    ? () => setHoveredCtrlKey((prev) => (prev === key ? null : prev))
                    : undefined
                }
                onPointerDownCapture={() => {
                  ctrlPointerDownRef.current = true;
                  setFocusedCtrlKey(key);
                  setActiveCtrlKey(key);
                }}
              >
                {widgetEl}
              </div>
            ) : (
              widgetEl
            )}
            {externalBitmapWins.map((bw, bwIdx) => (
              <ExternalBitmapWinOverlay
                key={`bw_${bwIdx}`}
                controller={ctrl}
                entry={bw}
                paramTable={activeParams}
                binding={effectiveBinding}
                resolveSprite={resolveSprite}
                resolveSpriteScale={resolveSpriteScale}
              />
            ))}
            {externalTextWins.map((tw, twIdx) => {
              const twBindKey = tw.paramName || bindKey;
              const twParam =
                (tw.paramName ? activeParams?.byName.get(tw.paramName) : undefined) ?? param;
              return (
                <ExternalTextWinOverlay
                  key={`tw_${twIdx}`}
                  controller={ctrl}
                  textWin={tw}
                  bindKey={twBindKey}
                  param={twParam}
                  binding={effectiveBinding}
                  resolveSprite={resolveSprite}
                />
              );
            })}
          </React.Fragment>
        );
      })}

      {/* Alpha-masked hit overlays for overlapping Tab controls sharing a ControlRect */}
      {tabEngine.alphaTabOverlays.map((ov) => (
        <div
          key={`tab_alpha_${ov.key}`}
          style={{
            position: 'absolute',
            left: `${ov.rect.l}px`,
            top: `${ov.rect.t}px`,
            width: `${ov.rect.w}px`,
            height: `${ov.rect.h}px`,
            zIndex: ov.zIndex + 1,
            pointerEvents: 'none',
          }}
        >
          {ov.tabs.map((tb, idx) => {
            const isSingleVisible = ov.tabs.length === 1;
            const maskId = tb.selectionImages.AlphaSelection;
            const maskUrl = maskId ? resolveSprite(maskId) : undefined;
            const maskSample = maskUrl ? ensureAlphaMaskLoaded(maskUrl) : null;
            const bbox = isSingleVisible ? maskSample?.bbox : null;
            const bandW = ov.rect.w / Math.max(1, ov.tabs.length);
            const hitLeft = bbox ? Math.floor(bbox.x0 * ov.rect.w) : Math.round(idx * bandW);
            const hitTop = bbox ? Math.floor(bbox.y0 * ov.rect.h) : 0;
            const hitW = bbox
              ? Math.max(8, Math.ceil((bbox.x1 - bbox.x0) * ov.rect.w))
              : Math.round(bandW);
            const hitH = bbox
              ? Math.max(8, Math.ceil((bbox.y1 - bbox.y0) * ov.rect.h))
              : isSingleVisible
                ? ov.rect.h
                : Math.min(34, ov.rect.h);
            const activateTab = () => {
              const bk = bindBy === 'param' && tb.primaryParam ? tb.primaryParam : tb.name;
              const fixedReg = tb.params
                .flatMap((p) => p.registerTypes)
                .find((r) => r.type.toLowerCase() === 'fixedstate' && r.state !== undefined);
              const pDef = tb.primaryParam ? activeParams?.byName.get(tb.primaryParam) : undefined;
              const nextNorm =
                fixedReg?.state !== undefined
                  ? pDef
                    ? realWorldToNormalized(pDef, fixedReg.state)
                    : fixedReg.state
                  : 1;
              effectiveBinding.setValue(bk, nextNorm);
              effectiveBinding.onAction?.(bk, {
                tabGroup: tb.tabGroup,
                state: fixedReg?.state,
              });
            };
            return (
              <div
                key={`${tb.zIndex}_${tb.name}`}
                role="tab"
                aria-label={tb.name}
                style={{
                  position: 'absolute',
                  left: `${hitLeft}px`,
                  top: `${hitTop}px`,
                  width: `${hitW}px`,
                  height: `${hitH}px`,
                  pointerEvents: 'auto',
                  cursor: 'pointer',
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  const parentRect = e.currentTarget.parentElement?.getBoundingClientRect();
                  if (parentRect && parentRect.width > 0 && parentRect.height > 0) {
                    const nx = (e.clientX - parentRect.left) / parentRect.width;
                    const ny = (e.clientY - parentRect.top) / parentRect.height;
                    for (const cand of ov.tabs) {
                      const maskId = cand.selectionImages.AlphaSelection;
                      const url = maskId ? resolveSprite(maskId) : undefined;
                      if (url && isAlphaMaskHit(url, nx, ny)) {
                        const bk =
                          bindBy === 'param' && cand.primaryParam ? cand.primaryParam : cand.name;
                        const fixedReg = cand.params
                          .flatMap((p) => p.registerTypes)
                          .find((r) => r.type.toLowerCase() === 'fixedstate' && r.state !== undefined);
                        const pDef = cand.primaryParam
                          ? activeParams?.byName.get(cand.primaryParam)
                          : undefined;
                        const nextNorm =
                          fixedReg?.state !== undefined
                            ? pDef
                              ? realWorldToNormalized(pDef, fixedReg.state)
                              : fixedReg.state
                            : 1;
                        effectiveBinding.setValue(bk, nextNorm);
                        effectiveBinding.onAction?.(bk, {
                          tabGroup: cand.tabGroup,
                          state: fixedReg?.state,
                        });
                        return;
                      }
                    }
                  }
                  activateTab();
                }}
              />
            );
          })}
        </div>
      ))}
      {overlay}
    </div>
  );

  return (
    <div ref={containerRef} className={className} style={outerStyle}>
      {scaleMode === 'fit' ? (
        <div
          style={{
            position: 'relative',
            width: `${scaledW}px`,
            height: `${scaledH}px`,
            flexShrink: 0,
            overflow: 'hidden',
          }}
        >
          {canvasInner}
        </div>
      ) : (
        canvasInner
      )}
    </div>
  );
};
