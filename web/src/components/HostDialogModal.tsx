import React from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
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
 * (`ServerReliableMsg::DialogPrompt` -> `ClientReliableMsg::DialogReply`),
 * built on `@radix-ui/react-alert-dialog` for portal isolation and focus trapping.
 */
export const HostDialogModal: React.FC<HostDialogModalProps> = ({ store }) => {
  useWmsdStoreVersion(store, 'dialog');
  const dialog = store?.getActiveDialog() ?? null;

  if (!dialog || !store) return null;

  const { buttons, cancelResult } = buttonsForStyle(dialog.style);

  return (
    <AlertDialog.Root open>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="lv1-dialog-backdrop" />
        <AlertDialog.Content
          className="lv1-dialog-panel"
          onEscapeKeyDown={(e) => {
            e.preventDefault();
            store.replyDialog(dialog.dialog_id, cancelResult);
          }}
        >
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
              <AlertDialog.Title
                className={dialog.caption ? 'lv1-dialog-caption' : 'lv1-sr-only'}
              >
                {dialog.caption || 'Confirmation'}
              </AlertDialog.Title>
              {dialog.text && (
                <AlertDialog.Description className="lv1-dialog-text">
                  {dialog.text}
                </AlertDialog.Description>
              )}
            </div>
          </div>
          <div className="lv1-dialog-actions">
            {buttons.map((btn) => {
              const isCancel = btn.result === cancelResult;
              const Wrapper = isCancel ? AlertDialog.Cancel : AlertDialog.Action;
              return (
                <Wrapper key={btn.result} asChild>
                  <button
                    type="button"
                    className="lv1-dialog-btn"
                    onClick={(e) => {
                      e.preventDefault();
                      store.replyDialog(dialog.dialog_id, btn.result);
                    }}
                  >
                    {btn.label}
                  </button>
                </Wrapper>
              );
            })}
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
};
