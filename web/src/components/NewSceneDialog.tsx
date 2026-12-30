import React, { useEffect, useRef, useState } from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';

export interface NewSceneDialogProps {
  open: boolean;
  defaultName: string;
  onCancel: () => void;
  onConfirm: (name: string) => void;
}

/**
 * LV1-style modal prompt for naming a new scene before dispatching `new_scene`.
 * Mounted only while open so the draft resets once per session without fighting edits.
 */
export const NewSceneDialog: React.FC<NewSceneDialogProps> = ({
  open,
  defaultName,
  onCancel,
  onConfirm,
}) => {
  if (!open) return null;
  return (
    <NewSceneDialogBody
      defaultName={defaultName}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
};

interface NewSceneDialogBodyProps {
  defaultName: string;
  onCancel: () => void;
  onConfirm: (name: string) => void;
}

const NewSceneDialogBody: React.FC<NewSceneDialogBodyProps> = ({
  defaultName,
  onCancel,
  onConfirm,
}) => {
  const [draft, setDraft] = useState(() => defaultName);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const trimmed = draft.trim();

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmed) return;
    onConfirm(trimmed);
  };

  return (
    <AlertDialog.Root open>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="lv1-dialog-backdrop" />
        <AlertDialog.Content
          className="lv1-dialog-panel lv1-scene-name-panel"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            inputRef.current?.focus();
            inputRef.current?.select();
          }}
          onEscapeKeyDown={(e) => {
            e.preventDefault();
            onCancel();
          }}
        >
          <AlertDialog.Title className="lv1-sr-only">
            Store new scene
          </AlertDialog.Title>
          <AlertDialog.Description className="lv1-sr-only">
            Enter a name for the new scene.
          </AlertDialog.Description>
          <form className="lv1-scene-name-form" onSubmit={handleSubmit}>
            <div className="lv1-scene-name-row">
              <label htmlFor="lv1-new-scene-name" className="lv1-scene-name-label">
                Scene Name
              </label>
              <input
                id="lv1-new-scene-name"
                ref={inputRef}
                type="text"
                className="lv1-scene-name-input"
                value={draft}
                maxLength={127}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setDraft(e.target.value)}
              />
            </div>
            <div className="lv1-scene-name-divider" aria-hidden="true" />
            <div className="lv1-dialog-actions">
              <AlertDialog.Cancel asChild>
                <button
                  type="button"
                  className="lv1-dialog-btn"
                  onClick={(e) => {
                    e.preventDefault();
                    onCancel();
                  }}
                >
                  Cancel
                </button>
              </AlertDialog.Cancel>
              <button
                type="submit"
                className="lv1-dialog-btn"
                disabled={!trimmed}
              >
                OK
              </button>
            </div>
          </form>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
};
