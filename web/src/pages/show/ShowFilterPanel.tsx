import React, { useMemo, useState } from 'react';
import {
  trackKey,
  type MixerOp,
  type ShowFiltersState,
  type StripState,
  type TrackId,
} from '../../types';
import {
  V17_FILTER_BUTTONS,
  V17_TAP_FILTER_IDS,
  buildSetAllFiltersOps,
  buildToggleFilterGroupOps,
  buildToggleTrackFilterOp,
  getActiveFilterIds,
  isFilterGroupActive,
  isTrackIncluded,
  type ShowFilterMode,
} from './showModel';

export interface ShowFilterPanelProps {
  mode: ShowFilterMode;
  sceneIndex: number | null;
  strips: ReadonlyArray<StripState>;
  showFilters: ShowFiltersState;
  disabled?: boolean;
  onOp: (op: MixerOp) => void;
}

interface TrackSquareSpec {
  trackType: number;
  index: number;
  label: string;
}

function makeRange(trackType: number, count: number): TrackSquareSpec[] {
  return Array.from({ length: count }, (_, idx) => ({
    trackType,
    index: idx,
    label: String(idx + 1),
  }));
}

const CHANNEL_SLOTS = makeRange(0, 80);
const GROUP_SLOTS = makeRange(1, 16);
const FX_SLOTS = makeRange(2, 8);
const MON_SLOTS = makeRange(25, 24);
const LINK_SLOTS = makeRange(12, 16);
const MATRIX_SLOTS = makeRange(6, 8);
const MAIN_SLOTS: TrackSquareSpec[] = [
  { trackType: 3, index: 0, label: 'LR' },
  { trackType: 4, index: 0, label: 'C' },
  { trackType: 5, index: 0, label: 'M' },
];

/**
 * LV1 v17 Scope / Recall Safe panel (24 parameter buttons in a 3x8 grid,
 * All / Clear / Filter / Tap controls, and Channels 1..80 / Groups / Fx / Mon /
 * Link DCA / Mtx / LR C M track grid).
 */
