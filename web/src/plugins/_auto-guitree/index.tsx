import React, { useEffect, useMemo, useState } from 'react';
import { useZipAssetsVersion } from '../../lv1Skin';
import {
  GraphicStreamCanvas,
  WavesGUITreeRenderer,
  findPluginBundleByName,
  type CustomWidgetRegistry,
} from '../../guitree';
import { BUILTIN_CUSTOM_WIDGETS } from '../../guitree/custom';
import {
  createPluginGuiTreeBinding,
  usePluginParams,
  useWmsdStoreVersion,
} from '../../wmsdClient';
import { useMixerStore } from '../../stores/mixerStore';
import { FallbackPageTablePanel, type PluginPanelProps } from '../_fallback-pagetable';
import '../plugins.css';

export interface AutoGuiTreePanelProps extends PluginPanelProps {
  customWidgets?: CustomWidgetRegistry;
}

/**
 * Universal automatic Waves native-skin renderer using `WavesGUITreeRenderer` + JSZip.
 * Automatically discovers installed plugin bundles via `findPluginBundleByName(pluginName, subcomp)`,
 * mounts per-component custom widgets from `BUILTIN_CUSTOM_WIDGETS` by `<Class Type="...">`,
 * and falls back cleanly to `_fallback-pagetable` if the bundle or GUIXML is unavailable.
 */
export const AutoGuiTreePanel: React.FC<AutoGuiTreePanelProps> = ({
  store,
  track,
  slot,
  pluginName,
  subcomp,
  bypassed = false,
  disabled = false,
  paramsOverride,
  customWidgets,
  onSwitchViewMode,
}) => {
  const zipVersion = useZipAssetsVersion();
  const systemSampleRate = useMixerStore((s) => s.systemHealth.sample_rate_hz);
  const effectiveSampleRate = systemSampleRate > 0 ? systemSampleRate : 48000;
  const hookRes = usePluginParams(paramsOverride ? null : store, track, slot);
  const overrideVersion = useWmsdStoreVersion(paramsOverride ? store : null, track, slot);
  const storeVersion = paramsOverride ? overrideVersion : hookRes.version;
  const params = paramsOverride ?? hookRes.data?.params ?? [];
  const effectiveName = pluginName || hookRes.data?.pluginName || '';
  const effectiveSubcomp = (subcomp || hookRes.data?.subcomp || '').trim();

  const [xmlFailed, setXmlFailed] = useState(false);
  const [viewSize, setViewSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  useEffect(() => {
    setXmlFailed(false);
    setViewSize({ w: 0, h: 0 });
  }, [effectiveName, effectiveSubcomp, track.track_type, track.index, slot]);

  // Periodically refresh cALGORITHM DisplayOnly states & disabled flags (e.g. Feedback Hunter
  // SETUP -> STOP -> SHOW and TRACT Measure RUN TEST -> STOP transitions) while panel is open.
  useEffect(() => {
    if (!store || paramsOverride) return;
    const id = window.setInterval(() => {
      store.getPluginDisabledParams(track, slot).catch(() => {});
    }, 500);
    return () => window.clearInterval(id);
  }, [store, paramsOverride, track.track_type, track.index, slot]);

  const bundleEntry = useMemo(() => {
    void zipVersion;
    return findPluginBundleByName(effectiveName, effectiveSubcomp);
  }, [effectiveName, effectiveSubcomp, zipVersion]);

  const binding = useMemo(() => {
    void storeVersion;
    if (!store) return null;
    return createPluginGuiTreeBinding(store, track, slot, params, {
      disabled,
    });
  }, [store, track, slot, params, disabled, storeVersion]);

  const mergedCustomWidgets = useMemo<CustomWidgetRegistry>(
    () => (customWidgets ? { ...BUILTIN_CUSTOM_WIDGETS, ...customWidgets } : BUILTIN_CUSTOM_WIDGETS),
    [customWidgets],
  );

  if (!bundleEntry || !bundleEntry.has_gui_xml || !binding || xmlFailed) {
    return (
      <FallbackPageTablePanel
        store={store}
        track={track}
        slot={slot}
        pluginName={effectiveName}
        subcomp={effectiveSubcomp}
        bypassed={bypassed}
        disabled={disabled}
        paramsOverride={params}
        onSwitchViewMode={onSwitchViewMode}
      />
    );
  }

  // Wait for SubComp identification while initial enum is in flight so Mono/Stereo layouts never overlap
  if (!effectiveSubcomp && hookRes.loading && params.length === 0) {
    return (
      <div className="yr-plg-root">
        <div className="yr-plg-empty">Loading...</div>
      </div>
    );
  }

  return (
    <div className="yr-plg-root is-guitree">
      <div className="yr-guitree-stage">
        <WavesGUITreeRenderer
          scope={bundleEntry.scope}
          bundle={bundleEntry.name}
          subComp={effectiveSubcomp || undefined}
          bypassed={bypassed}
          sampleRate={effectiveSampleRate}
          binding={binding}
          customWidgets={mergedCustomWidgets}
          scaleMode="fit"
          onLoaded={(tree) => {
            if (tree.controllers.length === 0 && tree.picts.length === 0) {
              setXmlFailed(true);
            } else {
              setViewSize((prev) =>
                prev.w === tree.viewRect.w && prev.h === tree.viewRect.h
                  ? prev
                  : { w: tree.viewRect.w, h: tree.viewRect.h },
              );
            }
          }}
          overlay={
            store && viewSize.w > 0 && viewSize.h > 0 ? (
              <GraphicStreamCanvas
                store={store}
                track={track}
                slot={slot}
                width={viewSize.w}
                height={viewSize.h}
              />
            ) : undefined
          }
          fallback={
            <div className="yr-plg-empty">
              Unpacking native Waves skin for {bundleEntry.name}...
            </div>
          }
        />
      </div>
    </div>
  );
};

export default AutoGuiTreePanel;
