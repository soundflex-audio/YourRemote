import type { StripState, TopBayMode, TrackId, WmsdQueryItem } from '../../types';
import { wmsdKey } from '../../wmsdClient.ts';

/**
 * Exact eMotion LV1 Overview Bay mode union.
 * Strictly web-local UI view state (never written back to LV1).
 */
export type OverviewBayMode =
  | 'off'
  | 'input'
  | 'rack'
  | 'ch-focus'
  | 'dyn-eq'
  | 'small-fader'
  | 'fx'
  | 'mon1'
  | 'mon2'
  | 'mon3'
  | 'main-route'
  | 'group-route'
  | 'dugan'
  | 'iem';

export type LegacyOrOverviewBayMode = OverviewBayMode | TopBayMode;

export type ModePresetId =
  | 'home'
  | 'setup'
  | 'sndchk'
  | 'edit'
  | 'fx'
  | 'monitor'
  | 'status'
  | 'dugan';

export interface ModePresetDef {
  id: ModePresetId;
  label: string;
  top: OverviewBayMode;
  mid: OverviewBayMode;
  low: OverviewBayMode;
  bigFader: boolean;
}

export interface OverviewBayConfig {
  top: OverviewBayMode;
  mid: OverviewBayMode;
  low: OverviewBayMode;
  bigFader: boolean;
  activePreset: ModePresetId | null;
}

export const OVERVIEW_BAY_MODES: ReadonlyArray<OverviewBayMode> = [
  'off',
  'input',
  'rack',
  'ch-focus',
  'dyn-eq',
  'small-fader',
  'fx',
  'mon1',
  'mon2',
  'mon3',
  'main-route',
  'group-route',
  'dugan',
  'iem',
];

export const OVERVIEW_BAY_OPTIONS: ReadonlyArray<{ value: OverviewBayMode; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'input', label: 'Input' },
  { value: 'rack', label: 'Rack' },
  { value: 'ch-focus', label: 'Ch Focus' },
  { value: 'dyn-eq', label: 'Dyn / EQ' },
  { value: 'small-fader', label: 'Small Fader' },
  { value: 'fx', label: 'FX' },
  { value: 'mon1', label: 'Mon 1-8' },
  { value: 'mon2', label: 'Mon 9-16' },
  { value: 'mon3', label: 'Mon 17-24' },
  { value: 'group-route', label: 'Group Route' },
  { value: 'main-route', label: 'Main Route' },
  { value: 'dugan', label: 'Dugan' },
  { value: 'iem', label: 'eMo IEM' },
];

/** Exact LV1 8 Modes factory presets (web-local UI state, persisted in URL route). */
export const LV1_DEFAULT_MODE_PRESETS: ReadonlyArray<ModePresetDef> = [
  { id: 'home', label: 'Home', top: 'rack', mid: 'input', low: 'small-fader', bigFader: true },
  {
    id: 'setup',
    label: 'Setup',
    top: 'input',
    mid: 'group-route',
    low: 'main-route',
    bigFader: false,
  },
  { id: 'sndchk', label: 'SndChk', top: 'input', mid: 'rack', low: 'small-fader', bigFader: false },
  { id: 'edit', label: 'Edit', top: 'ch-focus', mid: 'dyn-eq', low: 'small-fader', bigFader: false },
  { id: 'fx', label: 'Fx', top: 'fx', mid: 'rack', low: 'small-fader', bigFader: false },
  { id: 'monitor', label: 'Monitor', top: 'mon1', mid: 'mon2', low: 'mon3', bigFader: false },
  { id: 'status', label: 'Status', top: 'dyn-eq', mid: 'input', low: 'small-fader', bigFader: true },
  { id: 'dugan', label: 'Dugan', top: 'dugan', mid: 'input', low: 'small-fader', bigFader: true },
];

const BAY_MODE_SET = new Set<string>(OVERVIEW_BAY_MODES);
const PRESET_ID_SET = new Set<string>(LV1_DEFAULT_MODE_PRESETS.map((p) => p.id));

/** Normalize TopBayMode aliases (such as 'route' -> 'group-route') and unknown strings. */
export function normalizeBayMode(mode: LegacyOrOverviewBayMode | string | undefined): OverviewBayMode {
  if (!mode) return 'off';
  if (mode === 'route') return 'group-route';
  if (BAY_MODE_SET.has(mode)) return mode as OverviewBayMode;
  return 'off';
}

export function bayModeLabel(mode: LegacyOrOverviewBayMode): string {
  if (mode === 'route') return 'Route';
  const hit = OVERVIEW_BAY_OPTIONS.find((o) => o.value === mode);
  return hit ? hit.label : 'Off';
}

export function getPresetDef(id: ModePresetId): ModePresetDef {
  return LV1_DEFAULT_MODE_PRESETS.find((p) => p.id === id) ?? LV1_DEFAULT_MODE_PRESETS[0];
}

