import React, { useEffect, useRef } from 'react';
import { meterDbToRatio } from '../faderCurve';
import { lv1SpriteUrl, useZipAssetsVersion, type Lv1SkinManifest } from '../lv1Skin';
import {
  LV1_DEFAULT_MODE_PRESETS,
  OVERVIEW_BAY_OPTIONS,
  bayModeLabel,
  type ModePresetId,
  type OverviewBayConfig,
  type OverviewBayMode,
} from '../pages/overview/modes';
import '../pages/overview/overview.css';
import {
  trackKey,
  type AuxBusInfo,
  type BankMode,
  type LayerDef,
  type MeterReading,
  type TopBayMode,
} from '../types';

export interface LayerPanelProps {
  bankMode: BankMode;
  layers: LayerDef[];
  skin: Lv1SkinManifest;
  activeLayerId: string;
  topBayMode: TopBayMode | OverviewBayMode;
  hasFxBuses: boolean;
  hasMonBuses: boolean;
  flippedAux: AuxBusInfo | null;
  onSelectTopBayMode: (mode: TopBayMode) => void;
  onToggleTopBay: () => void;
  onClearFlip: () => void;
  onChangeBankMode: (mode: BankMode) => void;
  onSelectLayer: (id: string) => void;
  registerMiniMeter: (
    trackKey: string,
    id: string,
    fn: ((m: MeterReading) => void) | null,
  ) => void;
  /** Optional 3-Bay + 8 Modes config (strictly web-local, reflected in URL route). */
  bayConfig?: OverviewBayConfig;
  onSelectModePreset?: (presetId: ModePresetId) => void;
  onChangeBaySlot?: (slot: 'top' | 'mid' | 'low', mode: OverviewBayMode) => void;
  onToggleBigFader?: () => void;
}

const LayerMiniMeters = React.memo(function LayerMiniMeters({
  layer,
  registerMiniMeter,
}: {
  layer: LayerDef;
  registerMiniMeter: LayerPanelProps['registerMiniMeter'];
}) {
  const barRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    const keys = layer.strips.map((s) => trackKey(s.id));
    for (const k of keys) {
      registerMiniMeter(k, `layer-${layer.id}`, (m) => {
        const el = barRefs.current.get(k);
        if (!el) return;
        const peak = Math.max(m.dbL, m.dbR);
        const ratio = meterDbToRatio(peak);
        el.style.clipPath = `inset(${((1 - ratio) * 100).toFixed(1)}% 0 0 0)`;
      });
    }
    return () => {
      for (const k of keys) {
        registerMiniMeter(k, `layer-${layer.id}`, null);
      }
    };
  }, [layer, registerMiniMeter]);

  return (
    <div className="lv1-layer-mini-meters" aria-hidden="true">
      {layer.slots.map((s, idx) => {
        if (!s) {
          return <div key={`empty-${idx}`} className="lv1-mini-meter-slot empty" />;
        }
        const k = trackKey(s.id);
        return (
          <div key={`${k}-${idx}`} className="lv1-mini-meter-slot">
            <div
              ref={(node) => {
                if (node) barRefs.current.set(k, node);
                else barRefs.current.delete(k);
              }}
              className="lv1-mini-meter-fill"
              style={{ clipPath: 'inset(100% 0 0 0)' }}
            />
          </div>
        );
      })}
    </div>
  );
});

function topBayDisplayLabel(mode: TopBayMode | OverviewBayMode): string {
  if (mode === 'off') return 'Top Off';
  return bayModeLabel(mode);
}

