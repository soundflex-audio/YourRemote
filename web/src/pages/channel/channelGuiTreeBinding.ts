import { clamp, clamp01, logToNorm, normToLog, linToNorm, normToLin, grDbToNorm } from '../../parameterMath.ts';
import {
  dbToNorm,
  formatLv1Db,
  formatTrimGainDb,
  meterDbToRatio,
  normToDb,
} from '../../faderCurve.ts';
import type { GuiTreeBinding } from '../../guitree';
import {
  routeKey,
  stripShortNumber,
  type AuxBusInfo,
  type CueSettingsState,
  type CueSourceCategory,
  type GlobalControlsState,
  type MeterExtReading,
  type MixerOp,
  type PatchSnapshot,
  type RouteTargets,
  type StripState,
  type TrackId,
  type WmsdAddr,
  type WmsdQueryItem,
} from '../../types.ts';
import { EMPTY_PATCH_SNAPSHOT } from '../../patch/contract.ts';
import { formatInputShortLabel, formatSideChainLabel } from '../../patch/patchModel.ts';
import type { WmsdCachedValue, WmsdClientStore } from '../../wmsdClient';
import { getDynEqWmsdItems, getRackSlotWmsdItems } from '../overview/modes.ts';

const TAP_LABELS = ['INP', 'PRE', 'PST', 'PSP'] as const;

export interface DirectWmsdControlSpec {
  keys: readonly string[];
  group: number;
  secType: number;
  secIdx: number;
  cid: number;
  kind: 'toggle' | 'radio' | 'momentary';
  maxState?: number;
  defaultValue?: number;
  /** Restrict query/binding to specific track_types; omitted means all tracks. */
  trackTypes?: readonly number[];
  /** Trigger a delayed Talkback Aux routing refresh after write (e.g. TB All / Clear). */
  refreshTalkbackAux?: boolean;
}

export interface TalkPressAction {
  nextActive: boolean;
  armPtt: boolean;
}

/**
 * LV1 Talkback button press state machine:
 * - While OFF without Ctrl: Push-To-Talk (active while held, turns off on release).
 * - While OFF with Ctrl held: latches Talkback ON (stays on after release).
 * - While ON: turns Talkback OFF immediately.
 */
export function resolveTalkPointerDown(isTalkOn: boolean, ctrlActive: boolean): TalkPressAction {
  if (isTalkOn) return { nextActive: false, armPtt: false };
  return { nextActive: true, armPtt: !ctrlActive };
}

/**
 * Unified declarative table for EMO-Track controls that map 1:1 onto a single
 * WMSD (group, sec_type, sec_idx, cid) address. A single declaration drives
 * batch queries, gesture/reconcile address resolution, getValue, and setValue.
 */
export const DIRECT_WMSD_CONTROLS: readonly DirectWmsdControlSpec[] = [
  {
    keys: ['Input Main In', 'PARAM_IN_ON_OFF'],
    group: 0,
    secType: -1,
    secIdx: -1,
    cid: 17,
    kind: 'toggle',
    defaultValue: 1,
  },
  {
    keys: ['EQ Link Mode', 'PARAM_EQFILTER_LINK_MODE'],
    group: 3,
    secType: 0,
    secIdx: -1,
    cid: 7,
    kind: 'toggle',
    defaultValue: 0,
  },
  {
    keys: ['Cue Solo Behavior', 'PARAM_CUE_SOLO_BEHAVIOR'],
    group: 12,
    secType: -1,
    secIdx: -1,
    cid: 0,
    kind: 'radio',
    maxState: 1,
    defaultValue: 0,
    trackTypes: [7],
  },
  {
    keys: ['Pre Post Fx', 'PARAM_PRE_POST_FX'],
    group: 17,
    secType: -1,
    secIdx: -1,
    cid: 2,
    kind: 'toggle',
    defaultValue: 0,
    trackTypes: [1],
  },
  {
    keys: ['TB All', 'PARAM_TB_ALL'],
    group: 14,
    secType: -1,
    secIdx: -1,
    cid: 2,
    kind: 'momentary',
    defaultValue: 0,
    trackTypes: [8],
    refreshTalkbackAux: true,
  },
  {
    keys: ['TB Save', 'PARAM_TB_SAVE'],
    group: 14,
    secType: -1,
    secIdx: -1,
    cid: 3,
    kind: 'momentary',
    defaultValue: 0,
    trackTypes: [8],
  },
  {
    keys: ['TB Clear', 'PARAM_TB_CLEAR'],
    group: 14,
    secType: -1,
    secIdx: -1,
    cid: 4,
    kind: 'momentary',
    defaultValue: 0,
    trackTypes: [8],
    refreshTalkbackAux: true,
  },
];

const DIRECT_WMSD_BY_KEY = new Map<string, DirectWmsdControlSpec>();
for (const spec of DIRECT_WMSD_CONTROLS) {
  for (const k of spec.keys) {
    DIRECT_WMSD_BY_KEY.set(k, spec);
  }
}

interface CueSourceBindingSpec {
  keys: readonly string[];
  category: CueSourceCategory;
  field: keyof Pick<
    CueSettingsState,
    'source_inputs' | 'source_groups' | 'source_fx' | 'source_mon' | 'source_mains' | 'source_matrix'
  >;
}

const CUE_SOURCE_SPECS: readonly CueSourceBindingSpec[] = [
  { keys: ['Cue Source Inputs', 'PARAM_CUE_SOURCE_INPUT_CHANNELS'], category: 'inputs', field: 'source_inputs' },
  { keys: ['Cue Source Groups', 'PARAM_CUE_SOURCE_GROUPS'], category: 'groups', field: 'source_groups' },
  { keys: ['Cue Source Aux 1', 'PARAM_CUE_SOURCE_AUX_1'], category: 'fx', field: 'source_fx' },
  { keys: ['Cue Source Aux 9', 'PARAM_CUE_SOURCE_AUX_9'], category: 'mon', field: 'source_mon' },
  { keys: ['Cue Source Main', 'PARAM_CUE_SOURCE_MAINS'], category: 'mains', field: 'source_mains' },
  { keys: ['Cue Source Matrix', 'PARAM_CUE_SOURCE_MATRIX'], category: 'matrix', field: 'source_matrix' },
];

const CUE_SOURCE_BY_KEY = new Map<string, CueSourceBindingSpec>();
for (const spec of CUE_SOURCE_SPECS) {
  for (const k of spec.keys) {
    CUE_SOURCE_BY_KEY.set(k, spec);
  }
}
const EQ_TYPE_LABELS = ['Bell', 'LoShlf', 'HiShlf', 'HPF'] as const;
const COMP_KNEE_LABELS = ['Soft', 'Normal', 'Hard'] as const;

const MIN_FREQ_HZ = 16;
const MAX_FREQ_HZ = 21357;
const MIN_Q = 0.26;
const MAX_Q = 6.5;

function formatFreqText(hz: number): string {
  if (!Number.isFinite(hz)) return '1000';
  return `${Math.round(hz)}`;
}

function formatMeterPeakText(db: number | undefined): string {
  if (db === undefined || !Number.isFinite(db) || db <= -100) return '-Inf';
  return db.toFixed(1);
}

function formatPanText(pan: number): string {
  if (Math.abs(pan) < 0.02) return 'C';
  return pan < 0 ? `L${Math.round(-pan * 100)}` : `R${Math.round(pan * 100)}`;
}

