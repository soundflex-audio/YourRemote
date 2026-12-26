import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { PatchDeviceInfo, PatchSnapshot, StripState, TrackId } from '../../types';
import type {
  PatchChangeRequest,
  PatchTabId,
  PatchTapPoint,
} from '../../patch/contract';
import {
  PATCH_TRACK_TYPE,
  formatFullEndpointLabel,
  tapPointToSrcFields,
} from '../../patch/patchModel';
import {
  PATCH_MAIN_VIEWS,
  assignmentSignature,
  buildPatchViewData,
  patchTabToSubView,
  subViewToMainView,
  subViewToPatchTab,
  type PatchAxisRow,
  type PatchMainViewId,
  type PatchSubViewId,
} from './patchViews';
import { PatchMatrixGrid, type PatchZoomIndex } from './PatchMatrixGrid';
import './patch.css';

export interface PatchPageProps {
  strips: StripState[];
  patch: PatchSnapshot;
  selectedTrack: TrackId | null;
  onSelectTrack: (track: TrackId) => void;
  activeTab: PatchTabId;
  onSelectTab: (tab: PatchTabId) => void;
  initialTopDevs?: number[];
  initialLeftDevs?: number[];
  onDeviceSelectionChange?: (topDevs: number[], leftDevs: number[]) => void;
  overwriteWarning: boolean;
  onToggleOverwriteWarning: (next: boolean) => void;
  onRequestPatchChange: (req: PatchChangeRequest) => void;
}

/** LV1 device card multi-select toggle (allow 1..N selections, always keep at least 1). */
function toggleDeviceSelection(current: number[], assignIdx: number): number[] {
  const exists = current.includes(assignIdx);
  if (exists) {
    if (current.length <= 1) return current;
    return current.filter((x) => x !== assignIdx);
  }
  return [...current, assignIdx];
}

function reconcileSelectedDevices(
  current: number[],
  available: PatchDeviceInfo[],
): number[] {
  if (available.length === 0) return [];
  const validSet = new Set(available.map((d) => d.assign_idx));
  const kept = current.filter((idx) => validSet.has(idx));
  if (kept.length > 0) return kept;
  // Default to the first available device (matching LV1 default selection)
  return [available[0].assign_idx];
}

function renderDeviceCard(
  dev: PatchDeviceInfo,
  selected: boolean,
  vertical: boolean,
  onClick: () => void,
): React.ReactNode {
  const slotNum = dev.assign_idx + 1;
  const displayName = dev.name.trim() || dev.model.trim() || `Device ${slotNum}`;
  const isDriver = dev.gender === 'driver';
  // LV1 device card header color:
  // Rack A (slots 1..8, assign_idx < 8) = #448AFF blue; Rack B (slots 9..16, assign_idx >= 8) = #00E676 green.
  const hdrCls =
    dev.assign_idx >= 8
      ? 'lv1-patch-dev-card-hdr is-rack-b'
      : 'lv1-patch-dev-card-hdr is-rack-a';

  return (
    <button
      key={`${vertical ? 'v' : 'h'}-dev-${dev.assign_idx}-${dev.mac}`}
      type="button"
      className={`lv1-patch-dev-card${selected ? ' is-selected' : ''}${vertical ? ' is-vertical' : ''}`}
      onClick={onClick}
    >
      <div className={hdrCls}>{`${slotNum}. ${displayName}`}</div>
      <div className="lv1-patch-dev-card-body">
        <div className="lv1-patch-dev-card-status">
          <span className={dev.online ? 'status-on' : 'status-na'}>
            {dev.online ? 'ON' : 'N/A'}
          </span>
        </div>
        <div className="lv1-patch-dev-card-art" aria-hidden="true">
          {isDriver ? (
            <div className="lv1-patch-dev-art-daw">
              <div className="lv1-patch-dev-art-daw-screen">
                <span className="daw-top">DAW</span>
                <span className="daw-wsg">WSG</span>
              </div>
              <div className="lv1-patch-dev-art-daw-base" />
            </div>
          ) : (
            <div className="lv1-patch-dev-art-io">
              <span className="io-wsg">WSG</span>
              <span className="io-sub">{dev.online ? (dev.model.trim() || 'I/O') : 'I/O'}</span>
            </div>
          )}
        </div>
      </div>
    </button>
  );
}

