import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PluginViewMode } from '../../plugins';

export interface WaveSystemPresetItem {
  id: string;
  label: string;
  group?: string;
  disabled?: boolean;
}

export interface WaveSystemToolbarProps {
  pluginName: string;
  bypassed: boolean;
  disabled: boolean;
  hasNativeSkin: boolean;
  viewMode: PluginViewMode;
  onToggleBypass: () => void;
  onToggleDisable: () => void;
  onChangeViewMode: (mode: PluginViewMode) => void;
  presetName?: string;
  presetDirty?: boolean;
  presetItems?: ReadonlyArray<string | WaveSystemPresetItem>;
  onSelectPreset?: (presetId: string) => void;
  onStepPreset?: (delta: -1 | 1) => void;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  activeSetup?: 'A' | 'B';
  onSwitchSetup?: (next: 'A' | 'B') => void;
  onCopySetup?: (from: 'A' | 'B', to: 'A' | 'B') => void;
}

interface NormalizedPresetItem {
  id: string;
  label: string;
  group?: string;
  disabled: boolean;
}

const WavesMarkIcon: React.FC = () => (
  <svg
    className="yr-ws-bar-waves-svg"
    viewBox="0 0 24 14"
    width="18"
    height="11"
    aria-hidden="true"
  >
    <path
      d="M1.6 3.1 C3.1 3.1 3.6 10.9 5.3 10.9 C7.0 10.9 7.6 2.6 9.3 2.6 C11.0 2.6 11.6 11.4 13.3 11.4 C15.0 11.4 15.7 3.0 17.4 3.0 C19.0 3.0 19.6 9.8 21.1 9.8 C21.8 9.8 22.2 8.7 22.6 7.4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const UndoIcon: React.FC = () => (
  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
    <path
      d="M12.8 11.4 C12.8 7.8 10.5 5.4 7.3 5.4 C5.4 5.4 4.0 6.2 3.1 7.6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
    />
    <path
      d="M2.6 4.4 L2.8 7.9 L6.2 7.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const RedoIcon: React.FC = () => (
  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
    <path
      d="M3.2 11.4 C3.2 7.8 5.5 5.4 8.7 5.4 C10.6 5.4 12.0 6.2 12.9 7.6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
    />
    <path
      d="M13.4 4.4 L13.2 7.9 L9.8 7.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const ChevronLeftIcon: React.FC = () => (
  <svg viewBox="0 0 10 10" width="8" height="8" aria-hidden="true">
    <polygon points="7,1.8 2.6,5 7,8.2" fill="currentColor" />
  </svg>
);

const ChevronRightIcon: React.FC = () => (
  <svg viewBox="0 0 10 10" width="8" height="8" aria-hidden="true">
    <polygon points="3,1.8 7.4,5 3,8.2" fill="currentColor" />
  </svg>
);

const CaretDownIcon: React.FC = () => (
  <svg viewBox="0 0 10 10" width="8" height="8" aria-hidden="true">
    <polygon points="1.8,3.2 8.2,3.2 5,7.3" fill="currentColor" />
  </svg>
);

const SearchIcon: React.FC = () => (
  <svg viewBox="0 0 14 14" width="11" height="11" aria-hidden="true">
    <circle cx="6" cy="6" r="4.1" fill="none" stroke="currentColor" strokeWidth="1.4" />
    <line x1="9.2" y1="9.2" x2="12.5" y2="12.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
  </svg>
);