export const LayerPanel = React.memo(function LayerPanel({
  bankMode,
  layers,
  skin,
  activeLayerId,
  topBayMode,
  hasFxBuses,
  hasMonBuses,
  flippedAux,
  onSelectTopBayMode,
  onToggleTopBay,
  onClearFlip,
  onChangeBankMode,
  onSelectLayer,
  registerMiniMeter,
  bayConfig,
  onSelectModePreset,
  onChangeBaySlot,
  onToggleBigFader,
}: LayerPanelProps) {
  useZipAssetsVersion();
  const useSprites = skin.available;
  const topActive = topBayMode !== 'off';
  const topBtnBg = useSprites
    ? `url("${lv1SpriteUrl('OVVModesPanel', topActive ? 101 : 100)}")`
    : undefined;
  const factoryBg = useSprites
    ? `url("${lv1SpriteUrl('OVVModesPanel', bankMode === 'factory' ? 201 : 200)}")`
    : undefined;
  const customBg = useSprites
    ? `url("${lv1SpriteUrl('OVVModesPanel', bankMode === 'custom' ? 203 : 200)}")`
    : undefined;
  const spillBg = useSprites
    ? `url("${lv1SpriteUrl('OVVModesPanel', bankMode === 'spill' ? 204 : 200)}")`
    : undefined;

  const isMonMode = topBayMode === 'mon1' || topBayMode === 'mon2' || topBayMode === 'mon3';
  const useThreeBayModesPanel = bayConfig !== undefined;

  const modePresetBtn = (
    label: string,
    active: boolean,
    disabled: boolean,
    onClick: () => void,
  ) => (
    <button
      type="button"
      disabled={disabled}
      className={`lv1-preset-mode-btn ${active ? 'active' : ''} ${useSprites ? 'has-sprite' : ''}`}
      style={{
        backgroundImage: useSprites
          ? `url("${lv1SpriteUrl('OVVModesPanel', active ? 201 : 200)}")`
          : undefined,
      }}
      onClick={onClick}
    >
      {label}
    </button>
  );

  return (
    <aside className="lv1-layer-panel">
      {/* Web-Independent LV1 Modes & 3-Bay Selectors (never touches LV1 desktop UI) */}
      {useThreeBayModesPanel && bayConfig ? (
        <div className="lv1-modes-8-card">
          <div className="lv1-modes-8-col">
            <span className="lv1-bay-toggle-caption">Modes</span>
            {LV1_DEFAULT_MODE_PRESETS.map((preset) => {
              const active = bayConfig.activePreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`lv1-mode8-btn ${active ? 'active' : ''} ${
                    useSprites ? 'has-sprite' : ''
                  }`}
                  style={{
                    backgroundImage: useSprites
                      ? `url("${lv1SpriteUrl('OVVModesPanel', active ? 201 : 200)}")`
                      : undefined,
                  }}
                  onClick={() => onSelectModePreset?.(preset.id)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="lv1-bay-selectors-col">
            <span className="lv1-bay-toggle-caption">Bays</span>

            <div className="lv1-bay-select-group">
              <span className="lv1-bay-select-lbl">Top</span>
              <select
                aria-label="Top Bay Mode"
                className="lv1-bay-select"
                value={bayConfig.top}
                onChange={(e) => onChangeBaySlot?.('top', e.target.value as OverviewBayMode)}
              >
                {OVERVIEW_BAY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="lv1-bay-select-group">
              <span className="lv1-bay-select-lbl">Middle</span>
              <select
                aria-label="Middle Bay Mode"
                className="lv1-bay-select"
                value={bayConfig.mid}
                disabled={bayConfig.bigFader}
                onChange={(e) => onChangeBaySlot?.('mid', e.target.value as OverviewBayMode)}
              >
                {OVERVIEW_BAY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="lv1-bay-select-group">
              <span className="lv1-bay-select-lbl">Bottom</span>
              <select
                aria-label="Bottom Bay Mode"
                className="lv1-bay-select"
                value={bayConfig.low}
                disabled={bayConfig.bigFader}
                onChange={(e) => onChangeBaySlot?.('low', e.target.value as OverviewBayMode)}
              >
                {OVERVIEW_BAY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              className={`lv1-bigfader-btn ${bayConfig.bigFader ? 'active' : ''} ${
                useSprites ? 'has-sprite' : ''
              }`}
              style={{
                backgroundImage: useSprites
                  ? `url("${lv1SpriteUrl('OVVModesPanel', bayConfig.bigFader ? 201 : 200)}")`
                  : undefined,
              }}
              onClick={() => onToggleBigFader?.()}
            >
              Big Fader
            </button>

            {flippedAux && (
              <button type="button" className="lv1-sof-exit-chip" onClick={onClearFlip}>
                SOF {flippedAux.name}
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="lv1-modes-bay-card">
          <div className="lv1-modes-col">
            <span className="lv1-bay-toggle-caption">Modes</span>
            {modePresetBtn('Home', topBayMode === 'input' && !flippedAux, false, () => {
              onClearFlip();
              onSelectTopBayMode('input');
            })}
            {modePresetBtn('Fx', topBayMode === 'fx', !hasFxBuses, () => {
              onSelectTopBayMode('fx');
            })}
            {modePresetBtn('Monitor', isMonMode, !hasMonBuses, () => {
              onSelectTopBayMode('mon1');
            })}
            {modePresetBtn(
              'Route',
              topBayMode === 'route' || topBayMode === 'group-route',
              false,
              () => {
                onSelectTopBayMode('route');
              },
            )}
          </div>

          <div className="lv1-bays-col">
            <span className="lv1-bay-toggle-caption">Top</span>
            <button
              type="button"
              className={`lv1-bay-toggle-btn ${topActive ? 'active' : ''} ${
                useSprites ? 'has-sprite' : ''
              }`}
              style={{ backgroundImage: topBtnBg }}
              onClick={onToggleTopBay}
            >
              {topBayDisplayLabel(topBayMode)}
            </button>
            {flippedAux && (
              <button type="button" className="lv1-sof-exit-chip" onClick={onClearFlip}>
                SOF {flippedAux.name}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Exact LV1 OVVModesPanel Factory / Custom / Spill switcher */}
      <div className="lv1-mode-switch-block">
        <button
          type="button"
          className={`lv1-mode-btn mode-factory ${bankMode === 'factory' ? 'active' : ''} ${
            useSprites ? 'has-sprite' : ''
          }`}
          style={{ backgroundImage: factoryBg }}
          onClick={() => onChangeBankMode('factory')}
        >
          Factory
        </button>
        <div className="lv1-mode-switch-row">
          <button
            type="button"
            className={`lv1-mode-btn mode-custom ${bankMode === 'custom' ? 'active' : ''} ${
              useSprites ? 'has-sprite' : ''
            }`}
            style={{ backgroundImage: customBg }}
            onClick={() => onChangeBankMode('custom')}
          >
            Custom
          </button>
          <button
            type="button"
            className={`lv1-mode-btn mode-spill ${bankMode === 'spill' ? 'active' : ''} ${
              useSprites ? 'has-sprite' : ''
            }`}
            style={{ backgroundImage: spillBg }}
            onClick={() => onChangeBankMode('spill')}
          >
            Spill
          </button>
        </div>
      </div>

      {/* Strictly 8 fixed non-scrolling LV1 layer cards (1131 cyan / 1151 purple / 1152 lime green) */}
      <div className="lv1-layers-list">
        {layers.length === 0 ? (
          <div className="lv1-layers-empty">No layers available</div>
        ) : (
          layers.slice(0, 8).map((layer) => {
            const isActive = layer.id === activeLayerId;
            const activeSprite =
              bankMode === 'custom' ? 1151 : bankMode === 'spill' ? 1152 : 1131;
            const cardBg = useSprites
              ? `url("${lv1SpriteUrl('OVVModesPanel', isActive ? activeSprite : 1130)}")`
              : undefined;
            return (
              <button
                key={layer.id}
                type="button"
                className={`lv1-layer-btn mode-${bankMode} ${isActive ? 'active' : ''} ${
                  useSprites ? 'has-sprite' : ''
                }`}
                style={{ backgroundImage: cardBg }}
                onClick={() => onSelectLayer(layer.id)}
              >
                <div className="lv1-layer-btn-title">{layer.label}</div>
                <LayerMiniMeters layer={layer} registerMiniMeter={registerMiniMeter} />
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
});
