import {
  defaultOverviewBayConfig,
  getPresetDef,
  matchModePreset,
  normalizeBayMode,
  presetToBayConfig,
  type ModePresetId,
  type OverviewBayConfig,
  type OverviewBayMode,
} from './pages/overview/modes.ts';
import type { PatchTabId } from './patch/contract';
import type { BankMode, TrackId } from './types';

export type ConsolePageId = 'mixer1' | 'mixer2' | 'all' | 'channel' | 'show' | 'patch' | 'setup';

export interface ConsoleRouteState {
  page: ConsolePageId;
  track: TrackId | null;
  pluginSlot: number | null;
  patchTab: PatchTabId;
  patchTopDevs: number[];
  patchLeftDevs: number[];
  layer: string;
  mode: BankMode;
  bayConfig: OverviewBayConfig | null;
  sof: number | null;
  mixBuss: boolean;
}

const VALID_PATCH_TABS = new Set<PatchTabId>([
  'inputA',
  'inputB',
  'output',
  'd2d',
  'internal',
  'delayLatency',
]);

const VALID_PRESETS = new Set<ModePresetId>([
  'home',
  'setup',
  'sndchk',
  'edit',
  'fx',
  'monitor',
  'status',
  'dugan',
]);

export function parseTrackQuery(raw: string | null): TrackId | null {
  if (!raw) return null;
  const parts = raw.trim().split(':');
  if (parts.length !== 2) return null;
  const tt = Number.parseInt(parts[0], 10);
  const idx = Number.parseInt(parts[1], 10);
  if (!Number.isInteger(tt) || !Number.isInteger(idx) || tt < 0 || idx < 0) return null;
  return { track_type: tt, index: idx };
}

export function formatTrackQuery(track: TrackId): string {
  return `${track.track_type}:${track.index}`;
}

/** Parse 1-based LV1 device slot numbers (e.g. `1,6,7`) into unique 0-based `assign_idx` values. */
function parseDeviceSlotList(raw: string | null): number[] {
  if (!raw) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  for (const part of raw.split(',')) {
    const slot = Number.parseInt(part.trim(), 10);
    if (!Number.isInteger(slot) || slot < 1 || slot > 128) continue;
    const idx = slot - 1;
    if (!seen.has(idx)) {
      seen.add(idx);
      out.push(idx);
    }
  }
  return out;
}

/** Format 0-based `assign_idx` values as 1-based LV1 device slot numbers (e.g. `1,6,7`). */
function formatDeviceSlotList(devs: readonly number[]): string {
  return devs.map((idx) => String(idx + 1)).join(',');
}

function decodeBayQuery(
  presetRaw: string | null,
  bayRaw: string | null,
): OverviewBayConfig | null {
  let cfg: OverviewBayConfig | null = null;
  const pNorm = presetRaw?.trim().toLowerCase();
  if (pNorm && VALID_PRESETS.has(pNorm as ModePresetId)) {
    cfg = presetToBayConfig(getPresetDef(pNorm as ModePresetId));
  }

  const bNorm = bayRaw?.trim().toLowerCase();
  if (bNorm) {
    const parts = bNorm.split(',');
    if (parts.length === 4) {
      const top = normalizeBayMode(parts[0]);
      const mid = normalizeBayMode(parts[1]);
      const low = normalizeBayMode(parts[2]);
      const bigFader = parts[3] !== '0';
      cfg = {
        top,
        mid,
        low,
        bigFader,
        activePreset: matchModePreset({ top, mid, low, bigFader }),
      };
    } else {
      const base = cfg ?? defaultOverviewBayConfig();
      const top: OverviewBayMode = bNorm === 'mon' ? 'mon1' : normalizeBayMode(bNorm);
      cfg = {
        ...base,
        top,
        activePreset: matchModePreset({
          top,
          mid: base.mid,
          low: base.low,
          bigFader: base.bigFader,
        }),
      };
    }
  }

  return cfg;
}

/**
 * Parse initial console route state from `window.location.search`.
 * Stateless: derives initial state solely from the URL query string.
 */
