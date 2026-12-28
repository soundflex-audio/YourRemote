import React, { useMemo } from 'react';
import type { GuiTreeBinding } from '../../guitree';
import { getContrastText, getLv1PaletteColor } from '../../faderCurve';
import type { AuxBusInfo, TopBayMode, UserKeysState } from '../../types';
import { bayModeLabel, type OverviewBayConfig, type OverviewBayMode } from './modes';
import { OvvXmlModule } from './OvvXmlModule';

export interface OverviewLeftSidebarProps {
  widthPx: number;
  showTopBay: boolean;
  bayConfig: OverviewBayConfig;
  effectiveTopBayMode: OverviewBayMode;
  inputIoPct: number;
  inputPct: number;
  stripPanelPct: number;
  compactFooterPct: number;
  fxBuses: AuxBusInfo[];
  monBuses: AuxBusInfo[];
  flippedAux: AuxBusInfo | null;
  userKeys?: UserKeysState;
  onTriggerUserKey?: (index: number) => void;
  onSelectTopBayMode: (mode: TopBayMode) => void;
  onToggleFlipAux: (auxIndex: number) => void;
  onClearFlipAux: () => void;
}

function isAuxMode(mode: OverviewBayMode): boolean {
  return mode === 'fx' || mode === 'mon1' || mode === 'mon2' || mode === 'mon3';
}

function getBusesForMode(
  mode: OverviewBayMode,
  fxBuses: AuxBusInfo[],
  monBuses: AuxBusInfo[],
): AuxBusInfo[] {
  if (mode === 'fx') return fxBuses.slice(0, 8);
  if (mode === 'mon1') return monBuses.slice(0, 8);
  if (mode === 'mon2') return monBuses.slice(8, 16);
  if (mode === 'mon3') return monBuses.slice(16, 24);
  return [];
}

function getInfoCpRows(mode: OverviewBayMode): string[] {
  switch (mode) {
    case 'input':
      return ['Input Select', 'Preamp / Local', 'Gain', '', '48V', 'Polarity', 'Trim', ''];
    case 'rack':
      return [
        'Insert 1',
        'Insert 2',
        'Insert 3',
        'Insert 4',
        'Insert 5',
        'Insert 6',
        'Insert 7',
        'Insert 8',
      ];
    case 'dyn-eq':
      return ['F2 / D5 / Q4', '', 'EQ Curve', '', '', 'Dyn / GR', '', ''];
    case 'group-route':
      return ['Groups 1-16', '', '', '', 'Link / DCA', '', '', ''];
    case 'main-route':
      return ['Matrix 1-8', '', 'Mute Grp', '', '', 'Main LR/C/M', '', 'Direct Out'];
    case 'small-fader':
      return ['Small Fader', '', 'Pan', 'Mute', '', 'Level', '', ''];
    case 'iem':
      return ['eMo IEM', '', 'Nx / 3D', '', '', '', '', ''];
    case 'ch-focus':
      return ['Ch Focus', '', 'Input', 'Rack', 'Dyn / EQ', 'Route', '', ''];
    default:
      return ['', '', '', bayModeLabel(mode), '', '', '', ''];
  }
}

const LinkCpHeader = React.memo(function LinkCpHeader({
  effectiveTopBayMode,
  monBuses,
  flippedAux,
  onSelectTopBayMode,
  onClearFlipAux,
}: {
  effectiveTopBayMode: OverviewBayMode;
  monBuses: AuxBusInfo[];
  flippedAux: AuxBusInfo | null;
  onSelectTopBayMode: (mode: TopBayMode) => void;
  onClearFlipAux: () => void;
}) {
  const isMonMode =
    effectiveTopBayMode === 'mon1' ||
    effectiveTopBayMode === 'mon2' ||
    effectiveTopBayMode === 'mon3';

  const binding = useMemo<GuiTreeBinding>(
    () => ({
      getValue: (key) => {
        if (key === 'Mode Section By DCA Activate') return flippedAux ? 0.5 : 0;
        return 0;
      },
      getDisplay: (key) => {
        if (key === 'Mode Section By DCA Activate') {
          if (flippedAux) return `SOF: ${flippedAux.name}`;
          return bayModeLabel(effectiveTopBayMode);
        }
        return '';
      },
      setValue: (key) => {
        if (key === 'Mode Section By DCA Activate' && flippedAux) {
          onClearFlipAux();
          return;
        }
        if (isMonMode && monBuses.length > 8) {
          const next: TopBayMode =
            effectiveTopBayMode === 'mon1'
              ? 'mon2'
              : effectiveTopBayMode === 'mon2' && monBuses.length > 16
                ? 'mon3'
                : 'mon1';
          onSelectTopBayMode(next);
        }
      },
      isVisible: (key) => {
        if (key === 'Mode Section By DCA Menu') return isMonMode && monBuses.length > 8;
        return true;
      },
    }),
    [effectiveTopBayMode, monBuses.length, flippedAux, isMonMode, onSelectTopBayMode, onClearFlipAux],
  );

  return (
    <OvvXmlModule bundle="OVVLinkCP" subComp="ocLn" binding={binding} scaleMode="native" scale={1} />
  );
});