const INTERNAL_JUMP_GROUPS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'grp-ch', label: 'Channels' },
  { id: 'grp-gp', label: 'Groups' },
  { id: 'grp-fx', label: 'FX' },
  { id: 'grp-mon', label: 'Monitor' },
  { id: 'grp-main', label: 'Main' },
  { id: 'grp-tb', label: 'Talkback' },
];

export const PatchPage: React.FC<PatchPageProps> = ({
  strips,
  patch,
  selectedTrack,
  onSelectTrack,
  activeTab,
  onSelectTab,
  initialTopDevs = [],
  initialLeftDevs = [],
  onDeviceSelectionChange,
  overwriteWarning,
  onToggleOverwriteWarning,
  onRequestPatchChange,
}) => {
  const [subView, setSubView] = useState<PatchSubViewId>(() => patchTabToSubView(activeTab));
  const [zoom, setZoom] = useState<PatchZoomIndex>(2);
  const [deleteMode, setDeleteMode] = useState(false);
  const [rowTapOverrides, setRowTapOverrides] = useState<Record<string, PatchTapPoint>>({});
  const [jumpTarget, setJumpTarget] = useState<{ id: string; seq: number } | null>(null);

  // Per-axis device multi-select state hydrated from URL query params (patchTop / patchLeft)
  const initialMainView = subViewToMainView(patchTabToSubView(activeTab));
  const [selectedInColDevs, setSelectedInColDevs] = useState<number[]>(() =>
    initialMainView === 'input' ? [...initialTopDevs] : [],
  );
  const [selectedOutColDevs, setSelectedOutColDevs] = useState<number[]>(() =>
    initialMainView === 'output' ? [...initialTopDevs] : [],
  );
  const [selectedD2dRowDevs, setSelectedD2dRowDevs] = useState<number[]>(() =>
    initialMainView === 'd2d' ? [...initialLeftDevs] : [],
  );
  const [selectedD2dColDevs, setSelectedD2dColDevs] = useState<number[]>(() =>
    initialMainView === 'd2d' ? [...initialTopDevs] : [],
  );

  // Keep subView synced if URL/external caller changes activeTab across main categories
  useEffect(() => {
    setSubView((cur) => {
      if (subViewToPatchTab(cur) === activeTab) return cur;
      return patchTabToSubView(activeTab);
    });
  }, [activeTab]);

  const inputDevices = useMemo(
    () => patch.devices.filter((d) => d.in_channels.length > 0),
    [patch.devices],
  );
  const outputDevices = useMemo(
    () => patch.devices.filter((d) => d.out_channels.length > 0),
    [patch.devices],
  );

  // Reconcile device selections whenever device inventory arrives or changes
  const activeInColDevs = useMemo(
    () => reconcileSelectedDevices(selectedInColDevs, inputDevices),
    [selectedInColDevs, inputDevices],
  );
  const activeOutColDevs = useMemo(
    () => reconcileSelectedDevices(selectedOutColDevs, outputDevices),
    [selectedOutColDevs, outputDevices],
  );
  const activeD2dRowDevs = useMemo(
    () => reconcileSelectedDevices(selectedD2dRowDevs, inputDevices),
    [selectedD2dRowDevs, inputDevices],
  );
  const activeD2dColDevs = useMemo(() => {
    const rec = reconcileSelectedDevices(selectedD2dColDevs, outputDevices);
    // If D2D defaults both sides to the exact same single device and >=2 output devices exist, pick the 2nd
    if (
      selectedD2dColDevs.length === 0 &&
      rec.length === 1 &&
      activeD2dRowDevs.length === 1 &&
      rec[0] === activeD2dRowDevs[0] &&
      outputDevices.length > 1
    ) {
      const alt = outputDevices.find((d) => d.assign_idx !== activeD2dRowDevs[0]);
      if (alt) return [alt.assign_idx];
    }
    return rec;
  }, [selectedD2dColDevs, outputDevices, activeD2dRowDevs]);

  const mainView = subViewToMainView(subView);

  const selectSubView = useCallback(
    (next: PatchSubViewId) => {
      setSubView(next);
      setDeleteMode(false);
      const nextTab = subViewToPatchTab(next);
      if (nextTab !== activeTab) {
        onSelectTab(nextTab);
      }
    },
    [activeTab, onSelectTab],
  );

  const handleSelectMainView = useCallback(
    (id: PatchMainViewId) => {
      if (id === mainView) return;
      const meta = PATCH_MAIN_VIEWS.find((m) => m.id === id);
      if (meta) {
        selectSubView(meta.defaultSubView);
      }
    },
    [mainView, selectSubView],
  );

  const activeColDevs =
    mainView === 'input'
      ? activeInColDevs
      : mainView === 'output'
        ? activeOutColDevs
        : mainView === 'd2d'
          ? activeD2dColDevs
          : [];
  const activeLeftDevs = mainView === 'd2d' ? activeD2dRowDevs : [];

  // Mirror active top/left device selections into URL once device inventory has hydrated
  useEffect(() => {
    if (!onDeviceSelectionChange) return;
    if ((mainView === 'input' || mainView === 'output' || mainView === 'd2d') && patch.devices.length === 0) {
      return;
    }
    onDeviceSelectionChange(activeColDevs, activeLeftDevs);
  }, [mainView, patch.devices.length, activeColDevs, activeLeftDevs, onDeviceSelectionChange]);

  const view = useMemo(
    () =>
      buildPatchViewData(
        subView,
        strips,
        patch,
        activeColDevs,
        activeD2dRowDevs,
        rowTapOverrides,
      ),
    [subView, strips, patch, activeColDevs, activeD2dRowDevs, rowTapOverrides],
  );

  const handleZoomDelta = useCallback((delta: -1 | 1) => {
    setZoom((z) => Math.max(0, Math.min(4, z + delta)) as PatchZoomIndex);
  }, []);

  const handleToggleDeleteMode = useCallback(() => {
    setDeleteMode((d) => !d);
  }, []);

  // Row header INP/PRE/PST/PSP tap point click: updates local preference AND live-updates active outputs on that row
  const handleRowTapCycle = useCallback(
    (row: PatchAxisRow, nextTap: PatchTapPoint) => {
      setRowTapOverrides((prev) => ({ ...prev, [row.matchKey]: nextTap }));
      const matching = patch.assignments.filter(
        (a) =>
          a.dst.track_type === PATCH_TRACK_TYPE.OUTPUTS &&
          a.src.track_type === row.trackType &&
          a.src.track_idx === row.trackIdx &&
          (a.src.sec_idx < 0 ? 0 : a.src.sec_idx) === row.secIdx,
      );
      if (matching.length === 0) return;
      const tapFields = tapPointToSrcFields(nextTap);
      const nextAssignments = matching.map((a) => ({
        ...a,
        src: {
          ...a.src,
          group: tapFields.group,
          cid: tapFields.cid,
          extra: tapFields.extra,
        },
      }));
      onRequestPatchChange({
        title: `Set ${row.fullLabel} Tap Point to ${nextTap}`,
        unassign: matching,
        assign: nextAssignments,
        conflicts: [],
      });
    },
    [patch.assignments, onRequestPatchChange],
  );

  const handleClearCurrentView = useCallback(() => {
    if (view.viewAssignments.length === 0) return;
    const dedup = new Map<string, typeof view.viewAssignments[number]>();
    for (const a of view.viewAssignments) {
      dedup.set(assignmentSignature(a), a);
    }
    const unassign = Array.from(dedup.values());
    onRequestPatchChange({
      title: `Clear ${unassign.length} Connections in ${view.title}`,
      unassign,
      assign: [],
      conflicts: unassign.map((displaced) => ({
        targetLabel: formatFullEndpointLabel(displaced.dst, patch, strips),
        previousSourceLabel: formatFullEndpointLabel(displaced.src, patch, strips),
        nextSourceLabel: 'None (Cleared)',
        displaced,
      })),
    });
  }, [view.viewAssignments, view.title, patch, strips, onRequestPatchChange]);

  const topCardDevices = mainView === 'input' ? inputDevices : outputDevices;

  return (
    <div className="lv1-patch-root">
      {/* LV1 Native Top Selector Bar */}
      <div className="lv1-patch-topbar">
        <div className="lv1-patch-view-selector">
          <div className="lv1-patch-view-selector-label">Select Patch View</div>
          <div className="lv1-patch-main-btns">
            {PATCH_MAIN_VIEWS.map((mv) => (
              <button
                key={mv.id}
                type="button"
                className={`lv1-patch-main-btn${mainView === mv.id ? ' is-active' : ''}`}
                onClick={() => handleSelectMainView(mv.id)}
              >
                {mv.label}
              </button>
            ))}
          </div>
        </div>

        <div className="lv1-patch-top-right">
          {view.needsColDevices ? (
            <div className="lv1-patch-cards-strip">
              {topCardDevices.length === 0 ? (
                <span className="lv1-patch-top-hint">No SoundGrid devices assigned</span>
              ) : (
                topCardDevices.map((dev) => {
                  const selected = activeColDevs.includes(dev.assign_idx);
                  return renderDeviceCard(dev, selected, false, () => {
                    if (mainView === 'input') {
                      setSelectedInColDevs(toggleDeviceSelection(activeInColDevs, dev.assign_idx));
                    } else if (mainView === 'output') {
                      setSelectedOutColDevs(
                        toggleDeviceSelection(activeOutColDevs, dev.assign_idx),
                      );
                    } else if (mainView === 'd2d') {
                      setSelectedD2dColDevs(
                        toggleDeviceSelection(activeD2dColDevs, dev.assign_idx),
                      );
                    }
                  });
                })
              )}
            </div>
          ) : mainView === 'internal' ? (
            <div className="lv1-patch-sub-top-btns">
              <button
                type="button"
                className={`lv1-patch-main-btn${subView === 'internalBusses' ? ' is-active' : ''}`}
                onClick={() => selectSubView('internalBusses')}
              >
                {'Busses &\nGroups'}
              </button>
              <button
                type="button"
                className={`lv1-patch-main-btn${subView === 'internalSideChain' ? ' is-active' : ''}`}
                onClick={() => selectSubView('internalSideChain')}
              >
                SideChain
              </button>
            </div>
          ) : null}

        </div>
      </div>

      {/* Main Body: Left Sub-View / Device Panel + Zero-Lag Matrix */}
      <div className="lv1-patch-body">
        <div
          className={`lv1-patch-left-panel${view.needsRowDevices ? ' is-devices' : ''}`}
        >
          {mainView === 'input' && (
            <>
              <button
                type="button"
                className={`lv1-patch-side-btn${subView === 'inputA' ? ' is-active' : ''}`}
                onClick={() => selectSubView('inputA')}
              >
                Input A
              </button>
              <button
                type="button"
                className={`lv1-patch-side-btn${subView === 'inputB' ? ' is-active' : ''}`}
                onClick={() => selectSubView('inputB')}
              >
                Input B
              </button>
            </>
          )}

          {mainView === 'output' && (
            <>
              <button
                type="button"
                className={`lv1-patch-side-btn${subView === 'outputDirect' ? ' is-active' : ''}`}
                onClick={() => selectSubView('outputDirect')}
              >
                Direct
              </button>
              <button
                type="button"
                className={`lv1-patch-side-btn${subView === 'outputMix' ? ' is-active' : ''}`}
                onClick={() => selectSubView('outputMix')}
              >
                {'Mix\nBusses'}
              </button>
            </>
          )}

          {mainView === 'internal' && (
            <>
              <div className="lv1-patch-left-section-title">Jump To</div>
              {INTERNAL_JUMP_GROUPS.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  className="lv1-patch-jump-btn"
                  onClick={() =>
                    setJumpTarget((prev) => ({ id: g.id, seq: (prev?.seq ?? 0) + 1 }))
                  }
                >
                  {g.label}
                </button>
              ))}
            </>
          )}

          {mainView === 'd2d' && (
            <>
              {inputDevices.map((dev) =>
                renderDeviceCard(
                  dev,
                  activeD2dRowDevs.includes(dev.assign_idx),
                  true,
                  () => {
                    setSelectedD2dRowDevs(
                      toggleDeviceSelection(activeD2dRowDevs, dev.assign_idx),
                    );
                  },
                ),
              )}
            </>
          )}

          {mainView === 'delay' && (
            <>
              <button
                type="button"
                className={`lv1-patch-side-btn${subView === 'delayGroups' ? ' is-active' : ''}`}
                onClick={() => selectSubView('delayGroups')}
              >
                {'Delay\nGroups'}
              </button>
              <button
                type="button"
                className={`lv1-patch-side-btn${subView === 'latencyGroups' ? ' is-active' : ''}`}
                onClick={() => selectSubView('latencyGroups')}
              >
                {'Latency\nGroups'}
              </button>
            </>
          )}
        </div>

        <PatchMatrixGrid
          view={view}
          patch={patch}
          strips={strips}
          selectedTrack={selectedTrack}
          onSelectTrack={onSelectTrack}
          zoom={zoom}
          deleteMode={deleteMode}
          onZoomDelta={handleZoomDelta}
          onToggleDeleteMode={handleToggleDeleteMode}
          onRowTapCycle={handleRowTapCycle}
          onCommitRequest={onRequestPatchChange}
          scrollToGroupId={jumpTarget}
        />
      </div>
    </div>
  );
};
