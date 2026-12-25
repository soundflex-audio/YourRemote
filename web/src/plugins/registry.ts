import React from 'react';
import { findPluginBundleByName } from '../guitree';
import { AutoGuiTreePanel } from './_auto-guitree';
import { FallbackPageTablePanel, type PluginPanelProps } from './_fallback-pagetable';

export type PluginViewMode = 'native' | 'pagetable';

export type PluginTier = '_auto-guitree' | '_fallback-pagetable';

export interface ResolvedPluginRenderer {
  tier: PluginTier;
  hasNativeSkin: boolean;
  Component: React.ComponentType<PluginPanelProps>;
}

/**
 * 2-tier universal plugin renderer router:
 * 1) `_auto-guitree` if an installed Waves bundle with GUIXML exists in `zipStore` catalog;
 * 2) `_fallback-pagetable` guaranteed fallback for all other plugins.
 */
export function resolvePluginRenderer(
  pluginName: string,
  subcomp?: string,
  _role?: number,
): ResolvedPluginRenderer {
  const bundleHit = findPluginBundleByName(pluginName, subcomp);
  const hasNativeSkin = Boolean(bundleHit && bundleHit.has_gui_xml);

  if (hasNativeSkin) {
    return {
      tier: '_auto-guitree',
      hasNativeSkin: true,
      Component: AutoGuiTreePanel,
    };
  }

  return {
    tier: '_fallback-pagetable',
    hasNativeSkin: false,
    Component: FallbackPageTablePanel,
  };
}

export function selectComponentForViewMode(
  resolved: ResolvedPluginRenderer,
  mode: PluginViewMode,
): React.ComponentType<PluginPanelProps> {
  if (mode === 'pagetable') return FallbackPageTablePanel;
  if (mode === 'native' && resolved.hasNativeSkin) return AutoGuiTreePanel;
  return resolved.Component;
}
