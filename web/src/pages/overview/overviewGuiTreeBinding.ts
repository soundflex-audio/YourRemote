import {
  dbToNorm,
  formatLv1Db,
  formatPeakDb,
  formatTrimGainDb,
  getContrastText,
  getLv1PaletteColor,
  meterDbToRatio,
  normToDb,
} from '../../faderCurve';
import type { GuiTreeBinding } from '../../guitree';
import {
  routeKey,
  stripShortNumber,
  trackKey,
  type AuxBusInfo,
  type MeterExtReading,
  type MeterReading,
  type MixerOp,
  type PatchSnapshot,
  type RouteTargets,
  type StripState,
  type TrackId,
  type WmsdAddr,
} from '../../types';
import { formatInputShortLabel } from '../../patch/patchModel';
import type { WmsdCachedValue, WmsdClientStore } from '../../wmsdClient';

const MIN_FREQ_HZ = 16;
const MAX_FREQ_HZ = 21357;

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v: number): number {
  return clamp(v, 0, 1);
}

function logToNorm(val: number, min: number, max: number): number {
  return clamp01(Math.log(clamp(val, min, max) / min) / Math.log(max / min));
}

function normToLog(norm: number, min: number, max: number): number {
  return min * Math.pow(max / min, clamp01(norm));
}

function linToNorm(val: number, min: number, max: number): number {
  if (max <= min) return 0;
  return clamp01((clamp(val, min, max) - min) / (max - min));
}

function normToLin(norm: number, min: number, max: number): number {
  return min + clamp01(norm) * (max - min);
}

function readBool(entry: WmsdCachedValue | undefined): boolean {
  if (!entry || !entry.ok) return false;
  if (entry.value >= 0.5) return true;
  const txt = entry.text.trim().toLowerCase();
  return txt === 'on' || txt === 'in' || txt === 'true';
}

function readNum(entry: WmsdCachedValue | undefined, fallback: number): number {
  if (!entry || !entry.ok) return fallback;
  if (Number.isFinite(entry.value) && entry.text.trim() === '') return entry.value;
  if (entry.text.trim() !== '') {
    const p = Number.parseFloat(entry.text.trim());
    if (Number.isFinite(p)) return p;
  }
  return Number.isFinite(entry.value) ? entry.value : fallback;
}

function grDbToNorm(grDb: number | undefined): number {
  if (grDb === undefined || !Number.isFinite(grDb)) return 0;
  return clamp01(Math.abs(grDb) / 30);
}

export interface OverviewBindingContext {
  strip: StripState;
  selected: boolean;
  wmsdStore?: WmsdClientStore | null;
  auxBusesForBay?: ReadonlyArray<AuxBusInfo>;
  flippedAux?: AuxBusInfo | null;
  mixBussActive?: boolean;
  routeTargets?: RouteTargets;
  activeRouteKeys?: ReadonlySet<string>;
  patch?: PatchSnapshot;
  muteGroups?: ReadonlyArray<boolean>;
  meterSnap?: MeterExtReading | null;
  /** Fan-out local subscription to 33 Hz live MeterReading updates (zero React re-renders). */
  subscribeStripMeter?: (cb: (m: MeterReading) => void) => () => void;
  /** Optional local View Tab state for `OVVInputMatrix` (0 = Inputs 1-6, 1 = Inputs 7-12). */
  matrixViewTab?: number;
  onMatrixViewTabChange?: (tab: number) => void;
  onOp: (op: MixerOp) => void;
  onSelect?: (trackKeyStr: string) => void;
  onOpenChannel?: (track: TrackId) => void;
  onToggleMixBuss?: (trackKeyStr: string) => void;
}

/**
 * Unified `GuiTreeBinding` covering all official LV1 `Overview.bundle` (`OVV*.bundle`) XML views:
 * - Ch Focus: `OVVInputCh`, `OVVRackCh`, `OVVDynEqCh`, `OVVRouteCh`
 * - Strip Bays: `OVVInput`, `OVVInputIO`, `OVVInputMatrix`, `OVVRack`, `OVVDynEq`, `OVVAux`,
 *   `OVVRoute`, `OVVRouteGroup`, `OVVRouteMain`, `OVVDugan`, `OVVNx`, `OVVFaderDim`
 * - Strip Body: `OVVStripPanel`, `OVVFaderLarge`, `OVVFaderMaster`, `OVVCue`, `OVVEmpty`
 *
 * SAFETY: Strictly blocks any write to `group=0 cid=21` (Mix Buss) and `group=6/9/19`.
 */