export function presetToBayConfig(preset: ModePresetDef): OverviewBayConfig {
  return {
    top: preset.top,
    mid: preset.mid,
    low: preset.low,
    bigFader: preset.bigFader,
    activePreset: preset.id,
  };
}

export function matchModePreset(
  cfg: Pick<OverviewBayConfig, 'top' | 'mid' | 'low' | 'bigFader'>,
): ModePresetId | null {
  for (const p of LV1_DEFAULT_MODE_PRESETS) {
    if (
      p.top === cfg.top &&
      p.mid === cfg.mid &&
      p.low === cfg.low &&
      p.bigFader === cfg.bigFader
    ) {
      return p.id;
    }
  }
  return null;
}

export function defaultOverviewBayConfig(): OverviewBayConfig {
  return presetToBayConfig(LV1_DEFAULT_MODE_PRESETS[0]);
}

/** Return the bay modes currently rendered on screen for a given 3-Bay config. */
export function getActiveBayModes(config: OverviewBayConfig): OverviewBayMode[] {
  if (config.bigFader) {
    return config.top === 'off' ? [] : [config.top];
  }
  const list: OverviewBayMode[] = [];
  if (config.top !== 'off') list.push(config.top);
  if (config.mid !== 'off') list.push(config.mid);
  if (config.low !== 'off') list.push(config.low);
  return list;
}

/** True when any active bay requires live v2 extended GR/AutoMix meters. */
export function bayNeedsExtMeters(activeBays: ReadonlyArray<OverviewBayMode>): boolean {
  return activeBays.some((b) => b === 'dyn-eq' || b === 'ch-focus' || b === 'dugan');
}

// ---------------------------------------------------------------------------
// Overview WMSD queries for the visible bank, pinned strip and Ch Focus
// ---------------------------------------------------------------------------

const MAX_VISIBLE_BAY_STRIPS = 16;
const RACK_SLOT_CIDS = [0, 1, 3, 4, 6, 21] as const;

export function getRackSlotWmsdItems(track: TrackId): WmsdQueryItem[] {
  const items: WmsdQueryItem[] = [];
  for (let slot = 0; slot < 8; slot++) {
    for (const cid of RACK_SLOT_CIDS) {
      items.push({
        tt: track.track_type,
        track: track.index,
        group: 4,
        sec_type: slot,
        sec_idx: -1,
        cid,
        mode: 0,
      });
    }
  }
  return items;
}

export function getDynEqWmsdItems(track: TrackId): WmsdQueryItem[] {
  const tt = track.track_type;
  const idx = track.index;
  const items: WmsdQueryItem[] = [
    // group=1 Filter (eMo F2) — always query mode=0 so cache stores native state + real-world text
    // matching live WMSD_ControllerDisplayUpdate events and SetControllerValueToChainer writes.
    { tt, track: idx, group: 1, sec_type: 0, sec_idx: -1, cid: 0, mode: 0 },
    { tt, track: idx, group: 1, sec_type: 0, sec_idx: -1, cid: 1, mode: 0 },
    { tt, track: idx, group: 1, sec_type: 1, sec_idx: -1, cid: 1, mode: 0 },
    { tt, track: idx, group: 1, sec_type: 1, sec_idx: -1, cid: 2, mode: 0 },
    { tt, track: idx, group: 1, sec_type: 2, sec_idx: -1, cid: 1, mode: 0 },
    { tt, track: idx, group: 1, sec_type: 2, sec_idx: -1, cid: 2, mode: 0 },
    // group=2 Dynamics (eMo D5)
    { tt, track: idx, group: 2, sec_type: 0, sec_idx: -1, cid: 0, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 0, sec_idx: -1, cid: 1, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 0, sec_idx: -1, cid: 10, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 1, sec_idx: -1, cid: 1, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 1, sec_idx: -1, cid: 2, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 1, sec_idx: -1, cid: 3, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 1, sec_idx: -1, cid: 4, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 2, sec_idx: -1, cid: 1, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 2, sec_idx: -1, cid: 3, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 2, sec_idx: -1, cid: 4, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 2, sec_idx: -1, cid: 9, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 3, sec_idx: -1, cid: 1, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 3, sec_idx: -1, cid: 3, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 4, sec_idx: -1, cid: 1, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 4, sec_idx: -1, cid: 3, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 5, sec_idx: -1, cid: 1, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 5, sec_idx: -1, cid: 3, mode: 0 },
    { tt, track: idx, group: 2, sec_type: 5, sec_idx: -1, cid: 14, mode: 0 },
    // group=3 EQ (eMo Q4)
    { tt, track: idx, group: 3, sec_type: 0, sec_idx: -1, cid: 0, mode: 0 },
    { tt, track: idx, group: 3, sec_type: 0, sec_idx: -1, cid: 1, mode: 0 },
  ];
  for (let band = 1; band <= 4; band++) {
    items.push(
      { tt, track: idx, group: 3, sec_type: band, sec_idx: -1, cid: 1, mode: 0 },
      { tt, track: idx, group: 3, sec_type: band, sec_idx: -1, cid: 2, mode: 0 },
      { tt, track: idx, group: 3, sec_type: band, sec_idx: -1, cid: 3, mode: 0 },
      { tt, track: idx, group: 3, sec_type: band, sec_idx: -1, cid: 4, mode: 0 },
      { tt, track: idx, group: 3, sec_type: band, sec_idx: -1, cid: 5, mode: 0 },
    );
  }
  return items;
}

