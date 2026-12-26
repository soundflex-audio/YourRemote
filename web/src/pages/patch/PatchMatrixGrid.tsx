import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as ScrollArea from '@radix-ui/react-scroll-area';
import type { PatchSnapshot, StripState, TrackId } from '../../types';
import type { PatchChangeRequest, PatchTapPoint } from '../../patch/contract';
import {
  PATCH_TAP_META,
  PATCH_TRACK_TYPE,
  nextTapPoint,
} from '../../patch/patchModel';
import {
  buildBatchPlanForCells,
  cellKey,
  getBlockedReason,
  type PatchAxisCol,
  type PatchAxisRow,
  type PatchHeaderSpan,
  type PatchViewData,
} from './patchViews';

export type PatchZoomIndex = 0 | 1 | 2 | 3 | 4;

const ZOOM_CELL_SIZE: readonly number[] = [24, 28, 32, 38, 44];

const TAP_SOLID_STYLE: Record<PatchTapPoint, { bg: string; fg: string }> = {
  INP: { bg: '#38d458', fg: '#07140a' },
  PRE: { bg: '#a855f7', fg: '#ffffff' },
  PST: { bg: '#ff7a00', fg: '#0c0c0c' },
  PSP: { bg: '#38c9ff', fg: '#07141c' },
};

export interface PatchMatrixGridProps {
  view: PatchViewData;
  patch: PatchSnapshot;
  strips: StripState[];
  selectedTrack: TrackId | null;
  onSelectTrack?: (track: TrackId) => void;
  zoom: PatchZoomIndex;
  deleteMode: boolean;
  onZoomDelta: (delta: -1 | 1) => void;
  onToggleDeleteMode: () => void;
  onRowTapCycle: (row: PatchAxisRow, nextTap: PatchTapPoint) => void;
  onCommitRequest: (req: PatchChangeRequest) => void;
  scrollToGroupId?: { id: string; seq: number } | null;
}

interface DragState {
  pointerId: number;
  startRow: number;
  startCol: number;
  curRow: number;
  curCol: number;
  startClientX: number;
  startClientY: number;
  isDiagonal: boolean;
  mode: 'assign' | 'unassign';
  cells: Array<{ r: number; c: number; kind: 'assign' | 'conflict' | 'unassign' | 'blocked' }>;
}

function buildHeaderSpans(
  cols: ReadonlyArray<PatchAxisCol>,
  tier: 'tier1' | 'tier2' | 'tier3',
  cellW: number,
): PatchHeaderSpan[] {
  const spans: PatchHeaderSpan[] = [];
  if (cols.length === 0) return spans;
  let start = 0;
  const keyAt = (c: PatchAxisCol): string => {
    if (tier === 'tier1') return c.tier1Key;
    if (tier === 'tier2') return `${c.tier1Key}\u0000${c.tier2}`;
    return `${c.tier1Key}\u0000${c.tier2}\u0000${c.tier3}`;
  };
  const labelAt = (c: PatchAxisCol): string => {
    if (tier === 'tier1') return c.tier1;
    if (tier === 'tier2') return c.tier2;
    return c.tier3;
  };
  for (let i = 1; i <= cols.length; i++) {
    const boundary = i === cols.length || keyAt(cols[i]) !== keyAt(cols[start]);
    if (boundary) {
      const col = cols[start];
      spans.push({
        key: `${tier}-${start}-${keyAt(col)}`,
        label: labelAt(col),
        startIdx: start,
        count: i - start,
        left: start * cellW,
        width: (i - start) * cellW,
        color: tier === 'tier1' ? col.color : undefined,
        offline: tier === 'tier1' ? col.offline : undefined,
      });
      start = i;
    }
  }
  return spans;
}

/**
 * Zero-lag LV1-native Patch Matrix:
 * - All matrix grid cells, yellow active-row highlights, blue assignment blocks,
 *   crosshair hover highlight, and 1:1 diagonal drag previews are rendered on a
 *   single viewport-sized HiDPI `<canvas>` driven by refs + rAF (0 React re-renders
 *   on pointer move or scroll).
 * - Left sticky row headers and top sticky 2/4-tier column headers render only the
 *   visible slice via quantized window indices.
 */