export function createOverviewGuiTreeBinding(ctx: OverviewBindingContext): GuiTreeBinding {
  const {
    strip,
    selected,
    wmsdStore,
    auxBusesForBay,
    flippedAux,
    mixBussActive = false,
    routeTargets,
    activeRouteKeys,
    patch,
    meterSnap,
    subscribeStripMeter,
    matrixViewTab = 0,
    onMatrixViewTabChange,
    onOp,
    onSelect,
    onOpenChannel,
  } = ctx;

  const tt = strip.id.track_type;
  const tr = strip.id.index;
  const tk = trackKey(strip.id);
  const isStereo = strip.channels >= 2;
  const isMaster = tt === 3 || tt === 4 || tt === 5;
  const isDca = tt === 8;
  const hasHardwareInput = tt === 0 || tt === 8;
  const hasPreampL = strip.input?.preamp_gain_l !== undefined && strip.input?.preamp_gain_l !== null;
  const hasPreampR = strip.input?.preamp_gain_r !== undefined && strip.input?.preamp_gain_r !== null;
  const activeBank = strip.input?.bank === 1 ? 1 : 0;
  const stripColor = getLv1PaletteColor(strip.color_index);
  const stripTextColor = getContrastText(stripColor);

  // Sends-on-Fader target send (when an Aux bus is flipped onto faders)
  const flippedSend = flippedAux
    ? (strip.sends ?? []).find((s) => s.aux_index === flippedAux.aux_index)
    : undefined;
  const canFlipThisStrip = Boolean(
    flippedAux &&
      (tt === 0 || tt === 1 || tt === 2) &&
      !(tt === flippedAux.track.track_type && tr === flippedAux.track.index),
  );

  const readWmsd = (group: number, secType: number, cid: number, secIdx = -1): WmsdCachedValue | undefined =>
    wmsdStore?.getCachedValue({ tt, track: tr, group, sec_type: secType, sec_idx: secIdx, cid });

  const writeWmsd = (
    group: number,
    secType: number,
    cid: number,
    value: number,
    mode = 0,
    secIdx = -1,
  ): void => {
    if (!wmsdStore) return;
    if (group === 6 || group === 9 || group === 19) return;
    if (group === 0 && cid === 21) return;
    const addr: WmsdAddr = { tt, track: tr, group, sec_type: secType, sec_idx: secIdx, cid };
    void wmsdStore.setValue(addr, value, mode).catch(() => {});
  };

  const readStateNorm = (group: number, secType: number, cid: number, fallback: number, maxStep = 1000): number => {
    const entry = readWmsd(group, secType, cid);
    if (!entry || !entry.ok) return fallback;
    const props = wmsdStore?.getCachedProps({ tt, track: tr, group, sec_type: secType, sec_idx: -1, cid });
    const denom = props?.ok && props.num_steps > 1 ? props.num_steps - 1 : maxStep;
    return clamp01(entry.value / denom);
  };

  const writeStateNorm = (group: number, secType: number, cid: number, norm: number, maxStep = 1000): void => {
    const props = wmsdStore?.getCachedProps({ tt, track: tr, group, sec_type: secType, sec_idx: -1, cid });
    const denom = props?.ok && props.num_steps > 1 ? props.num_steps - 1 : maxStep;
    writeWmsd(group, secType, cid, Math.round(clamp01(norm) * denom), 0);
  };

  const resolveRouteTarget = (key: string): TrackId | null => {
    const mGrp = key.match(/^Route GRP (\d+)$/);
    if (mGrp) {
      const idx = Number.parseInt(mGrp[1], 10) - 1;
      return routeTargets?.groups.find((g) => g.id.index === idx)?.id ?? null;
    }
    const mMtx = key.match(/^Route MTX (\d+)$/);
    if (mMtx) {
      const idx = Number.parseInt(mMtx[1], 10) - 1;
      return routeTargets?.matrices.find((m) => m.id.index === idx)?.id ?? null;
    }
    const mDca = key.match(/^Route DCA (\d+)$/);
    if (mDca) {
      const idx = Number.parseInt(mDca[1], 10) - 1;
      return routeTargets?.dcas.find((d) => d.id.index === idx)?.id ?? null;
    }
    const mMg = key.match(/^Route MuteGRP (\d+)$/);
    if (mMg) {
      const idx = Number.parseInt(mMg[1], 10) - 1;
      return idx >= 0 && idx < 8 ? { track_type: 13, index: idx } : null;
    }
    if (key === 'Route L/R') return routeTargets?.mains.find((m) => m.id.track_type === 3)?.id ?? null;
    if (key === 'Route C') return routeTargets?.mains.find((m) => m.id.track_type === 4)?.id ?? null;
    if (key === 'Route M') return routeTargets?.mains.find((m) => m.id.track_type === 5)?.id ?? null;
    return null;
  };

  const parseEqCh = (key: string): { band: number; field: 'on' | 'freq' | 'gain' | 'q' | 'type' } | null => {
    const mOn = key.match(/^Dyn\/EQ EQ([1-4]) On Off Channel$/);
    if (mOn) return { band: Number(mOn[1]), field: 'on' };
    const mF = key.match(/^Dyn\/EQ EQ([1-4]) Freq Channel$/);
    if (mF) return { band: Number(mF[1]), field: 'freq' };
    const mG = key.match(/^Dyn\/EQ EQ([1-4]) Gain Channel$/);
    if (mG) return { band: Number(mG[1]), field: 'gain' };
    const mParam = key.match(/^PARAM_EQ([1-4])_(FREQ|GAIN|Q|TYPE)(?:_[LR])?$/);
    if (mParam) {
      return {
        band: Number(mParam[1]),
        field: mParam[2].toLowerCase() as 'freq' | 'gain' | 'q' | 'type',
      };
    }
    const mParamOn = key.match(/^PARAM_DYNEQ_EQ([1-4])_ON_OFF$/);
    if (mParamOn) return { band: Number(mParamOn[1]), field: 'on' };
    return null;
  };

  // Current active fader dB (respects Sends-on-Fader & Mix Buss)
  const effectiveFaderDb = canFlipThisStrip
    ? (flippedSend?.level_db ?? -144)
    : mixBussActive && strip.input_fader_db !== undefined
      ? strip.input_fader_db
      : strip.fader_db;

  const getValue = (key: string): number => {
    // 1. Route toggles
    const routeDst = resolveRouteTarget(key);
    if (routeDst) {
      return activeRouteKeys?.has(routeKey(strip.id, routeDst)) ? 1 : 0;
    }

    // 2. EQ Band 1..4 in OVVDynEqCh
    const eq = parseEqCh(key);
    if (eq) {
      const defFreq = [0.25, 0.43, 0.68, 0.87];
      if (eq.field === 'on') return readBool(readWmsd(3, eq.band, 1)) ? 1 : 0;
      if (eq.field === 'freq') return readStateNorm(3, eq.band, 2, defFreq[eq.band - 1]);
      if (eq.field === 'gain') return readStateNorm(3, eq.band, 3, 0.5);
      if (eq.field === 'q') return readStateNorm(3, eq.band, 4, 0.35);
      return readStateNorm(3, eq.band, 5, 0, 3);
    }

    // 3. OVVAux send bypass / selection
    const mAuxByp = key.match(/^Aux Send (\d+) Bypass$/);
    if (mAuxByp) {
      const idx = Number.parseInt(mAuxByp[1], 10) - 1;
      const bus = auxBusesForBay?.[idx];
      if (!bus) return 0;
      const st = (strip.sends ?? []).find((s) => s.aux_index === bus.aux_index);
      return st?.on ? 1 / 6 : 0;
    }
    const mAuxSel = key.match(/^Aux Send (\d+) Selection$/);
    if (mAuxSel) {
      const idx = Number.parseInt(mAuxSel[1], 10) - 1;
      const bus = auxBusesForBay?.[idx];
      return bus && flippedAux?.aux_index === bus.aux_index ? 1 : 0;
    }

    // 4. OVVInputMatrix
    const mMtxG = key.match(/^Mtx Src (\d+) Gain Display$/);
    if (mMtxG) {
      const slot = Number.parseInt(mMtxG[1], 10) - 1;
      const mx = (strip.matrix_inputs ?? []).find((m) => m.slot === slot);
      return dbToNorm(mx?.gain_db ?? -144);
    }
    const mMtxB = key.match(/^Mtx Src (\d+) Bypass Display$/);
    if (mMtxB) {
      const slot = Number.parseInt(mMtxB[1], 10) - 1;
      const mx = (strip.matrix_inputs ?? []).find((m) => m.slot === slot);
      return mx && !mx.bypass ? 1 / 3 : 0;
    }

    switch (key) {
      // Backgrounds (OVVFaderLarge / OVVFaderDim / OVVFaderMaster / OVVInputIO / OVVDugan / OVVNx)
      case 'BG': {
        // 6-frame BG: 0=normal, 1=SoF, 2=MixBuss, 3=selected, 4=selected+SoF, 5=selected+MixBuss
        const baseFrame = canFlipThisStrip ? 1 : mixBussActive ? 2 : 0;
        const frame = selected ? baseFrame + 3 : baseFrame;
        return frame / 5;
      }
      case 'AutoMix BG':
      case 'Nx BG':
        return selected ? 1 : 0;

      // Fader & Pan & Mute & Cue
      case 'Fader':
        return dbToNorm(effectiveFaderDb);
      case 'Fader Ghost':
        return dbToNorm(strip.fader_db);
      case 'Mute':
        return strip.mute ? 0.5 : 0;
      case 'Cue':
      case 'Base Cue':
        return strip.solo ? 1 / 5 : 0;
      case 'Ovv Pan':
      case 'PanArc':
        return linToNorm(strip.pan, -1, 1);

      // StripPanel
      case 'Name':
        return selected ? 1 / 9 : 0;
      case 'DCA Indicator':
      case 'HidLink Indicator':
      case 'AM Indicator':
      case 'Record Indicator':
      case 'RecallSafe Indicator':
      case 'GrpPostFx Indicator':
        return 0;

      // Input (OVVInput & OVVInputCh)
      case 'View Tab':
        return matrixViewTab === 1 ? 1 : 0;
      case 'InSrc L':
      case 'InSrc R':
        return selected ? 1 : 0;
      case 'Main Select C':
      case 'Main Select M':
        return 0;
      case 'Input Flip AB':
        return activeBank;
      case 'Input Mono 48':
      case 'Input Stereo L 48':
        return strip.input?.phantom_l ? 1 : 0;
      case 'Input Stereo R 48':
        return strip.input?.phantom_r ? 1 : 0;
      case 'Input Mono Gain':
      case 'Input Stereo L Gain':
        return linToNorm(strip.input?.preamp_gain_l ?? 0, 0, 60);
      case 'Input Stereo R Gain':
        return linToNorm(strip.input?.preamp_gain_r ?? 0, 0, 60);
      case 'Input Mono Trim':
      case 'Input Stereo L Trim':
        return dbToNorm(strip.input?.trim_l ?? 0);
      case 'Input Stereo R Trim':
        return dbToNorm(strip.input?.trim_r ?? 0);
      case 'Input Mono Lock':
      case 'Input Stereo L Lock':
        return readBool(readWmsd(0, activeBank, 18, 0)) ? 1 : 0;
      case 'Input Stereo R Lock':
        return readBool(readWmsd(0, activeBank, 18, 1)) ? 1 : 0;
      case 'Input Mono Phase':
      case 'Input Stereo L Phase':
        return strip.input?.polarity_l ? 1 : 0;
      case 'Input Stereo R Phase':
        return strip.input?.polarity_r ? 1 : 0;
      case 'Input Stereo Link':
        return readBool(readWmsd(0, -1, 6)) ? 1 : 0;

      // Rack master in/bypass
      case 'Input Rack On Off':
        return readBool(readWmsd(0, -1, 17)) ? 1 : 0;

      // Dyn/EQ switches (OVVDynEq & OVVDynEqCh)
      case 'Dyn/EQ Filter On Off':
      case 'Dyn/EQ Filter On Off Channel':
        return readBool(readWmsd(1, 0, 0)) ? 1 : 0;
      case 'Dyn/EQ Dyn On Off':
      case 'Dyn/EQ Dyn On Off Channel':
        return readBool(readWmsd(2, 0, 0)) ? 1 : 0;
      case 'Dyn/EQ Gate On Off':
      case 'Dyn/EQ Gate On Off Channel':
        return readBool(readWmsd(2, 1, 1)) ? 1 : 0;
      case 'Dyn/EQ Comp On Off':
      case 'Dyn/EQ Comp On Off Channel':
        return readBool(readWmsd(2, 2, 1)) ? 1 : 0;
      case 'Dyn/EQ Limiter On Off':
      case 'Dyn/EQ Limiter On Off Channel':
        return readBool(readWmsd(2, 3, 1)) ? 1 : 0;
      case 'Dyn/EQ Leveler On Off':
      case 'Dyn/EQ Leveler On Off Channel':
        return readBool(readWmsd(2, 4, 1)) ? 1 : 0;
      case 'Dyn/EQ Deesser On Off':
      case 'Dyn/EQ Deesser On Off Channel':
        return readBool(readWmsd(2, 5, 1)) ? 1 : 0;
      case 'Dyn/EQ EQ On Off':
      case 'Dyn/EQ EQ On Off Channel':
        return readBool(readWmsd(3, 0, 0)) ? 1 : 0;
      case 'Dyn/EQ Link Mode Channel':
        return readBool(readWmsd(3, 0, 7)) ? 1 : 0;
      case 'Dyn/EQ Hpf OnOff L Channel':
        return readBool(readWmsd(1, 2, 1)) ? 1 : 0;
      case 'Dyn/EQ Hpf Freq L Channel':
        return readStateNorm(1, 2, 2, 0.22);
      case 'Dyn/EQ Lpf OnOff L Channel':
        return readBool(readWmsd(1, 1, 1)) ? 1 : 0;
      case 'Dyn/EQ Lpf Freq':
        return readStateNorm(1, 1, 2, 0.96);
      case 'Dyn/EQ Gate Thresh Channel':
        return readStateNorm(2, 1, 3, 0.12);
      case 'Dyn/EQ Gate Exp Channel':
        return readBool(readWmsd(2, 1, 2)) ? 1 : 0;
      case 'Dyn/EQ Comp Thresh Channel':
        return readStateNorm(2, 2, 3, 0.6);
      case 'Dyn/EQ Comp Ratio Channel':
        return readStateNorm(2, 2, 8, 0.15);
      case 'Dyn/EQ Comp MakeUp Channel':
        return readStateNorm(2, 0, 10, 0.5);
      case 'Dyn/EQ Limiter Thresh Channel':
        return readStateNorm(2, 3, 3, 0.93);
      case 'Dyn/EQ Leveler Thresh Channel':
        return readStateNorm(2, 4, 3, 0.6);
      case 'Dyn/EQ Deesser Thresh Channel':
        return readStateNorm(2, 5, 3, 0.6);
      case 'Dyn/EQ Deesser Freq Channel':
        return readStateNorm(2, 5, 14, 0.6);

      // Dugan AutoMix (group=4 slot / Dugan params)
      case 'AutoMix Bypass':
        return readBool(readWmsd(2, 6, 0)) ? 1 : 0;
      case 'AutoMix Weight':
        return readStateNorm(2, 6, 1, 0.667);
      case 'AutoMix Override':
        return readBool(readWmsd(2, 6, 2)) ? 1 : 0;
      case 'AutoMix AutoMan':
        return readBool(readWmsd(2, 6, 3)) ? 1 : 0;
      case 'AutoMix Group': {
        const g = Math.round(readNum(readWmsd(2, 6, 4), 0));
        return clamp(g, 0, 2) / 2;
      }

      default:
        return 0;
    }
  };

  const getDisplay = (key: string): string => {
    const eq = parseEqCh(key);
    if (eq) {
      if (eq.field === 'freq') {
        const e = readWmsd(3, eq.band, 2);
        return e?.ok && e.text ? e.text : `${Math.round(normToLog(getValue(key), MIN_FREQ_HZ, MAX_FREQ_HZ))}`;
      }
      if (eq.field === 'gain') {
        const e = readWmsd(3, eq.band, 3);
        return e?.ok && e.text ? e.text : normToLin(getValue(key), -18, 18).toFixed(1);
      }
    }

    switch (key) {
      case 'Name':
        return strip.name;
      case 'InSrc L':
        if (!hasHardwareInput) return '';
        return patch
          ? formatInputShortLabel(patch, strip.id, activeBank, 0)
          : activeBank === 1
            ? 'IN B'
            : 'IN A';
      case 'InSrc R':
        if (!hasHardwareInput || !isStereo) return '';
        return patch ? formatInputShortLabel(patch, strip.id, activeBank, 1) : 'None';
      case 'Meter L':
      case 'Meter M':
        return formatPeakDb(Math.max(meterSnap?.dbL ?? -144, meterSnap?.dbR ?? -144));
      case 'Channel Number':
      case 'Channel Number bg':
      case 'Base Channel Number':
        return stripShortNumber(strip.id);
      case 'Fader':
        return formatLv1Db(effectiveFaderDb);
      case 'Ovv Pan':
      case 'PanArc': {
        if (Math.abs(strip.pan) < 0.02) return 'C';
        return strip.pan < 0 ? `L${Math.round(-strip.pan * 100)}` : `R${Math.round(strip.pan * 100)}`;
      }
      case 'Input Mono Gain':
      case 'Input Stereo L Gain':
        return hasPreampL ? formatTrimGainDb(strip.input!.preamp_gain_l!) : '';
      case 'Input Stereo R Gain':
        return hasPreampR ? formatTrimGainDb(strip.input!.preamp_gain_r!) : '';
      case 'Input Mono Trim':
      case 'Input Stereo L Trim':
        return formatTrimGainDb(strip.input?.trim_l ?? 0);
      case 'Input Stereo R Trim':
        return formatTrimGainDb(strip.input?.trim_r ?? 0);
      case 'Dyn/EQ Hpf Freq L Channel': {
        const e = readWmsd(1, 2, 2);
        return e?.ok && e.text ? e.text : `${Math.round(normToLog(getValue(key), MIN_FREQ_HZ, MAX_FREQ_HZ))}`;
      }
      case 'Dyn/EQ Lpf Freq': {
        const e = readWmsd(1, 1, 2);
        return e?.ok && e.text ? e.text : `${Math.round(normToLog(getValue(key), MIN_FREQ_HZ, MAX_FREQ_HZ))}`;
      }
      case 'Dyn/EQ Gate Thresh Channel': {
        const e = readWmsd(2, 1, 3);
        return e?.ok && e.text ? e.text : normToLin(getValue(key), -144, 0).toFixed(1);
      }
      case 'Dyn/EQ Gate Exp Channel': {
        const e = readWmsd(2, 1, 2);
        return e?.ok && e.text ? e.text : readBool(e) ? 'Exp' : 'T Gate';
      }
      case 'Dyn/EQ Comp Thresh Channel': {
        const e = readWmsd(2, 2, 3);
        return e?.ok && e.text ? e.text : normToLin(getValue(key), -48, 0).toFixed(1);
      }
      case 'Dyn/EQ Comp Ratio Channel': {
        const e = readWmsd(2, 2, 8);
        return e?.ok && e.text ? e.text : normToLin(getValue(key), 1, 50).toFixed(2);
      }
      case 'Dyn/EQ Comp MakeUp Channel': {
        const e = readWmsd(2, 0, 10);
        return e?.ok && e.text ? e.text : normToLin(getValue(key), -18, 18).toFixed(1);
      }
      case 'Dyn/EQ Limiter Thresh Channel': {
        const e = readWmsd(2, 3, 3);
        return e?.ok && e.text ? e.text : normToLin(getValue(key), -48, 0).toFixed(1);
      }
      case 'Dyn/EQ Leveler Thresh Channel': {
        const e = readWmsd(2, 4, 3);
        return e?.ok && e.text ? e.text : normToLin(getValue(key), -50, 0).toFixed(1);
      }
      case 'Dyn/EQ Deesser Thresh Channel': {
        const e = readWmsd(2, 5, 3);
        return e?.ok && e.text ? e.text : normToLin(getValue(key), -60, 0).toFixed(1);
      }
      case 'Dyn/EQ Deesser Freq Channel': {
        const e = readWmsd(2, 5, 14);
        return e?.ok && e.text ? e.text : `${Math.round(normToLog(getValue(key), 1000, 16000))}`;
      }
      default:
        return '';
    }
  };

  const setValue = (key: string, val: number): void => {
    const norm = clamp01(val);

    // 1. Route toggles
    const routeDst = resolveRouteTarget(key);
    if (routeDst) {
      if (routeDst.track_type === 13) {
        const assigned = Boolean(activeRouteKeys?.has(routeKey(strip.id, routeDst)));
        onOp({ op: 'set_internal_route', src: strip.id, dst: routeDst, assigned: !assigned });
        return;
      }
      const assigned = Boolean(activeRouteKeys?.has(routeKey(strip.id, routeDst)));
      onOp({ op: 'set_internal_route', src: strip.id, dst: routeDst, assigned: !assigned });
      return;
    }

    // 2. EQ Band 1..4 in OVVDynEqCh
    const eq = parseEqCh(key);
    if (eq) {
      if (eq.field === 'on') writeWmsd(3, eq.band, 1, norm >= 0.5 ? 1 : 0, 0);
      else if (eq.field === 'freq') writeStateNorm(3, eq.band, 2, norm);
      else if (eq.field === 'gain') writeStateNorm(3, eq.band, 3, norm);
      else if (eq.field === 'q') writeStateNorm(3, eq.band, 4, norm);
      else writeStateNorm(3, eq.band, 5, norm, 3);
      return;
    }

    switch (key) {
      case 'BG':
      case 'AutoMix BG':
      case 'Nx BG':
      case 'Channel Number':
      case 'Channel Number bg':
      case 'Base Channel Number':
        onSelect?.(tk);
        return;
      case 'Fader': {
        const db = normToDb(norm);
        if (canFlipThisStrip && flippedAux) {
          onOp({ op: 'set_send_level', track: strip.id, aux_index: flippedAux.aux_index, db });
        } else if (mixBussActive) {
          onOp({ op: 'set_input_fader', track: strip.id, db });
        } else {
          onOp({ op: 'set_fader', track: strip.id, db });
        }
        return;
      }
      case 'Mute':
        onOp({ op: 'set_mute', track: strip.id, muted: !strip.mute });
        return;
      case 'Cue':
      case 'Base Cue':
        onOp({ op: 'set_solo', track: strip.id, solo: !strip.solo });
        return;
      case 'Ovv Pan':
      case 'PanArc':
        onOp({ op: 'set_pan', track: strip.id, pan: Math.round(normToLin(norm, -1, 1) * 100) / 100 });
        return;

      // Input
      case 'View Tab':
        onMatrixViewTabChange?.(norm >= 0.5 ? 1 : 0);
        return;
      case 'InSrc L':
      case 'InSrc R':
        onSelect?.(tk);
        onOpenChannel?.(strip.id);
        return;
      case 'Input Flip AB':
        onOp({ op: 'set_input_bank', track: strip.id, bank: norm >= 0.5 ? 1 : 0 });
        return;
      case 'Input Mono 48':
      case 'Input Stereo L 48':
        onOp({ op: 'set_phantom', track: strip.id, leg: 0, enabled: !strip.input?.phantom_l });
        return;
      case 'Input Stereo R 48':
        onOp({ op: 'set_phantom', track: strip.id, leg: 1, enabled: !strip.input?.phantom_r });
        return;
      case 'Input Mono Gain':
      case 'Input Stereo L Gain':
        onOp({ op: 'set_preamp_gain', track: strip.id, leg: 0, db: Math.round(normToLin(norm, 0, 60) * 10) / 10 });
        return;
      case 'Input Stereo R Gain':
        onOp({ op: 'set_preamp_gain', track: strip.id, leg: 1, db: Math.round(normToLin(norm, 0, 60) * 10) / 10 });
        return;
      case 'Input Mono Trim':
      case 'Input Stereo L Trim':
        onOp({ op: 'set_trim', track: strip.id, leg: 0, db: normToDb(norm) });
        return;
      case 'Input Stereo R Trim':
        onOp({ op: 'set_trim', track: strip.id, leg: 1, db: normToDb(norm) });
        return;
      case 'Input Mono Lock':
      case 'Input Stereo L Lock':
        writeWmsd(0, activeBank, 18, readBool(readWmsd(0, activeBank, 18, 0)) ? 0 : 1, 0, 0);
        return;
      case 'Input Stereo R Lock':
        writeWmsd(0, activeBank, 18, readBool(readWmsd(0, activeBank, 18, 1)) ? 0 : 1, 0, 1);
        return;
      case 'Input Mono Phase':
      case 'Input Stereo L Phase':
        onOp({ op: 'set_polarity', track: strip.id, leg: 0, inverted: !strip.input?.polarity_l });
        return;
      case 'Input Stereo R Phase':
        onOp({ op: 'set_polarity', track: strip.id, leg: 1, inverted: !strip.input?.polarity_r });
        return;
      case 'Input Stereo Link':
        writeWmsd(0, -1, 6, readBool(readWmsd(0, -1, 6)) ? 0 : 1, 0);
        return;

      // Rack master in/bypass
      case 'Input Rack On Off':
        writeWmsd(0, -1, 17, readBool(readWmsd(0, -1, 17)) ? 0 : 1, 0);
        return;

      // Dyn/EQ
      case 'Dyn/EQ Filter On Off':
      case 'Dyn/EQ Filter On Off Channel':
        writeWmsd(1, 0, 0, readBool(readWmsd(1, 0, 0)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Dyn On Off':
      case 'Dyn/EQ Dyn On Off Channel':
        writeWmsd(2, 0, 0, readBool(readWmsd(2, 0, 0)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Gate On Off':
      case 'Dyn/EQ Gate On Off Channel':
        writeWmsd(2, 1, 1, readBool(readWmsd(2, 1, 1)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Comp On Off':
      case 'Dyn/EQ Comp On Off Channel':
        writeWmsd(2, 2, 1, readBool(readWmsd(2, 2, 1)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Limiter On Off':
      case 'Dyn/EQ Limiter On Off Channel':
        writeWmsd(2, 3, 1, readBool(readWmsd(2, 3, 1)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Leveler On Off':
      case 'Dyn/EQ Leveler On Off Channel':
        writeWmsd(2, 4, 1, readBool(readWmsd(2, 4, 1)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Deesser On Off':
      case 'Dyn/EQ Deesser On Off Channel':
        writeWmsd(2, 5, 1, readBool(readWmsd(2, 5, 1)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ EQ On Off':
      case 'Dyn/EQ EQ On Off Channel':
        writeWmsd(3, 0, 0, readBool(readWmsd(3, 0, 0)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Link Mode Channel':
        writeWmsd(3, 0, 7, readBool(readWmsd(3, 0, 7)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Hpf OnOff L Channel':
        writeWmsd(1, 2, 1, readBool(readWmsd(1, 2, 1)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Hpf Freq L Channel':
        writeStateNorm(1, 2, 2, norm);
        return;
      case 'Dyn/EQ Lpf OnOff L Channel':
        writeWmsd(1, 1, 1, readBool(readWmsd(1, 1, 1)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Lpf Freq':
        writeStateNorm(1, 1, 2, norm);
        return;
      case 'Dyn/EQ Gate Thresh Channel':
        writeStateNorm(2, 1, 3, norm);
        return;
      case 'Dyn/EQ Gate Exp Channel':
        writeWmsd(2, 1, 2, readBool(readWmsd(2, 1, 2)) ? 0 : 1, 0);
        return;
      case 'Dyn/EQ Comp Thresh Channel':
        writeStateNorm(2, 2, 3, norm);
        return;
      case 'Dyn/EQ Comp Ratio Channel':
        writeStateNorm(2, 2, 8, norm);
        return;
      case 'Dyn/EQ Comp MakeUp Channel':
        writeStateNorm(2, 0, 10, norm);
        return;
      case 'Dyn/EQ Limiter Thresh Channel':
        writeStateNorm(2, 3, 3, norm);
        return;
      case 'Dyn/EQ Leveler Thresh Channel':
        writeStateNorm(2, 4, 3, norm);
        return;
      case 'Dyn/EQ Deesser Thresh Channel':
        writeStateNorm(2, 5, 3, norm);
        return;
      case 'Dyn/EQ Deesser Freq Channel':
        writeStateNorm(2, 5, 14, norm);
        return;

      default:
        break;
    }
  };

  const isVisible = (key: string): boolean => {
    // Mono vs Stereo controls across OVVInput, OVVInputCh, OVVFaderLarge, OVVFaderDim, OVVFaderMaster
    if (isStereo) {
      if (
        key === 'Meter M' ||
        key.startsWith('Input Mono ') ||
        key === 'Fader Ghost' ||
        key === 'Ovv Pan Nx' ||
        key === 'Slots Container Mask' ||
        key === 'Select Channel Label'
      ) {
        return false;
      }
    } else {
      if (
        key === 'Meter L' ||
        key === 'Meter R' ||
        key.startsWith('Input Stereo ') ||
        key === 'InSrc R' ||
        key === 'Route Out R' ||
        key === 'Fader Ghost' ||
        key === 'Ovv Pan Nx' ||
        key === 'Slots Container Mask' ||
        key === 'Select Channel Label'
      ) {
        return false;
      }
    }

    // Show InSrc L on input-capable tracks; show InSrc R on stereo input-capable tracks
    if (key === 'InSrc R') return isStereo && hasHardwareInput;
    if (key === 'InSrc L' && !hasHardwareInput) return false;

    // Hide OVVStripPanel secondary indicator sprites unless active (prevents stacked icon clutter)
    if (
      key === 'DCA Indicator' ||
      key === 'HidLink Indicator' ||
      key === 'AM Indicator' ||
      key === 'Record Indicator' ||
      key === 'RecallSafe Indicator' ||
      key === 'GrpPostFx Indicator' ||
      key === 'Processing Group'
    ) {
      return false;
    }

    // Hide Pan on DCA / Mains or mono-Aux Sends-on-Fader
    if (
      (key === 'Ovv Pan' || key === 'PanArc') &&
      (isDca || isMaster || (Boolean(flippedAux) && (!canFlipThisStrip || (flippedAux?.channels ?? 2) < 2)))
    ) {
      return false;
    }

    // OVVInputMatrix: hide Bypass toggles (SliderAndButton handles click-toggle + drag) and inactive page
    const mMtx = key.match(/^Mtx Src (\d+) (Gain|Bypass)$/);
    if (mMtx) {
      if (mMtx[2] === 'Bypass') return false;
      const slot = Number.parseInt(mMtx[1], 10) - 1;
      if (matrixViewTab === 0 && slot >= 6) return false;
      if (matrixViewTab === 1 && slot < 6) return false;
    }

    // Hide absent Aux Send slots in OVVAux
    const mAux = key.match(/^Aux Send (\d+) /);
    if (mAux) {
      const idx = Number.parseInt(mAux[1], 10) - 1;
      if (!auxBusesForBay || idx >= auxBusesForBay.length) return false;
      // Hide Bypass/Selection layers since SliderAndButton handles interactive bar cleanly
      if (key.endsWith(' Bypass') || key.endsWith(' Selection')) return false;
    }

    // Hide LR/C/M on mains themselves
    if ((key === 'Route L/R' || key === 'Route C' || key === 'Route M') && !resolveRouteTarget(key)) {
      return false;
    }

    return true;
  };

  const isDisabled = (key: string): boolean => {
    if (
      (key === 'Input Mono Gain' ||
        key === 'Input Mono 48' ||
        key === 'Input Mono Lock' ||
        key === 'Input Stereo L Gain' ||
        key === 'Input Stereo L 48' ||
        key === 'Input Stereo L Lock') &&
      !hasPreampL
    ) {
      return true;
    }
    if (
      (key === 'Input Stereo R Gain' ||
        key === 'Input Stereo R 48' ||
        key === 'Input Stereo R Lock') &&
      !hasPreampR
    ) {
      return true;
    }
    if (key.startsWith('Route GRP ') || key.startsWith('Route MTX ') || key.startsWith('Route DCA ')) {
      return !resolveRouteTarget(key);
    }
    return false;
  };

  const getMeter = (key: string): number => {
    if (key === 'Meter L') return meterDbToRatio(meterSnap?.dbL ?? -144);
    if (key === 'Meter R') return meterDbToRatio(meterSnap?.dbR ?? -144);
    if (key === 'Meter M') return meterDbToRatio(meterSnap?.dbL ?? -144);
    if (key === 'Dyn/EQ VU Gate Attn' || key === 'Dyn/EQ VU Gate Attn Channel') {
      return grDbToNorm(meterSnap?.gateGr);
    }
    if (key === 'Dyn/EQ VU Comp Attn' || key === 'Dyn/EQ VU Comp Attn Channel') {
      return grDbToNorm(meterSnap?.compGr);
    }
    if (key === 'AutoMix VUGain') {
      return grDbToNorm(meterSnap?.automixGr);
    }
    return 0;
  };

  // High-frequency 33 Hz direct DOM-ref meter subscription (zero React re-renders, multi-leg safe)
  const subscribeMeter = subscribeStripMeter
    ? (key: string, listener: (norm: number, clip?: boolean) => void): (() => void) => {
        if (key !== 'Meter L' && key !== 'Meter R' && key !== 'Meter M') {
          return () => {};
        }
        return subscribeStripMeter((m: MeterReading) => {
          if (key === 'Meter R') listener(meterDbToRatio(m.dbR), m.clipR);
          else listener(meterDbToRatio(m.dbL), m.clipL);
        });
      }
    : undefined;

  const getControlColor = (key: string): string | undefined => {
    if (
      key === 'BG' ||
      key === 'Name' ||
      key === 'Channel Number bg' ||
      key === 'Base Channel Number'
    ) {
      return stripColor;
    }
    return undefined;
  };

  const getControlTextColor = (key: string): string | undefined => {
    if (
      key === 'Name' ||
      key === 'InSrc L' ||
      key === 'InSrc R' ||
      key === 'Channel Number' ||
      key === 'Base Channel Number'
    ) {
      return stripTextColor;
    }
    return undefined;
  };

  const getDefaultValue = (key: string): number | undefined => {
    if (key === 'Fader') return dbToNorm(0);
    if (key === 'Ovv Pan' || key === 'PanArc') return 0.5;
    if (key.includes('Trim')) return 0.5;
    return undefined;
  };

  const onAction = (key: string, payload?: unknown): void => {
    const p = payload as { click?: boolean; text?: string; reset?: boolean } | undefined;
    if (key === 'Name') {
      if (typeof p?.text === 'string') {
        const trimmed = p.text.trim();
        if (trimmed && trimmed !== strip.name) {
          onOp({ op: 'set_strip_name', track: strip.id, name: trimmed });
        }
        return;
      }
      if (p?.click) {
        onSelect?.(tk);
        return;
      }
      onOpenChannel?.(strip.id);
      return;
    }
    if (key === 'Ovv Pan' || key === 'PanArc') {
      if (p?.reset) onOp({ op: 'set_pan', track: strip.id, pan: 0 });
      return;
    }
    if (key === 'Fader' && p?.reset) {
      if (canFlipThisStrip && flippedAux) {
        onOp({ op: 'set_send_level', track: strip.id, aux_index: flippedAux.aux_index, db: 0 });
      } else if (mixBussActive) {
        onOp({ op: 'set_input_fader', track: strip.id, db: 0 });
      } else {
        onOp({ op: 'set_fader', track: strip.id, db: 0 });
      }
    }
  };

  return {
    getValue,
    getDisplay,
    setValue,
    isVisible,
    isDisabled,
    getMeter,
    subscribeMeter,
    getControlColor,
    getControlTextColor,
    getDefaultValue,
    onAction,
  };
}