export function getDuganIemWmsdItems(
  track: TrackId,
  mode: 'dugan' | 'iem',
  auxIndex?: number,
): WmsdQueryItem[] {
  const tt = track.track_type;
  const idx = track.index;
  const items: WmsdQueryItem[] = [];
  // Inspect rack slots to verify honestly whether Dugan or eMo IEM / Nx is loaded.
  for (let slot = 0; slot < 8; slot++) {
    items.push(
      { tt, track: idx, group: 4, sec_type: slot, sec_idx: -1, cid: 0, mode: 0 },
      { tt, track: idx, group: 4, sec_type: slot, sec_idx: -1, cid: 3, mode: 0 },
      { tt, track: idx, group: 4, sec_type: slot, sec_idx: -1, cid: 4, mode: 0 },
      { tt, track: idx, group: 4, sec_type: slot, sec_idx: -1, cid: 6, mode: 0 },
    );
  }
  if (mode === 'iem' && auxIndex !== undefined && auxIndex >= 0) {
    items.push(
      { tt, track: idx, group: 5, sec_type: auxIndex, sec_idx: -1, cid: 7, mode: 3 },
      { tt, track: idx, group: 5, sec_type: auxIndex, sec_idx: -1, cid: 9, mode: 3 },
      { tt, track: idx, group: 5, sec_type: auxIndex, sec_idx: -1, cid: 10, mode: 0 },
    );
  }
  return items;
}

/**
 * Build one deduplicated WMSD query for visible strips and the pinned strip
 * for whichever Overview bays are currently active.
 */
export function getVisibleBayWmsdItems(
  strips: ReadonlyArray<StripState>,
  activeBays: ReadonlyArray<OverviewBayMode>,
  selectedTrack?: TrackId | null,
  pinned?: StripState | null,
  flippedAuxIndex?: number | null,
): WmsdQueryItem[] {
  if (activeBays.length === 0) return [];
  const visible = strips.slice(0, MAX_VISIBLE_BAY_STRIPS);
  if (pinned) visible.push(pinned);
  const baySet = new Set<OverviewBayMode>(activeBays);
  const seen = new Set<string>();
  const out: WmsdQueryItem[] = [];

  const pushUnique = (list: WmsdQueryItem[]) => {
    for (const item of list) {
      const k = `${wmsdKey(item)}@${item.mode ?? 0}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
    }
  };

  if (baySet.has('rack')) {
    for (const s of visible) {
      pushUnique(getRackSlotWmsdItems(s.id));
    }
  }

  if (baySet.has('dyn-eq')) {
    for (const s of visible) {
      pushUnique(getDynEqWmsdItems(s.id));
    }
  }

  if (baySet.has('dugan')) {
    for (const s of visible) {
      pushUnique(getDuganIemWmsdItems(s.id, 'dugan'));
    }
  }

  if (baySet.has('iem')) {
    for (const s of visible) {
      const targetAux = flippedAuxIndex ?? s.sends?.[0]?.aux_index;
      pushUnique(getDuganIemWmsdItems(s.id, 'iem', targetAux));
    }
  }

  if (baySet.has('ch-focus')) {
    const focusTrack = selectedTrack ?? visible[0]?.id ?? null;
    if (focusTrack) {
      pushUnique(getRackSlotWmsdItems(focusTrack));
      pushUnique(getDynEqWmsdItems(focusTrack));
      const { track_type: tt, index: tr } = focusTrack;
      pushUnique([
        { tt, track: tr, group: 0, sec_type: -1, sec_idx: -1, cid: 6, mode: 0 },
        { tt, track: tr, group: 0, sec_type: -1, sec_idx: -1, cid: 17, mode: 0 },
        { tt, track: tr, group: 0, sec_type: 0, sec_idx: 0, cid: 18, mode: 0 },
        { tt, track: tr, group: 0, sec_type: 0, sec_idx: 1, cid: 18, mode: 0 },
        { tt, track: tr, group: 0, sec_type: 1, sec_idx: 0, cid: 18, mode: 0 },
        { tt, track: tr, group: 0, sec_type: 1, sec_idx: 1, cid: 18, mode: 0 },
        { tt, track: tr, group: 3, sec_type: 0, sec_idx: -1, cid: 7, mode: 0 },
      ]);
    }
  }

  return out;
}