export const PatchMatrixGrid: React.FC<PatchMatrixGridProps> = ({
  view,
  patch,
  strips,
  selectedTrack,
  onSelectTrack,
  zoom,
  deleteMode,
  onZoomDelta,
  onToggleDeleteMode,
  onRowTapCycle,
  onCommitRequest,
  scrollToGroupId,
}) => {
  const cellSize = ZOOM_CELL_SIZE[zoom];
  const cellW = cellSize;
  const cellH = cellSize;
  const leftW = view.rowHeaderWidth;
  const colHeaderH = 108;

  const totalW = Math.max(1, view.cols.length * cellW);
  const totalH = Math.max(1, view.rows.length * cellH);

  const scrollRootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [rootSize, setRootSize] = useState({ w: 1200, h: 640 });

  // Non-oscillating 28px LV1 scrollbar gutter calculation from outer fixed container
  const SCROLLBAR_GUTTER = 28;
  const availW0 = Math.max(120, rootSize.w - leftW);
  const availH0 = Math.max(120, rootSize.h - colHeaderH);
  const rawNeedV = totalH > availH0;
  const needH = totalW > Math.max(120, availW0 - (rawNeedV ? SCROLLBAR_GUTTER : 0));
  const needV = rawNeedV || totalH > Math.max(120, availH0 - (needH ? SCROLLBAR_GUTTER : 0));
  const viewport = useMemo(
    () => ({
      w: Math.max(120, availW0 - (needV ? SCROLLBAR_GUTTER : 0)),
      h: Math.max(120, availH0 - (needH ? SCROLLBAR_GUTTER : 0)),
    }),
    [availW0, availH0, needV, needH],
  );
  const [scrollWindow, setScrollWindow] = useState({
    rowStart: 0,
    rowEnd: 40,
    colStart: 0,
    colEnd: 48,
  });

  // Mutable refs for 0-React-re-render canvas painting
  const scrollPosRef = useRef({ left: 0, top: 0 });
  const hoverRef = useRef<{ r: number; c: number } | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const paintRafRef = useRef<number | null>(null);

  // Precompute header spans once per view/zoom change
  const tier1Spans = useMemo(
    () => buildHeaderSpans(view.cols, 'tier1', cellW),
    [view.cols, cellW],
  );
  const tier2Spans = useMemo(
    () => (view.headerTiers === 4 ? buildHeaderSpans(view.cols, 'tier2', cellW) : []),
    [view.cols, view.headerTiers, cellW],
  );
  const tier3Spans = useMemo(
    () => (view.headerTiers === 4 ? buildHeaderSpans(view.cols, 'tier3', cellW) : []),
    [view.cols, view.headerTiers, cellW],
  );

  // Precompute device/group column boundary indices for crisp divider lines
  const colBoundarySet = useMemo(() => {
    const s = new Set<number>();
    for (const sp of tier1Spans) {
      if (sp.startIdx > 0) s.add(sp.startIdx);
    }
    return s;
  }, [tier1Spans]);

  // Precompute per-row active boolean for fast yellow row highlight
  // Native LV1 rule: highlight the currently selected mixer channel's row(s) in yellow
  const rowIsSelected = useMemo(() => {
    const flags = new Uint8Array(view.rows.length);
    if (!selectedTrack) return flags;
    for (let i = 0; i < view.rows.length; i++) {
      const r = view.rows[i];
      if (
        r.trackType !== PATCH_TRACK_TYPE.INPUTS &&
        r.trackType !== PATCH_TRACK_TYPE.OUTPUTS &&
        r.trackType === selectedTrack.track_type &&
        r.trackIdx === selectedTrack.index
      ) {
        flags[i] = 1;
      }
    }
    return flags;
  }, [view.rows, selectedTrack]);

  const computeDragCells = useCallback(
    (
      startR: number,
      startC: number,
      curR: number,
      curC: number,
      mode: 'assign' | 'unassign',
    ): DragState['cells'] => {
      const dr = curR - startR;
      const dc = curC - startC;
      const steps = Math.max(Math.abs(dr), Math.abs(dc));
      const stepR = dr === 0 ? 0 : dr > 0 ? 1 : -1;
      const stepC = dc === 0 ? 0 : dc > 0 ? 1 : -1;
      const result: DragState['cells'] = [];

      // LV1 1:1 diagonal drag when moving across both axes, or straight line if single-axis
      const useDiag = dr !== 0 && dc !== 0;
      const count = useDiag ? Math.min(Math.abs(dr), Math.abs(dc)) : steps;

      for (let i = 0; i <= count; i++) {
        const r = useDiag ? startR + i * stepR : dr !== 0 ? startR + i * stepR : startR;
        const c = useDiag ? startC + i * stepC : dc !== 0 ? startC + i * stepC : startC;
        if (r < 0 || r >= view.rows.length || c < 0 || c >= view.cols.length) break;
        const row = view.rows[r];
        const col = view.cols[c];
        const key = cellKey(row.matchKey, col.matchKey);
        const existing = view.cellMap.get(key);

        if (mode === 'unassign') {
          result.push({ r, c, kind: existing ? 'unassign' : 'blocked' });
        } else {
          const blocked = getBlockedReason(view, row, col);
          if (blocked) {
            result.push({ r, c, kind: 'blocked' });
          } else {
            const hasConflict = Boolean(
              !existing &&
                ((col.singleOwner && col.ownerKey && view.ownerMap.has(col.ownerKey)) ||
                  (row.singleOwner && row.ownerKey && view.ownerMap.has(row.ownerKey))),
            );
            result.push({ r, c, kind: hasConflict ? 'conflict' : 'assign' });
          }
        }
      }
      return result;
    },
    [view],
  );

  const paintCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const displayW = Math.max(totalW, viewport.w);
    const viewW = Math.max(1, Math.min(viewport.w, displayW));
    const viewH = Math.max(1, Math.min(viewport.h, totalH));
    const targetW = Math.round(viewW * dpr);
    const targetH = Math.round(viewH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const scrollLeft = scrollPosRef.current.left;
    const scrollTop = scrollPosRef.current.top;

    // 1. Base black canvas background
    ctx.fillStyle = '#09090a';
    ctx.fillRect(0, 0, viewW, viewH);

    const nRows = view.rows.length;
    const nCols = view.cols.length;
    if (nRows === 0 || nCols === 0) return;

    const r0 = Math.max(0, Math.floor(scrollTop / cellH));
    const r1 = Math.min(nRows - 1, Math.ceil((scrollTop + viewH) / cellH));
    const c0 = Math.max(0, Math.floor(scrollLeft / cellW));
    const c1 = Math.min(nCols - 1, Math.ceil((scrollLeft + viewW) / cellW));

    const drawRight = Math.min(viewW, nCols * cellW - scrollLeft);
    const drawBottom = Math.min(viewH, nRows * cellH - scrollTop);
    const fullCols = Math.max(nCols, Math.ceil((scrollLeft + viewW) / cellW));

    // 2. Native LV1 offline device shading: solid medium-grey cells for N/A devices
    ctx.fillStyle = '#424347';
    for (let c = c0; c <= c1; c++) {
      if (view.cols[c].offline) {
        const x = c * cellW - scrollLeft;
        ctx.fillRect(x, 0, cellW, drawBottom);
      }
    }
    for (let r = r0; r <= r1; r++) {
      if (view.rows[r].offline) {
        const y = r * cellH - scrollTop;
        ctx.fillRect(0, y, drawRight, cellH);
      }
    }

    // 3. LV1 native yellow highlight band on the currently selected channel's row(s)
    ctx.fillStyle = 'rgba(130, 118, 18, 0.62)';
    for (let r = r0; r <= r1; r++) {
      if (rowIsSelected[r]) {
        const y = r * cellH - scrollTop;
        ctx.fillRect(0, y, viewW, cellH);
      }
    }

    // 4. Crosshair hover highlight (0 React re-render)
    const hv = hoverRef.current;
    if (hv && hv.r >= r0 && hv.r <= r1) {
      const y = hv.r * cellH - scrollTop;
      ctx.fillStyle = deleteMode ? 'rgba(239, 68, 68, 0.14)' : 'rgba(255, 255, 255, 0.08)';
      ctx.fillRect(0, y, drawRight, cellH);
    }
    if (hv && hv.c >= c0 && hv.c <= c1) {
      const x = hv.c * cellW - scrollLeft;
      ctx.fillStyle = deleteMode ? 'rgba(239, 68, 68, 0.12)' : 'rgba(255, 255, 255, 0.07)';
      ctx.fillRect(x, 0, cellW, drawBottom);
    }

    // 5. Crisp 1px grid lines extending seamlessly across viewport width (LV1 style)
    ctx.beginPath();
    ctx.strokeStyle = '#252629';
    ctx.lineWidth = 1;
    for (let r = r0; r <= r1 + 1; r++) {
      const y = Math.floor(r * cellH - scrollTop) + 0.5;
      if (y < 0 || y > viewH) continue;
      ctx.moveTo(0, y);
      ctx.lineTo(viewW, y);
    }
    for (let c = c0; c <= fullCols; c++) {
      const x = Math.floor(c * cellW - scrollLeft) + 0.5;
      if (x < 0 || x > viewW) continue;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, drawBottom);
    }
    ctx.stroke();

    // Slightly brighter vertical divider between devices / destination groups
    if (colBoundarySet.size > 0) {
      ctx.beginPath();
      ctx.strokeStyle = '#4c4e54';
      ctx.lineWidth = 1;
      for (let c = c0; c <= c1; c++) {
        if (!colBoundarySet.has(c)) continue;
        const x = Math.floor(c * cellW - scrollLeft) + 0.5;
        ctx.moveTo(x, 0);
        ctx.lineTo(x, drawBottom);
      }
      ctx.stroke();
    }

    // 6. Active cells & blocked cells in visible window
    const fontSize = cellW >= 34 ? 9 : 8;
    ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let r = r0; r <= r1; r++) {
      const row = view.rows[r];
      const y = r * cellH - scrollTop;
      for (let c = c0; c <= c1; c++) {
        const col = view.cols[c];
        const x = c * cellW - scrollLeft;
        const cKey = cellKey(row.matchKey, col.matchKey);
        const cell = view.cellMap.get(cKey);

        if (cell) {
          ctx.fillStyle = cell.inactive ? '#1e5879' : '#33b5f0';
          ctx.fillRect(x + 1, y + 1, cellW - 1, cellH - 1);

          // Show tap label inside Matrix internal cells if present
          if (view.subView === 'internalBusses' && cell.tapPoint) {
            ctx.fillStyle = '#061520';
            ctx.fillText(cell.tapPoint, x + cellW * 0.5, y + cellH * 0.5 + 0.5);
          }
          continue;
        }

        // Blocked marker (Internal track self-routing only; D2D allows same-device loopback)
        if (
          view.subView === 'internalBusses' &&
          row.trackType === col.trackType &&
          row.trackIdx === col.trackIdx &&
          col.extra === 0
        ) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
          ctx.fillRect(x + 1, y + 1, cellW - 1, cellH - 1);
          ctx.strokeStyle = 'rgba(160, 160, 170, 0.18)';
          ctx.beginPath();
          ctx.moveTo(x + 3, y + cellH - 3);
          ctx.lineTo(x + cellW - 3, y + 3);
          ctx.stroke();
        }
      }
    }

    // 7. Diagonal drag preview overlay
    const drag = dragRef.current;
    if (drag && drag.cells.length > 0 && (drag.isDiagonal || drag.cells.length > 1)) {
      for (const item of drag.cells) {
        if (item.r < r0 || item.r > r1 || item.c < c0 || item.c > c1) continue;
        const x = item.c * cellW - scrollLeft;
        const y = item.r * cellH - scrollTop;
        if (item.kind === 'assign') {
          ctx.fillStyle = 'rgba(56, 201, 255, 0.45)';
          ctx.strokeStyle = '#38c9ff';
        } else if (item.kind === 'conflict') {
          ctx.fillStyle = 'rgba(245, 158, 11, 0.48)';
          ctx.strokeStyle = '#fbbf24';
        } else if (item.kind === 'unassign') {
          ctx.fillStyle = 'rgba(239, 68, 68, 0.45)';
          ctx.strokeStyle = '#f87171';
        } else {
          ctx.fillStyle = 'rgba(120, 120, 128, 0.25)';
          ctx.strokeStyle = '#777780';
        }
        ctx.fillRect(x + 1, y + 1, cellW - 2, cellH - 2);
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x + 1.5, y + 1.5, cellW - 3, cellH - 3);
      }
    } else if (hv && hv.r >= r0 && hv.r <= r1 && hv.c >= c0 && hv.c <= c1) {
      // Hovered single cell outline
      const x = hv.c * cellW - scrollLeft;
      const y = hv.r * cellH - scrollTop;
      ctx.strokeStyle = deleteMode ? '#f87171' : '#7dd3fc';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x + 1, y + 1, cellW - 2, cellH - 2);
    }
  }, [viewport, totalW, totalH, view, cellW, cellH, rowIsSelected, colBoundarySet, deleteMode]);

  const schedulePaint = useCallback(() => {
    if (paintRafRef.current !== null) return;
    paintRafRef.current = window.requestAnimationFrame(() => {
      paintRafRef.current = null;
      paintCanvas();
    });
  }, [paintCanvas]);

  // Repaint whenever data, zoom, or viewport changes
  useEffect(() => {
    paintCanvas();
  }, [paintCanvas]);

  useEffect(() => {
    return () => {
      if (paintRafRef.current !== null) {
        window.cancelAnimationFrame(paintRafRef.current);
      }
    };
  }, []);

  // Sync visible header slice on viewport or scroll change (quantized to overscan window)
  const syncHeaderWindow = useCallback(
    (left: number, top: number, vw: number, vh: number) => {
      const rStart = Math.max(0, Math.floor(top / cellH) - 4);
      const rEnd = Math.min(view.rows.length - 1, Math.ceil((top + vh) / cellH) + 4);
      const cStart = Math.max(0, Math.floor(left / cellW) - 4);
      const cEnd = Math.min(view.cols.length - 1, Math.ceil((left + vw) / cellW) + 4);
      setScrollWindow((prev) =>
        prev.rowStart === rStart &&
        prev.rowEnd === rEnd &&
        prev.colStart === cStart &&
        prev.colEnd === cEnd
          ? prev
          : { rowStart: rStart, rowEnd: rEnd, colStart: cStart, colEnd: cEnd },
      );
    },
    [cellH, cellW, view.rows.length, view.cols.length],
  );

  const hasGrid = view.cols.length > 0 && view.rows.length > 0;

  // Measure outer fixed scroll container (zero scrollbar resize oscillation)
  useEffect(() => {
    if (!hasGrid) return;
    const el = scrollRootRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        setRootSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasGrid]);

  // Re-sync header window when row/col count or zoom changes
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    syncHeaderWindow(el.scrollLeft, el.scrollTop, viewport.w, viewport.h);
  }, [view.rows.length, view.cols.length, cellW, cellH, viewport.w, viewport.h, syncHeaderWindow]);

  // Reset scroll, hover, and drag cleanly when switching sub-views
  useEffect(() => {
    const el = scrollRef.current;
    hoverRef.current = null;
    dragRef.current = null;
    scrollPosRef.current = { left: 0, top: 0 };
    if (el) {
      el.scrollTop = 0;
      el.scrollLeft = 0;
    }
    syncHeaderWindow(0, 0, viewport.w, viewport.h);
  }, [view.subView]);

  // Jump to row group when requested (e.g. Internal left quick-jump buttons)
  useEffect(() => {
    if (!scrollToGroupId || !scrollRef.current) return;
    const idx = view.rows.findIndex((r) => r.groupId === scrollToGroupId.id);
    if (idx >= 0) {
      scrollRef.current.scrollTop = idx * cellH;
    }
  }, [scrollToGroupId, view.rows, cellH]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    scrollPosRef.current = { left: el.scrollLeft, top: el.scrollTop };
    schedulePaint();
    syncHeaderWindow(el.scrollLeft, el.scrollTop, viewport.w, viewport.h);
  }, [schedulePaint, syncHeaderWindow, viewport.w, viewport.h]);

  const resolveCanvasCell = useCallback(
    (clientX: number, clientY: number): { r: number; c: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      const x = clientX - rect.left + scrollPosRef.current.left;
      const y = clientY - rect.top + scrollPosRef.current.top;
      if (x < 0 || y < 0) return null;
      const c = Math.floor(x / cellW);
      const r = Math.floor(y / cellH);
      if (r < 0 || r >= view.rows.length || c < 0 || c >= view.cols.length) return null;
      return { r, c };
    },
    [cellW, cellH, view.rows.length, view.cols.length],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const hit = resolveCanvasCell(e.clientX, e.clientY);
      const prev = hoverRef.current;
      const hoverChanged =
        (hit === null) !== (prev === null) ||
        (hit !== null && prev !== null && (hit.r !== prev.r || hit.c !== prev.c));
      if (hoverChanged) {
        hoverRef.current = hit;
      }

      const drag = dragRef.current;
      let dragChanged = false;
      if (drag && drag.pointerId === e.pointerId && hit) {
        const movedDist = Math.hypot(
          e.clientX - drag.startClientX,
          e.clientY - drag.startClientY,
        );
        const isDiag =
          drag.isDiagonal ||
          ((hit.r !== drag.startRow || hit.c !== drag.startCol) && movedDist >= 6);
        if (hit.r !== drag.curRow || hit.c !== drag.curCol || isDiag !== drag.isDiagonal) {
          drag.curRow = hit.r;
          drag.curCol = hit.c;
          drag.isDiagonal = isDiag;
          drag.cells = computeDragCells(drag.startRow, drag.startCol, hit.r, hit.c, drag.mode);
          dragChanged = true;
        }
      }

      if (hoverChanged || dragChanged) {
        schedulePaint();
      }
    },
    [resolveCanvasCell, computeDragCells, schedulePaint],
  );

  const handlePointerLeave = useCallback(() => {
    if (!dragRef.current && hoverRef.current !== null) {
      hoverRef.current = null;
      schedulePaint();
    }
  }, [schedulePaint]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.button !== 0) return;
      const hit = resolveCanvasCell(e.clientX, e.clientY);
      if (!hit) return;

      const row = view.rows[hit.r];
      const col = view.cols[hit.c];
      const existing = view.cellMap.get(cellKey(row.matchKey, col.matchKey));
      const mode: 'assign' | 'unassign' = deleteMode || existing ? 'unassign' : 'assign';

      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        pointerId: e.pointerId,
        startRow: hit.r,
        startCol: hit.c,
        curRow: hit.r,
        curCol: hit.c,
        startClientX: e.clientX,
        startClientY: e.clientY,
        isDiagonal: false,
        mode,
        cells: computeDragCells(hit.r, hit.c, hit.r, hit.c, mode),
      };
      hoverRef.current = hit;
      schedulePaint();
    },
    [resolveCanvasCell, view, deleteMode, computeDragCells, schedulePaint],
  );

  const finishDrag = useCallback(
    (commit: boolean) => {
      const drag = dragRef.current;
      dragRef.current = null;
      if (!drag) return;
      if (commit && drag.cells.length > 0) {
        const targets = drag.cells
          .map((item) => ({
            row: view.rows[item.r],
            col: view.cols[item.c],
          }))
          .filter((x) => x.row && x.col);
        const req = buildBatchPlanForCells(view, targets, drag.mode, patch, strips);
        if (req) {
          onCommitRequest(req);
        }
      }
      schedulePaint();
    },
    [view, patch, strips, onCommitRequest, schedulePaint],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!dragRef.current || dragRef.current.pointerId !== e.pointerId) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      finishDrag(true);
    },
    [finishDrag],
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!dragRef.current || dragRef.current.pointerId !== e.pointerId) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      finishDrag(false);
    },
    [finishDrag],
  );

  // Visible row/col slices for DOM headers
  const visibleRows = useMemo(() => {
    if (view.rows.length === 0 || scrollWindow.rowEnd < scrollWindow.rowStart) return [];
    const end = Math.min(view.rows.length - 1, scrollWindow.rowEnd);
    const out: Array<{ row: PatchAxisRow; idx: number }> = [];
    for (let i = scrollWindow.rowStart; i <= end; i++) {
      out.push({ row: view.rows[i], idx: i });
    }
    return out;
  }, [view.rows, scrollWindow.rowStart, scrollWindow.rowEnd]);

  const visibleCols = useMemo(() => {
    if (view.cols.length === 0 || scrollWindow.colEnd < scrollWindow.colStart) return [];
    const end = Math.min(view.cols.length - 1, scrollWindow.colEnd);
    const out: Array<{ col: PatchAxisCol; idx: number }> = [];
    for (let i = scrollWindow.colStart; i <= end; i++) {
      out.push({ col: view.cols[i], idx: i });
    }
    return out;
  }, [view.cols, scrollWindow.colStart, scrollWindow.colEnd]);

  if (view.cols.length === 0 || view.rows.length === 0) {
    return (
      <div className="lv1-patch-empty">
        <div className="lv1-patch-empty-title">No Channels Available in {view.title}</div>
        <div className="lv1-patch-empty-sub">
          {view.needsColDevices
            ? 'Select one or more SoundGrid I/O or Driver devices above to patch.'
            : 'No matching mixer tracks or destinations were found for this view.'}
        </div>
      </div>
    );
  }

  const displayW = Math.max(totalW, viewport.w);
  const totalDisplayCols = Math.max(view.cols.length, Math.ceil(displayW / cellW));
  const fillerCols: number[] = [];
  if (totalDisplayCols > view.cols.length) {
    for (let c = view.cols.length; c < totalDisplayCols; c++) {
      fillerCols.push(c);
    }
  }

  return (
    <div className="lv1-patch-matrix-wrap">
      <ScrollArea.Root
        ref={scrollRootRef}
        className={`lv1-patch-scroll-root${needV ? ' has-vbar' : ''}${needH ? ' has-hbar' : ''}`}
        type="always"
      >
        <ScrollArea.Viewport
          ref={scrollRef}
          className={`lv1-patch-scroll${deleteMode ? ' is-delete-mode' : ''}`}
          onScroll={handleScroll}
        >
          <div
            className="lv1-patch-sizer"
          style={{
            width: leftW + displayW,
            height: colHeaderH + totalH,
            gridTemplateColumns: `${leftW}px ${displayW}px`,
            gridTemplateRows: `${colHeaderH}px ${totalH}px`,
          }}
        >
          {/* Sticky Top-Left Corner (Zoom, Delete, View Title + Direction Arrow, Row Column Labels) */}
          <div className="lv1-patch-corner">
            <div className="lv1-patch-corner-top">
              <div className="lv1-patch-zoom-btns">
                <button
                  type="button"
                  className="lv1-patch-icon-btn"
                  disabled={zoom <= 0}
                  onClick={() => onZoomDelta(-1)}
                  aria-label="Zoom out"
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5" />
                    <path d="M5 7h4M10.7 10.7L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="lv1-patch-icon-btn"
                  disabled={zoom >= 4}
                  onClick={() => onZoomDelta(1)}
                  aria-label="Zoom in"
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5" />
                    <path d="M5 7h4M7 5v4M10.7 10.7L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </button>
              </div>
              <button
                type="button"
                className={`lv1-patch-delete-btn${deleteMode ? ' is-active' : ''}`}
                onClick={onToggleDeleteMode}
              >
                Delete
              </button>
            </div>

            <div className="lv1-patch-corner-mid">
              <div className="lv1-patch-corner-titles">
                <div className="lv1-patch-corner-title">{view.title}</div>
                {view.directionSubtitle && (
                  <div className="lv1-patch-corner-sub">{view.directionSubtitle}</div>
                )}
              </div>
              <span className="lv1-patch-corner-arrow" aria-hidden="true">
                {view.directionArrow === 'col-to-row' ? (
                  <svg width="22" height="18" viewBox="0 0 24 20" fill="none">
                    <path d="M21 3v9a3 3 0 0 1-3 3H5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                    <path d="M9 11l-4 4 4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                ) : (
                  <svg width="22" height="18" viewBox="0 0 24 20" fill="none">
                    <path d="M4 17V8a3 3 0 0 1 3-3h13" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                    <path d="M16 1l4 4-4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </span>
            </div>

            <div className="lv1-patch-corner-cols">
              {view.showRowColorBar && <span className="lv1-patch-corner-col-color" />}
              <span className="lv1-patch-corner-col-name">{view.rowNameColumnLabel}</span>
              {view.showRowTapColumn && (
                <span className="lv1-patch-corner-col-tap">Source</span>
              )}
              {view.showRowMsColumn && (
                <span className="lv1-patch-corner-col-ms">M&gt;S</span>
              )}
            </div>
          </div>

          {/* Sticky Top Column Headers (4-tier for devices, colored group + spacer for internal/delay) */}
          <div className="lv1-patch-col-headers">
            {/* Tier 1: Device Name or Colored Destination Group */}
            <div className="lv1-patch-hdr-row tier-1">
              {tier1Spans.map((sp) => (
                <div
                  key={sp.key}
                  className={`lv1-patch-hdr-span tier-1${sp.offline ? ' is-offline' : ''}${view.headerTiers === 2 ? ' is-colored-group' : ''}`}
                  style={{
                    left: sp.left,
                    width: sp.width,
                    ...(view.headerTiers === 2 && sp.color ? { background: sp.color } : {}),
                  }}
                >
                  <span className="lv1-patch-hdr-text">{sp.label}</span>
                </div>
              ))}
            </div>

            {view.headerTiers === 4 ? (
              <>
                {/* Tier 2: Domain (Digital / Analog) */}
                <div className="lv1-patch-hdr-row tier-2">
                  {tier2Spans.map((sp) => (
                    <div
                      key={sp.key}
                      className="lv1-patch-hdr-span tier-2"
                      style={{ left: sp.left, width: sp.width }}
                    >
                      <span className="lv1-patch-hdr-text">{sp.label}</span>
                    </div>
                  ))}
                </div>

                {/* Tier 3: Connector (ASIO / Mic/Line / AES / Line) */}
                <div className="lv1-patch-hdr-row tier-3">
                  {tier3Spans.map((sp) => (
                    <div
                      key={sp.key}
                      className="lv1-patch-hdr-span tier-3"
                      style={{ left: sp.left, width: sp.width }}
                    >
                      <span className="lv1-patch-hdr-text">{sp.label}</span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <>
                <div className="lv1-patch-hdr-row tier-2" />
                <div className="lv1-patch-hdr-row tier-3" />
              </>
            )}

            {/* Leaf Channel / Destination Column Numbers (virtualized slice + trailing filler cells) */}
            <div
              className={`lv1-patch-hdr-row leaf-row${view.headerTiers === 2 ? ' is-tall-leaf' : ''}`}
            >
              {visibleCols.map(({ col, idx }) => (
                <div
                  key={col.id}
                  className={`lv1-patch-col-leaf${colBoundarySet.has(idx) ? ' is-group-start' : ''}`}
                  style={{ left: idx * cellW, width: cellW }}
                >
                  <span>{col.leafLabel}</span>
                </div>
              ))}
              {fillerCols.map((idx) => (
                <div
                  key={`filler-${idx}`}
                  className={`lv1-patch-col-leaf is-filler${idx === view.cols.length ? ' is-group-start' : ''}`}
                  style={{ left: idx * cellW, width: cellW }}
                />
              ))}
            </div>
          </div>

          {/* Sticky Left Row Headers (virtualized slice) */}
          <div className="lv1-patch-row-headers">
            {visibleRows.map(({ row, idx }) => {
              const selected = rowIsSelected[idx] === 1;
              const tap = row.tapPoint ?? 'PST';
              const tapStyle = TAP_SOLID_STYLE[tap];
              const isSelectableTrack =
                row.trackType !== PATCH_TRACK_TYPE.INPUTS &&
                row.trackType !== PATCH_TRACK_TYPE.OUTPUTS;
              return (
                <div
                  key={row.id}
                  className={`lv1-patch-row-hdr${selected ? ' is-active' : ''}${isSelectableTrack ? ' is-selectable' : ''}`}
                  style={{ top: idx * cellH, height: cellH }}
                  onClick={() => {
                    if (isSelectableTrack && onSelectTrack) {
                      onSelectTrack({ track_type: row.trackType, index: row.trackIdx });
                    }
                  }}
                >
                  {view.showRowColorBar && (
                    <span
                      className="lv1-patch-row-color"
                      style={{ background: row.color }}
                    />
                  )}
                  <span className="lv1-patch-row-name">{row.label}</span>
                  {view.showRowDeviceMeta && (
                    <>
                      <span className="lv1-patch-row-dev-dom">{row.domainShort ?? ''}</span>
                      <span className="lv1-patch-row-dev-conn">{row.connectorShort ?? ''}</span>
                      <span className="lv1-patch-row-dev-num">{row.leafLabel ?? ''}</span>
                    </>
                  )}
                  {view.showRowTapColumn && (
                    <button
                      type="button"
                      className="lv1-patch-row-tap-btn"
                      style={{ background: tapStyle.bg, color: tapStyle.fg }}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!row.tapPoint) return;
                        onRowTapCycle(row, nextTapPoint(row.tapPoint));
                      }}
                    >
                      {tap}
                    </button>
                  )}
                  {view.showRowMsColumn && (
                    <span className="lv1-patch-row-ms">{row.msLabel ?? ''}</span>
                  )}
                </div>
              );
            })}
          </div>

          {/* Single Sticky Viewport Canvas for All Matrix Cells */}
          <div className="lv1-patch-canvas-layer">
            <canvas
              ref={canvasRef}
              className="lv1-patch-canvas"
              style={{
                top: colHeaderH,
                left: leftW,
                width: Math.min(viewport.w, displayW),
                height: Math.min(viewport.h, totalH),
              }}
              onPointerMove={handlePointerMove}
              onPointerLeave={handlePointerLeave}
              onPointerDown={handlePointerDown}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerCancel}
            />
          </div>
          </div>
        </ScrollArea.Viewport>

        {needV && (
          <ScrollArea.Scrollbar
            className="lv1-patch-scrollbar"
            orientation="vertical"
          >
            <ScrollArea.Thumb className="lv1-patch-scrollbar-thumb" />
          </ScrollArea.Scrollbar>
        )}

        {needH && (
          <ScrollArea.Scrollbar
            className="lv1-patch-scrollbar"
            orientation="horizontal"
          >
            <ScrollArea.Thumb className="lv1-patch-scrollbar-thumb" />
          </ScrollArea.Scrollbar>
        )}

        {needV && needH && (
          <ScrollArea.Corner className="lv1-patch-scrollbar-corner" />
        )}
      </ScrollArea.Root>
    </div>
  );
};
