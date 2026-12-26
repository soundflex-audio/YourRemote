import type { PluginParamEntry, ServerReliableMsg, TrackId } from './types';

export interface CachedPluginParams {
  track: TrackId;
  slot: number;
  pluginName: string;
  subcomp: string;
  params: PluginParamEntry[];
  disabledParams: Set<string>;
  paramSubSeq: Map<string, number>;
  updatedAt: number;
}

export interface PluginSlotState {
  revision: number;
  snapshot?: CachedPluginParams;
  disabled?: Set<string>;
  subSeq?: Map<string, number>;
  algStates?: Map<string, number>;
  imageIdx?: Map<string, number>;
  refreshTimer?: ReturnType<typeof setTimeout>;
}

function sameNumbers(a: Map<string, number> | undefined, b: Map<string, number>, tolerance = 0): boolean {
  if (!a || a.size !== b.size) return false;
  for (const [key, value] of b) {
    const previous = a.get(key);
    if (previous === undefined || Math.abs(previous - value) > tolerance) return false;
  }
  return true;
}

type PluginUpdate = Extract<ServerReliableMsg, {
  type: 'wmsd_plugin_params' | 'wmsd_plugin_disabled_params'
}>;

// Both enumeration and incremental status replies contain a complete set
// of visual flags. Keep the snapshot and per-parameter getters in sync.
export function updateSlotFlags(state: PluginSlotState, msg: PluginUpdate): boolean {
  const disabled = new Set(msg.disabled_params ?? []);
  const subSeq = new Map(Object.entries(msg.param_sub_seq ?? {}));
  const algStates = new Map(Object.entries(msg.param_alg_states ?? {}));
  const imageIdx = new Map(Object.entries(msg.param_image_idx ?? {}));
  if (
    state.disabled?.size === disabled.size &&
    [...disabled].every(name => state.disabled?.has(name)) &&
    sameNumbers(state.subSeq, subSeq) &&
    sameNumbers(state.algStates, algStates, 1e-4) &&
    sameNumbers(state.imageIdx, imageIdx)
  ) return false;

  state.disabled = disabled;
  state.subSeq = subSeq;
  state.algStates = algStates;
  state.imageIdx = imageIdx;
  if (state.snapshot) {
    state.snapshot = { ...state.snapshot, disabledParams: disabled, paramSubSeq: subSeq };
  }
  return true;
}