const AuxCpBay = React.memo(function AuxCpBay({
  buses,
  flippedAux,
  onToggleFlipAux,
}: {
  buses: AuxBusInfo[];
  flippedAux: AuxBusInfo | null;
  onToggleFlipAux: (auxIndex: number) => void;
}) {
  const binding = useMemo<GuiTreeBinding>(
    () => ({
      getValue: (key) => {
        const m = key.match(/(\d+)$/);
        const idx = m ? Number.parseInt(m[1], 10) : -1;
        const bus = idx >= 0 ? buses[idx] : undefined;
        return bus && flippedAux?.aux_index === bus.aux_index ? 1 : 0;
      },
      getDisplay: (key) => {
        const m = key.match(/(\d+)$/);
        const idx = m ? Number.parseInt(m[1], 10) : -1;
        return idx >= 0 ? (buses[idx]?.name ?? '') : '';
      },
      setValue: (key) => {
        const m = key.match(/(\d+)$/);
        const idx = m ? Number.parseInt(m[1], 10) : -1;
        const bus = idx >= 0 ? buses[idx] : undefined;
        if (bus) onToggleFlipAux(bus.aux_index);
      },
      isDisabled: (key) => {
        const m = key.match(/(\d+)$/);
        const idx = m ? Number.parseInt(m[1], 10) : -1;
        return idx < 0 || !buses[idx];
      },
    }),
    [buses, flippedAux, onToggleFlipAux],
  );

  return (
    <OvvXmlModule bundle="OVVAuxCP" subComp="ocAu" binding={binding} scaleMode="native" scale={1} />
  );
});

const DuganCpBay = React.memo(function DuganCpBay() {
  const binding = useMemo<GuiTreeBinding>(
    () => ({
      getValue: () => 0,
      getDisplay: () => '',
      setValue: () => {},
    }),
    [],
  );

  return (
    <OvvXmlModule
      bundle="OVVDuganCP"
      subComp="ocDg"
      binding={binding}
      scaleMode="native"
      scale={1}
    />
  );
});

const InfoCpBay = React.memo(function InfoCpBay({ mode }: { mode: OverviewBayMode }) {
  const rows = useMemo(() => getInfoCpRows(mode), [mode]);

  const binding = useMemo<GuiTreeBinding>(
    () => ({
      getValue: (key) => {
        if (key === 'BG') return 0;
        return 0;
      },
      getDisplay: (key) => {
        const m = key.match(/(\d+)$/);
        const idx = m ? Number.parseInt(m[1], 10) : -1;
        return idx >= 0 ? (rows[idx] ?? '') : '';
      },
      setValue: () => {},
      isVisible: (key) => {
        if (key === 'BG') return true;
        const m = key.match(/(\d+)$/);
        const idx = m ? Number.parseInt(m[1], 10) : -1;
        return idx >= 0 && Boolean(rows[idx]);
      },
    }),
    [rows],
  );

  return (
    <OvvXmlModule bundle="OVVInfoCP" subComp="ocCP" binding={binding} scaleMode="native" scale={1} />
  );
});

/**
 * Official LV1 128px left control panel column inside `.lv1-mixer-stage`, rendered 1:1 from:
 * - `OVVLinkCP` (128x42) header
 * - `OVVAuxCP` (128x270) for FX / Mon 1-8 / Mon 9-16 / Mon 17-24 (click toggles Sends-on-Fader)
 * - `OVVDuganCP` (128x270) for Dugan AutoMix
 * - `OVVInfoCP` (128x270) for Input / Rack / Dyn-EQ / Route / Small Fader / IEM / Ch Focus
 */
