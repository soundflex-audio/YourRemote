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
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="yr-host-dialog-title"
      aria-describedby="yr-host-dialog-text"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        background: 'rgba(0, 0, 0, 0.72)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
    >
      <div
        style={{
          width: 'min(440px, 100%)',
          background: '#1c1d20',
          border: '1px solid #4d5158',
          color: '#eceef2',
          fontFamily: "'Montserrat', sans-serif",
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          padding: '18px 20px',
        }}
      >
        <div
          id="yr-host-dialog-title"
          style={{
            fontSize: 15,
            fontWeight: 600,
            lineHeight: 1.35,
            color: '#f5b841',
          }}
        >
          {dialog.caption || 'Plugin Confirmation'}
        </div>
        {dialog.text && (
          <div
            id="yr-host-dialog-text"
            style={{
              fontSize: 13,
              lineHeight: 1.5,
              color: '#d4d8df',
              whiteSpace: 'pre-wrap',
            }}
          >
            {dialog.text}
          </div>
        )}
        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 10,
            marginTop: 6,
          }}
        >
          {buttons.map((btn) => (
            <button
              key={btn.result}
              type="button"
              onClick={() => store.replyDialog(dialog.dialog_id, btn.result)}
              style={{
                minWidth: 88,
                height: 34,
                padding: '0 16px',
                border: btn.primary ? '1px solid #35a7ff' : '1px solid #555961',
                background: btn.primary ? '#1a7fd4' : '#2b2e33',
                color: '#ffffff',
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {btn.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
