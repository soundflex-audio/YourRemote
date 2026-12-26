import React, { useEffect } from 'react';
import { useWmsdStoreVersion, type WmsdClientStore } from '../wmsdClient';

// Standard Win32 MessageBox button return values
const IDOK = 1;
const IDCANCEL = 2;
const IDYES = 6;
const IDNO = 7;

// Standard Win32 MessageBox style flags (uType & 0x0F)
const MB_OK = 0;
const MB_OKCANCEL = 1;
const MB_YESNOCANCEL = 3;
const MB_YESNO = 4;

interface DialogButtonDef {
  label: string;
  result: number;
}

function buttonsForStyle(style: number): {
  buttons: DialogButtonDef[];
  cancelResult: number;
} {
  switch (style & 0x0f) {
    case MB_OK:
      return {
        buttons: [{ label: 'Ok', result: IDOK }],
        cancelResult: IDOK,
      };
    case MB_YESNO:
      return {
        buttons: [
          { label: 'Yes', result: IDYES },
          { label: 'No', result: IDNO },
        ],
        cancelResult: IDNO,
      };
    case MB_YESNOCANCEL:
      return {
        buttons: [
          { label: 'Yes', result: IDYES },
          { label: 'No', result: IDNO },
          { label: 'Cancel', result: IDCANCEL },
        ],
        cancelResult: IDCANCEL,
      };
    case MB_OKCANCEL:
    default:
      return {
        buttons: [
          { label: 'Ok', result: IDOK },
          { label: 'Cancel', result: IDCANCEL },
        ],
        cancelResult: IDCANCEL,
      };
  }
}

export interface HostDialogModalProps {
  store: WmsdClientStore | null;
}

/**
 * 1:1 LV1 native confirmation dialog for intercepted Waves plugin alerts
 * (`ServerReliableMsg::DialogPrompt` -> `ClientReliableMsg::DialogReply`).
 */
export const HostDialogModal: React.FC<HostDialogModalProps> = ({ store }) => {
  useWmsdStoreVersion(store);
  const dialog = store?.getActiveDialog() ?? null;

  useEffect(() => {
    if (!dialog || !store) return;
    const { cancelResult } = buttonsForStyle(dialog.style);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        store.replyDialog(dialog.dialog_id, cancelResult);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dialog, store]);

  if (!dialog || !store) return null;

  const { buttons } = buttonsForStyle(dialog.style);

  return (
    <div
      className="lv1-dialog-backdrop"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="yr-host-dialog-title"
      aria-describedby="yr-host-dialog-text"
    >
      <div className="lv1-dialog-panel">
        <div className="lv1-dialog-content">
          <svg
            className="lv1-dialog-icon"
            viewBox="0 0 36 46"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M6.5 14.5C7.2 7.8 12.1 4 18.6 4C25.4 4 30.2 8.2 30.2 14.2C30.2 18.7 27.9 21.4 24.1 24C21.3 25.9 20.5 27.3 20.5 30.5H14.5C14.5 25.6 16.2 23.1 19.7 20.7C22.4 18.8 23.8 17.1 23.8 14.3C23.8 11.4 21.6 9.5 18.4 9.5C14.9 9.5 12.8 11.7 12.2 15.6L6.5 14.5Z"
              fill="currentColor"
            />
            <circle cx="17.5" cy="38.2" r="3.9" fill="currentColor" />
          </svg>
          <div className="lv1-dialog-messages">
            {dialog.caption && (
              <div id="yr-host-dialog-title" className="lv1-dialog-caption">
                {dialog.caption}
              </div>
            )}
            {dialog.text && (
              <div id="yr-host-dialog-text" className="lv1-dialog-text">
                {dialog.text}
              </div>
            )}
          </div>
        </div>
        <div className="lv1-dialog-actions">
          {buttons.map((btn) => (
            <button
              key={btn.result}
              type="button"
              className="lv1-dialog-btn"
              onClick={() => store.replyDialog(dialog.dialog_id, btn.result)}
            >
              {btn.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
