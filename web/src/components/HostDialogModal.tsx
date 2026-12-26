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
  primary?: boolean;
}

function buttonsForStyle(style: number): {
  buttons: DialogButtonDef[];
  defaultResult: number;
  cancelResult: number;
} {
  switch (style & 0x0f) {
    case MB_OK:
      return {
        buttons: [{ label: 'OK', result: IDOK, primary: true }],
        defaultResult: IDOK,
        cancelResult: IDOK,
      };
    case MB_YESNO:
      return {
        buttons: [
          { label: 'No', result: IDNO },
          { label: 'Yes', result: IDYES, primary: true },
        ],
        defaultResult: IDYES,
        cancelResult: IDNO,
      };
    case MB_YESNOCANCEL:
      return {
        buttons: [
          { label: 'Cancel', result: IDCANCEL },
          { label: 'No', result: IDNO },
          { label: 'Yes', result: IDYES, primary: true },
        ],
        defaultResult: IDYES,
        cancelResult: IDCANCEL,
      };
    case MB_OKCANCEL:
    default:
      return {
        buttons: [
          { label: 'Cancel', result: IDCANCEL },
          { label: 'OK', result: IDOK, primary: true },
        ],
        defaultResult: IDOK,
        cancelResult: IDCANCEL,
      };
  }
}

export interface HostDialogModalProps {
  store: WmsdClientStore | null;
}

/**
 * LV1 V17 flat dark modal for intercepted Waves plugin confirmation dialogs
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
        <div id="yr-host-dialog-title" className="lv1-dialog-head">
          {dialog.caption || 'Plugin Confirmation'}
        </div>
        {dialog.text && (
          <div id="yr-host-dialog-text" className="lv1-dialog-body">
            {dialog.text}
          </div>
        )}
        <div className="lv1-dialog-actions">
          {buttons.map((btn) => (
            <button
              key={btn.result}
              type="button"
              className={`lv1-dialog-btn${btn.primary ? ' is-primary' : ''}`}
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
