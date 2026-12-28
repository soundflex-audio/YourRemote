import {
  trackKey,
  type MixerOp,
  type SceneInfo,
  type ScenesState,
  type ShowFiltersState,
  type SnapshotFilterEntry,
  type TrackId,
} from '../../types.ts';

export type ShowSubTabId = 'scenes' | 'recallSafe' | 'sessions';
export type ShowFilterMode = 'scope' | 'recallSafe';

export interface V17FilterButtonDef {
  key: string;
  label: string;
  filterIds: readonly number[];
}

/**
 * Exact 24 parameter buttons in LV1 v17 Show -> Scope / Recall Safe (3 rows x 8 cols),
 * mapped to official MixerCoreSG `snapshot_settings_filters` IDs.
 */
export const V17_FILTER_BUTTONS: ReadonlyArray<V17FilterButtonDef> = [
  // Row 1
  { key: 'name', label: 'Name', filterIds: [15] },
  { key: 'preamp', label: 'Preamp', filterIds: [0] },
  { key: 'input', label: 'Input', filterIds: [2, 4, 27] },
  { key: 'mtxInput', label: 'Mtx Input', filterIds: [24] },
  { key: 'plugin1', label: 'Plugin 1', filterIds: [5] },
  { key: 'plugin2', label: 'Plugin 2', filterIds: [6] },
  { key: 'plugin3', label: 'Plugin 3', filterIds: [7] },
  { key: 'plugin4', label: 'Plugin 4', filterIds: [8] },
  // Row 2
  { key: 'pan', label: 'Pan', filterIds: [14] },
  { key: 'route', label: 'Route', filterIds: [18] },
  { key: 'mute', label: 'Mute', filterIds: [16] },
  { key: 'fader', label: 'Fader', filterIds: [17] },
  { key: 'plugin5', label: 'Plugin 5', filterIds: [9] },
  { key: 'plugin6', label: 'Plugin 6', filterIds: [10] },
  { key: 'plugin7', label: 'Plugin 7', filterIds: [11] },
  { key: 'plugin8', label: 'Plugin 8', filterIds: [12] },
  // Row 3
  { key: 'linkMute', label: 'Link/Mute', filterIds: [54, 55, 29] },
  { key: 'output', label: 'Output', filterIds: [21, 28] },
  {
    key: 'fxMon',
    label: 'Fx/Mon',
    filterIds: [
      30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50,
      51, 52, 53, 56, 57, 58, 59, 60, 61, 62, 63,
    ],
  },
  { key: 'rack', label: 'Rack', filterIds: [20, 26] },
  { key: 'dugan', label: 'Dugan', filterIds: [19] },
  { key: 'filters', label: 'Filters', filterIds: [13] },
  { key: 'eq', label: 'Eq', filterIds: [1] },
  { key: 'dyn', label: 'Dyn', filterIds: [3] },
];

/** Filter ID for the Tap (Tempo) button on the left of the v17 Scope / Recall Safe panel. */
export const V17_TAP_FILTER_IDS: readonly number[] = [23];

export function resolveSelectedSceneIndex(
  scenes: ScenesState,
  selectedSceneIndex: number | null,
): number | null {
  if (
    selectedSceneIndex !== null &&
    scenes.list.some((s) => s.index === selectedSceneIndex)
  ) {
    return selectedSceneIndex;
  }
  if (
    scenes.current !== undefined &&
    scenes.current !== null &&
    scenes.list.some((s) => s.index === scenes.current)
  ) {
    return scenes.current;
  }
  return scenes.list.length > 0 ? scenes.list[0].index : null;
}

export function findAdjacentSceneIndex(
  list: ReadonlyArray<SceneInfo>,
  currentIndex: number | null,
  delta: -1 | 1,
): number | null {
  if (list.length === 0) return null;
  const pos =
    currentIndex === null ? -1 : list.findIndex((s) => s.index === currentIndex);
  if (pos < 0) return delta > 0 ? list[0].index : list[list.length - 1].index;
  const next = pos + delta;
  if (next < 0 || next >= list.length) return null;
  return list[next].index;
}

export function findTrackFilterEntry(
  showFilters: ShowFiltersState,
  mode: ShowFilterMode,
  track: TrackId,
): SnapshotFilterEntry | null {
  const list =
    mode === 'recallSafe'
      ? showFilters.recall_safe_tracks
      : showFilters.scope_tracks;
  const targetKey = trackKey(track);
  return list.find((e) => trackKey(e.track) === targetKey) ?? null;
}

export function isTrackIncluded(
  showFilters: ShowFiltersState,
  mode: ShowFilterMode,
  track: TrackId,
): boolean {
  const entry = findTrackFilterEntry(showFilters, mode, track);
  if (!entry) return false;
  if (typeof entry.enabled === 'boolean') return entry.enabled;
  return entry.filters.length > 0 || entry.use_global;
}

export function getActiveFilterIds(
  showFilters: ShowFiltersState,
  mode: ShowFilterMode,
  track: TrackId | null,
): ReadonlySet<number> {
  const globalIds =
    mode === 'recallSafe'
      ? showFilters.recall_safe_global
      : showFilters.scope_global;
  if (track === null) {
    return new Set(globalIds);
  }
  const entry = findTrackFilterEntry(showFilters, mode, track);
  if (!entry || entry.use_global) {
    return new Set(globalIds);
  }
  return new Set(entry.filters);
}

export function isFilterGroupActive(
  activeIds: ReadonlySet<number>,
  filterIds: readonly number[],
): boolean {
  return filterIds.some((id) => activeIds.has(id));
}

export function buildToggleFilterGroupOps(
  mode: ShowFilterMode,
  sceneIndex: number | null,
  track: TrackId | null,
  filterIds: readonly number[],
  enabled: boolean,
): MixerOp[] {
  if (mode === 'recallSafe') {
    return filterIds.map((filter_id) => ({
      op: 'set_recall_safe_filter',
      track,
      filter_id,
      enabled,
    }));
  }
  if (sceneIndex === null) return [];
  return filterIds.map((filter_id) => ({
    op: 'set_scene_scope_filter',
    scene_index: sceneIndex,
    track,
    filter_id,
    enabled,
  }));
}

export function buildSetAllFiltersOps(
  mode: ShowFilterMode,
  sceneIndex: number | null,
  track: TrackId | null,
  enabled: boolean,
): MixerOp[] {
  const ids = new Set<number>();
  for (const btn of V17_FILTER_BUTTONS) {
    for (const id of btn.filterIds) ids.add(id);
  }
  for (const id of V17_TAP_FILTER_IDS) ids.add(id);
  return buildToggleFilterGroupOps(mode, sceneIndex, track, Array.from(ids), enabled);
}

export function buildToggleTrackFilterOp(
  mode: ShowFilterMode,
  sceneIndex: number | null,
  track: TrackId,
  enabled: boolean,
  useGlobal: boolean,
): MixerOp {
  if (mode === 'recallSafe') {
    return { op: 'set_recall_safe_track', track, enabled, use_global: useGlobal };
  }
  return {
    op: 'set_scene_scope_track',
    scene_index: sceneIndex ?? 0,
    track,
    enabled,
    use_global: useGlobal,
  };
}
