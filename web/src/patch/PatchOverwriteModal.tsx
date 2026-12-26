import React from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import type { PatchOverwriteRequest } from './contract';
import './patchShared.css';

export interface PatchOverwriteModalProps {
  request: PatchOverwriteRequest | null;
  onCancel: () => void;
  onConfirm: (request: PatchOverwriteRequest) => void;
}

/**
 * Native LV1 V17 flat dark overwrite confirmation modal (`WCOutputReassignmentDialog_Patch` style),
 * built on `@radix-ui/react-alert-dialog` (portal isolation, focus trap, safe default focus on Cancel).
 */
export const PatchOverwriteModal: React.FC<PatchOverwriteModalProps> = ({
  request,
  onCancel,
  onConfirm,
}) => {
  if (!request) return null;

  const count = request.conflicts.length;
  const isBatch = count > 1;
  const heading = request.title?.trim() || 'Confirm Patch Reassignment';
  const subtitle = isBatch
    ? `${count} active connections will be replaced by this patch operation.`
    : 'This destination is already assigned. Reassigning will disconnect the current source.';

  return (
    <AlertDialog.Root open>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="yr-patch-modal-backdrop" />
        <AlertDialog.Content
          className="yr-patch-modal-card"
          onEscapeKeyDown={(e) => {
            e.preventDefault();
            onCancel();
          }}
        >
          <div className="yr-patch-modal-head">
            <svg
              className="yr-patch-modal-warn-icon"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M12 3L22 20H2L12 3Z"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinejoin="round"
              />
              <path
                d="M12 9V14"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
              <circle cx="12" cy="17.2" r="1.2" fill="currentColor" />
            </svg>
            <div className="yr-patch-modal-title-wrap">
              <AlertDialog.Title className="yr-patch-modal-title">
                {heading}
              </AlertDialog.Title>
              <AlertDialog.Description className="yr-patch-modal-subtitle">
                {subtitle}
              </AlertDialog.Description>
            </div>
            {isBatch && (
              <span className="yr-patch-modal-count-badge">{count} overwrites</span>
            )}
          </div>

          <div className="yr-patch-modal-body">
            <table className="yr-patch-modal-table">
              <thead>
                <tr>
                  <th>Target</th>
                  <th>Current Source -&gt; New Source</th>
                </tr>
              </thead>
              <tbody>
                {request.conflicts.map((item, idx) => (
                  <tr key={`${item.targetLabel}_${idx}`}>
                    <td className="yr-patch-modal-target">{item.targetLabel}</td>
                    <td>
                      <div className="yr-patch-modal-change">
                        <span className="yr-patch-modal-prev">
                          {item.previousSourceLabel}
                        </span>
                        <span className="yr-patch-modal-arrow">-&gt;</span>
                        <span className="yr-patch-modal-next">
                          {item.nextSourceLabel}
                        </span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="yr-patch-modal-actions">
            <AlertDialog.Cancel asChild>
              <button
                type="button"
                className="yr-patch-modal-btn"
                onClick={(e) => {
                  e.preventDefault();
                  onCancel();
                }}
              >
                Cancel
              </button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <button
                type="button"
                className="yr-patch-modal-btn is-confirm"
                onClick={(e) => {
                  e.preventDefault();
                  onConfirm(request);
                }}
              >
                {isBatch ? `Reassign All (${count})` : 'Reassign'}
              </button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
};
