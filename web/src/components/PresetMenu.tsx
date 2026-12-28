import React from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  trackKey,
  type MixerOp,
  type SessionInfoState,
  type ShowFiltersState,
  type StripState,
} from '../types';

export interface PresetMenuProps {
  selectedStrip: StripState | null;
  showFilters: ShowFiltersState;
  sessionInfo: SessionInfoState;
  portalContainer?: HTMLElement | null;
  onOpenColorDialog: () => void;
  onOp: (op: MixerOp) => void;
}

/**
 * LV1 Preset dropdown menu (Channel Color, Channel Recall Safe toggle, and Session Save).
 */
export const PresetMenu: React.FC<PresetMenuProps> = ({
  selectedStrip,
  showFilters,
  sessionInfo,
  portalContainer,
  onOpenColorDialog,
  onOp,
}) => {
  const selKey = selectedStrip ? trackKey(selectedStrip.id) : null;
  const rsEntry = selKey
    ? showFilters.recall_safe_tracks.find((e) => trackKey(e.track) === selKey)
    : undefined;
  const isRecallSafeOn = Boolean(rsEntry?.enabled);
  const sessionLabel = sessionInfo.name
    ? `${sessionInfo.name}${sessionInfo.dirty ? '*' : ''}`
    : 'Untitled';

  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button type="button" className="lv1-preset-trigger" aria-label="Preset Menu">
          <span className="lv1-preset-label">
            Preset{sessionInfo.dirty ? '*' : ''}
          </span>
          <span className="lv1-pill-caret" aria-hidden="true">⌄</span>
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={portalContainer ?? undefined}>
        <DropdownMenu.Content
          className="lv1-menu-content lv1-preset-menu"
          align="start"
          sideOffset={2}
          collisionPadding={8}
        >
          <div className="lv1-menu-section-hdr">
            Channel{selectedStrip ? `: ${selectedStrip.name}` : ''}
          </div>
          <DropdownMenu.Item
            className="lv1-menu-item"
            disabled={!selectedStrip}
            onSelect={onOpenColorDialog}
          >
            Set Channel Color
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className="lv1-menu-item"
            disabled={!selectedStrip}
            onSelect={() => {
              if (!selectedStrip) return;
              onOp({
                op: 'set_recall_safe_track',
                track: selectedStrip.id,
                enabled: !isRecallSafeOn,
                use_global: rsEntry ? rsEntry.use_global : true,
              });
            }}
          >
            {isRecallSafeOn ? 'Set Channel Recall Safe Off' : 'Set Channel Recall Safe On'}
          </DropdownMenu.Item>

          <DropdownMenu.Separator className="lv1-menu-sep" />
          <div className="lv1-menu-section-hdr">Session: {sessionLabel}</div>
          <DropdownMenu.Item
            className="lv1-menu-item"
            onSelect={() => onOp({ op: 'save_session' })}
          >
            Save Session
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
};