export function readRouteFromLocation(): ConsoleRouteState {
  let page: ConsolePageId = 'mixer1';
  let track: TrackId | null = null;
  let pluginSlot: number | null = null;
  let patchTab: PatchTabId = 'inputA';
  let patchTopDevs: number[] = [];
  let patchLeftDevs: number[] = [];
  let layer = '';
  let mode: BankMode = 'factory';
  let bayConfig: OverviewBayConfig | null = null;
  let sof: number | null = null;
  let mixBuss = false;

  try {
    const qs = new URLSearchParams(window.location.search);
    const rawPage = qs.get('page')?.trim().toLowerCase();
    if (
      rawPage === 'mixer1' ||
      rawPage === 'mixer2' ||
      rawPage === 'all' ||
      rawPage === 'channel' ||
      rawPage === 'show' ||
      rawPage === 'patch' ||
      rawPage === 'setup'
    ) {
      page = rawPage;
    } else if (qs.get('mixer') === '2') {
      page = 'mixer2';
    }

    track = parseTrackQuery(qs.get('track'));

    const plugRaw = qs.get('plugin');
    if (plugRaw !== null && plugRaw !== '') {
      const slot = Number.parseInt(plugRaw, 10);
      if (Number.isInteger(slot) && slot >= 0 && slot < 8) {
        pluginSlot = slot;
      }
    }

    layer = qs.get('layer')?.trim() ?? '';

    const rawMode = qs.get('mode')?.trim().toLowerCase();
    if (rawMode === 'custom' || rawMode === 'spill' || rawMode === 'factory') {
      mode = rawMode;
    }

    bayConfig = decodeBayQuery(qs.get('preset'), qs.get('bay'));

    const sofRaw = qs.get('sof');
    if (sofRaw !== null && sofRaw !== '') {
      const parsed = Number.parseInt(sofRaw, 10);
      if (Number.isInteger(parsed) && parsed >= 0) {
        sof = parsed;
      }
    }

    const rawPatchTab = qs.get('patchTab')?.trim() as PatchTabId | undefined;
    if (rawPatchTab && VALID_PATCH_TABS.has(rawPatchTab)) {
      patchTab = rawPatchTab;
    }

    patchTopDevs = parseDeviceSlotList(qs.get('patchTop'));
    patchLeftDevs = parseDeviceSlotList(qs.get('patchLeft'));

    mixBuss = qs.get('mixbuss') === '1';
  } catch {
    // Ignore malformed search query strings
  }

  return {
    page,
    track,
    pluginSlot,
    patchTab,
    patchTopDevs,
    patchLeftDevs,
    layer,
    mode,
    bayConfig,
    sof,
    mixBuss,
  };
}

/**
 * Serialize current console state to URL query parameters and sync via
 * `window.history.replaceState` (no browser history bloat, no storage).
 */
export function replaceRouteInLocation(route: ConsoleRouteState): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;

  const qs = new URLSearchParams();
  if (route.page !== 'mixer1') {
    qs.set('page', route.page);
  }
  if (route.track) {
    qs.set('track', formatTrackQuery(route.track));
  }

  if (route.page === 'channel') {
    if (route.pluginSlot !== null && route.pluginSlot >= 0 && route.pluginSlot < 8) {
      qs.set('plugin', String(route.pluginSlot));
    }
  } else if (route.page === 'patch') {
    if (route.patchTab && route.patchTab !== 'inputA') {
      qs.set('patchTab', route.patchTab);
    }
    if (route.patchTopDevs.length > 0) {
      qs.set('patchTop', formatDeviceSlotList(route.patchTopDevs));
    }
    if (route.patchLeftDevs.length > 0) {
      qs.set('patchLeft', formatDeviceSlotList(route.patchLeftDevs));
    }
  } else if (route.page === 'mixer1' || route.page === 'mixer2') {
    if (route.mode !== 'factory') {
      qs.set('mode', route.mode);
    }
    if (route.layer) {
      qs.set('layer', route.layer);
    }
    if (route.bayConfig) {
      const preset = route.bayConfig.activePreset;
      if (preset && preset !== 'home') {
        qs.set('preset', preset);
      } else if (!preset) {
        const bf = route.bayConfig.bigFader ? '1' : '0';
        qs.set(
          'bay',
          `${route.bayConfig.top},${route.bayConfig.mid},${route.bayConfig.low},${bf}`,
        );
      }
    }
    if (route.sof !== null && route.sof >= 0) {
      qs.set('sof', String(route.sof));
    }
  }

  if (route.mixBuss) {
    qs.set('mixbuss', '1');
  }

  const nextSearch = qs.toString();
  const formattedSearch = nextSearch ? `?${nextSearch}` : '';
  if (window.location.search === formattedSearch) return;

  const nextUrl = `${window.location.pathname}${formattedSearch}${window.location.hash}`;
  try {
    window.history.replaceState(null, '', nextUrl);
  } catch {
    // Ignore restricted history contexts
  }
}
