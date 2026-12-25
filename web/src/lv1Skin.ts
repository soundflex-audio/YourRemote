import { useSyncExternalStore } from 'react';
import {
  ensureBundleSprites,
  fetchAssetCatalog,
  getSpriteBlobUrl,
  getZipStoreVersion,
  preloadBundles,
  requestSpriteBlobUrl,
  subscribeZipStore,
  type AssetScope,
} from './guitree/zipStore';

export interface XmlRect {
  l: number;
  t: number;
  w: number;
  h: number;
}

export interface Lv1LayoutMetrics {
  strip_w: number;
  input_io_h: number;
  input_h: number;
  strip_panel_h: number;
  fader_large_h: number;
  pan: XmlRect;
  mute: XmlRect;
  fader_db: XmlRect;
  peak_db: XmlRect;
  meter_l: XmlRect;
  meter_r: XmlRect;
  meter_m: XmlRect;
  fader_slider: XmlRect;
  footer: XmlRect;
  cue: XmlRect;
}

export interface Lv1SkinManifest {
  available: boolean;
  fonts_available: boolean;
  layout: Lv1LayoutMetrics;
}

export const DEFAULT_SKIN_MANIFEST: Lv1SkinManifest = {
  available: false,
  fonts_available: false,
  layout: {
    strip_w: 94,
    input_io_h: 44,
    input_h: 276,
    strip_panel_h: 45,
    fader_large_h: 606,
    pan: { l: 20, t: 5, w: 54, h: 54 },
    mute: { l: 12, t: 65, w: 70, h: 22 },
    fader_db: { l: 12, t: 92, w: 70, h: 20 },
    peak_db: { l: 12, t: 116, w: 70, h: 20 },
    meter_l: { l: 36, t: 152, w: 8, h: 393 },
    meter_r: { l: 50, t: 152, w: 8, h: 393 },
    meter_m: { l: 43, t: 152, w: 8, h: 393 },
    fader_slider: { l: 16, t: 118, w: 62, h: 466 },
    footer: { l: 0, t: 552, w: 94, h: 54 },
    cue: { l: 12, t: 577, w: 70, h: 22 },
  },
};

/** 1x1 transparent GIF placeholder returned while a bundle's raw ZIP is unpacking in JSZip. */
export const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/**
 * Subscribe a React component to `zipStore` unpack completions so sprites resolved via
 * `lv1SpriteUrl` / `bundleSpriteUrl` paint immediately once JSZip finishes unpacking.
 */
export function useZipAssetsVersion(): number {
  return useSyncExternalStore(subscribeZipStore, getZipStoreVersion, getZipStoreVersion);
}

/**
 * Resolve an Overview bundle sprite from browser-side JSZip memory cache.
 * Triggers a single raw `.zip` download per bundle (zero per-sprite HTTP requests,
 * zero server-side decompression/repacking).
 */
export function lv1SpriteUrl(bundle: string, resid: number | string): string {
  return requestSpriteBlobUrl('overview', bundle, resid) ?? TRANSPARENT_PIXEL;
}

/** Resolve a sprite from any scope (`overview`, `emo-track`, `plugins`) via JSZip memory cache. */
export function bundleSpriteUrl(
  scope: AssetScope,
  bundle: string,
  resid: number | string,
): string {
  return requestSpriteBlobUrl(scope, bundle, resid) ?? TRANSPARENT_PIXEL;
}

/** Synchronous peek (returns undefined if the bundle hasn't unpacked yet). */
export function peekBundleSpriteUrl(
  scope: AssetScope,
  bundle: string,
  resid: number | string,
): string | undefined {
  return getSpriteBlobUrl(scope, bundle, resid);
}

export async function fetchLv1Skin(): Promise<Lv1SkinManifest> {
  try {
    const res = await fetch('/api/lv1-skin', { cache: 'no-store' });
    if (!res.ok) return DEFAULT_SKIN_MANIFEST;
    return (await res.json()) as Lv1SkinManifest;
  } catch {
    return DEFAULT_SKIN_MANIFEST;
  }
}

let fontsInjected = false;

export function injectLv1Fonts(): void {
  if (fontsInjected) return;
  fontsInjected = true;
  const style = document.createElement('style');
  style.textContent = `
@font-face {
  font-family: 'Montserrat';
  src: url('/lv1-assets/font/Montserrat-Medium.ttf') format('truetype');
  font-weight: 500;
  font-style: normal;
  font-display: swap;
}
@font-face {
  font-family: 'Montserrat';
  src: url('/lv1-assets/font/Montserrat-SemiBold.ttf') format('truetype');
  font-weight: 600;
  font-style: normal;
  font-display: swap;
}
@font-face {
  font-family: 'Montserrat';
  src: url('/lv1-assets/font/Montserrat-Bold.ttf') format('truetype');
  font-weight: 700 800;
  font-style: normal;
  font-display: swap;
}
`;
  document.head.appendChild(style);
}

/** Force-download all 3 Montserrat weights into browser font cache so offline roaming never swaps fonts. */
export async function preloadLv1Fonts(): Promise<void> {
  injectLv1Fonts();
  if (typeof document === 'undefined' || !('fonts' in document)) return;
  const loadTask = Promise.allSettled([
    document.fonts.load('500 14px Montserrat'),
    document.fonts.load('600 14px Montserrat'),
    document.fonts.load('700 14px Montserrat'),
  ]);
  await Promise.race([
    loadTask,
    new Promise<void>((resolve) => window.setTimeout(resolve, 2500)),
  ]);
}

let coreBundlesPreloaded = false;

/**
 * Lazily fetch & unpack the initial screen's core Overview raw ZIPs (~1.1 MB total across 6 ZIPs)
 * via JSZip in browser memory. Secondary bays (Rack, DynEQ, Aux, Route, Matrix, All, Channel,
 * Plugins) unpack on demand when first visited.
 */
export function preloadLv1Sprites(): void {
  if (coreBundlesPreloaded) return;
  coreBundlesPreloaded = true;
  void fetchAssetCatalog().then(() =>
    preloadBundles([
      ['overview', 'OVVFaderLarge'],
      ['overview', 'OVVInput'],
      ['overview', 'OVVStripPanel'],
      ['overview', 'OVVModesPanel'],
      ['overview', 'OVVEmpty'],
      ['overview', 'OVVInfoCP'],
    ]),
  );
}

export function ensureOverviewBundle(bundle: string): Promise<void> {
  return ensureBundleSprites('overview', bundle).then(() => undefined);
}
