import React, { useEffect, useMemo, useState } from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import type {
  MixerOp,
  ScenesState,
  SessionInfoState,
  ShowFiltersState,
  StripState,
} from '../../types';
import { NewSceneDialog } from '../../components/NewSceneDialog';
import { ShowFilterPanel } from './ShowFilterPanel';
import {
  findAdjacentSceneIndex,
  resolveSelectedSceneIndex,
  type ShowSubTabId,
} from './showModel';
import './show.css';

export interface ShowPageProps {
  strips: ReadonlyArray<StripState>;
  scenes: ScenesState;
  showFilters: ShowFiltersState;
  sessionInfo: SessionInfoState;
  onOp: (op: MixerOp) => void;
}

/**
 * LV1 v17 Show Page with 3 left vertical tabs:
 * - Scenes (left Scene list/controls + right Scope panel + bottom Notes)
 * - Recall Safe (left blank + right golden Recall Safe panel)
 * - Sessions (left Session controls/list/Templates + right Notes & Details)
 */
export const ShowPage: React.FC<ShowPageProps> = ({
  strips,
  scenes,
  showFilters,
  sessionInfo,
  onOp,
}) => {
  const [subTab, setSubTab] = useState<ShowSubTabId>('scenes');
  const [selectedSceneIdx, setSelectedSceneIdx] = useState<number | null>(null);
  const [renamingSceneIdx, setRenamingSceneIdx] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [sceneNotesDraft, setSceneNotesDraft] = useState('');
  const [sessionNotesDraft, setSessionNotesDraft] = useState(sessionInfo.notes ?? '');
  const [showHistoryList, setShowHistoryList] = useState(false);
  const [deleteConfirmIdx, setDeleteConfirmIdx] = useState<number | null>(null);
  const [newSceneDialogOpen, setNewSceneDialogOpen] = useState(false);

  const effectiveSceneIdx = useMemo(
    () => resolveSelectedSceneIndex(scenes, selectedSceneIdx),
    [scenes, selectedSceneIdx],
  );

  const selectedScene = useMemo(
    () => scenes.list.find((s) => s.index === effectiveSceneIdx) ?? null,
    [scenes.list, effectiveSceneIdx],
  );

  // Sync Scene Scope from LV1 when selected scene changes
  useEffect(() => {
    if (
      subTab === 'scenes' &&
      effectiveSceneIdx !== null &&
      showFilters.scope_scene_index !== effectiveSceneIdx
    ) {
      onOp({ op: 'load_scene_scope', scene_index: effectiveSceneIdx });
    }
  }, [subTab, effectiveSceneIdx, showFilters.scope_scene_index, onOp]);

  useEffect(() => {
    setSceneNotesDraft(selectedScene?.notes ?? '');
  }, [selectedScene?.index, selectedScene?.notes]);

  useEffect(() => {
    setSessionNotesDraft(sessionInfo.notes ?? '');
  }, [sessionInfo.notes]);

  const prevSceneIdx = findAdjacentSceneIndex(scenes.list, effectiveSceneIdx, -1);
  const nextSceneIdx = findAdjacentSceneIndex(scenes.list, effectiveSceneIdx, 1);

  const handleStepScene = (delta: -1 | 1) => {
    const target = findAdjacentSceneIndex(scenes.list, effectiveSceneIdx, delta);
    if (target === null) return;
    setSelectedSceneIdx(target);
    onOp({ op: 'recall_scene', index: target });
  };

  const commitSceneRename = (idx: number) => {
    const trimmed = renameDraft.trim();
    if (trimmed) {
      onOp({ op: 'rename_scene', index: idx, name: trimmed });
    }
    setRenamingSceneIdx(null);
  };

  const commitSceneNotes = () => {
    if (!selectedScene) return;
    if (sceneNotesDraft !== (selectedScene.notes ?? '')) {
      onOp({ op: 'set_scene_notes', index: selectedScene.index, notes: sceneNotesDraft });
    }
  };

  const commitSessionNotes = () => {
    if (sessionNotesDraft !== (sessionInfo.notes ?? '')) {
      onOp({ op: 'set_session_notes', notes: sessionNotesDraft });
    }
  };

  const hotScenes = useMemo(() => scenes.list.filter((s) => s.hot), [scenes.list]);
  const deleteTarget =
    deleteConfirmIdx !== null
      ? scenes.list.find((s) => s.index === deleteConfirmIdx) ?? null
      : null;

  return (
    <div className="lv1-show-root">
      {/* Left 3 vertical tabs matching v17 */}
      <nav className="lv1-show-rail" aria-label="Show Views">
        <button
          type="button"
          className={`lv1-show-rail-btn${subTab === 'scenes' ? ' is-active' : ''}`}
          aria-pressed={subTab === 'scenes'}
          onClick={() => setSubTab('scenes')}
        >
          Scenes
        </button>
        <button
          type="button"
          className={`lv1-show-rail-btn${subTab === 'recallSafe' ? ' is-active' : ''}`}
          aria-pressed={subTab === 'recallSafe'}
          onClick={() => setSubTab('recallSafe')}
        >
          Recall Safe
        </button>
        <button
          type="button"
          className={`lv1-show-rail-btn${subTab === 'sessions' ? ' is-active' : ''}`}
          aria-pressed={subTab === 'sessions'}
          onClick={() => setSubTab('sessions')}
        >
          Sessions
        </button>
      </nav>

      {/* Main 2-column content */}
      {subTab === 'scenes' && (
        <div className="lv1-show-body">
          <aside className="lv1-show-left-col" aria-label="Scenes List">
            <div className="lv1-show-cmd-row">
              <button
                type="button"
                className="lv1-show-cmd-btn"
                disabled={scenes.current == null}
                onClick={() => onOp({ op: 'store_scene' })}
              >
                Store
              </button>
              <button
                type="button"
                className="lv1-show-cmd-btn"
                onClick={() => setNewSceneDialogOpen(true)}
              >
                New
              </button>
              <button
                type="button"
                className="lv1-show-cmd-btn"
                disabled={!selectedScene}
                onClick={() => {
                  if (selectedScene) onOp({ op: 'recall_scene', index: selectedScene.index });
                }}
              >
                Recall
              </button>
              <button type="button" className="lv1-show-cmd-btn" disabled>
                Midi
              </button>
            </div>

            <div className="lv1-show-cmd-row">
              <button
                type="button"
                className="lv1-show-cmd-btn"
                disabled={!scenes.undo_count}
                onClick={() => onOp({ op: 'undo_scene' })}
              >
                Undo
              </button>
              <button
                type="button"
                className="lv1-show-cmd-btn"
                disabled={!selectedScene}
                onClick={() => {
                  if (selectedScene)
                    onOp({
                      op: 'duplicate_scene',
                      source_index: selectedScene.index,
                      target_index: null,
                    });
                }}
              >
                Copy
              </button>
              <button type="button" className="lv1-show-cmd-btn" disabled>
                Paste
              </button>
              <button
                type="button"
                className="lv1-show-cmd-btn"
                disabled={!selectedScene || Boolean(selectedScene.locked)}
                onClick={() => {
                  if (selectedScene) setDeleteConfirmIdx(selectedScene.index);
                }}
              >
                Delete
              </button>
            </div>

            <div className="lv1-show-step-row">
              <button
                type="button"
                className="lv1-show-step-btn"
                disabled={prevSceneIdx === null}
                aria-label="Previous Scene"
                onClick={() => handleStepScene(-1)}
              >
                ‹
              </button>
              <span className="lv1-show-list-hdr">Scenes</span>
              <button
                type="button"
                className="lv1-show-step-btn"
                disabled={nextSceneIdx === null}
                aria-label="Next Scene"
                onClick={() => handleStepScene(1)}
              >
                ›
              </button>
            </div>

            <div className="lv1-show-listbox" role="listbox" aria-label="Scenes">
              {scenes.list.map((sc) => {
                const isSelected = sc.index === effectiveSceneIdx;
                const isRecalled = scenes.current === sc.index;
                const isRenaming = renamingSceneIdx === sc.index;
                return (
                  <div
                    key={sc.index}
                    role="option"
                    aria-selected={isSelected}
                    className={`lv1-show-list-row${isSelected ? ' is-selected' : isRecalled ? ' is-recalled' : ''}`}
                    onClick={() => setSelectedSceneIdx(sc.index)}
                    onDoubleClick={() => {
                      setRenamingSceneIdx(sc.index);
                      setRenameDraft(sc.name);
                    }}
                  >
                    <span className="lv1-show-row-idx">{sc.index + 1}:</span>
                    {isRenaming ? (
                      <input
                        type="text"
                        autoFocus
                        className="lv1-show-rename-input"
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onClick={(e) => e.stopPropagation()}
                        onBlur={() => commitSceneRename(sc.index)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitSceneRename(sc.index);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setRenamingSceneIdx(null);
                          }
                        }}
                      />
                    ) : (
                      <span className="lv1-show-row-name">{sc.name}</span>
                    )}
                    {sc.locked && <span className="lv1-show-row-tag">Lock</span>}
                  </div>
                );
              })}
            </div>

            <div className="lv1-show-left-footer">
              <span className="lv1-show-footer-lbl">Hot Scene</span>
              <select
                className="lv1-show-hot-select"
                aria-label="Hot Scene"
                value=""
                onChange={(e) => {
                  const v = Number.parseInt(e.target.value, 10);
                  if (!Number.isNaN(v)) {
                    setSelectedSceneIdx(v);
                    onOp({ op: 'recall_scene', index: v });
                  }
                }}
              >
                <option value="">
                  {hotScenes.length > 0 ? `${hotScenes.length} Hot` : 'None'}
                </option>
                {(hotScenes.length > 0 ? hotScenes : scenes.list).map((sc) => (
                  <option key={sc.index} value={sc.index}>
                    {sc.index + 1}: {sc.name}
                  </option>
                ))}
              </select>
            </div>
          </aside>

          <div className="lv1-show-right-col">
            <ShowFilterPanel
              mode="scope"
              sceneIndex={effectiveSceneIdx}
              strips={strips}
              showFilters={showFilters}
              disabled={effectiveSceneIdx === null}
              onOp={onOp}
            />
            <section className="lv1-show-notes-panel" aria-label="Scene Notes">
              <div className="lv1-show-section-title">Notes</div>
              <textarea
                className="lv1-show-notes-area"
                disabled={!selectedScene}
                value={sceneNotesDraft}
                onChange={(e) => setSceneNotesDraft(e.target.value)}
                onBlur={commitSceneNotes}
              />
            </section>
          </div>
        </div>
      )}

      {subTab === 'recallSafe' && (
        <div className="lv1-show-body">
          <aside className="lv1-show-left-col is-blank" aria-hidden="true" />
          <div className="lv1-show-right-col">
            <ShowFilterPanel
              mode="recallSafe"
              sceneIndex={null}
              strips={strips}
              showFilters={showFilters}
              onOp={onOp}
            />
            <section className="lv1-show-notes-panel" aria-hidden="true" />
          </div>
        </div>
      )}

      {subTab === 'sessions' && (
        <div className="lv1-show-body">
          <aside className="lv1-show-left-col" aria-label="Sessions">
            <div className="lv1-show-cmd-row">
              <button
                type="button"
                className="lv1-show-cmd-btn"
                onClick={() => onOp({ op: 'save_session' })}
              >
                Save
              </button>
              <button type="button" className="lv1-show-cmd-btn" disabled>
                Load
              </button>
              <button type="button" className="lv1-show-cmd-btn" disabled>
                Clear
              </button>
              <button type="button" className="lv1-show-cmd-btn" disabled>
                New
              </button>
            </div>

            <div className="lv1-show-cmd-row">
              <button type="button" className="lv1-show-cmd-btn" disabled>
                Save As
              </button>
              <button type="button" className="lv1-show-cmd-btn" disabled>
                Open File
              </button>
              <button
                type="button"
                className={`lv1-show-cmd-btn${showHistoryList ? ' is-active' : ''}`}
                aria-pressed={showHistoryList}
                onClick={() => setShowHistoryList((v) => !v)}
              >
                History
              </button>
              <span />
            </div>

            <div className="lv1-show-list-hdr">
              {showHistoryList ? 'History' : 'Session'}
            </div>

            <div className="lv1-show-listbox" role="listbox" aria-label="Sessions">
              {showHistoryList ? (
                sessionInfo.history.map((item, idx) => (
                  <div key={`${item.name}-${idx}`} className="lv1-show-list-row">
                    <span className="lv1-show-row-name">{item.name}</span>
                    {item.timestamp && (
                      <span className="lv1-show-row-tag">{item.timestamp}</span>
                    )}
                  </div>
                ))
              ) : (
                <div className="lv1-show-list-row is-selected">
                  <span className="lv1-show-row-name">
                    {sessionInfo.name || 'Untitled'}
                    {sessionInfo.dirty ? '*' : ''}
                  </span>
                </div>
              )}
            </div>

            <div className="lv1-show-left-footer">
              <span className="lv1-show-footer-lbl">Templates</span>
              <div className="lv1-show-tpl-btns">
                <button type="button" className="lv1-show-cmd-btn" disabled>
                  Save
                </button>
                <button type="button" className="lv1-show-cmd-btn" disabled>
                  Load
                </button>
              </div>
            </div>
          </aside>

          <div className="lv1-show-right-col">
            <section className="lv1-show-notes-panel is-tall" aria-label="Session Notes">
              <div className="lv1-show-section-title">Notes</div>
              <textarea
                className="lv1-show-notes-area"
                value={sessionNotesDraft}
                onChange={(e) => setSessionNotesDraft(e.target.value)}
                onBlur={commitSessionNotes}
              />
            </section>
            <section className="lv1-show-details-panel" aria-label="Session Details">
              <div className="lv1-show-section-title">Details</div>
              <div className="lv1-show-details-grid">
                <div className="lv1-show-detail-row">
                  <span className="lv1-show-detail-k">Session</span>
                  <span className="lv1-show-detail-v">
                    {sessionInfo.name || 'Untitled'}
                    {sessionInfo.dirty ? ' (Modified)' : ''}
                  </span>
                </div>
                <div className="lv1-show-detail-row">
                  <span className="lv1-show-detail-k">Scenes</span>
                  <span className="lv1-show-detail-v">{scenes.list.length}</span>
                </div>
                <div className="lv1-show-detail-row">
                  <span className="lv1-show-detail-k">Active Channels</span>
                  <span className="lv1-show-detail-v">
                    {strips.filter((s) => s.id.track_type === 0).length}
                  </span>
                </div>
                <div className="lv1-show-detail-row">
                  <span className="lv1-show-detail-k">History Entries</span>
                  <span className="lv1-show-detail-v">{sessionInfo.history.length}</span>
                </div>
              </div>
            </section>
          </div>
        </div>
      )}

      {/* Scene Delete confirmation (Radix AlertDialog) */}
      <AlertDialog.Root
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteConfirmIdx(null);
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Overlay className="lv1-show-dialog-overlay" />
          <AlertDialog.Content className="lv1-show-dialog">
            <AlertDialog.Title className="lv1-show-dialog-title">
              Delete Scene
            </AlertDialog.Title>
            <AlertDialog.Description className="lv1-show-dialog-desc">
              {deleteTarget
                ? `Delete scene "${deleteTarget.name}"? This action can be undone from Scenes.`
                : ''}
            </AlertDialog.Description>
            <div className="lv1-show-dialog-actions">
              <button
                type="button"
                className="lv1-show-cmd-btn"
                onClick={() => setDeleteConfirmIdx(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="lv1-show-cmd-btn is-active"
                onClick={() => {
                  if (deleteTarget) {
                    onOp({ op: 'delete_scene', index: deleteTarget.index });
                  }
                  setDeleteConfirmIdx(null);
                }}
              >
                Delete
              </button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>

      <NewSceneDialog
        open={newSceneDialogOpen}
        defaultName={`Scene ${scenes.list.length + 1}`}
        onCancel={() => setNewSceneDialogOpen(false)}
        onConfirm={(name) => {
          setNewSceneDialogOpen(false);
          onOp({
            op: 'new_scene',
            after_index: effectiveSceneIdx,
            name,
          });
        }}
      />
    </div>
  );
};
