import React, { useEffect, useRef } from 'react';
import type { PatchOverwriteRequest } from './contract';
import './patchShared.css';

export interface PatchOverwriteModalProps {
  request: PatchOverwriteRequest | null;
  onCancel: () => void;
  onConfirm: (request: PatchOverwriteRequest) => void;
}

/**
 * Native LV1 V17 flat dark overwrite confirmation modal (`WCOutputReassignmentDialog_Patch` style).
 * Handles both single-port overwrite and multi-item diagonal batch reassignment in one summary table.
 * Defaults keyboard focus safely to Cancel.
 */
export const PatchOverwriteModal: React.FC<PatchOverwriteModalProps> = ({
  request,
  onCancel,
  onConfirm,
}) => {
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!request) return;
    cancelBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [request, onCancel]);

  if (!request) return null;

  const count = request.conflicts.length;
  const isBatch = count > 1;
  const heading = request.title?.trim() || 'Confirm Patch Reassignment';
  const subtitle = isBatch
    ? `${count} active connections will be replaced by this patch operation.`
    : 'This destination is already assigned. Reassigning will disconnect the current source.';

  return (
    <div
      className="yr-patch-modal-backdrop"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="yr-patch-overwrite-title"
      aria-describedby="yr-patch-overwrite-desc"
      onClick={onCancel}
    >
      <div
        className="yr-patch-modal-card"
        onClick={(e) => e.stopPropagation()}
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
            <div id="yr-patch-overwrite-title" className="yr-patch-modal-title">
              {heading}
            </div>
            <div id="yr-patch-overwrite-desc" className="yr-patch-modal-subtitle">
              {subtitle}
            </div>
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
          <button
            ref={cancelBtnRef}
            type="button"
            className="yr-patch-modal-btn"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="yr-patch-modal-btn is-confirm"
            onClick={() => onConfirm(request)}
          >
            {isBatch ? `Reassign All (${count})` : 'Reassign'}
          </button>
        </div>
      </div>
    </div>
  );
};
