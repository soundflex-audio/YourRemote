import React, { useEffect, useState } from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { getContrastText, getLv1PaletteColor, LV1_PALETTE } from '../faderCurve';
import type { StripState } from '../types';
import './touchKit.css';

export interface StripColorDialogProps {
  open: boolean;
  strip: StripState | null;
  onSelectColor: (index: number) => void;
  onStepStrip?: (delta: -1 | 1) => void;
  onClose: () => void;
  portalContainer?: HTMLElement | null;
}

function normalizeColorIndex(index: number): number {
  const len = LV1_PALETTE.length;
  return ((Math.round(index) % len) + len) % len;
}

/** Default LV1 color index by track type when clicking Default. */
function defaultColorIndexForTrackType(trackType: number): number {
  switch (trackType) {
    case 0:
      return 13;
    case 1:
      return 2;
    case 2:
      return 1;
    case 25:
      return 5;
    case 3:
    case 4:
    case 5:
      return 8;
    case 6:
      return 16;
    case 12:
      return 24;
    default:
      return 13;
  }
}

/**
 * LV1 v17 "Select a Color from the Palette Below" modal (4x8 tight palette grid,
 * channel preview pill with prev/next steppers, and Cancel / Default / OK footer).
 */
export const StripColorDialog: React.FC<StripColorDialogProps> = ({
  open,
  strip,
  onSelectColor,
  onStepStrip,
  onClose,
  portalContainer,
}) => {
  const initialIdx = normalizeColorIndex(strip?.color_index ?? 13);
  const [draftIdx, setDraftIdx] = useState(initialIdx);

  useEffect(() => {
    if (open && strip) {
      setDraftIdx(normalizeColorIndex(strip.color_index));
    }
  }, [open, strip?.id.track_type, strip?.id.index, strip?.color_index]);

  const previewHex = getLv1PaletteColor(draftIdx);
  const previewText = getContrastText(previewHex);

  const handleConfirm = () => {
    if (strip) {
      onSelectColor(draftIdx);
    }
    onClose();
  };

  const handleDefault = () => {
    if (!strip) return;
    const defIdx = defaultColorIndexForTrackType(strip.id.track_type);
    setDraftIdx(defIdx);
    onSelectColor(defIdx);
  };

  return (
    <AlertDialog.Root
      open={open && strip !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <AlertDialog.Portal container={portalContainer ?? undefined}>
        <AlertDialog.Overlay className="tk-color-overlay" onClick={onClose} />
        <AlertDialog.Content
          className="tk-color-dialog"
          onEscapeKeyDown={onClose}
        >
          <AlertDialog.Title className="tk-color-dialog-title">
            Select a Color from the Palette Below
          </AlertDialog.Title>
          <AlertDialog.Description className="tk-sr-only">
            Choose a color swatch for the selected mixer strip.
          </AlertDialog.Description>

          <div className="tk-color-grid-4x8" role="listbox" aria-label="LV1 Strip Colors">
            {LV1_PALETTE.map((_hex, idx) => {
              const color = getLv1PaletteColor(idx);
              const isSelected = idx === draftIdx;
              return (
                <button
                  key={idx}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  aria-label={`Color ${idx + 1}`}
                  className={`tk-color-cell${isSelected ? ' is-selected' : ''}`}
                  style={{ backgroundColor: color }}
                  onClick={() => setDraftIdx(idx)}
                  onDoubleClick={() => {
                    setDraftIdx(idx);
                    if (strip) onSelectColor(idx);
                    onClose();
                  }}
                />
              );
            })}
          </div>

          <div className="tk-color-channel-row">
            <div
              className="tk-color-preview-pill"
              style={{ backgroundColor: previewHex, color: previewText }}
            >
              {strip?.name ?? 'Channel'}
            </div>
            {onStepStrip && (
              <div className="tk-color-step-group">
                <button
                  type="button"
                  className="tk-color-step-btn"
                  aria-label="Previous Channel"
                  onClick={() => onStepStrip(-1)}
                >
                  ‹
                </button>
                <button
                  type="button"
                  className="tk-color-step-btn"
                  aria-label="Next Channel"
                  onClick={() => onStepStrip(1)}
                >
                  ›
                </button>
              </div>
            )}
          </div>

          <div className="tk-color-dialog-footer">
            <button type="button" className="tk-color-action-btn" onClick={onClose}>
              Cancel
            </button>
            <div className="tk-color-footer-right">
              <button type="button" className="tk-color-action-btn" onClick={handleDefault}>
                Default
              </button>
              <button
                type="button"
                className="tk-color-action-btn is-primary"
                onClick={handleConfirm}
              >
                OK
              </button>
            </div>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
};
