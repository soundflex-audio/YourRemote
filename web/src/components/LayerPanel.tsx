import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import React, { useEffect, useMemo, useRef } from 'react';
import { meterDbToRatio } from '../faderCurve';
import type { CustomWidgetRegistry, GuiTreeBinding, GuiWidgetComponent } from '../guitree';
import type { Lv1SkinManifest } from '../lv1Skin';
import {
  LV1_DEFAULT_MODE_PRESETS,
  OVERVIEW_BAY_OPTIONS,
  bayModeLabel,
  type ModePresetId,
  type OverviewBayConfig,
  type OverviewBayMode,
} from '../pages/overview/modes';
import { OvvXmlModule } from '../pages/overview/OvvXmlModule';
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
  onRenameCustomLayer?: (pageIdx: number, name: string) => void;
}

const MiniMeterBar = React.memo(function MiniMeterBar({
  tKey,
  slotKey,
  registerMiniMeter,
}: {
  tKey: string;
  slotKey: string;
  registerMiniMeter: LayerPanelProps['registerMiniMeter'];
}) {
  const fillRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const fn = (m: MeterReading) => {
      const el = fillRef.current;
      if (!el) return;
      const ratio = meterDbToRatio(Math.max(m.dbL, m.dbR));
      el.style.transform = `scaleY(${ratio.toFixed(4)})`;
      el.style.backgroundColor =
        m.clipL || m.clipR ? '#ff3b30' : ratio > 0.85 ? '#f5c518' : '#2ee06b';
    };
    registerMiniMeter(tKey, slotKey, fn);
    return () => registerMiniMeter(tKey, slotKey, null);
  }, [tKey, slotKey, registerMiniMeter]);

  return (
    <div
      style={{
        flex: '1 1 0',
        height: '100%',
        background: '#11161c',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      <div
        ref={fillRef}
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          height: '100%',
          transformOrigin: 'bottom',
          transform: 'scaleY(0)',
          backgroundColor: '#2ee06b',
          willChange: 'transform',
        }}
      />
    </div>
  );
});

interface ModesPanelDeps {
  bankMode: BankMode;
  layers: LayerDef[];
  activeLayerId: string;
  bayConfig?: OverviewBayConfig;
  topBayMode: TopBayMode | OverviewBayMode;
  onChangeBaySlot?: (slot: 'top' | 'mid' | 'low', mode: OverviewBayMode) => void;
  onSelectLayer: (id: string) => void;
  registerMiniMeter: LayerPanelProps['registerMiniMeter'];
  renamingIdx: number | null;
  renameDraft: string;
  setRenamingIdx: (idx: number | null) => void;
  setRenameDraft: (v: string) => void;
  commitRename: (idx: number) => void;
  onRenameCustomLayer?: (pageIdx: number, name: string) => void;
}

/**
 * Official LV1 Modes & Layers Panel rendered 1:1 from `OVVModesPanel.bundle` (`139x984`):
 * - `Preset 1..8`: 8 factory Modes presets (`Home`, `Setup`, `SndChk`, `Edit`, `Fx`, `Monitor`, `Status`, `Dugan`)
 * - `Top Bay` / `Mid Bay` / `Low Bay`: official sprite triggers opening LV1 V17 flat Radix dropdowns
 * - `Big Fader`: official toggle (`110`/`111`)
 * - `Factory` / `Custom` / `Spill`: official bank mode toggles (`200`/`201`/`203`/`204`)
 * - `Select Mode 0..7` + `Meters 0..7`: official 8 layer tiles (`1130`/`1131`/`1151`/`1181`) with 33 Hz DOM-ref mini meters
 */