export const WaveSystemToolbar: React.FC<WaveSystemToolbarProps> = ({
  pluginName,
  bypassed,
  disabled,
  hasNativeSkin,
  viewMode,
  onToggleBypass,
  onToggleDisable,
  onChangeViewMode,
  presetName,
  presetDirty,
  presetItems,
  onSelectPreset,
  onStepPreset,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  activeSetup,
  onSwitchSetup,
  onCopySetup,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const presetWrapRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const normalizedPresets = useMemo<NormalizedPresetItem[]>(() => {
    if (!presetItems || presetItems.length === 0) return [];
    return presetItems.map((item) =>
      typeof item === 'string'
        ? { id: item, label: item, disabled: false }
        : {
            id: item.id,
            label: item.label,
            group: item.group,
            disabled: Boolean(item.disabled),
          },
    );
  }, [presetItems]);

  const hasPresetMenu = normalizedPresets.length > 0 && Boolean(onSelectPreset);
  const undoEnabled = Boolean(onUndo) && canUndo !== false;
  const redoEnabled = Boolean(onRedo) && canRedo !== false;
  const stepEnabled = Boolean(onStepPreset);
  const currentSetup: 'A' | 'B' = activeSetup === 'B' ? 'B' : 'A';
  const nextSetup: 'A' | 'B' = currentSetup === 'A' ? 'B' : 'A';
  const copySetupEnabled = Boolean(onCopySetup);
  const switchSetupEnabled = Boolean(onSwitchSetup);

  const baseLabel = presetName && presetName.trim().length > 0 ? presetName : pluginName;
  const displayPresetText = `${baseLabel}${presetDirty ? '*' : ''}`;

  const filteredPresets = useMemo<NormalizedPresetItem[]>(() => {
    const tokens = searchQuery
      .trim()
      .toLowerCase()
      .split(/s+/)
      .filter((tok) => tok.length > 0);
    if (tokens.length === 0) return normalizedPresets;
    return normalizedPresets.filter((item) => {
      const hay = `${item.label} ${item.group ?? ''}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [normalizedPresets, searchQuery]);

  useEffect(() => {
    setMenuOpen(false);
    setSearchQuery('');
  }, [pluginName, hasPresetMenu]);

  useEffect(() => {
    if (!menuOpen) {
      setSearchQuery('');
      return;
    }
    const focusTimer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 0);
    const handlePointerDown = (e: PointerEvent) => {
      if (presetWrapRef.current && !presetWrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  return (
    <div className="yr-ch-plugin-viewer-bar yr-ws-bar" role="toolbar" aria-label="WaveSystem Toolbar">
      {/* Left: Waves Mark + Undo / Redo */}
      <div className="yr-ws-bar-left">
        <span className="yr-ws-bar-logo" aria-hidden="true">
          <WavesMarkIcon />
        </span>

        <div className="yr-ws-bar-history">
          <button
            type="button"
            className="yr-ws-bar-icon-btn"
            disabled={!undoEnabled}
            aria-label="Undo"
            onClick={() => {
              if (undoEnabled) onUndo?.();
            }}
          >
            <UndoIcon />
          </button>
          <button
            type="button"
            className="yr-ws-bar-icon-btn"
            disabled={!redoEnabled}
            aria-label="Redo"
            onClick={() => {
              if (redoEnabled) onRedo?.();
            }}
          >
            <RedoIcon />
          </button>
        </div>
      </div>

      {/* Center: Preset Recessed Display + Step Arrows */}
      <div className="yr-ws-bar-center">
        <div ref={presetWrapRef} className="yr-ws-bar-preset-wrap">
          <button
            type="button"
            className={`yr-ws-bar-preset${hasPresetMenu ? ' is-interactive' : ' is-readonly'}${menuOpen ? ' is-open' : ''}`}
            tabIndex={hasPresetMenu ? 0 : -1}
            aria-label={`Preset: ${displayPresetText}`}
            aria-haspopup={hasPresetMenu ? 'listbox' : undefined}
            aria-expanded={hasPresetMenu ? menuOpen : undefined}
            aria-disabled={!hasPresetMenu}
            onClick={() => {
              if (hasPresetMenu) {
                setMenuOpen((prev) => !prev);
              }
            }}
          >
            <span className="yr-ws-bar-preset-label">{displayPresetText}</span>
            <span className="yr-ws-bar-preset-caret" aria-hidden="true">
              <CaretDownIcon />
            </span>
          </button>

          {menuOpen && hasPresetMenu && (
            <div className="yr-ws-bar-menu" role="dialog" aria-label="Presets">
              <div className="yr-ws-bar-menu-search">
                <span className="yr-ws-bar-menu-search-icon" aria-hidden="true">
                  <SearchIcon />
                </span>
                <input
                  ref={searchInputRef}
                  type="text"
                  className="yr-ws-bar-menu-search-input"
                  value={searchQuery}
                  placeholder="Search presets..."
                  aria-label="Search presets"
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      const first = filteredPresets.find((it) => !it.disabled);
                      if (first) {
                        onSelectPreset?.(first.id);
                        setMenuOpen(false);
                      }
                    } else if (e.key === 'Escape') {
                      e.stopPropagation();
                      setMenuOpen(false);
                    }
                  }}
                />
                {searchQuery.length > 0 && (
                  <button
                    type="button"
                    className="yr-ws-bar-menu-search-clear"
                    aria-label="Clear preset search"
                    onClick={() => {
                      setSearchQuery('');
                      searchInputRef.current?.focus();
                    }}
                  >
                    ×
                  </button>
                )}
              </div>
              <div className="yr-ws-bar-menu-list" role="listbox" aria-label="Preset List">
                {filteredPresets.length === 0 ? (
                  <div className="yr-ws-bar-menu-empty">No matching presets</div>
                ) : (
                  filteredPresets.map((item, idx) => {
                    const prevGroup = idx > 0 ? filteredPresets[idx - 1].group : undefined;
                    const showGroup = Boolean(item.group && item.group !== prevGroup);
                    const isSelected = Boolean(
                      presetName && (item.id === presetName || item.label === presetName),
                    );
                    return (
                      <React.Fragment key={`${item.group ?? ''}:${item.id}`}>
                        {showGroup && (
                          <div className="yr-ws-bar-menu-group" role="presentation">
                            {item.group}
                          </div>
                        )}
                        <button
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          disabled={item.disabled}
                          className={`yr-ws-bar-menu-item${isSelected ? ' is-selected' : ''}`}
                          onClick={() => {
                            if (item.disabled) return;
                            onSelectPreset?.(item.id);
                            setMenuOpen(false);
                          }}
                        >
                          {item.label}
                        </button>
                      </React.Fragment>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>

        <div className="yr-ws-bar-steps">
          <button
            type="button"
            className="yr-ws-bar-step-btn"
            disabled={!stepEnabled}
            aria-label="Previous Preset"
            onClick={() => {
              if (stepEnabled) onStepPreset?.(-1);
            }}
          >
            <ChevronLeftIcon />
          </button>
          <button
            type="button"
            className="yr-ws-bar-step-btn"
            disabled={!stepEnabled}
            aria-label="Next Preset"
            onClick={() => {
              if (stepEnabled) onStepPreset?.(1);
            }}
          >
            <ChevronRightIcon />
          </button>
        </div>
      </div>

      {/* Right: Setup A/B + WMSD Bypass/Active + Skin/PT */}
      <div className="yr-ws-bar-right">
        <div className="yr-ws-bar-ab">
          <button
            type="button"
            className="yr-ws-bar-pill"
            disabled={!copySetupEnabled}
            aria-label={currentSetup === 'A' ? 'Copy Setup A to B' : 'Copy Setup B to A'}
            onClick={() => {
              if (copySetupEnabled) onCopySetup?.(currentSetup, nextSetup);
            }}
          >
            {currentSetup === 'A' ? 'A -> B' : 'B -> A'}
          </button>
          <button
            type="button"
            className="yr-ws-bar-pill"
            disabled={!switchSetupEnabled}
            aria-label={`Switch to Setup ${nextSetup}`}
            onClick={() => {
              if (switchSetupEnabled) onSwitchSetup?.(nextSetup);
            }}
          >
            {`Setup ${currentSetup}`}
          </button>
        </div>

        <span className="yr-ws-bar-sep" aria-hidden="true" />

        <div className="yr-ws-bar-wmsd">
          <button
            type="button"
            className={`yr-ws-bar-pill yr-ws-bar-inbyp${bypassed ? ' is-bypassed' : ' is-in'}`}
            aria-label={bypassed ? 'Plugin Bypassed, click to engage' : 'Plugin In, click to bypass'}
            aria-pressed={bypassed}
            onClick={onToggleBypass}
          >
            {bypassed ? 'BYP' : 'IN'}
          </button>

          <button
            type="button"
            className={`yr-ws-bar-pill yr-ws-bar-power${disabled ? ' is-off' : ' is-on'}`}
            aria-label={disabled ? 'Plugin Off, click to enable' : 'Plugin On, click to disable'}
            aria-pressed={!disabled}
            onClick={onToggleDisable}
          >
            {disabled ? 'OFF' : 'ON'}
          </button>

          {hasNativeSkin && (
            <div className="yr-ws-bar-seg" role="group" aria-label="Plugin View Mode">
              <button
                type="button"
                className={`yr-ws-bar-seg-btn${viewMode === 'native' ? ' is-active' : ''}`}
                aria-label="Native Skin View"
                aria-pressed={viewMode === 'native'}
                onClick={() => onChangeViewMode('native')}
              >
                Skin
              </button>
              <button
                type="button"
                className={`yr-ws-bar-seg-btn${viewMode === 'pagetable' ? ' is-active' : ''}`}
                aria-label="PageTable View"
                aria-pressed={viewMode === 'pagetable'}
                onClick={() => onChangeViewMode('pagetable')}
              >
                PT
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