function readNum(entry: WmsdCachedValue | undefined, fallback: number): number {
  if (!entry || !entry.ok) return fallback;
  if (Number.isFinite(entry.value) && entry.text.trim() === '') return entry.value;
  if (entry.text.trim() !== '') {
    const parsed = Number.parseFloat(entry.text.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.isFinite(entry.value) ? entry.value : fallback;
}

function readBool(entry: WmsdCachedValue | undefined): boolean {
  if (!entry || !entry.ok) return false;
  if (entry.value >= 0.5) return true;
  const txt = entry.text.trim().toLowerCase();
  return txt === 'on' || txt === 'in' || txt === 'true';
}

export function getChannelDspItems(track: TrackId): WmsdQueryItem[] {
  const { track_type: tt, index: tr } = track;
  return [
    // Built-in Filter / DYN / EQ (reuses verified group=1/2/3 queries)
    ...getDynEqWmsdItems(track),
    // Additional DYN DeEsser type (group=2, sec_type=5, cid=16) and EQ link (group=3, sec_type=0, cid=7)
    { tt, track: tr, group: 2, sec_type: 5, sec_idx: -1, cid: 16, mode: 0 },
    { tt, track: tr, group: 3, sec_type: 0, sec_idx: -1, cid: 7, mode: 0 },
  ];
}

export interface RackSlotSummary {
  slot: number;
  populated: boolean;
  name: string;
  subcomp: string;
  bypassed: boolean;
  disabled: boolean;
  role: number;
}

/**
 * Build the complete live WMSD query list for a single selected Channel strip:
 * - Latency (`group=10, cid=4`)
 * - Stereo Link (`group=0, cid=6`), Input Delay (`group=0, cid=9,10`)
 * - Built-in Filter (`group=1`), Dynamics (`group=2`), 4-band EQ (`group=3`)
 * - Rack 8 slots (`group=4, sec_type=0..7, cid=0,1,3,4,6,21`)
 * - Aux Send Tap Points (`group=5, sec_type=aux_index, cid=8`) for eligible buses
 */
export function buildChannelWmsdQueryItems(
  track: TrackId,
  eligibleAuxBuses: ReadonlyArray<AuxBusInfo>,
): WmsdQueryItem[] {
  const tt = track.track_type;
  const tr = track.index;
  const items: WmsdQueryItem[] = [
    // Latency readout
    { tt, track: tr, group: 10, sec_type: -1, sec_idx: -1, cid: 4, mode: 0 },
    // Stereo Link, Rack Master In/Bypass (cid=17), Preamp Local Lock (cid=18), Input Delay (cid=9,10)
    { tt, track: tr, group: 0, sec_type: -1, sec_idx: -1, cid: 6, mode: 0 },
    { tt, track: tr, group: 0, sec_type: -1, sec_idx: -1, cid: 17, mode: 0 },
    { tt, track: tr, group: 0, sec_type: -1, sec_idx: 0, cid: 9, mode: 0 },
    { tt, track: tr, group: 0, sec_type: -1, sec_idx: 0, cid: 10, mode: 3 },
    { tt, track: tr, group: 0, sec_type: -1, sec_idx: 1, cid: 9, mode: 0 },
    { tt, track: tr, group: 0, sec_type: -1, sec_idx: 1, cid: 10, mode: 3 },
    { tt, track: tr, group: 0, sec_type: 0, sec_idx: 0, cid: 18, mode: 0 },
    { tt, track: tr, group: 0, sec_type: 0, sec_idx: 1, cid: 18, mode: 0 },
    { tt, track: tr, group: 0, sec_type: 1, sec_idx: 0, cid: 18, mode: 0 },
    { tt, track: tr, group: 0, sec_type: 1, sec_idx: 1, cid: 18, mode: 0 },
    ...getChannelDspItems(track),
    ...getRackSlotWmsdItems(track),
  ];

  // Aux send tap points (and Talkback Aux routing On/Off state on group=5 cid=0)
  for (const bus of eligibleAuxBuses) {
    if (tt === 8) {
      items.push({
        tt,
        track: tr,
        group: 5,
        sec_type: bus.aux_index,
        sec_idx: -1,
        cid: 0,
        mode: 0,
      });
    } else {
      items.push({
        tt,
        track: tr,
        group: 5,
        sec_type: bus.aux_index,
        sec_idx: -1,
        cid: 8,
        mode: 0,
      });
    }
  }
  if (tt === 8) {
    items.push(
      { tt, track: tr, group: 14, sec_type: -1, sec_idx: -1, cid: 0, mode: 0 },
      { tt, track: tr, group: 14, sec_type: -1, sec_idx: -1, cid: 1, mode: 0 },
    );
  }

  // Append all track-applicable declarative direct WMSD controls (deduped)
  const seenKey = new Set(
    items.map((it) => `${it.group}:${it.sec_type}:${it.sec_idx}:${it.cid}`),
  );
  for (const spec of DIRECT_WMSD_CONTROLS) {
    if (spec.kind === 'momentary') continue;
    if (spec.trackTypes && !spec.trackTypes.includes(tt)) continue;
    const sig = `${spec.group}:${spec.secType}:${spec.secIdx}:${spec.cid}`;
    if (seenKey.has(sig)) continue;
    seenKey.add(sig);
    items.push({
      tt,
      track: tr,
      group: spec.group,
      sec_type: spec.secType,
      sec_idx: spec.secIdx,
      cid: spec.cid,
      mode: 0,
    });
  }

  return items;
}

export interface ChannelGuiTreeBindingContext {
  strip: StripState;
  allStrips?: ReadonlyArray<StripState>;
  patch?: PatchSnapshot;
  wmsdStore: WmsdClientStore | null;
  auxBuses: ReadonlyArray<AuxBusInfo>;
  eligibleAuxBuses: ReadonlyArray<AuxBusInfo>;
  routeTargets: RouteTargets;
  activeRouteKeys: ReadonlySet<string>;
  muteGroups: ReadonlyArray<boolean>;
  globalControls?: GlobalControlsState;
  meterSnap: MeterExtReading | null;
  mixBussActive: boolean;
  auxPage: number;
  outputListOpen: boolean;
  inputListOpen: boolean;
  selectedPluginSlot: number | null;
  onOp: (op: MixerOp) => void;
  onToggleMixBuss: () => void;
  onSetAuxPage: (page: number) => void;
  onToggleOutputList: () => void;
  onToggleInputList: () => void;
  onClosePluginView: () => void;
  onUndockPlugin?: () => void;
}

/**
 * Full `GuiTreeBinding` mapping `EMO-Track.bundle/Contents/Resources/GUIXML/1000.xml`
 * controller names (and ParamXML aliases used by `MarkerWidget`) onto YourRemote's
 * live `MixerOp` + `WmsdClientStore` APIs.
 *
 * SAFETY: Strictly blocks any write to `group=0 cid=21` (Mix Buss) and `group=6/9/19`.
 */
export function createChannelGuiTreeBinding(
  ctx: ChannelGuiTreeBindingContext,
): GuiTreeBinding {
  const {
    strip,
    allStrips = [],
    patch = EMPTY_PATCH_SNAPSHOT,
    wmsdStore,
    eligibleAuxBuses,
    routeTargets,
    activeRouteKeys,
    muteGroups,
    globalControls,
    meterSnap,
    mixBussActive,
    auxPage,
    outputListOpen,
    inputListOpen,
    onOp,
    onToggleMixBuss,
    onSetAuxPage,
    onToggleOutputList,
    onToggleInputList,
    onClosePluginView,
    onUndockPlugin,
  } = ctx;

  const tt = strip.id.track_type;
  const tr = strip.id.index;

  const readWmsd = (
    group: number,
    secType: number,
    cid: number,
    secIdx = -1,
  ): WmsdCachedValue | undefined => {
    return wmsdStore?.getCachedValue({
      tt,
      track: tr,
      group,
      sec_type: secType,
      sec_idx: secIdx,
      cid,
    });
  };

  const writeWmsd = (
    group: number,
    secType: number,
    cid: number,
    value: number,
    mode = 0,
    secIdx = -1,
  ): void => {
    if (!wmsdStore) return;
    // Hard safety guard: NEVER write Mix Buss (group=0 cid=21) or desktop layout groups (6/9/19)
    if (group === 6 || group === 9 || group === 19) return;
    if (group === 0 && cid === 21) return;
    const addr: WmsdAddr = { tt, track: tr, group, sec_type: secType, sec_idx: secIdx, cid };
    void wmsdStore.setValue(addr, value, mode).catch(() => {
      // Optimistic rollback handled inside WmsdClientStore
    });
  };

  const getProps = (group: number, secType: number, cid: number) =>
    wmsdStore?.getCachedProps({
      tt,
      track: tr,
      group,
      sec_type: secType,
      sec_idx: -1,
      cid,
    });

  const resolveStateRange = (
    group: number,
    secType: number,
    cid: number,
    fallbackMax = 1000,
  ): { min: number; max: number } => {
    const props = getProps(group, secType, cid);
    if (props?.ok && props.max > props.min) {
      return { min: props.min, max: props.max };
    }
    if (props?.ok && props.num_steps >= 2) {
      return { min: 0, max: props.num_steps - 1 };
    }
    return { min: 0, max: fallbackMax };
  };

  /** Read a group=1/2/3 native LV1 mode=0 state value as normalized [0, 1]. */
  const readStateNorm = (
    group: number,
    secType: number,
    cid: number,
    fallbackNorm: number,
    fallbackMax = 1000,
  ): number => {
    const entry = readWmsd(group, secType, cid);
    if (!entry || !entry.ok || !Number.isFinite(entry.value)) return fallbackNorm;
    const { min, max } = resolveStateRange(group, secType, cid, fallbackMax);
    if (max <= min) return fallbackNorm;
    return clamp01((entry.value - min) / (max - min));
  };

  /** Write a group=1/2/3 control using native LV1 mode=0 Absolute state (LV1 rejects mode=3 RealWorld on group=1/2/3). */
  const writeStateNorm = (
    group: number,
    secType: number,
    cid: number,
    norm: number,
    fallbackMax = 1000,
  ): void => {
    const { min, max } = resolveStateRange(group, secType, cid, fallbackMax);
    const raw = min + clamp01(norm) * (max - min);
    const val = max - min >= 50 ? Math.round(raw) : raw;
    writeWmsd(group, secType, cid, val, 0);
  };

  /** Prefer LV1's live formatted text from mode=0; fall back to real-world preview during optimistic drag. */
  const readTextOrPreview = (
    group: number,
    secType: number,
    cid: number,
    formatFromNorm: (norm: number) => string,
    fallbackNorm: number,
  ): string => {
    const entry = readWmsd(group, secType, cid);
    const live = entry?.ok ? entry.text.trim() : '';
    if (live !== '') return live;
    return formatFromNorm(readStateNorm(group, secType, cid, fallbackNorm));
  };

  const scheduleTalkbackAuxRefresh = (): void => {
    if (!wmsdStore || tt !== 8 || eligibleAuxBuses.length === 0) return;
    const refreshItems: WmsdQueryItem[] = eligibleAuxBuses.map((bus) => ({
      tt: 8,
      track: tr,
      group: 5,
      sec_type: bus.aux_index,
      sec_idx: -1,
      cid: 0,
      mode: 0,
    }));
    window.setTimeout(() => {
      if (wmsdStore.isConnected() && refreshItems.length > 0) {
        void wmsdStore.batchGet(refreshItems).catch(() => {});
      }
    }, 120);
  };

  // Eligible tracks for Cue Alternate input menu (all audio channels & buses except Cue/Talkback/Link)
  const alternateTrackOptions: StripState[] =
    tt === 7
      ? allStrips.filter((s) => s.id.track_type !== 7 && s.id.track_type !== 8 && s.id.track_type !== 12)
      : [];

  const resolveDirectSpec = (key: string): DirectWmsdControlSpec | undefined => {
    const spec = DIRECT_WMSD_BY_KEY.get(key);
    if (!spec) return undefined;
    if (spec.trackTypes && !spec.trackTypes.includes(tt)) return undefined;
    return spec;
  };

  const resolveWmsdAddr = (key: string): WmsdAddr | null => {
    const direct = resolveDirectSpec(key);
    if (direct) {
      return {
        tt,
        track: tr,
        group: direct.group,
        sec_type: direct.secType,
        sec_idx: direct.secIdx,
        cid: direct.cid,
      };
    }
    const eq = parseEqKey(key);
    if (eq) {
      const cid =
        eq.field === 'bypass'
          ? 1
          : eq.field === 'freq'
            ? 2
            : eq.field === 'gain'
              ? 3
              : eq.field === 'q'
                ? 4
                : 5;
      return { tt, track: tr, group: 3, sec_type: eq.band, sec_idx: -1, cid };
    }
    switch (key) {
      case 'HP Bypass':
      case 'PARAM_FILTER_HP_BYPASS_L':
        return { tt, track: tr, group: 1, sec_type: 2, sec_idx: -1, cid: 1 };
      case 'HP Freq':
      case 'PARAM_FILTER_HP_FREQ_L':
        return { tt, track: tr, group: 1, sec_type: 2, sec_idx: -1, cid: 2 };
      case 'LP Bypass':
      case 'PARAM_FILTER_LP_BYPASS_L':
        return { tt, track: tr, group: 1, sec_type: 1, sec_idx: -1, cid: 1 };
      case 'LP Freq':
      case 'PARAM_FILTER_LP_FREQ_L':
        return { tt, track: tr, group: 1, sec_type: 1, sec_idx: -1, cid: 2 };
      case 'Gate Bypass':
      case 'PARAM_DYN_GATE_BYPASS':
        return { tt, track: tr, group: 2, sec_type: 1, sec_idx: -1, cid: 1 };
      case 'Gate EXP':
      case 'PARAM_DYN_GATE_EXP':
        return { tt, track: tr, group: 2, sec_type: 1, sec_idx: -1, cid: 2 };
      case 'Gate Thresh':
      case 'PARAM_DYN_GATE_THRESH':
        return { tt, track: tr, group: 2, sec_type: 1, sec_idx: -1, cid: 3 };
      case 'Gate Floor':
      case 'PARAM_DYN_GATE_FLOOR':
        return { tt, track: tr, group: 2, sec_type: 1, sec_idx: -1, cid: 4 };
      case 'Comp Bypass':
      case 'PARAM_DYN_COMP_BYPASS':
        return { tt, track: tr, group: 2, sec_type: 2, sec_idx: -1, cid: 1 };
      case 'Comp Thresh':
      case 'PARAM_DYN_COMP_THRESH':
        return { tt, track: tr, group: 2, sec_type: 2, sec_idx: -1, cid: 3 };
      case 'Comp Ratio':
      case 'PARAM_DYN_COMP_RATIO':
        return { tt, track: tr, group: 2, sec_type: 2, sec_idx: -1, cid: 4 };
      case 'Comp Knee':
      case 'PARAM_DYN_COMP_RATIO_KNEE_TYPE':
        return { tt, track: tr, group: 2, sec_type: 2, sec_idx: -1, cid: 9 };
      case 'Limiter Bypass':
      case 'PARAM_DYN_LIMITER_BYPASS':
        return { tt, track: tr, group: 2, sec_type: 3, sec_idx: -1, cid: 1 };
      case 'Limiter Thresh':
      case 'PARAM_DYN_LIMITER_THRESH':
        return { tt, track: tr, group: 2, sec_type: 3, sec_idx: -1, cid: 3 };
      case 'Leveler Bypass':
      case 'PARAM_DYN_LEVELER_BYPASS':
        return { tt, track: tr, group: 2, sec_type: 4, sec_idx: -1, cid: 1 };
      case 'Leveler Thresh':
      case 'PARAM_DYN_LEVELER_THRESH':
        return { tt, track: tr, group: 2, sec_type: 4, sec_idx: -1, cid: 3 };
      case 'DeEsser Bypass':
      case 'PARAM_DYN_DEESSER_BYPASS':
        return { tt, track: tr, group: 2, sec_type: 5, sec_idx: -1, cid: 1 };
      case 'DeEsser Thresh':
      case 'PARAM_DYN_DEESSER_THRESH':
        return { tt, track: tr, group: 2, sec_type: 5, sec_idx: -1, cid: 3 };
      case 'DeEsser Freq':
      case 'PARAM_DYN_DEESSER_EQ_FREQ':
        return { tt, track: tr, group: 2, sec_type: 5, sec_idx: -1, cid: 14 };
      case 'DeEsser Type':
      case 'PARAM_DYN_DEESSER_EQ_TYPE':
        return { tt, track: tr, group: 2, sec_type: 5, sec_idx: -1, cid: 16 };
      case 'DYN Gain':
      case 'PARAM_DYN_MASTER_MAKEUP':
        return { tt, track: tr, group: 2, sec_type: 0, sec_idx: -1, cid: 10 };

      case 'IN Delay L':
      case 'PARAM_INPUT_DELAY_ONOFF_L':
        return { tt, track: tr, group: 0, sec_type: -1, sec_idx: 0, cid: 9 };
      case 'IN Delay R':
      case 'PARAM_INPUT_DELAY_ONOFF_R':
        return { tt, track: tr, group: 0, sec_type: -1, sec_idx: 1, cid: 9 };
      case 'IN Delay Time L':
      case 'PARAM_INPUT_DELAY_TIME_L':
        return { tt, track: tr, group: 0, sec_type: -1, sec_idx: 0, cid: 10 };
      case 'IN Delay Time R':
      case 'PARAM_INPUT_DELAY_TIME_R':
        return { tt, track: tr, group: 0, sec_type: -1, sec_idx: 1, cid: 10 };
      case 'A Local L':
        return { tt, track: tr, group: 0, sec_type: 0, sec_idx: 0, cid: 18 };
      case 'A Local R':
        return { tt, track: tr, group: 0, sec_type: 0, sec_idx: 1, cid: 18 };
      case 'B Local L':
        return { tt, track: tr, group: 0, sec_type: 1, sec_idx: 0, cid: 18 };
      case 'B Local R':
        return { tt, track: tr, group: 0, sec_type: 1, sec_idx: 1, cid: 18 };
      default:
        return null;
    }
  };

  const sendByAuxIndex = new Map((strip.sends ?? []).map((s) => [s.aux_index, s]));
  const eligibleBusBySlot = new Map<number, AuxBusInfo>();
  for (const bus of eligibleAuxBuses) {
    eligibleBusBySlot.set(bus.aux_index, bus);
  }
  const mtxBySlot = new Map((strip.matrix_inputs ?? []).map((m) => [m.slot, m]));

  // Check if strip is currently muted by any active Mute Group
  const isMutedByGroup = (() => {
    for (let i = 0; i < 8; i++) {
      if (muteGroups[i] && activeRouteKeys.has(routeKey(strip.id, { track_type: 13, index: i }))) {
        return true;
      }
    }
    return false;
  })();

  // Parse disambiguated batch keys ("Aux Send Gain GUI#3" or "MTX IN#5")
  const parseBatchKey = (key: string): { base: string; idx: number } | null => {
    const hash = key.lastIndexOf('#');
    if (hash <= 0) return null;
    const idx = Number.parseInt(key.slice(hash + 1), 10);
    if (!Number.isInteger(idx) || idx < 0) return null;
    return { base: key.slice(0, hash), idx };
  };

  // Resolve EQ band number & field from either controller name ("EQ1 Freq") or ParamXML ("PARAM_EQ1_FREQ_L")
  const parseEqKey = (
    key: string,
  ): { band: number; field: 'bypass' | 'freq' | 'gain' | 'q' | 'type' } | null => {
    const mCtrl = key.match(/^EQ([1-4])\s+(Bypass|Freq|Gain|Q|Type)$/);
    if (mCtrl) {
      return {
        band: Number(mCtrl[1]),
        field: mCtrl[2].toLowerCase() as 'bypass' | 'freq' | 'gain' | 'q' | 'type',
      };
    }
    const mParam = key.match(/^PARAM_EQ([1-4])_(BYPASS|FREQ|GAIN|Q|TYPE)(?:_[LR])?$/);
    if (mParam) {
      return {
        band: Number(mParam[1]),
        field: mParam[2].toLowerCase() as 'bypass' | 'freq' | 'gain' | 'q' | 'type',
      };
    }
    return null;
  };

  const resolveRouteTarget = (key: string): TrackId | null => {
    const mGrp = key.match(/^(?:Output|TB) Group (\d+)$/);
    if (mGrp) {
      const idx = Number(mGrp[1]) - 1;
      return routeTargets.groups.find((g) => g.id.index === idx)?.id ?? null;
    }
    const mMtx = key.match(/^(?:Output Matrix|TB MTX) (\d+)$/);
    if (mMtx) {
      const idx = Number(mMtx[1]) - 1;
      return routeTargets.matrices.find((m) => m.id.index === idx)?.id ?? null;
    }
    const mDca = key.match(/^Output DCA (\d+)$/);
    if (mDca) {
      const idx = Number(mDca[1]) - 1;
      return routeTargets.dcas.find((d) => d.id.index === idx)?.id ?? null;
    }
    const mMg = key.match(/^Output Mute (\d+)$/);
    if (mMg) {
      const idx = Number(mMg[1]) - 1;
      if (idx >= 0 && idx < 8) return { track_type: 13, index: idx };
      return null;
    }
    if (key === 'Output LR' || key === 'TB L/R') {
      return routeTargets.mains.find((m) => m.id.track_type === 3)?.id ?? null;
    }
    if (key === 'Output C' || key === 'TB C') {
      return routeTargets.mains.find((m) => m.id.track_type === 4)?.id ?? null;
    }
    if (key === 'Output M' || key === 'TB M') {
      return routeTargets.mains.find((m) => m.id.track_type === 5)?.id ?? null;
    }
    return null;
  };

  const getValue = (key: string): number => {
    // 1. Batch Aux Send & MTX controllers
    const batch = parseBatchKey(key);
    if (batch) {
      const { base, idx } = batch;
      if (base.startsWith('Aux Send ')) {
        const bus = eligibleBusBySlot.get(idx);
        if (!bus) return 0;
        const st = sendByAuxIndex.get(bus.aux_index);
        if (base === 'Aux Send OnOff') {
          if (tt === 8) {
            // Talkback (MCTB) uses 2 bitmap frames (0=off, 1=on) backed by group=5 cid=0
            const live = readWmsd(5, bus.aux_index, 0);
            const on = live?.ok ? readBool(live) : Boolean(st?.on);
            return on ? 1 : 0;
          }
          // 3 bitmap frames: 0=off, 1(0.5)=on, 2(1.0)=disabled
          return st?.on ? 0.5 : 0;
        }
        if (base === 'Aux Send Gain GUI') {
          return dbToNorm(st?.level_db ?? -144);
        }
        if (base === 'Aux Send Source') {
          const liveTap = readWmsd(5, bus.aux_index, 8);
          const tap = liveTap?.ok ? clamp(Math.round(liveTap.value), 0, 3) : clamp(st?.src ?? 2, 0, 3);
          return tap / 3;
        }
        if (base === 'Aux Send Pan' || base === 'Aux Send PanArc') {
          return linToNorm(st?.pan ?? 0, -1, 1);
        }
        return 0;
      }

      if (base.startsWith('MTX ')) {
        const mx = mtxBySlot.get(idx);
        if (base === 'MTX Mute') return mx?.bypass ? 1 : 0;
        if (base === 'MTX IN') return dbToNorm(mx?.gain_db ?? -144);
        return 0;
      }
    }

    // 2. EQ Band 1..4 (native mode=0 state)
    const eq = parseEqKey(key);
    if (eq) {
      const defaultFreqNorms = [0.25, 0.43, 0.68, 0.87];
      switch (eq.field) {
        case 'bypass':
          return readBool(readWmsd(3, eq.band, 1)) ? 1 : 0;
        case 'freq':
          return readStateNorm(3, eq.band, 2, defaultFreqNorms[eq.band - 1]);
        case 'gain':
          return readStateNorm(3, eq.band, 3, 0.5);
        case 'q':
          return readStateNorm(3, eq.band, 4, 0.35);
        case 'type':
          return readStateNorm(3, eq.band, 5, 0, 3);
      }
    }

    // 3. Routing toggles (Groups, Matrices, DCAs, Mute Groups, LR/C/M)
    const dst = resolveRouteTarget(key);
    if (dst) {
      return activeRouteKeys.has(routeKey(strip.id, dst)) ? 1 : 0;
    }

    // 4. Static channel controllers & ParamXML aliases
    switch (key) {
      // Aux page selector (4 divisions: 0..3 -> 0, 1/3, 2/3, 1)
      case 'Aux Channels Choose':
      case 'PARAM_AUX_SEND_CHANNELS_CHOOSE':
        return clamp(auxPage, 0, 3) / 3;

      // View toggles
      case 'HidePluginView':
      case 'PARAM_PLUGINS_VIEW_HIDE':
        return ctx.selectedPluginSlot !== null ? 0 : 1;
      case 'UndockButton':
      case 'PARAM_PLUGINS_UNDOCK':
        return 0;
      case 'Output Show List':
      case 'Output Show List bg':
      case 'PARAM_OUTPUT_LIST_EXPAND':
        return outputListOpen ? 1 : 0;
      case 'Input Show List':
      case 'Input Show List bg':
      case 'PARAM_INPUT_LIST_EXPAND':
        return inputListOpen ? 1 : 0;

      // Mix Buss (strictly web-local!)
      case 'Map Fader To In Gain':
      case 'PARAM_INPUT_MAP_FADER_TO_IN_GAIN':
        return mixBussActive ? 1 : 0;

      // Input Section
      case 'IN Bank':
      case 'PARAM_INPUT_CHOOSE_BANK':
        return strip.input?.bank === 1 ? 1 : 0;
      case 'Stereo Link':
      case 'PARAM_INPUT_STEREO_LINK_L_R':
        return readBool(readWmsd(0, -1, 6)) ? 1 : 0;
      case 'Polarity L':
      case 'PARAM_INPUT_PHASE_ONOFF_L':
        return strip.input?.polarity_l ? 1 : 0;
      case 'Polarity R':
      case 'PARAM_INPUT_PHASE_ONOFF_R':
        return strip.input?.polarity_r ? 1 : 0;
      case 'A Phantom 48V L':
      case 'B Phantom 48V L':
        return strip.input?.phantom_l ? 1 : 0;
      case 'A Phantom 48V R':
      case 'B Phantom 48V R':
        return strip.input?.phantom_r ? 1 : 0;
      case 'A Gain L':
      case 'B Gain L':
      case 'Input Gain Graph L A':
      case 'Input Gain Graph L B':
        return linToNorm(strip.input?.preamp_gain_l ?? 0, 0, 60);
      case 'A Gain R':
      case 'B Gain R':
      case 'Input Gain Graph R A':
      case 'Input Gain Graph R B':
        return linToNorm(strip.input?.preamp_gain_r ?? 0, 0, 60);
      case 'Trim L':
      case 'PARAM_INPUT_DIGITAL_TRIM_L':
        return dbToNorm(strip.input?.trim_l ?? 0);
      case 'Trim R':
      case 'PARAM_INPUT_DIGITAL_TRIM_R':
        return dbToNorm(strip.input?.trim_r ?? 0);
      case 'Input Fader':
      case 'PARAM_INPUT_DIGITAL_TRIM':
        return dbToNorm(strip.input_fader_db ?? strip.input?.trim_l ?? 0);
      case 'A Local L':
        return readBool(readWmsd(0, 0, 18, 0)) ? 1 : 0;
      case 'A Local R':
        return readBool(readWmsd(0, 0, 18, 1)) ? 1 : 0;
      case 'B Local L':
        return readBool(readWmsd(0, 1, 18, 0)) ? 1 : 0;
      case 'B Local R':
        return readBool(readWmsd(0, 1, 18, 1)) ? 1 : 0;
      case 'IN Delay L':
      case 'PARAM_INPUT_DELAY_ONOFF_L':
        return readBool(readWmsd(0, -1, 9, 0)) ? 1 : 0;
      case 'IN Delay R':
      case 'PARAM_INPUT_DELAY_ONOFF_R':
        return readBool(readWmsd(0, -1, 9, 1)) ? 1 : 0;
      case 'IN Delay Time L':
      case 'PARAM_INPUT_DELAY_TIME_L':
        return linToNorm(readNum(readWmsd(0, -1, 10, 0), 0), 0, 100);
      case 'IN Delay Time R':
      case 'PARAM_INPUT_DELAY_TIME_R':
        return linToNorm(readNum(readWmsd(0, -1, 10, 1), 0), 0, 100);

      // Filter Section (group=1: sec_type=2 HPF, sec_type=1 LPF)
      case 'HP Bypass':
      case 'PARAM_FILTER_HP_BYPASS_L':
        return readBool(readWmsd(1, 2, 1)) ? 1 : 0;
      case 'HP Freq':
      case 'PARAM_FILTER_HP_FREQ_L':
        return readStateNorm(1, 2, 2, 0.22);
      case 'LP Bypass':
      case 'PARAM_FILTER_LP_BYPASS_L':
        return readBool(readWmsd(1, 1, 1)) ? 1 : 0;
      case 'LP Freq':
      case 'PARAM_FILTER_LP_FREQ_L':
        return readStateNorm(1, 1, 2, 0.96);

      // Dynamics Section (group=2)
      case 'Gate Bypass':
      case 'PARAM_DYN_GATE_BYPASS':
        return readBool(readWmsd(2, 1, 1)) ? 1 : 0;
      case 'Gate EXP':
      case 'PARAM_DYN_GATE_EXP':
        return readBool(readWmsd(2, 1, 2)) ? 1 : 0;
      case 'Gate Thresh':
      case 'PARAM_DYN_GATE_THRESH':
        return readStateNorm(2, 1, 3, 0.5);
      case 'Gate Floor':
      case 'PARAM_DYN_GATE_FLOOR':
        return readStateNorm(2, 1, 4, 0.5);
      case 'Comp Bypass':
      case 'PARAM_DYN_COMP_BYPASS':
        return readBool(readWmsd(2, 2, 1)) ? 1 : 0;
      case 'Comp Thresh':
      case 'PARAM_DYN_COMP_THRESH':
        return readStateNorm(2, 2, 3, 0.7);
      case 'Comp Ratio':
      case 'PARAM_DYN_COMP_RATIO':
        return readStateNorm(2, 2, 4, 0.28);
      case 'Comp Knee':
      case 'PARAM_DYN_COMP_RATIO_KNEE_TYPE':
        return readStateNorm(2, 2, 9, 0.5, 2);
      case 'Limiter Bypass':
      case 'PARAM_DYN_LIMITER_BYPASS':
        return readBool(readWmsd(2, 3, 1)) ? 1 : 0;
      case 'Limiter Thresh':
      case 'PARAM_DYN_LIMITER_THRESH':
        return readStateNorm(2, 3, 3, 0.93);
      case 'Leveler Bypass':
      case 'PARAM_DYN_LEVELER_BYPASS':
        return readBool(readWmsd(2, 4, 1)) ? 1 : 0;
      case 'Leveler Thresh':
      case 'PARAM_DYN_LEVELER_THRESH':
        return readStateNorm(2, 4, 3, 0.6);
      case 'DeEsser Bypass':
      case 'PARAM_DYN_DEESSER_BYPASS':
        return readBool(readWmsd(2, 5, 1)) ? 1 : 0;
      case 'DeEsser Thresh':
      case 'PARAM_DYN_DEESSER_THRESH':
        return readStateNorm(2, 5, 3, 0.6);
      case 'DeEsser Freq':
      case 'PARAM_DYN_DEESSER_EQ_FREQ':
        return readStateNorm(2, 5, 14, 0.6);
      case 'DeEsser Type':
      case 'PARAM_DYN_DEESSER_EQ_TYPE':
        return readStateNorm(2, 5, 16, 0, 1);
      case 'DYN Gain':
      case 'PARAM_DYN_MASTER_MAKEUP':
        return readStateNorm(2, 0, 10, 0.5);

      // Cue Settings (WSMixerParam 4014/4018 + per-category group=12 cid=1)
      case 'Cue Operation Mode':
      case 'PARAM_CUE_OPERATION_MODE':
        return globalControls?.cue?.operation_mode ? 1 : 0;
      case 'Cue Source Alternate':
      case 'PARAM_CUE_SOURCE_ALTERNATE':
        return clamp(globalControls?.cue?.source_alternate ?? 0, 0, 3) / 3;
      case 'Input Alternate':
      case 'PARAM_CUE_ALTERNATE_TRACK': {
        const alt = globalControls?.cue?.alternate_track;
        if (!alt || alternateTrackOptions.length === 0) return 0;
        const idx = alternateTrackOptions.findIndex(
          (s) => s.id.track_type === alt.track_type && s.id.index === alt.index,
        );
        return idx >= 0 ? (idx + 1) / alternateTrackOptions.length : 0;
      }
      // Bus mono/stereo format indicator
      case 'Channel Format':
      case 'Channel Config':
        return strip.channels >= 2 ? 1 : 0;

      // Output Section
      case 'Output Fader':
      case 'PARAM_OUTPUT_GAIN':
        return dbToNorm(strip.fader_db);
      case 'Mute':
      case 'PARAM_OUTPUT_MAIN_MUTE':
        // 3 frames: 0=off, 1(0.5)=muted red, 2(1.0)=mute-group blink
        if (strip.mute) return 0.5;
        if (isMutedByGroup) return 1.0;
        return 0;
      case 'Output Main Cue GUI':
      case 'PARAM_OUTPUT_MAIN_CUE_GUI':
      case 'Output Main Solo GUI':
      case 'PARAM_OUTPUT_MAIN_SOLO_GUI':
        // 3 frames: 0=off, 1(0.5)=cue/solo lit
        return strip.solo ? 0.5 : 0;
      case 'Pan':
      case 'Pan Arc':
      case 'PARAM_OUTPUT_BALANCE':
      case 'PARAM_OUTPUT_ROTATE':
        return linToNorm(strip.pan, -1, 1);

      case 'TB Presets':
      case 'PARAM_TB_PRESET': {
        const live = readWmsd(14, -1, 1);
        const preset =
          globalControls?.talk_preset != null
            ? globalControls.talk_preset
            : live?.ok
              ? Math.round(readNum(live, 0))
              : 0;
        return clamp(preset, 0, 7) / 7;
      }
      case 'TB Talk':
      case 'PARAM_TB_TALK': {
        const live = readWmsd(14, -1, 0);
        const active =
          globalControls !== undefined ? globalControls.talk : live?.ok ? readBool(live) : false;
        return active ? 1 : 0;
      }

      default: {
        const cueSrc = CUE_SOURCE_BY_KEY.get(key);
        if (cueSrc) {
          const tap = globalControls?.cue?.[cueSrc.field] ?? 0;
          return clamp(tap, 0, 3) / 3;
        }
        const direct = resolveDirectSpec(key);
        if (direct) {
          if (direct.kind === 'momentary') return 0;
          const entry = readWmsd(direct.group, direct.secType, direct.cid, direct.secIdx);
          if (direct.kind === 'radio') {
            const maxS = Math.max(1, direct.maxState ?? 1);
            const fallback =
              direct.group === 12 && direct.cid === 0
                ? (globalControls?.cue?.solo_behavior ?? direct.defaultValue ?? 0)
                : (direct.defaultValue ?? 0);
            const raw = entry?.ok ? Math.round(readNum(entry, fallback)) : fallback;
            return clamp(raw, 0, maxS) / maxS;
          }
          return entry?.ok ? (readBool(entry) ? 1 : 0) : (direct.defaultValue ?? 0);
        }
        return 0;
      }
    }
  };

  const getDisplay = (key: string): string => {
    const batch = parseBatchKey(key);
    if (batch) {
      const { base, idx } = batch;
      if (base.startsWith('Aux Send ')) {
        const bus = eligibleBusBySlot.get(idx);
        if (!bus) return '';
        const st = sendByAuxIndex.get(bus.aux_index);
        if (base === 'Aux Send Name') return bus.name || `Aux ${bus.aux_index + 1}`;
        if (base === 'Aux Send OnOff' && tt === 8) return bus.name || `Aux ${bus.aux_index + 1}`;
        if (base === 'Aux Send Gain GUI') return formatLv1Db(st?.level_db ?? -144);
        if (base === 'Aux Send Source') {
          const liveTap = readWmsd(5, bus.aux_index, 8);
          const tap = liveTap?.ok ? clamp(Math.round(liveTap.value), 0, 3) : clamp(st?.src ?? 2, 0, 3);
          return TAP_LABELS[tap];
        }
        if (base === 'Aux Send Pan' || base === 'Aux Send PanArc') {
          return formatPanText(st?.pan ?? 0);
        }
        return '';
      }
      if (base.startsWith('MTX ')) {
        const mx = mtxBySlot.get(idx);
        if (base === 'MTX IN') return formatLv1Db(mx?.gain_db ?? -144);
        if (base === 'MTX Input') return `In ${idx + 1}`;
        return '';
      }
    }

    const eq = parseEqKey(key);
    if (eq) {
      const defaultFreqNorms = [0.25, 0.43, 0.68, 0.87];
      switch (eq.field) {
        case 'bypass':
          return String(eq.band);
        case 'freq':
          return readTextOrPreview(
            3,
            eq.band,
            2,
            (n) => formatFreqText(normToLog(n, MIN_FREQ_HZ, MAX_FREQ_HZ)),
            defaultFreqNorms[eq.band - 1],
          );
        case 'gain':
          return readTextOrPreview(
            3,
            eq.band,
            3,
            (n) => {
              const g = normToLin(n, -18, 18);
              return `${g > 0.05 ? '+' : ''}${g.toFixed(1)}`;
            },
            0.5,
          );
        case 'q':
          return readTextOrPreview(
            3,
            eq.band,
            4,
            (n) => normToLog(n, MIN_Q, MAX_Q).toFixed(2),
            0.35,
          );
        case 'type': {
          const entry = readWmsd(3, eq.band, 5);
          if (entry?.ok && entry.text.trim()) return entry.text.trim();
          const idx = clamp(Math.round(readStateNorm(3, eq.band, 5, 0, 3) * 3), 0, 3);
          return EQ_TYPE_LABELS[idx];
        }
      }
    }

    switch (key) {
      case 'Input Name':
      case 'PARAM_NAME':
        return strip.name;
      case 'Channel Header':
      case 'Aux Header':
      case 'MTX Header':
      case 'MTX Header Middle':
        return `${stripShortNumber(strip.id)} ${strip.name}`;
      case 'LTNC Rack':
      case 'PARAM_LATENCY_VALUE': {
        const raw = readWmsd(10, -1, 4);
        if (raw?.ok) {
          const n = readNum(raw, 0);
          return String(Math.round(n));
        }
        return '0';
      }
      case 'Processing Group':
      case 'PARAM_PROCESSING_GROUP': {
        const raw = readWmsd(10, -1, 3);
        return raw?.text?.trim() || 'A';
      }
      case 'Input VU Mono':
      case 'Input VU Left':
        return formatMeterPeakText(meterSnap?.inL);
      case 'Input VU Right':
        return formatMeterPeakText(meterSnap?.inR);
      case 'Output Main VU Mono':
      case 'Output Main VU Left':
        return formatMeterPeakText(meterSnap?.dbL);
      case 'Output Main VU Right':
        return formatMeterPeakText(meterSnap?.dbR);
      case 'A Gain L':
      case 'B Gain L':
        return strip.input?.preamp_gain_l !== undefined && strip.input?.preamp_gain_l !== null
          ? formatTrimGainDb(strip.input.preamp_gain_l)
          : '';
      case 'A Gain R':
      case 'B Gain R':
        return strip.input?.preamp_gain_r !== undefined && strip.input?.preamp_gain_r !== null
          ? formatTrimGainDb(strip.input.preamp_gain_r)
          : '';
      case 'Trim L':
        return formatTrimGainDb(strip.input?.trim_l ?? 0);
      case 'Trim R':
        return formatTrimGainDb(strip.input?.trim_r ?? 0);
      case 'Input Fader':
        return formatLv1Db(strip.input_fader_db ?? strip.input?.trim_l ?? 0);
      case 'IN Delay Time L': {
        const entry = readWmsd(0, -1, 10, 0);
        if (entry?.text) return entry.text.replace(/\s*ms$/i, '');
        return `${readNum(entry, 0).toFixed(1)}`;
      }
      case 'IN Delay Time R': {
        const entry = readWmsd(0, -1, 10, 1);
        if (entry?.text) return entry.text.replace(/\s*ms$/i, '');
        return `${readNum(entry, 0).toFixed(1)}`;
      }
      case 'HP Freq':
        return readTextOrPreview(1, 2, 2, (n) => formatFreqText(normToLog(n, MIN_FREQ_HZ, MAX_FREQ_HZ)), 0.22);
      case 'LP Freq':
        return readTextOrPreview(1, 1, 2, (n) => formatFreqText(normToLog(n, MIN_FREQ_HZ, MAX_FREQ_HZ)), 0.96);
      case 'Gate EXP': {
        const entry = readWmsd(2, 1, 2);
        if (entry?.ok && entry.text.trim()) return entry.text.trim();
        return readBool(entry) ? 'Exp' : 'T Gate';
      }
      case 'Gate Thresh':
        return readTextOrPreview(2, 1, 3, (n) => normToLin(n, -144, 0).toFixed(1), 0.5);
      case 'Gate Floor':
        return readTextOrPreview(
          2,
          1,
          4,
          (n) => {
            const floor = normToLin(n, -144, 0);
            return floor <= -140 ? '-Inf' : floor.toFixed(1);
          },
          0.5,
        );
      case 'Comp Thresh':
        return readTextOrPreview(2, 2, 3, (n) => normToLin(n, -48, 0).toFixed(1), 0.7);
      case 'Comp Ratio':
        return readTextOrPreview(2, 2, 4, (n) => normToLog(n, 1, 20).toFixed(2), 0.28);
      case 'Comp Knee': {
        const entry = readWmsd(2, 2, 9);
        if (entry?.ok && entry.text.trim()) return entry.text.trim();
        return COMP_KNEE_LABELS[clamp(Math.round(readStateNorm(2, 2, 9, 0.5, 2) * 2), 0, 2)];
      }
      case 'Limiter Thresh':
        return readTextOrPreview(2, 3, 3, (n) => normToLin(n, -48, 0).toFixed(1), 0.93);
      case 'Leveler Thresh':
        return readTextOrPreview(2, 4, 3, (n) => normToLin(n, -50, 0).toFixed(1), 0.6);
      case 'DeEsser Thresh':
        return readTextOrPreview(2, 5, 3, (n) => normToLin(n, -60, 0).toFixed(1), 0.6);
      case 'DeEsser Freq':
        return readTextOrPreview(2, 5, 14, (n) => formatFreqText(normToLog(n, 1000, 16000)), 0.6);
      case 'DeEsser Type': {
        const entry = readWmsd(2, 5, 16);
        if (entry?.ok && entry.text.trim()) return entry.text.trim();
        return readBool(entry) ? 'Bell' : 'Shelf';
      }
      case 'DYN Gain':
        return readTextOrPreview(
          2,
          0,
          10,
          (n) => {
            const g = normToLin(n, -18, 18);
            return `${g > 0.05 ? '+' : ''}${g.toFixed(1)}`;
          },
          0.5,
        );
      case 'Output Fader':
        return formatLv1Db(strip.fader_db);
      case 'Pan':
      case 'Pan Arc':
        return formatPanText(strip.pan);
      case 'Output Show List':
        return outputListOpen ? 'Close' : 'Direct';
      case 'Input Show List':
        return inputListOpen ? 'Close' : 'List';
      case 'Input Local Left':
      case 'PARAM_INPUT_LOCAL_LEFT': {
        const bank: 0 | 1 = strip.input?.bank === 1 ? 1 : 0;
        return formatInputShortLabel(patch, strip.id, bank, 0);
      }
      case 'Input Local Right':
      case 'PARAM_INPUT_LOCAL_RIGHT': {
        const bank: 0 | 1 = strip.input?.bank === 1 ? 1 : 0;
        return formatInputShortLabel(patch, strip.id, bank, 1);
      }
      case 'SideChainPopup':
      case 'PARAM_PLUGINS_SIDE_CHAIN': {
        const slot = ctx.selectedPluginSlot ?? 0;
        return `SideChain Key: ${formatSideChainLabel(patch, allStrips, strip.id, slot)}`;
      }
      case 'TB L/R':
      case 'Output LR': {
        const name = routeTargets.mains.find((m) => m.id.track_type === 3)?.name;
        return name || 'LR';
      }
      case 'TB C':
      case 'Output C': {
        const name = routeTargets.mains.find((m) => m.id.track_type === 4)?.name;
        return name || 'Center';
      }
      case 'TB M':
      case 'Output M': {
        const name = routeTargets.mains.find((m) => m.id.track_type === 5)?.name;
        return name || 'Mono';
      }
      case 'Input Alternate':
      case 'PARAM_CUE_ALTERNATE_TRACK': {
        const alt = globalControls?.cue?.alternate_track;
        if (!alt) return 'None';
        const match = allStrips.find(
          (s) => s.id.track_type === alt.track_type && s.id.index === alt.index,
        );
        return match?.name || `Ch ${alt.index + 1}`;
      }
      default: {
        const mGrp = key.match(/^(?:Output|TB) Group (\d+)$/);
        if (mGrp) {
          const idx = Number(mGrp[1]) - 1;
          return routeTargets.groups.find((g) => g.id.index === idx)?.name ?? '';
        }
        const mMtx = key.match(/^(?:Output Matrix|TB MTX) (\d+)$/);
        if (mMtx) {
          const idx = Number(mMtx[1]) - 1;
          return routeTargets.matrices.find((m) => m.id.index === idx)?.name ?? '';
        }
        return '';
      }
    }
  };

  const setValue = (key: string, val: number): void => {
    const norm = clamp01(val);

    // 1. Batch Aux Send & MTX controllers
    const batch = parseBatchKey(key);
    if (batch) {
      const { base, idx } = batch;
      if (base.startsWith('Aux Send ')) {
        const bus = eligibleBusBySlot.get(idx);
        if (!bus) return;
        const st = sendByAuxIndex.get(bus.aux_index);
        if (base === 'Aux Send OnOff') {
          if (tt === 8) {
            const live = readWmsd(5, bus.aux_index, 0);
            const curOn = live?.ok ? readBool(live) : Boolean(st?.on);
            writeWmsd(5, bus.aux_index, 0, curOn ? 0 : 1, 0);
            return;
          }
          onOp({ op: 'set_send_on', track: strip.id, aux_index: bus.aux_index, on: !st?.on });
          return;
        }
        if (base === 'Aux Send Gain GUI') {
          onOp({ op: 'set_send_level', track: strip.id, aux_index: bus.aux_index, db: normToDb(norm) });
          return;
        }
        if (base === 'Aux Send Source') {
          const nextTap = clamp(Math.round(norm * 3), 0, 3);
          writeWmsd(5, bus.aux_index, 8, nextTap, 0);
          return;
        }
        if (base === 'Aux Send Pan' || base === 'Aux Send PanArc') {
          onOp({
            op: 'set_send_pan',
            track: strip.id,
            aux_index: bus.aux_index,
            pan: Math.round(normToLin(norm, -1, 1) * 100) / 100,
          });
          return;
        }
        return;
      }

      if (base.startsWith('MTX ')) {
        if (base === 'MTX Mute') {
          const mx = mtxBySlot.get(idx);
          onOp({ op: 'set_matrix_input_bypass', track: strip.id, slot: idx, bypass: !mx?.bypass });
          return;
        }
        if (base === 'MTX IN') {
          onOp({ op: 'set_matrix_input_gain', track: strip.id, slot: idx, db: normToDb(norm) });
          return;
        }
        return;
      }
    }

    // 2. EQ Band 1..4 (write native mode=0 Absolute state)
    const eq = parseEqKey(key);
    if (eq) {
      switch (eq.field) {
        case 'bypass':
          writeWmsd(3, eq.band, 1, norm >= 0.5 ? 1 : 0, 0);
          return;
        case 'freq':
          writeStateNorm(3, eq.band, 2, norm);
          return;
        case 'gain':
          writeStateNorm(3, eq.band, 3, norm);
          return;
        case 'q':
          writeStateNorm(3, eq.band, 4, norm);
          return;
        case 'type':
          writeStateNorm(3, eq.band, 5, norm, 3);
          return;
      }
    }

    // 3. Routing toggles
    const dst = resolveRouteTarget(key);
    if (dst) {
      const assigned = activeRouteKeys.has(routeKey(strip.id, dst));
      onOp({ op: 'set_internal_route', src: strip.id, dst, assigned: !assigned });
      return;
    }

    // 4. Static channel controls & ParamXML aliases
    switch (key) {
      case 'Aux Channels Choose':
      case 'PARAM_AUX_SEND_CHANNELS_CHOOSE':
        onSetAuxPage(clamp(Math.round(norm * 3), 0, 3));
        return;
      case 'HidePluginView':
      case 'PARAM_PLUGINS_VIEW_HIDE':
        onClosePluginView();
        return;
      case 'UndockButton':
      case 'PARAM_PLUGINS_UNDOCK':
        onUndockPlugin?.();
        return;
      case 'Output Show List':
      case 'PARAM_OUTPUT_LIST_EXPAND':
        onToggleOutputList();
        return;
      case 'Input Show List':
      case 'PARAM_INPUT_LIST_EXPAND':
        onToggleInputList();
        return;
      case 'Map Fader To In Gain':
      case 'PARAM_INPUT_MAP_FADER_TO_IN_GAIN':
        // Strictly web-local Mix Buss flip: NEVER writes group=0 cid=21!
        onToggleMixBuss();
        return;

      // Input Section
      case 'IN Bank':
      case 'PARAM_INPUT_CHOOSE_BANK':
        onOp({ op: 'set_input_bank', track: strip.id, bank: norm >= 0.5 ? 1 : 0 });
        return;
      case 'Stereo Link':
      case 'PARAM_INPUT_STEREO_LINK_L_R':
        writeWmsd(0, -1, 6, norm >= 0.5 ? 1 : 0, 0);
        return;
      case 'Polarity L':
      case 'PARAM_INPUT_PHASE_ONOFF_L':
        onOp({ op: 'set_polarity', track: strip.id, leg: 0, inverted: norm >= 0.5 });
        return;
      case 'Polarity R':
      case 'PARAM_INPUT_PHASE_ONOFF_R':
        onOp({ op: 'set_polarity', track: strip.id, leg: 1, inverted: norm >= 0.5 });
        return;
      case 'A Phantom 48V L':
      case 'B Phantom 48V L':
        onOp({ op: 'set_phantom', track: strip.id, leg: 0, enabled: norm >= 0.5 });
        return;
      case 'A Phantom 48V R':
      case 'B Phantom 48V R':
        onOp({ op: 'set_phantom', track: strip.id, leg: 1, enabled: norm >= 0.5 });
        return;
      case 'A Gain L':
      case 'B Gain L':
        onOp({
          op: 'set_preamp_gain',
          track: strip.id,
          leg: 0,
          db: Math.round(normToLin(norm, 0, 60) * 2) / 2,
        });
        return;
      case 'A Gain R':
      case 'B Gain R':
        onOp({
          op: 'set_preamp_gain',
          track: strip.id,
          leg: 1,
          db: Math.round(normToLin(norm, 0, 60) * 2) / 2,
        });
        return;
      case 'Trim L':
      case 'PARAM_INPUT_DIGITAL_TRIM_L':
        onOp({ op: 'set_trim', track: strip.id, leg: 0, db: normToDb(norm) });
        return;
      case 'Trim R':
      case 'PARAM_INPUT_DIGITAL_TRIM_R':
        onOp({ op: 'set_trim', track: strip.id, leg: 1, db: normToDb(norm) });
        return;
      case 'Input Fader':
      case 'PARAM_INPUT_DIGITAL_TRIM':
        onOp({ op: 'set_input_fader', track: strip.id, db: normToDb(norm) });
        return;
      case 'A Local L':
        writeWmsd(0, 0, 18, norm >= 0.5 ? 1 : 0, 0, 0);
        return;
      case 'A Local R':
        writeWmsd(0, 0, 18, norm >= 0.5 ? 1 : 0, 0, 1);
        return;
      case 'B Local L':
        writeWmsd(0, 1, 18, norm >= 0.5 ? 1 : 0, 0, 0);
        return;
      case 'B Local R':
        writeWmsd(0, 1, 18, norm >= 0.5 ? 1 : 0, 0, 1);
        return;
      case 'IN Delay L':
      case 'PARAM_INPUT_DELAY_ONOFF_L':
        writeWmsd(0, -1, 9, norm >= 0.5 ? 1 : 0, 0, 0);
        return;
      case 'IN Delay R':
      case 'PARAM_INPUT_DELAY_ONOFF_R':
        writeWmsd(0, -1, 9, norm >= 0.5 ? 1 : 0, 0, 1);
        return;
      case 'IN Delay Time L':
      case 'PARAM_INPUT_DELAY_TIME_L':
        writeWmsd(0, -1, 10, Math.round(normToLin(norm, 0, 100) * 10) / 10, 3, 0);
        return;
      case 'IN Delay Time R':
      case 'PARAM_INPUT_DELAY_TIME_R':
        writeWmsd(0, -1, 10, Math.round(normToLin(norm, 0, 100) * 10) / 10, 3, 1);
        return;
      // Filter Section (native mode=0 Absolute state)
      case 'HP Bypass':
      case 'PARAM_FILTER_HP_BYPASS_L':
        writeWmsd(1, 2, 1, norm >= 0.5 ? 1 : 0, 0);
        return;
      case 'HP Freq':
      case 'PARAM_FILTER_HP_FREQ_L':
        writeStateNorm(1, 2, 2, norm);
        return;
      case 'LP Bypass':
      case 'PARAM_FILTER_LP_BYPASS_L':
        writeWmsd(1, 1, 1, norm >= 0.5 ? 1 : 0, 0);
        return;
      case 'LP Freq':
      case 'PARAM_FILTER_LP_FREQ_L':
        writeStateNorm(1, 1, 2, norm);
        return;

      // Dynamics Section (native mode=0 Absolute state)
      case 'Gate Bypass':
      case 'PARAM_DYN_GATE_BYPASS':
        writeWmsd(2, 1, 1, norm >= 0.5 ? 1 : 0, 0);
        return;
      case 'Gate EXP':
      case 'PARAM_DYN_GATE_EXP':
        writeWmsd(2, 1, 2, norm >= 0.5 ? 1 : 0, 0);
        return;
      case 'Gate Thresh':
      case 'PARAM_DYN_GATE_THRESH':
        writeStateNorm(2, 1, 3, norm);
        return;
      case 'Gate Floor':
      case 'PARAM_DYN_GATE_FLOOR':
        writeStateNorm(2, 1, 4, norm);
        return;
      case 'Comp Bypass':
      case 'PARAM_DYN_COMP_BYPASS':
        writeWmsd(2, 2, 1, norm >= 0.5 ? 1 : 0, 0);
        return;
      case 'Comp Thresh':
      case 'PARAM_DYN_COMP_THRESH':
        writeStateNorm(2, 2, 3, norm);
        return;
      case 'Comp Ratio':
      case 'PARAM_DYN_COMP_RATIO':
        writeStateNorm(2, 2, 4, norm);
        return;
      case 'Comp Knee':
      case 'PARAM_DYN_COMP_RATIO_KNEE_TYPE':
        writeStateNorm(2, 2, 9, norm, 2);
        return;
      case 'Limiter Bypass':
      case 'PARAM_DYN_LIMITER_BYPASS':
        writeWmsd(2, 3, 1, norm >= 0.5 ? 1 : 0, 0);
        return;
      case 'Limiter Thresh':
      case 'PARAM_DYN_LIMITER_THRESH':
        writeStateNorm(2, 3, 3, norm);
        return;
      case 'Leveler Bypass':
      case 'PARAM_DYN_LEVELER_BYPASS':
        writeWmsd(2, 4, 1, norm >= 0.5 ? 1 : 0, 0);
        return;
      case 'Leveler Thresh':
      case 'PARAM_DYN_LEVELER_THRESH':
        writeStateNorm(2, 4, 3, norm);
        return;
      case 'DeEsser Bypass':
      case 'PARAM_DYN_DEESSER_BYPASS':
        writeWmsd(2, 5, 1, norm >= 0.5 ? 1 : 0, 0);
        return;
      case 'DeEsser Thresh':
      case 'PARAM_DYN_DEESSER_THRESH':
        writeStateNorm(2, 5, 3, norm);
        return;
      case 'DeEsser Freq':
      case 'PARAM_DYN_DEESSER_EQ_FREQ':
        writeStateNorm(2, 5, 14, norm);
        return;
      case 'DeEsser Type':
      case 'PARAM_DYN_DEESSER_EQ_TYPE':
        writeStateNorm(2, 5, 16, norm, 1);
        return;
      case 'DYN Gain':
      case 'PARAM_DYN_MASTER_MAKEUP':
        writeStateNorm(2, 0, 10, norm);
        return;

      // EQ Link Mode


      // Output Section
      case 'Output Fader':
      case 'PARAM_OUTPUT_GAIN':
        onOp({ op: 'set_fader', track: strip.id, db: normToDb(norm) });
        return;
      case 'Mute':
      case 'PARAM_OUTPUT_MAIN_MUTE':
        onOp({ op: 'set_mute', track: strip.id, muted: !strip.mute });
        return;
      case 'Output Main Cue GUI':
      case 'PARAM_OUTPUT_MAIN_CUE_GUI':
      case 'Output Main Solo GUI':
      case 'PARAM_OUTPUT_MAIN_SOLO_GUI':
        onOp({ op: 'set_solo', track: strip.id, solo: !strip.solo });
        return;
      case 'Cue Operation Mode':
      case 'PARAM_CUE_OPERATION_MODE':
        onOp({ op: 'set_cue_operation_mode', mode: norm >= 0.5 ? 1 : 0 });
        return;
      case 'Cue Source Alternate':
      case 'PARAM_CUE_SOURCE_ALTERNATE':
        onOp({ op: 'set_cue_alternate_source', tap: clamp(Math.round(norm * 3), 0, 3) });
        return;
      case 'TB Presets':
      case 'PARAM_TB_PRESET': {
        const nextPreset = clamp(Math.round(norm * 7), 0, 7);
        onOp({ op: 'set_talk_preset', preset: nextPreset });
        scheduleTalkbackAuxRefresh();
        return;
      }
      case 'TB Talk':
      case 'PARAM_TB_TALK': {
        onOp({ op: 'set_talk', active: norm >= 0.5 });
        return;
      }
      case 'Pan':
      case 'Pan Arc':
      case 'PARAM_OUTPUT_BALANCE':
      case 'PARAM_OUTPUT_ROTATE':
        onOp({ op: 'set_pan', track: strip.id, pan: Math.round(normToLin(norm, -1, 1) * 100) / 100 });
        return;
      default: {
        const cueSrc = CUE_SOURCE_BY_KEY.get(key);
        if (cueSrc) {
          onOp({
            op: 'set_cue_source_by_category',
            category: cueSrc.category,
            tap: clamp(Math.round(norm * 3), 0, 3),
          });
          return;
        }
        const direct = resolveDirectSpec(key);
        if (direct) {
          if (direct.kind === 'momentary') {
            writeWmsd(direct.group, direct.secType, direct.cid, 1, 0, direct.secIdx);
            if (direct.refreshTalkbackAux) {
              scheduleTalkbackAuxRefresh();
            }
            return;
          }
          if (direct.kind === 'radio') {
            const maxS = Math.max(1, direct.maxState ?? 1);
            const nextState = clamp(Math.round(norm * maxS), 0, maxS);
            writeWmsd(direct.group, direct.secType, direct.cid, nextState, 0, direct.secIdx);
            return;
          }
          writeWmsd(direct.group, direct.secType, direct.cid, norm >= 0.5 ? 1 : 0, 0, direct.secIdx);
        }
        return;
      }
    }
  };

  return {
    // Declare every disambiguated batch key & known channel control as owned so
    // Renderer.tsx's paramBridge never collapses Aux Send #0..#7 onto a single PARAM_*.
    hasParam(key: string): boolean {
      if (parseBatchKey(key)) return true;
      if (parseEqKey(key)) return true;
      if (resolveRouteTarget(key)) return true;
      return true;
    },

    getValue,
    getDisplay,
    setValue,

    beginGesture(names: string[]): void {
      if (!wmsdStore) return;
      const addrs = names.map(resolveWmsdAddr).filter((a): a is WmsdAddr => a !== null);
      if (addrs.length > 0) wmsdStore.beginGesture(addrs);
    },

    endGesture(names: string[]): void {
      if (!wmsdStore) return;
      const addrs = names.map(resolveWmsdAddr).filter((a): a is WmsdAddr => a !== null);
      if (addrs.length > 0) wmsdStore.endGesture(addrs);
    },

    scheduleReconcile(names: string[]): void {
      if (!wmsdStore) return;
      const addrs = names.map(resolveWmsdAddr).filter((a): a is WmsdAddr => a !== null);
      if (addrs.length > 0) wmsdStore.scheduleReconcile(addrs);
    },

    getDisplayFormat(key: string) {
      if (!wmsdStore) return undefined;
      const addr = resolveWmsdAddr(key);
      return addr ? wmsdStore.getDisplayFormat(addr) : undefined;
    },

    isPttLatch(key: string): boolean {
      return key === 'TB Talk' || key === 'PARAM_TB_TALK';
    },

    isVisible(key: string): boolean {
      const batch = parseBatchKey(key);
      if (batch) {
        const { base, idx } = batch;
        if (base.startsWith('Aux Send ')) {
          const bus = eligibleBusBySlot.get(idx);
          if (!bus) return false;
          if ((base === 'Aux Send Pan' || base === 'Aux Send PanArc') && bus.channels < 2) {
            return false;
          }
          return true;
        }
        if (base.startsWith('MTX ')) {
          return mtxBySlot.has(idx) || idx < 12;
        }
      }

      // Hide preamp controls on non-input/non-talkback tracks without preamp hardware state
      if (
        tt !== 0 &&
        tt !== 8 &&
        (key === 'IN Bank' ||
          key.startsWith('A Gain') ||
          key.startsWith('B Gain') ||
          key.startsWith('Input Gain Graph') ||
          key.startsWith('A Phantom') ||
          key.startsWith('B Phantom') ||
          key.startsWith('A Local') ||
          key.startsWith('B Local')) &&
        strip.input?.preamp_gain_l === undefined &&
        strip.input?.bank === undefined
      ) {
        return false;
      }

      // Hide Solo text button so Cue headphone button (same rect) renders cleanly as in LV1 default
      if (key === 'Output Main Solo GUI' || key === 'PARAM_OUTPUT_MAIN_SOLO_GUI') {
        return false;
      }

      // Hide desktop-only inline list remove / NX overlay controls (patch managed via IoPatchMenu & Patch page)
      if (
        key === 'Input List Remove' ||
        key === 'Input List MTX DCA' ||
        key === 'Disable NX Overlay'
      ) {
        return false;
      }

      // Keep Group 1..16, Matrix 1..8, DCA 1..16 visible (dimmed via isDisabled when absent)
      // matching LV1's fixed output routing grid; only hide absent LR/C/M on non-applicable buses.
      if (
        key === 'Output LR' ||
        key === 'Output C' ||
        key === 'Output M' ||
        key === 'TB L/R' ||
        key === 'TB C' ||
        key === 'TB M'
      ) {
        return resolveRouteTarget(key) !== null;
      }

      return true;
    },

    isDisabled(key: string): boolean {
      const batch = parseBatchKey(key);
      if (batch && batch.base.startsWith('Aux Send ')) {
        return !eligibleBusBySlot.has(batch.idx);
      }
      if (
        /^(?:Output|TB) Group \d+$/.test(key) ||
        /^(?:Output Matrix|TB MTX) \d+$/.test(key) ||
        /^Output DCA \d+$/.test(key)
      ) {
        return resolveRouteTarget(key) === null;
      }
      // Disable preamp controls on channels / legs without a live hardware preamp patched
      const hasPreampL =
        strip.input?.preamp_gain_l !== undefined && strip.input?.preamp_gain_l !== null;
      const hasPreampR =
        strip.input?.preamp_gain_r !== undefined && strip.input?.preamp_gain_r !== null;
      if (
        key === 'A Local L' ||
        key === 'B Local L' ||
        key === 'A Gain L' ||
        key === 'B Gain L' ||
        key === 'Input Gain Graph L A' ||
        key === 'Input Gain Graph L B' ||
        key === 'A Phantom 48V L' ||
        key === 'B Phantom 48V L'
      ) {
        return !hasPreampL;
      }
      if (
        key === 'A Local R' ||
        key === 'B Local R' ||
        key === 'A Gain R' ||
        key === 'B Gain R' ||
        key === 'Input Gain Graph R A' ||
        key === 'Input Gain Graph R B' ||
        key === 'A Phantom 48V R' ||
        key === 'B Phantom 48V R'
      ) {
        return !hasPreampR;
      }
      // Bus mono/stereo format buttons reflect live track width as read-only indicators
      if (key === 'Channel Format' || key === 'Channel Config') {
        return true;
      }
      return false;
    },

    getMenuItems(key: string): string[] {
      if (key === 'Input Alternate' || key === 'PARAM_CUE_ALTERNATE_TRACK') {
        return ['None', ...alternateTrackOptions.map((s) => s.name || `Ch ${s.id.index + 1}`)];
      }
      return [];
    },

    getMeter(key: string): number {
      if (!meterSnap) return 0;
      switch (key) {
        case 'Input VU Mono':
        case 'Input VU Left':
        case 'Input VU Mono Long':
        case 'Input VU Left Long':
        case 'MTX VU Mono':
        case 'MTX VU Left':
          return meterDbToRatio(meterSnap.inL);
        case 'Input VU Right':
        case 'Input VU Right Long':
        case 'MTX VU Right':
          return meterDbToRatio(meterSnap.inR);
        case 'Output Main VU Mono':
        case 'Output Main VU Left':
          return meterDbToRatio(meterSnap.dbL);
        case 'Output Main VU Right':
          return meterDbToRatio(meterSnap.dbR);
        case 'DYN In VU':
          return meterDbToRatio(
            strip.channels >= 2 ? Math.max(meterSnap.inL, meterSnap.inR) : meterSnap.inL,
          );
        case 'DYN GATE VU':
          return grDbToNorm(meterSnap.gateGr);
        case 'DYN Comp VU':
          return grDbToNorm(meterSnap.compGr);
        default:
          return 0;
      }
    },

    onAction(key: string, payload?: unknown): void {
      if (key === 'Input Name' && payload && typeof payload === 'object' && 'text' in payload) {
        const nextName = String((payload as { text?: unknown }).text ?? '').trim();
        if (nextName && nextName !== strip.name) {
          onOp({ op: 'set_strip_name', track: strip.id, name: nextName });
        }
        return;
      }
      if (
        (key === 'Input Alternate' || key === 'PARAM_CUE_ALTERNATE_TRACK') &&
        payload &&
        typeof payload === 'object' &&
        'index' in payload
      ) {
        const idx = Number((payload as { index?: unknown }).index);
        if (idx === 0) {
          onOp({ op: 'set_cue_alternate_track', track: null });
        } else if (Number.isInteger(idx) && idx >= 1 && idx <= alternateTrackOptions.length) {
          onOp({ op: 'set_cue_alternate_track', track: alternateTrackOptions[idx - 1].id });
        }
      }
    },
  };
}