export const LayerPanel = React.memo(function LayerPanel({
  bankMode,
  layers,
  activeLayerId,
  topBayMode,
  flippedAux,
  onClearFlip,
  onChangeBankMode,
  onSelectLayer,
  registerMiniMeter,
  bayConfig,
  onSelectModePreset,
  onChangeBaySlot,
  onToggleBigFader,
  onRenameCustomLayer,
}: LayerPanelProps) {
  const [renamingIdx, setRenamingIdx] = React.useState<number | null>(null);
  const [renameDraft, setRenameDraft] = React.useState('');

  const commitRename = (idx: number) => {
    const trimmed = renameDraft.trim();
    if (trimmed && onRenameCustomLayer) {
      onRenameCustomLayer(idx, trimmed.slice(0, 15));
    }
    setRenamingIdx(null);
  };

  const depsRef = useRef<ModesPanelDeps>({
    bankMode,
    layers,
    activeLayerId,
    bayConfig,
    topBayMode,
    onChangeBaySlot,
    onSelectLayer,
    registerMiniMeter,
    renamingIdx,
    renameDraft,
    setRenamingIdx,
    setRenameDraft,
    commitRename,
    onRenameCustomLayer,
  });
  depsRef.current = {
    bankMode,
    layers,
    activeLayerId,
    bayConfig,
    topBayMode,
    onChangeBaySlot,
    onSelectLayer,
    registerMiniMeter,
    renamingIdx,
    renameDraft,
    setRenamingIdx,
    setRenameDraft,
    commitRename,
    onRenameCustomLayer,
  };

  const customWidgets = useMemo<CustomWidgetRegistry>(() => {
    const makeBayDropdownWidget = (slot: 'top' | 'mid' | 'low'): GuiWidgetComponent => {
      const BayDropdownWidget: GuiWidgetComponent = ({ controller, resolveSprite, disabled }) => {
        const deps = depsRef.current;
        const curMode: OverviewBayMode = deps.bayConfig
          ? deps.bayConfig[slot]
          : slot === 'top'
            ? (deps.topBayMode as OverviewBayMode)
            : 'off';
        const isBigFaderLocked = Boolean(deps.bayConfig?.bigFader && slot !== 'top');
        const isDisabled = disabled || isBigFaderLocked || !deps.onChangeBaySlot;
        const isActive = !isDisabled && curMode !== 'off';
        const spriteId = isDisabled ? '103' : isActive ? '101' : '100';
        const src = resolveSprite(spriteId);
        const slotTitle = slot === 'top' ? 'TOP' : slot === 'mid' ? 'MID' : 'LOW';

        return (
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild disabled={isDisabled}>
              <button
                type="button"
                disabled={isDisabled}
                style={{
                  position: 'absolute',
                  left: `${controller.rect.l}px`,
                  top: `${controller.rect.t}px`,
                  width: `${controller.rect.w}px`,
                  height: `${controller.rect.h}px`,
                  zIndex: controller.zIndex,
                  padding: 0,
                  margin: 0,
                  border: 'none',
                  background: 'transparent',
                  cursor: isDisabled ? 'default' : 'pointer',
                  opacity: isDisabled ? 0.45 : 1,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  userSelect: 'none',
                }}
              >
                {src && (
                  <img
                    src={src}
                    alt=""
                    draggable={false}
                    style={{
                      position: 'absolute',
                      inset: 0,
                      width: '100%',
                      height: '100%',
                      objectFit: 'fill',
                      pointerEvents: 'none',
                    }}
                  />
                )}
                <span
                  style={{
                    position: 'relative',
                    zIndex: 1,
                    fontFamily: "'Montserrat', sans-serif",
                    fontSize: '9px',
                    fontWeight: 700,
                    color: isActive ? '#111111' : '#9aa6b4',
                    lineHeight: 1.1,
                    pointerEvents: 'none',
                  }}
                >
                  {slotTitle}
                </span>
                <span
                  style={{
                    position: 'relative',
                    zIndex: 1,
                    fontFamily: "'Montserrat', sans-serif",
                    fontSize: '10px',
                    fontWeight: 700,
                    color: isActive ? '#111111' : '#e7e7e7',
                    lineHeight: 1.15,
                    maxWidth: '60px',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    pointerEvents: 'none',
                  }}
                >
                  {bayModeLabel(curMode)}
                </span>
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                className="lv1-menu-content"
                side="left"
                align="start"
                sideOffset={4}
                collisionPadding={8}
              >
                {OVERVIEW_BAY_OPTIONS.map((opt) => (
                  <DropdownMenu.Item
                    key={opt.value}
                    className={`lv1-menu-item ${opt.value === curMode ? 'is-selected' : ''}`}
                    onSelect={() => deps.onChangeBaySlot?.(slot, opt.value)}
                  >
                    <span className="lv1-menu-label">{opt.label}</span>
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        );
      };
      return BayDropdownWidget;
    };

    const SelectModeLayerWidget: GuiWidgetComponent = ({ controller, resolveSprite }) => {
      const deps = depsRef.current;
      const m = controller.name.match(/(\d+)$/);
      const idx = m ? Number.parseInt(m[1], 10) : -1;
      const layer = idx >= 0 ? deps.layers[idx] : undefined;
      if (!layer) return null;

      const isActive = layer.id === deps.activeLayerId;
      const spriteId = isActive
        ? deps.bankMode === 'custom'
          ? '1151'
          : deps.bankMode === 'spill'
            ? '1181'
            : '1131'
        : '1130';
      const src = resolveSprite(spriteId);

      const isRenaming = deps.bankMode === 'custom' && deps.renamingIdx === idx;
      return (
        <div
          onClick={() => deps.onSelectLayer(layer.id)}
          onDoubleClick={(e) => {
            if (deps.bankMode === 'custom' && deps.onRenameCustomLayer) {
              e.stopPropagation();
              deps.setRenamingIdx(idx);
              deps.setRenameDraft(layer.label);
            }
          }}
          style={{
            position: 'absolute',
            left: `${controller.rect.l}px`,
            top: `${controller.rect.t}px`,
            width: `${controller.rect.w}px`,
            height: `${controller.rect.h}px`,
            zIndex: controller.zIndex,
            cursor: 'pointer',
            userSelect: 'none',
          }}
        >
          {src && (
            <img
              src={src}
              alt=""
              draggable={false}
              style={{
                position: 'absolute',
                inset: 0,
                width: '100%',
                height: '100%',
                objectFit: 'fill',
                pointerEvents: 'none',
              }}
            />
          )}
          <div
            style={{
              position: 'absolute',
              left: 0,
              top: '1px',
              width: '128px',
              height: '20px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontFamily: "'Montserrat', sans-serif",
              fontSize: '12px',
              fontWeight: 700,
              color: isActive ? '#111111' : '#e9e9e9',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              padding: '0 4px',
              boxSizing: 'border-box',
              pointerEvents: isRenaming ? 'auto' : 'none',
            }}
          >
            {isRenaming ? (
              <input
                type="text"
                autoFocus
                maxLength={15}
                value={deps.renameDraft}
                onChange={(e) => deps.setRenameDraft(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onBlur={() => deps.commitRename(idx)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    deps.commitRename(idx);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    deps.setRenamingIdx(null);
                  }
                }}
                style={{
                  width: '100%',
                  height: '18px',
                  padding: '0 4px',
                  border: '1px solid #30b8e8',
                  borderRadius: '2px',
                  background: '#0d1014',
                  color: '#ffffff',
                  fontSize: '11px',
                  fontWeight: 700,
                  textAlign: 'center',
                  outline: 'none',
                }}
              />
            ) : (
              layer.label
            )}
          </div>
        </div>
      );
    };

    const MiniMetersRowWidget: GuiWidgetComponent = ({ controller }) => {
      const deps = depsRef.current;
      const m = controller.name.match(/(\d+)$/);
      const idx = m ? Number.parseInt(m[1], 10) : -1;
      const layer = idx >= 0 ? deps.layers[idx] : undefined;
      if (!layer) return null;

      return (
        <div
          style={{
            position: 'absolute',
            left: `${controller.rect.l}px`,
            top: `${controller.rect.t}px`,
            width: `${controller.rect.w}px`,
            height: `${controller.rect.h}px`,
            zIndex: controller.zIndex,
            display: 'flex',
            alignItems: 'stretch',
            gap: '2px',
            padding: '2px 0',
            boxSizing: 'border-box',
            pointerEvents: 'none',
          }}
        >
          {layer.slots.slice(0, 16).map((s, sIdx) =>
            s ? (
              <MiniMeterBar
                key={`${layer.id}-${sIdx}-${trackKey(s.id)}`}
                tKey={trackKey(s.id)}
                slotKey={`ovv-mp-${layer.id}-${sIdx}`}
                registerMiniMeter={deps.registerMiniMeter}
              />
            ) : (
              <div
                key={`${layer.id}-empty-${sIdx}`}
                style={{ flex: '1 1 0', height: '100%', background: 'rgba(17,22,28,0.45)' }}
              />
            ),
          )}
        </div>
      );
    };

    const reg: CustomWidgetRegistry = {
      'Top Bay': makeBayDropdownWidget('top'),
      'Mid Bay': makeBayDropdownWidget('mid'),
      'Low Bay': makeBayDropdownWidget('low'),
    };
    for (let i = 0; i < 8; i++) {
      reg[`Select Mode ${i}`] = SelectModeLayerWidget;
      reg[`Meters ${i}`] = MiniMetersRowWidget;
    }
    return reg;
  }, []);

  const binding = useMemo<GuiTreeBinding>(() => {
    return {
      getValue: (key) => {
        const mp = key.match(/^Preset (\d+)$/);
        if (mp) {
          const idx = Number.parseInt(mp[1], 10) - 1;
          const preset = LV1_DEFAULT_MODE_PRESETS[idx];
          return preset && bayConfig?.activePreset === preset.id ? 1 : 0;
        }
        switch (key) {
          case 'Big Fader':
            return bayConfig?.bigFader ? 1 : 0;
          case 'Factory':
            return bankMode === 'factory' ? 1 : 0;
          case 'Custom':
            return bankMode === 'custom' ? 1 : 0;
          case 'Spill':
            return bankMode === 'spill' ? 1 : 0;
          default:
            return 0;
        }
      },
      getDisplay: (key) => {
        const mp = key.match(/^Preset (\d+)$/);
        if (mp) {
          const idx = Number.parseInt(mp[1], 10) - 1;
          return LV1_DEFAULT_MODE_PRESETS[idx]?.label ?? '';
        }
        return '';
      },
      setValue: (key) => {
        const mp = key.match(/^Preset (\d+)$/);
        if (mp) {
          const idx = Number.parseInt(mp[1], 10) - 1;
          const preset = LV1_DEFAULT_MODE_PRESETS[idx];
          if (preset && onSelectModePreset) onSelectModePreset(preset.id);
          return;
        }
        switch (key) {
          case 'Big Fader':
            onToggleBigFader?.();
            return;
          case 'Factory':
            onChangeBankMode('factory');
            return;
          case 'Custom':
            onChangeBankMode('custom');
            return;
          case 'Spill':
            onChangeBankMode('spill');
            return;
          default:
            break;
        }
      },
      isVisible: (key) => {
        // Hide 2-button Input/Mix pair so centered Factory + Custom + Spill never overlap
        if (key === 'Input' || key === 'Mix') return false;
        return true;
      },
    };
  }, [bayConfig, bankMode, onSelectModePreset, onToggleBigFader, onChangeBankMode]);

  return (
    <aside className="lv1-layer-panel lv1-modes-xml-panel">
      {flippedAux && (
        <button
          type="button"
          className="lv1-modes-sof-bar"
          onClick={onClearFlip}
        >
          SOF: {flippedAux.name}
        </button>
      )}

      <div style={{ flex: '1 1 0', minHeight: 0, width: '100%', overflow: 'hidden' }}>
        <OvvXmlModule
          bundle="OVVModesPanel"
          subComp="ocMP"
          binding={binding}
          customWidgets={customWidgets}
          scaleMode="fit"
        />
      </div>
    </aside>
  );
});