export const OverviewLeftSidebar = React.memo(function OverviewLeftSidebar({
  widthPx,
  showTopBay,
  bayConfig,
  effectiveTopBayMode,
  inputIoPct,
  inputPct,
  stripPanelPct,
  compactFooterPct,
  fxBuses,
  monBuses,
  flippedAux,
  userKeys,
  onTriggerUserKey,
  onSelectTopBayMode,
  onToggleFlipAux,
  onClearFlipAux,
}: OverviewLeftSidebarProps) {
  const renderBayCp = (mode: OverviewBayMode, heightPct: number, key: string) => (
    <div
      key={key}
      style={{
        width: '100%',
        height: `${heightPct.toFixed(4)}%`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#111111',
        flexShrink: 0,
        overflow: 'hidden',
      }}
    >
      {isAuxMode(mode) ? (
        <AuxCpBay
          buses={getBusesForMode(mode, fxBuses, monBuses)}
          flippedAux={flippedAux}
          onToggleFlipAux={onToggleFlipAux}
        />
      ) : mode === 'dugan' ? (
        <DuganCpBay />
      ) : (
        <InfoCpBay mode={mode} />
      )}
    </div>
  );

  return (
    <aside className="lv1-left-labels" style={{ width: `${widthPx}px` }}>
      {showTopBay && (
        <>
          <div
            style={{
              width: '100%',
              height: `${inputIoPct.toFixed(4)}%`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: '#111111',
              flexShrink: 0,
              overflow: 'hidden',
            }}
          >
            <LinkCpHeader
              effectiveTopBayMode={effectiveTopBayMode}
              monBuses={monBuses}
              flippedAux={flippedAux}
              onSelectTopBayMode={onSelectTopBayMode}
              onClearFlipAux={onClearFlipAux}
            />
          </div>
          {renderBayCp(effectiveTopBayMode, inputPct, 'cp-top')}
        </>
      )}

      {!bayConfig.bigFader ? (
        <>
          <div
            className="lv1-left-strip-spacer"
            style={{ height: `${stripPanelPct.toFixed(4)}%` }}
          >
            <span>{bayConfig.activePreset ? bayConfig.activePreset.toUpperCase() : '3-BAY'}</span>
          </div>
          {renderBayCp(bayConfig.mid, inputPct, 'cp-mid')}
          {renderBayCp(bayConfig.low, inputPct, 'cp-low')}
          <div
            className="lv1-left-footer-cap"
            style={{ height: `${compactFooterPct.toFixed(4)}%` }}
          >
            {flippedAux && (
              <button
                type="button"
                className="lv1-left-sof-mini"
                onClick={onClearFlipAux}
              >
                Exit SOF
              </button>
            )}
          </div>
        </>
      ) : (
        <div className="lv1-left-fader-gutter">
          {flippedAux && (
            <button
              type="button"
              className="lv1-left-sof-banner"
              onClick={onClearFlipAux}
            >
              <span className="lv1-sof-tag">Sends On Fader</span>
              <span className="lv1-sof-bus">{flippedAux.name}</span>
              <span className="lv1-sof-hint">Click to Exit</span>
            </button>
          )}
          {userKeys && userKeys.keys.length > 0 && (
            <div className="lv1-left-uk-section" aria-label="User Keys">
              <div className="lv1-left-uk-grid">
                {Array.from({ length: 16 }, (_, idx) => {
                  const key = userKeys.keys.find((k) => k.index === idx);
                  const isAssigned = Boolean(
                    key &&
                      (key.action_type !== 0 ||
                        (key.custom_name.trim().length > 0 &&
                          key.custom_name.trim() !== key.default_name.trim())),
                  );
                  const rawLabel =
                    key?.custom_name?.trim() || key?.label?.trim() || key?.default_name?.trim() || `User ${idx + 1}`;
                  const accent =
                    isAssigned && key && key.color_index >= 0
                      ? getLv1PaletteColor(key.color_index)
                      : null;
                  const activeText = accent ? getContrastText(accent) : undefined;
                  return (
                    <button
                      key={idx}
                      type="button"
                      className={`lv1-left-uk-btn${isAssigned ? '' : ' is-unassigned'}${key?.active ? ' is-active' : ''}`}
                      style={
                        key?.active && accent
                          ? { backgroundColor: accent, color: activeText, borderColor: accent }
                          : accent
                            ? { borderColor: accent }
                            : undefined
                      }
                      aria-pressed={Boolean(key?.active)}
                      aria-label={`User Key ${idx + 1}: ${rawLabel}`}
                      onClick={() => onTriggerUserKey?.(idx)}
                    >
                      <span className="lv1-left-uk-lbl">{rawLabel}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
});

export default OverviewLeftSidebar;
