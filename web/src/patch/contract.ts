import type { PatchAssignment, PatchSnapshot } from '../types';

/** Native LV1 Patch page 6 sub-views. */
export type PatchTabId =
  | 'inputA'
  | 'inputB'
  | 'output'
  | 'd2d'
  | 'internal'
  | 'delayLatency';

/** Direct Out & Matrix source tap point modes matching LV1 `WSMixerEndpoint`. */
export type PatchTapPoint = 'INP' | 'PRE' | 'PST' | 'PSP';

/** One displaced existing connection presented in the overwrite confirmation modal. */
export interface PatchConflictItem {
  targetLabel: string;
  previousSourceLabel: string;
  nextSourceLabel: string;
  displaced: PatchAssignment;
}

/** Pending overwrite confirmation request shared by PatchPage, Channel, and Overview selectors. */
export interface PatchOverwriteRequest {
  title: string;
  conflicts: PatchConflictItem[];
  unassign: PatchAssignment[];
  assign: PatchAssignment[];
}

/** Unified request emitted by PatchPage or channel patch menus to commit a patch mutation. */
export interface PatchChangeRequest {
  /** Human-readable action summary for confirmation modal title. */
  title?: string;
  unassign: PatchAssignment[];
  assign: PatchAssignment[];
  /** Pre-computed overwrite conflicts (if non-empty and warning enabled, modal asks user first). */
  conflicts?: PatchConflictItem[];
}

export const EMPTY_PATCH_SNAPSHOT: PatchSnapshot = {
  devices: [],
  assignments: [],
};