export const ShowFilterPanel: React.FC<ShowFilterPanelProps> = ({
  mode,
  sceneIndex,
  strips,
  showFilters,
  disabled = false,
  onOp,
}) => {
  const [perChannelMode, setPerChannelMode] = useState(false);
  const [focusedTrack, setFocusedTrack] = useState<TrackId | null>(null);

  const stripByKey = useMemo(() => {
    const m = new Map<string, StripState>();
    for (const s of strips) m.set(trackKey(s.id), s);
    return m;
  }, [strips]);

  const effectiveTarget = perChannelMode ? focusedTrack : null;
  const activeFilterIds = useMemo(
    () => getActiveFilterIds(showFilters, mode, effectiveTarget),
    [showFilters, mode, effectiveTarget],
  );

  const isDisabled = disabled || (mode === 'scope' && sceneIndex === null);
  const tapActive = isFilterGroupActive(activeFilterIds, V17_TAP_FILTER_IDS);
  const allActive = V17_FILTER_BUTTONS.every((btn) =>
    isFilterGroupActive(activeFilterIds, btn.filterIds),
  );

  const emitOps = (ops: MixerOp[]) => {
    for (const op of ops) onOp(op);
  };

  const ensurePerChannelTrackReady = () => {
    if (!effectiveTarget) return;
    const list =
      mode === 'recallSafe' ? showFilters.recall_safe_tracks : showFilters.scope_tracks;
    const key = trackKey(effectiveTarget);
    const entry = list.find((e) => trackKey(e.track) === key);
    if (!entry || !entry.enabled || entry.use_global) {
      onOp(buildToggleTrackFilterOp(mode, sceneIndex, effectiveTarget, true, false));
    }
  };

  const handleParamClick = (filterIds: readonly number[]) => {
    if (isDisabled) return;
    ensurePerChannelTrackReady();
    const currentlyOn = isFilterGroupActive(activeFilterIds, filterIds);
    emitOps(
      buildToggleFilterGroupOps(
        mode,
        sceneIndex,
        effectiveTarget,
        filterIds,
        !currentlyOn,
      ),
    );
  };

  const handleToggleAll = () => {
    if (isDisabled) return;
    ensurePerChannelTrackReady();
    emitOps(buildSetAllFiltersOps(mode, sceneIndex, effectiveTarget, !allActive));
  };

  const handleClearAll = () => {
    if (isDisabled) return;
    ensurePerChannelTrackReady();
    emitOps(buildSetAllFiltersOps(mode, sceneIndex, effectiveTarget, false));
  };

  const handleToggleFilterMode = () => {
    if (isDisabled) return;
    setPerChannelMode((prev) => {
      const next = !prev;
      if (next && !focusedTrack && strips.length > 0) {
        setFocusedTrack(strips[0].id);
      }
      return next;
    });
  };

  const handleSquareClick = (spec: TrackSquareSpec) => {
    if (isDisabled) return;
    const track: TrackId = { track_type: spec.trackType, index: spec.index };
    if (!stripByKey.has(trackKey(track))) return;

    if (perChannelMode) {
      setFocusedTrack(track);
      const included = isTrackIncluded(showFilters, mode, track);
      if (!included) {
        onOp(buildToggleTrackFilterOp(mode, sceneIndex, track, true, false));
      }
      return;
    }

    const currentlyIncluded = isTrackIncluded(showFilters, mode, track);
    onOp(buildToggleTrackFilterOp(mode, sceneIndex, track, !currentlyIncluded, true));
  };

  const renderSquare = (spec: TrackSquareSpec) => {
    const key = `${spec.trackType}:${spec.index}`;
    const strip = stripByKey.get(key);
    const exists = Boolean(strip);
    const track: TrackId = { track_type: spec.trackType, index: spec.index };
    const isLit = exists && isTrackIncluded(showFilters, mode, track);
    const isFocused =
      perChannelMode && focusedTrack !== null && trackKey(focusedTrack) === key;

    return (
      <button
        key={key}
        type="button"
        disabled={!exists || isDisabled}
        className={`lv1-sf-sq${exists ? ' is-present' : ' is-absent'}${isLit ? ' is-active' : ''}${isFocused ? ' is-focused' : ''}`}
        aria-pressed={isLit}
        aria-label={strip ? `${strip.name} ${mode === 'recallSafe' ? 'Recall Safe' : 'Scope'}` : `Unavailable ${spec.label}`}
        onClick={() => handleSquareClick(spec)}
      >
        {spec.label}
      </button>
    );
  };

  const themeClass = mode === 'recallSafe' ? 'is-recallsafe' : 'is-scope';
  const title = mode === 'recallSafe' ? 'Recall Safe' : 'Scope';

  return (
    <section className={`lv1-sf-panel ${themeClass}`} aria-label={title}>
      {/* Upper controls: Title + All/Clear/Filter/Tap on left, 3x8 parameter grid on right */}
      <div className="lv1-sf-top">
        <div className="lv1-sf-ctrl-col">
          <div className="lv1-sf-title">{title}</div>
          <div className="lv1-sf-ctrl-grid">
            <button
              type="button"
              className={`lv1-sf-btn${allActive ? ' is-active' : ''}`}
              disabled={isDisabled}
              onClick={handleToggleAll}
            >
              All
            </button>
            <button
              type="button"
              className="lv1-sf-btn"
              disabled={isDisabled}
              aria-label="Clear Filters"
              onClick={handleClearAll}
            >
              Clear
            </button>
            <button
              type="button"
              className={`lv1-sf-btn${perChannelMode ? ' is-filter-on' : ''}`}
              disabled={isDisabled}
              aria-pressed={perChannelMode}
              onClick={handleToggleFilterMode}
            >
              Filter
            </button>
            <button
              type="button"
              className={`lv1-sf-btn${tapActive ? ' is-active' : ''}`}
              disabled={isDisabled}
              aria-pressed={tapActive}
              onClick={() => handleParamClick(V17_TAP_FILTER_IDS)}
            >
              Tap
            </button>
          </div>
        </div>

        <div className="lv1-sf-param-grid">
          {V17_FILTER_BUTTONS.map((btn) => {
            const active = isFilterGroupActive(activeFilterIds, btn.filterIds);
            return (
              <button
                key={btn.key}
                type="button"
                className={`lv1-sf-btn${active ? ' is-active' : ''}`}
                disabled={isDisabled}
                aria-pressed={active}
                onClick={() => handleParamClick(btn.filterIds)}
              >
                {btn.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Channels 1..80 (5 rows x 16 cols) */}
      <div className="lv1-sf-block-row">
        <div className="lv1-sf-vlabel">Channels</div>
        <div className="lv1-sf-grid-16">{CHANNEL_SLOTS.map(renderSquare)}</div>
      </div>

      {/* Mid blocks: Groups (4x4) | Fx (4x2) | Mon (4x6) | Link DCA (4x4) */}
      <div className="lv1-sf-mid-blocks">
        <div className="lv1-sf-subblock">
          <div className="lv1-sf-vlabel">Groups</div>
          <div className="lv1-sf-grid-4">{GROUP_SLOTS.map(renderSquare)}</div>
        </div>
        <div className="lv1-sf-subblock">
          <div className="lv1-sf-vlabel">Fx</div>
          <div className="lv1-sf-grid-2">{FX_SLOTS.map(renderSquare)}</div>
        </div>
        <div className="lv1-sf-subblock">
          <div className="lv1-sf-vlabel">Mon</div>
          <div className="lv1-sf-grid-6">{MON_SLOTS.map(renderSquare)}</div>
        </div>
        <div className="lv1-sf-subblock">
          <div className="lv1-sf-vlabel">Link DCA</div>
          <div className="lv1-sf-grid-4">{LINK_SLOTS.map(renderSquare)}</div>
        </div>
      </div>

      {/* Bottom row: Mtx 1..8 on left, LR / C / M on right */}
      <div className="lv1-sf-bottom-row">
        <div className="lv1-sf-mtx-wrap">
          <div className="lv1-sf-vlabel is-short">Mtx</div>
          <div className="lv1-sf-grid-8">{MATRIX_SLOTS.map(renderSquare)}</div>
        </div>
        <div className="lv1-sf-mains-wrap">{MAIN_SLOTS.map(renderSquare)}</div>
      </div>
    </section>
  );
};
