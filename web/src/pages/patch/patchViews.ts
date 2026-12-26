import type {
  PatchAssignment,
  PatchChannelInfo,
  PatchDeviceInfo,
  PatchEndpoint,
  PatchSnapshot,
  StripState,
} from '../../types';
import { stripShortNumber } from '../../types';
import type {
  PatchChangeRequest,
  PatchConflictItem,
  PatchTabId,
  PatchTapPoint,
} from '../../patch/contract';
import {
  PATCH_DST_EXTRA,
  PATCH_TRACK_TYPE,
  formatFullEndpointLabel,
  internalSrcFieldsForDest,
  srcFieldsToTapPoint,
  tapPointToSrcFields,
} from '../../patch/patchModel';

export type PatchMainViewId = 'input' | 'output' | 'internal' | 'd2d' | 'delay';

export type PatchSubViewId =
  | 'inputA'
  | 'inputB'
  | 'outputDirect'
  | 'outputMix'
  | 'internalBusses'
  | 'internalSideChain'
  | 'd2d'
  | 'delayGroups'
  | 'latencyGroups';

export interface PatchMainViewMeta {
  id: PatchMainViewId;
  label: string;
  defaultSubView: PatchSubViewId;
}

export const PATCH_MAIN_VIEWS: ReadonlyArray<PatchMainViewMeta> = [
  { id: 'input', label: 'Input', defaultSubView: 'inputA' },
  { id: 'output', label: 'Output', defaultSubView: 'outputDirect' },
  { id: 'internal', label: 'Internal', defaultSubView: 'internalBusses' },
  { id: 'd2d', label: 'Device to\nDevice', defaultSubView: 'd2d' },
  { id: 'delay', label: 'Delay', defaultSubView: 'delayGroups' },
];

export function patchTabToSubView(tab: PatchTabId): PatchSubViewId {
  switch (tab) {
    case 'inputA':
      return 'inputA';
    case 'inputB':
      return 'inputB';
    case 'output':
      return 'outputDirect';
    case 'internal':
      return 'internalBusses';
    case 'd2d':
      return 'd2d';
    case 'delayLatency':
      return 'delayGroups';
  }
}

export function subViewToMainView(sub: PatchSubViewId): PatchMainViewId {
  switch (sub) {
    case 'inputA':
    case 'inputB':
      return 'input';
    case 'outputDirect':
    case 'outputMix':
      return 'output';
    case 'internalBusses':
    case 'internalSideChain':
      return 'internal';
    case 'd2d':
      return 'd2d';
    case 'delayGroups':
    case 'latencyGroups':
      return 'delay';
  }
}

export function subViewToPatchTab(sub: PatchSubViewId): PatchTabId {
  switch (sub) {
    case 'inputA':
      return 'inputA';
    case 'inputB':
      return 'inputB';
    case 'outputDirect':
    case 'outputMix':
      return 'output';
    case 'internalBusses':
    case 'internalSideChain':
      return 'internal';
    case 'd2d':
      return 'd2d';
    case 'delayGroups':
    case 'latencyGroups':
      return 'delayLatency';
  }
}

const LV1_STRIP_COLORS: Record<number, string> = {
  0: '#64748b',
  1: '#b91c1c',
  2: '#d946ef',
  3: '#a855f7',
  4: '#6366f1',
  5: '#2563eb',
  6: '#0284c7',
  7: '#0891b2',
  8: '#0d9488',
  9: '#16a34a',
  10: '#65a30d',
  11: '#ca8a04',
  12: '#d97706',
  13: '#0fa2ab',
  14: '#ea580c',
  15: '#dc2626',
};

function lv1Color(colorIndex: number | undefined, fallback = '#0fa2ab'): string {
  if (colorIndex === undefined || colorIndex === null) return fallback;
  return LV1_STRIP_COLORS[colorIndex] ?? fallback;
}

export interface PatchAxisRow {
  id: string;
  groupId: string;
  label: string;
  fullLabel: string;
  color: string;
  domainShort?: string;
  connectorShort?: string;
  leafLabel?: string;
  offline?: boolean;
  msLabel?: 'L' | 'R' | 'M';
  tapPoint?: PatchTapPoint;
  matchKey: string;
  singleOwner?: boolean;
  ownerKey?: string;
  trackType: number;
  trackIdx: number;
  secType: number;
  secIdx: number;
  extra: number;
  deviceAssignIdx?: number;
  inactiveBank?: boolean;
}

export interface PatchAxisCol {
  id: string;
  tier1Key: string;
  tier1: string;
  tier2: string;
  tier3: string;
  leafLabel: string;
  fullLabel: string;
  color?: string;
  offline?: boolean;
  matchKey: string;
  singleOwner?: boolean;
  ownerKey?: string;
  trackType: number;
  trackIdx: number;
  secType: number;
  secIdx: number;
  extra: number;
  deviceAssignIdx?: number;
  supportsTap?: boolean;
}

export interface PatchHeaderSpan {
  key: string;
  label: string;
  startIdx: number;
  count: number;
  left: number;
  width: number;
  color?: string;
  offline?: boolean;
}

export interface PatchCellEntry {
  assignment: PatchAssignment;
  tapPoint: PatchTapPoint | null;
  inactive: boolean;
}

export interface PatchViewData {
  mainView: PatchMainViewId;
  subView: PatchSubViewId;
  title: string;
  directionSubtitle: string;
  directionArrow: 'col-to-row' | 'row-to-col';
  headerTiers: 2 | 4;
  rowHeaderWidth: number;
  rowNameColumnLabel: string;
  showRowColorBar: boolean;
  showRowDeviceMeta: boolean;
  showRowMsColumn: boolean;
  showRowTapColumn: boolean;
  needsColDevices: boolean;
  needsRowDevices: boolean;
  rows: PatchAxisRow[];
  cols: PatchAxisCol[];
  cellMap: Map<string, PatchCellEntry>;
  ownerMap: Map<string, PatchAssignment>;
  activeRowCounts: Map<string, number>;
  groupAdj: Map<number, Set<number>>;
  viewAssignments: PatchAssignment[];
}

export function cellKey(rowMatchKey: string, colMatchKey: string): string {
  return `${rowMatchKey}\u0001${colMatchKey}`;
}

function ioKey(tt: number, assignIdx: number, chIdx: number): string {
  return `io:${tt}:${assignIdx}:${chIdx}`;
}

function inputRowKey(tt: number, trackIdx: number, bank: 0 | 1, leg: number): string {
  return `inRow:${tt}:${trackIdx}:b${bank}:l${leg < 0 ? 0 : leg}`;
}

function outputRowKey(tt: number, trackIdx: number, leg: number): string {
  return `outRow:${tt}:${trackIdx}:l${leg < 0 ? 0 : leg}`;
}

function trackKeyStr(tt: number, trackIdx: number): string {
  return `tr:${tt}:${trackIdx}`;
}

function internalColKey(tt: number, trackIdx: number, extra: number): string {
  return `intCol:${tt}:${trackIdx}:e${extra === 2 ? 2 : 0}`;
}

function sideChainColKey(tt: number, trackIdx: number, slot: number): string {
  return `scCol:${tt}:${trackIdx}:s${slot < 0 ? 0 : slot}`;
}

function delayColKey(tt: number, groupIdx: number): string {
  return `dlCol:${tt}:${groupIdx}`;
}

export function assignmentSignature(a: PatchAssignment): string {
  const s = a.src;
  const d = a.dst;
  return `${s.track_type}:${s.track_idx}:${s.group}:${s.sec_type}:${s.sec_idx}:${s.cid}:${s.extra}->${d.track_type}:${d.track_idx}:${d.group}:${d.sec_type}:${d.sec_idx}:${d.cid}:${d.extra}`;
}

function sortedStrips(strips: StripState[], tts: number[]): StripState[] {
  return strips
    .filter((s) => tts.includes(s.id.track_type))
    .sort((a, b) => {
      const ta = tts.indexOf(a.id.track_type);
      const tb = tts.indexOf(b.id.track_type);
      if (ta !== tb) return ta - tb;
      return a.id.index - b.id.index;
    });
}

function channelDomain(ch: PatchChannelInfo, dev: PatchDeviceInfo): string {
  if (ch.domain && ch.domain.trim()) return ch.domain.trim();
  return dev.gender === 'driver' ? 'Digital' : 'Analog';
}

function channelConnector(ch: PatchChannelInfo, dev: PatchDeviceInfo): string {
  if (ch.connector && ch.connector.trim()) return ch.connector.trim();
  if (dev.gender === 'driver') return 'ASIO';
  const m = ch.friendly_name.match(/^([A-Za-z/]+)\s+\d+/);
  return m ? m[1] : 'IO';
}

function channelLeafLabel(ch: PatchChannelInfo): string {
  if (ch.label && ch.label.trim()) return ch.label.trim();
  const m = ch.friendly_name.match(/(\d+)$/);
  return m ? m[1] : String(ch.index + 1);
}

function deviceDisplayTitle(dev: PatchDeviceInfo): string {
  return dev.name.trim() || dev.model.trim() || `Device ${dev.assign_idx + 1}`;
}

function buildDeviceCols(
  devices: PatchDeviceInfo[],
  selectedIndices: number[],
  direction: 'in' | 'out',
): PatchAxisCol[] {
  const selSet = new Set(selectedIndices);
  const chosen = devices.filter((d) => selSet.has(d.assign_idx));
  const cols: PatchAxisCol[] = [];
  const tt = direction === 'in' ? PATCH_TRACK_TYPE.INPUTS : PATCH_TRACK_TYPE.OUTPUTS;
  const singleOwner = direction === 'out';

  for (const dev of chosen) {
    const chList = direction === 'in' ? dev.in_channels : dev.out_channels;
    if (chList.length === 0) continue;
    const devTitle = deviceDisplayTitle(dev);
    const tier1Key = `dev-${dev.assign_idx}-${dev.mac || devTitle}`;
    for (const ch of chList) {
      const key = ioKey(tt, dev.assign_idx, ch.index);
      const leaf = channelLeafLabel(ch);
      cols.push({
        id: `${tier1Key}-${direction}-${ch.index}`,
        tier1Key,
        tier1: devTitle,
        tier2: channelDomain(ch, dev),
        tier3: channelConnector(ch, dev),
        leafLabel: leaf,
        fullLabel: `${dev.assign_idx + 1}. ${devTitle} ${ch.short_name || ch.friendly_name || leaf}`,
        color: dev.gender === 'driver' ? '#38bdf8' : '#22c55e',
        offline: !dev.online,
        matchKey: key,
        singleOwner,
        ownerKey: singleOwner ? key : undefined,
        trackType: tt,
        trackIdx: dev.assign_idx,
        secType: -1,
        secIdx: ch.index,
        extra: 0,
        deviceAssignIdx: dev.assign_idx,
      });
    }
  }
  return cols;
}

/** LV1 domain abbreviation (Digital -> Dg, Analog -> An, else first 2 chars). */
function channelDomainAbbrev(ch: PatchChannelInfo, dev: PatchDeviceInfo): string {
  const dom = channelDomain(ch, dev);
  if (/^digital$/i.test(dom)) return 'Dg';
  if (/^analog$/i.test(dom)) return 'An';
  return dom.slice(0, 2);
}

function buildDeviceRows(
  devices: PatchDeviceInfo[],
  selectedIndices: number[],
): PatchAxisRow[] {
  const selSet = new Set(selectedIndices);
  const chosen = devices.filter((d) => selSet.has(d.assign_idx));
  const rows: PatchAxisRow[] = [];

  for (const dev of chosen) {
    if (dev.in_channels.length === 0) continue;
    const devTitle = deviceDisplayTitle(dev);
    const color = dev.assign_idx < 8 ? '#448aff' : '#00e676';
    for (const ch of dev.in_channels) {
      const key = ioKey(PATCH_TRACK_TYPE.INPUTS, dev.assign_idx, ch.index);
      const leaf = channelLeafLabel(ch);
      const domShort = channelDomainAbbrev(ch, dev);
      // LV1 D2D row header truncates connector labels to 5 characters
      const connShort = channelConnector(ch, dev).slice(0, 5);
      const chShort = ch.short_name.trim() || ch.friendly_name.trim() || `${connShort} ${leaf}`;
      rows.push({
        id: `d2d-row-${dev.assign_idx}-${ch.index}`,
        groupId: `dev-${dev.assign_idx}`,
        label: devTitle,
        fullLabel: `${dev.assign_idx + 1}. ${devTitle} ${chShort}`,
        color,
        domainShort: domShort,
        connectorShort: connShort,
        leafLabel: leaf,
        offline: !dev.online,
        matchKey: key,
        trackType: PATCH_TRACK_TYPE.INPUTS,
        trackIdx: dev.assign_idx,
        secType: -1,
        secIdx: ch.index,
        extra: 0,
        deviceAssignIdx: dev.assign_idx,
      });
    }
  }
  return rows;
}

const INPUT_ROW_TYPES: number[] = [PATCH_TRACK_TYPE.CH, PATCH_TRACK_TYPE.TB];
const OUTPUT_DIRECT_ROW_TYPES: number[] = [PATCH_TRACK_TYPE.CH];
const OUTPUT_MIX_ROW_TYPES: number[] = [
  PATCH_TRACK_TYPE.GP,
  PATCH_TRACK_TYPE.FX,
  PATCH_TRACK_TYPE.MON,
  PATCH_TRACK_TYPE.MTX,
  PATCH_TRACK_TYPE.MAIN,
  PATCH_TRACK_TYPE.CENTER,
  PATCH_TRACK_TYPE.MONO,
  PATCH_TRACK_TYPE.CUE,
];
const INTERNAL_SRC_TYPES: number[] = [
  PATCH_TRACK_TYPE.CH,
  PATCH_TRACK_TYPE.GP,
  PATCH_TRACK_TYPE.FX,
  PATCH_TRACK_TYPE.MON,
  PATCH_TRACK_TYPE.MAIN,
  PATCH_TRACK_TYPE.CENTER,
  PATCH_TRACK_TYPE.MONO,
  PATCH_TRACK_TYPE.TB,
];
const DELAY_SRC_TYPES: number[] = [
  PATCH_TRACK_TYPE.CH,
  PATCH_TRACK_TYPE.GP,
  PATCH_TRACK_TYPE.FX,
  PATCH_TRACK_TYPE.MON,
  PATCH_TRACK_TYPE.MTX,
  PATCH_TRACK_TYPE.MAIN,
  PATCH_TRACK_TYPE.CENTER,
  PATCH_TRACK_TYPE.MONO,
];

function rowGroupIdForTrackType(tt: number): string {
  switch (tt) {
    case PATCH_TRACK_TYPE.CH:
      return 'grp-ch';
    case PATCH_TRACK_TYPE.GP:
      return 'grp-gp';
    case PATCH_TRACK_TYPE.FX:
      return 'grp-fx';
    case PATCH_TRACK_TYPE.MON:
      return 'grp-mon';
    case PATCH_TRACK_TYPE.MTX:
      return 'grp-mtx';
    case PATCH_TRACK_TYPE.MAIN:
    case PATCH_TRACK_TYPE.CENTER:
    case PATCH_TRACK_TYPE.MONO:
      return 'grp-main';
    case PATCH_TRACK_TYPE.CUE:
      return 'grp-cue';
    case PATCH_TRACK_TYPE.TB:
      return 'grp-tb';
    default:
      return `grp-${tt}`;
  }
}

export function buildPatchViewData(
  subView: PatchSubViewId,
  strips: StripState[],
  patch: PatchSnapshot,
  selectedColDevices: number[],
  selectedRowDevices: number[],
  rowTapOverrides: Record<string, PatchTapPoint>,
): PatchViewData {
  const mainView = subViewToMainView(subView);
  const rows: PatchAxisRow[] = [];
  let cols: PatchAxisCol[] = [];

  // Pre-scan current tap points for output rows from live assignments
  const liveTapByOutputRow = new Map<string, PatchTapPoint>();
  for (const a of patch.assignments) {
    if (a.dst.track_type === PATCH_TRACK_TYPE.OUTPUTS) {
      const k = outputRowKey(a.src.track_type, a.src.track_idx, a.src.sec_idx);
      const tap = srcFieldsToTapPoint(a.src);
      if (tap && !liveTapByOutputRow.has(k)) {
        liveTapByOutputRow.set(k, tap);
      }
    }
  }

  let title = 'Input A';
  let directionSubtitle = 'From Device to Channel';
  let directionArrow: 'col-to-row' | 'row-to-col' = 'col-to-row';
  let headerTiers: 2 | 4 = 4;
  let rowHeaderWidth = 248;
  let rowNameColumnLabel = 'Channel Name';
  let showRowColorBar = true;
  let showRowDeviceMeta = false;
  let showRowMsColumn = true;
  let showRowTapColumn = false;
  let needsColDevices = false;
  let needsRowDevices = false;

  if (subView === 'inputA' || subView === 'inputB') {
    const bank: 0 | 1 = subView === 'inputA' ? 0 : 1;
    title = bank === 0 ? 'Input A' : 'Input B';
    directionSubtitle = 'From Device to Channel';
    directionArrow = 'col-to-row';
    headerTiers = 4;
    rowHeaderWidth = 264;
    rowNameColumnLabel = 'Channel Name';
    showRowMsColumn = true;
    showRowTapColumn = false;
    needsColDevices = true;

    const list = sortedStrips(strips, INPUT_ROW_TYPES);
    for (const s of list) {
      const isStereo = s.channels >= 2;
      const name = s.name.trim() || stripShortNumber(s.id);
      const color = lv1Color(s.color_index);
      const inactiveBank = s.input?.bank !== undefined && s.input.bank !== bank;
      const legs: Array<{ leg: 0 | 1; ms: 'L' | 'R' | 'M' }> = isStereo
        ? [
            { leg: 0, ms: 'L' },
            { leg: 1, ms: 'R' },
          ]
        : [{ leg: 0, ms: 'M' }];
      for (const { leg, ms } of legs) {
        const key = inputRowKey(s.id.track_type, s.id.index, bank, leg);
        rows.push({
          id: `in-${bank}-${s.id.track_type}-${s.id.index}-${leg}`,
          groupId: rowGroupIdForTrackType(s.id.track_type),
          label: name,
          fullLabel: isStereo
            ? `${name} ${ms} (${title})`
            : `${name} (${title})`,
          color,
          msLabel: ms,
          matchKey: key,
          singleOwner: true,
          ownerKey: key,
          trackType: s.id.track_type,
          trackIdx: s.id.index,
          secType: bank,
          secIdx: leg,
          extra: 0,
          inactiveBank,
        });
      }
    }
    cols = buildDeviceCols(patch.devices, selectedColDevices, 'in');
  } else if (subView === 'outputDirect' || subView === 'outputMix') {
    const isDirect = subView === 'outputDirect';
    title = isDirect ? 'Direct' : 'Mix Busses';
    directionSubtitle = isDirect ? 'From Channel to Device' : 'From Mix to Device';
    directionArrow = 'row-to-col';
    headerTiers = 4;
    rowHeaderWidth = 318;
    rowNameColumnLabel = isDirect ? 'Channel Name' : 'Bus Name';
    showRowMsColumn = true;
    showRowTapColumn = true;
    needsColDevices = true;

    const list = sortedStrips(
      strips,
      isDirect ? OUTPUT_DIRECT_ROW_TYPES : OUTPUT_MIX_ROW_TYPES,
    );
    for (const s of list) {
      const isStereo = s.channels >= 2;
      const name = s.name.trim() || stripShortNumber(s.id);
      const color = lv1Color(s.color_index);
      const legs: Array<{ leg: 0 | 1; ms: 'L' | 'R' | 'M' }> = isStereo
        ? [
            { leg: 0, ms: 'L' },
            { leg: 1, ms: 'R' },
          ]
        : [{ leg: 0, ms: 'M' }];
      for (const { leg, ms } of legs) {
        const key = outputRowKey(s.id.track_type, s.id.index, leg);
        const tapPoint = rowTapOverrides[key] ?? liveTapByOutputRow.get(key) ?? 'PST';
        rows.push({
          id: `out-${s.id.track_type}-${s.id.index}-${leg}`,
          groupId: rowGroupIdForTrackType(s.id.track_type),
          label: name,
          fullLabel: isStereo ? `${name} ${ms}` : name,
          color,
          msLabel: ms,
          tapPoint,
          matchKey: key,
          trackType: s.id.track_type,
          trackIdx: s.id.index,
          secType: -1,
          secIdx: leg,
          extra: 0,
        });
      }
    }
    cols = buildDeviceCols(patch.devices, selectedColDevices, 'out');
  } else if (subView === 'd2d') {
    title = 'Device to Device';
    directionSubtitle = '';
    directionArrow = 'row-to-col';
    headerTiers = 4;
    rowHeaderWidth = 264;
    rowNameColumnLabel = 'Device Name';
    showRowColorBar = false;
    showRowDeviceMeta = true;
    showRowMsColumn = false;
    showRowTapColumn = false;
    needsColDevices = true;
    needsRowDevices = true;

    rows.push(...buildDeviceRows(patch.devices, selectedRowDevices));
    cols = buildDeviceCols(patch.devices, selectedColDevices, 'out');
  } else if (subView === 'internalBusses' || subView === 'internalSideChain') {
    const isSc = subView === 'internalSideChain';
    title = isSc ? 'SideChain' : 'Internal Routing';
    directionSubtitle = isSc ? 'From Track to Plugin SC' : 'Assign Channel to';
    directionArrow = 'row-to-col';
    headerTiers = 2;
    rowHeaderWidth = 248;
    rowNameColumnLabel = 'Channel Name';
    showRowMsColumn = false;
    showRowTapColumn = false;

    const srcList = sortedStrips(strips, INTERNAL_SRC_TYPES);
    for (const s of srcList) {
      const name = s.name.trim() || stripShortNumber(s.id);
      const num = stripShortNumber(s.id);
      const key = trackKeyStr(s.id.track_type, s.id.index);
      rows.push({
        id: `int-r-${s.id.track_type}-${s.id.index}`,
        groupId: rowGroupIdForTrackType(s.id.track_type),
        label: name,
        fullLabel: name === num ? num : `${num} ${name}`,
        color: lv1Color(s.color_index),
        matchKey: key,
        trackType: s.id.track_type,
        trackIdx: s.id.index,
        secType: -1,
        secIdx: -1,
        extra: 0,
      });
    }

    if (!isSc) {
      const destDefs: Array<{
        id: string;
        label: string;
        tts: number[];
        extra: number;
        headerColor: string;
        supportsTap?: boolean;
      }> = [
        { id: 'gp', label: 'Groups', tts: [PATCH_TRACK_TYPE.GP], extra: 0, headerColor: '#1b7a94' },
        {
          id: 'main',
          label: 'Main',
          tts: [PATCH_TRACK_TYPE.MAIN, PATCH_TRACK_TYPE.CENTER, PATCH_TRACK_TYPE.MONO],
          extra: 0,
          headerColor: '#768291',
        },
        { id: 'mtx', label: 'Matrix', tts: [PATCH_TRACK_TYPE.MTX], extra: 0, headerColor: '#2864f0', supportsTap: true },
        { id: 'cue', label: 'Cue', tts: [PATCH_TRACK_TYPE.CUE], extra: 0, headerColor: '#0e7490' },
        { id: 'dca', label: 'DCA', tts: [PATCH_TRACK_TYPE.DCA], extra: 2, headerColor: '#e66e00' },
      ];

      for (const def of destDefs) {
        const list = sortedStrips(strips, def.tts);
        for (const s of list) {
          const num = stripShortNumber(s.id);
          const name = s.name.trim() || num;
          const key = internalColKey(s.id.track_type, s.id.index, def.extra);
          cols.push({
            id: `int-c-${def.id}-${s.id.track_type}-${s.id.index}`,
            tier1Key: `int-${def.id}`,
            tier1: def.label,
            tier2: '',
            tier3: '',
            leafLabel: num,
            fullLabel: name === num ? num : `${num} ${name}`,
            color: def.headerColor,
            matchKey: key,
            trackType: s.id.track_type,
            trackIdx: s.id.index,
            secType: -1,
            secIdx: -1,
            extra: def.extra,
            supportsTap: def.supportsTap,
          });
        }
      }

      // Mute Groups 1..8 (always available)
      for (let i = 0; i < 8; i++) {
        const key = internalColKey(PATCH_TRACK_TYPE.MUTE_GP, i, 2);
        cols.push({
          id: `int-c-mg-${i}`,
          tier1Key: 'int-mg',
          tier1: 'Mute Groups',
          tier2: '',
          tier3: '',
          leafLabel: `M${i + 1}`,
          fullLabel: `Mute Group ${i + 1}`,
          color: '#dc2626',
          matchKey: key,
          trackType: PATCH_TRACK_TYPE.MUTE_GP,
          trackIdx: i,
          secType: -1,
          secIdx: -1,
          extra: 2,
        });
      }
    } else {
      // SideChain targets across all channels/busses (populated slots or slot 0)
      const scSlotsByTrack = new Map<string, Set<number>>();
      for (const a of patch.assignments) {
        if (a.dst.extra === PATCH_DST_EXTRA.SIDECHAIN) {
          const tk = trackKeyStr(a.dst.track_type, a.dst.track_idx);
          let set = scSlotsByTrack.get(tk);
          if (!set) {
            set = new Set<number>();
            scSlotsByTrack.set(tk, set);
          }
          set.add(a.dst.sec_type >= 0 ? a.dst.sec_type : 0);
        }
      }
      const scTargets = sortedStrips(strips, [
        PATCH_TRACK_TYPE.CH,
        PATCH_TRACK_TYPE.GP,
        PATCH_TRACK_TYPE.FX,
        PATCH_TRACK_TYPE.MON,
        PATCH_TRACK_TYPE.MTX,
        PATCH_TRACK_TYPE.MAIN,
      ]);
      for (const s of scTargets) {
        const tk = trackKeyStr(s.id.track_type, s.id.index);
        const slots = scSlotsByTrack.has(tk)
          ? Array.from(scSlotsByTrack.get(tk)!).sort((a, b) => a - b)
          : [0];
        const num = stripShortNumber(s.id);
        const name = s.name.trim() || num;
        for (const slot of slots) {
          const key = sideChainColKey(s.id.track_type, s.id.index, slot);
          const scGroupLabel =
            s.id.track_type === PATCH_TRACK_TYPE.CH
              ? 'Channels'
              : s.id.track_type === PATCH_TRACK_TYPE.GP
                ? 'Groups'
                : s.id.track_type === PATCH_TRACK_TYPE.FX
                  ? 'FX'
                  : s.id.track_type === PATCH_TRACK_TYPE.MON
                    ? 'Monitors'
                    : s.id.track_type === PATCH_TRACK_TYPE.MTX
                      ? 'Matrix'
                      : 'Main';
          cols.push({
            id: `sc-c-${s.id.track_type}-${s.id.index}-${slot}`,
            tier1Key: `sc-g-${s.id.track_type}`,
            tier1: scGroupLabel,
            tier2: '',
            tier3: '',
            leafLabel: slot === 0 ? num : `${num}.${slot + 1}`,
            fullLabel: `${num} ${name} SC Slot ${slot + 1}`,
            color: lv1Color(s.color_index),
            matchKey: key,
            singleOwner: true,
            ownerKey: key,
            trackType: s.id.track_type,
            trackIdx: s.id.index,
            secType: slot,
            secIdx: -1,
            extra: PATCH_DST_EXTRA.SIDECHAIN,
          });
        }
      }
    }
  } else {
    // Delay Groups / Latency Groups
    const isDelay = subView === 'delayGroups';
    title = isDelay ? 'Delay Groups' : 'Latency Groups';
    directionSubtitle = isDelay ? 'Track to Delay Group' : 'Track to Latency Group';
    directionArrow = 'row-to-col';
    headerTiers = 2;
    rowHeaderWidth = 236;
    rowNameColumnLabel = 'Track Name';
    showRowMsColumn = false;
    showRowTapColumn = false;

    const list = sortedStrips(strips, DELAY_SRC_TYPES);
    for (const s of list) {
      const num = stripShortNumber(s.id);
      const name = s.name.trim() || num;
      const key = trackKeyStr(s.id.track_type, s.id.index);
      rows.push({
        id: `dl-r-${s.id.track_type}-${s.id.index}`,
        groupId: rowGroupIdForTrackType(s.id.track_type),
        label: name,
        fullLabel: name === num ? num : `${num} ${name}`,
        color: lv1Color(s.color_index),
        matchKey: key,
        trackType: s.id.track_type,
        trackIdx: s.id.index,
        secType: -1,
        secIdx: -1,
        extra: 0,
      });
    }

    const tt = isDelay ? PATCH_TRACK_TYPE.DELAY_GPS : PATCH_TRACK_TYPE.LATENCY_GPS;
    const groupCount = isDelay ? 16 : 8;
    for (let i = 0; i < groupCount; i++) {
      const key = delayColKey(tt, i);
      cols.push({
        id: `dl-c-${tt}-${i}`,
        tier1Key: `dl-${tt}`,
        tier1: isDelay ? 'Delay Groups' : 'Latency Groups',
        tier2: '',
        tier3: '',
        leafLabel: isDelay ? `D${i + 1}` : `L${i + 1}`,
        fullLabel: `${isDelay ? 'Delay' : 'Latency'} Group ${i + 1}`,
        color: isDelay ? '#38bdf8' : '#a855f7',
        matchKey: key,
        trackType: tt,
        trackIdx: i,
        secType: -1,
        secIdx: -1,
        extra: PATCH_DST_EXTRA.CONTROL,
      });
    }
  }

  // Index rows & cols for O(1) lookup
  const rowByKey = new Map<string, PatchAxisRow>();
  const colByKey = new Map<string, PatchAxisCol>();
  for (const r of rows) rowByKey.set(r.matchKey, r);
  for (const c of cols) colByKey.set(c.matchKey, c);

  const cellMap = new Map<string, PatchCellEntry>();
  const ownerMap = new Map<string, PatchAssignment>();
  const activeRowCounts = new Map<string, number>();
  const groupAdj = new Map<number, Set<number>>();
  const viewAssignments: PatchAssignment[] = [];

  for (const a of patch.assignments) {
    const s = a.src;
    const d = a.dst;

    // Group -> Group directed adjacency for feedback loop prevention
    if (s.track_type === PATCH_TRACK_TYPE.GP && d.track_type === PATCH_TRACK_TYPE.GP && d.extra === 0) {
      let set = groupAdj.get(s.track_idx);
      if (!set) {
        set = new Set<number>();
        groupAdj.set(s.track_idx, set);
      }
      set.add(d.track_idx);
    }

    // Global single-owner occupancy across ALL views (Output <-> D2D share tt=11, Input rows own bank+leg)
    if (d.track_type === PATCH_TRACK_TYPE.OUTPUTS && (d.extra === 0 || d.extra === -1)) {
      ownerMap.set(ioKey(PATCH_TRACK_TYPE.OUTPUTS, d.track_idx, d.sec_idx), a);
    } else if (
      s.track_type === PATCH_TRACK_TYPE.INPUTS &&
      INPUT_ROW_TYPES.includes(d.track_type) &&
      d.extra === 0
    ) {
      const bank: 0 | 1 = d.sec_type === 1 ? 1 : 0;
      ownerMap.set(inputRowKey(d.track_type, d.track_idx, bank, d.sec_idx), a);
    } else if (d.extra === PATCH_DST_EXTRA.SIDECHAIN) {
      ownerMap.set(sideChainColKey(d.track_type, d.track_idx, d.sec_type), a);
    }

    // Map assignment into current subView's (rKey, cKey)
    let rKey: string | null = null;
    let cKey: string | null = null;

    if (subView === 'inputA' || subView === 'inputB') {
      const wantBank: 0 | 1 = subView === 'inputA' ? 0 : 1;
      const gotBank: 0 | 1 | -1 = d.sec_type === 1 ? 1 : d.sec_type === 0 || d.sec_type === -1 ? 0 : -1;
      if (s.track_type === PATCH_TRACK_TYPE.INPUTS && gotBank === wantBank && d.extra === 0) {
        // LV1 Input view: Row = Channel (dst), Col = Hardware Device Input (src)!
        rKey = inputRowKey(d.track_type, d.track_idx, wantBank, d.sec_idx);
        cKey = ioKey(PATCH_TRACK_TYPE.INPUTS, s.track_idx, s.sec_idx);
      }
    } else if (subView === 'outputDirect' || subView === 'outputMix') {
      if (d.track_type === PATCH_TRACK_TYPE.OUTPUTS && (d.extra === 0 || d.extra === -1)) {
        rKey = outputRowKey(s.track_type, s.track_idx, s.sec_idx);
        cKey = ioKey(PATCH_TRACK_TYPE.OUTPUTS, d.track_idx, d.sec_idx);
      }
    } else if (subView === 'd2d') {
      if (s.track_type === PATCH_TRACK_TYPE.INPUTS && d.track_type === PATCH_TRACK_TYPE.OUTPUTS) {
        rKey = ioKey(PATCH_TRACK_TYPE.INPUTS, s.track_idx, s.sec_idx);
        cKey = ioKey(PATCH_TRACK_TYPE.OUTPUTS, d.track_idx, d.sec_idx);
      }
    } else if (subView === 'internalBusses') {
      if (
        INTERNAL_SRC_TYPES.includes(s.track_type) &&
        d.track_type !== PATCH_TRACK_TYPE.OUTPUTS &&
        d.extra !== PATCH_DST_EXTRA.SIDECHAIN
      ) {
        rKey = trackKeyStr(s.track_type, s.track_idx);
        cKey = internalColKey(d.track_type, d.track_idx, d.extra);
      }
    } else if (subView === 'internalSideChain') {
      if (d.extra === PATCH_DST_EXTRA.SIDECHAIN) {
        rKey = trackKeyStr(s.track_type, s.track_idx);
        cKey = sideChainColKey(d.track_type, d.track_idx, d.sec_type);
      }
    } else if (subView === 'delayGroups') {
      if (d.track_type === PATCH_TRACK_TYPE.DELAY_GPS) {
        rKey = trackKeyStr(s.track_type, s.track_idx);
        cKey = delayColKey(d.track_type, d.track_idx);
      }
    } else if (subView === 'latencyGroups') {
      if (d.track_type === PATCH_TRACK_TYPE.LATENCY_GPS) {
        rKey = trackKeyStr(s.track_type, s.track_idx);
        cKey = delayColKey(d.track_type, d.track_idx);
      }
    }

    if (rKey && cKey && rowByKey.has(rKey)) {
      // Count active row even if the connected device isn't currently selected (LV1 highlights connected rows)
      if (colByKey.has(cKey)) {
        const row = rowByKey.get(rKey)!;
        const inactive = (a.flags & 1) !== 0 || Boolean(row.inactiveBank);
        const tapPoint =
          subView === 'outputDirect' ||
          subView === 'outputMix' ||
          (subView === 'internalBusses' && d.track_type === PATCH_TRACK_TYPE.MTX)
            ? srcFieldsToTapPoint(s)
            : null;
        cellMap.set(cellKey(rKey, cKey), { assignment: a, tapPoint, inactive });
        activeRowCounts.set(rKey, (activeRowCounts.get(rKey) ?? 0) + 1);
        viewAssignments.push(a);
      }
    }
  }

  return {
    mainView,
    subView,
    title,
    directionSubtitle,
    directionArrow,
    headerTiers,
    rowHeaderWidth,
    rowNameColumnLabel,
    showRowColorBar,
    showRowDeviceMeta,
    showRowMsColumn,
    showRowTapColumn,
    needsColDevices,
    needsRowDevices,
    rows,
    cols,
    cellMap,
    ownerMap,
    activeRowCounts,
    groupAdj,
    viewAssignments,
  };
}

function hasGroupPath(adj: Map<number, Set<number>>, start: number, target: number): boolean {
  if (start === target) return true;
  const visited = new Set<number>([start]);
  const queue: number[] = [start];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const nexts = adj.get(cur);
    if (!nexts) continue;
    for (const nxt of nexts) {
      if (nxt === target) return true;
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return false;
}

export function getBlockedReason(
  view: PatchViewData,
  row: PatchAxisRow,
  col: PatchAxisCol,
  adjOverride?: Map<number, Set<number>>,
): string | null {
  if (view.subView === 'd2d') {
    // Native LV1 / SoundGrid allows routing a device's input to its own output (direct pass-through / loopback)
    return null;
  }
  if (view.subView === 'internalBusses') {
    if (row.trackType === col.trackType && row.trackIdx === col.trackIdx && col.extra === 0) {
      return 'Cannot route a track to itself';
    }
    if (
      row.trackType === PATCH_TRACK_TYPE.GP &&
      col.trackType === PATCH_TRACK_TYPE.GP &&
      col.extra === 0
    ) {
      const adj = adjOverride ?? view.groupAdj;
      if (hasGroupPath(adj, col.trackIdx, row.trackIdx)) {
        return 'Group feedback loop prevented';
      }
    }
    return null;
  }
  if (view.subView === 'internalSideChain') {
    if (row.trackType === col.trackType && row.trackIdx === col.trackIdx) {
      return 'Cannot sidechain a track to itself';
    }
  }
  return null;
}

export function buildAssignmentForCell(
  subView: PatchSubViewId,
  row: PatchAxisRow,
  col: PatchAxisCol,
): PatchAssignment {
  if (subView === 'inputA' || subView === 'inputB') {
    const bank: 0 | 1 = subView === 'inputA' ? 0 : 1;
    // Row = Channel (dst), Col = Device Input (src)
    return {
      src: {
        track_type: PATCH_TRACK_TYPE.INPUTS,
        track_idx: col.trackIdx,
        group: -1,
        sec_type: -1,
        sec_idx: col.secIdx,
        cid: -1,
        extra: -1,
      },
      dst: {
        track_type: row.trackType,
        track_idx: row.trackIdx,
        group: 0,
        sec_type: bank,
        sec_idx: row.secIdx,
        cid: -1,
        extra: 0,
      },
      flags: 0,
    };
  }

  if (subView === 'outputDirect' || subView === 'outputMix') {
    const tap = tapPointToSrcFields(row.tapPoint ?? 'PST');
    return {
      src: {
        track_type: row.trackType,
        track_idx: row.trackIdx,
        group: tap.group,
        sec_type: -1,
        sec_idx: row.secIdx,
        cid: tap.cid,
        extra: tap.extra,
      },
      dst: {
        track_type: PATCH_TRACK_TYPE.OUTPUTS,
        track_idx: col.trackIdx,
        group: 0,
        sec_type: -1,
        sec_idx: col.secIdx,
        cid: -1,
        extra: 0,
      },
      flags: 0,
    };
  }

  if (subView === 'd2d') {
    return {
      src: {
        track_type: PATCH_TRACK_TYPE.INPUTS,
        track_idx: row.trackIdx,
        group: -1,
        sec_type: -1,
        sec_idx: row.secIdx,
        cid: -1,
        extra: -1,
      },
      dst: {
        track_type: PATCH_TRACK_TYPE.OUTPUTS,
        track_idx: col.trackIdx,
        group: 0,
        sec_type: -1,
        sec_idx: col.secIdx,
        cid: -1,
        extra: 0,
      },
      flags: 0,
    };
  }

  if (subView === 'internalSideChain') {
    return {
      src: {
        track_type: row.trackType,
        track_idx: row.trackIdx,
        group: 16,
        sec_type: -1,
        sec_idx: -1,
        cid: -1,
        extra: 1,
      },
      dst: {
        track_type: col.trackType,
        track_idx: col.trackIdx,
        group: 4,
        sec_type: col.secType,
        sec_idx: -1,
        cid: -1,
        extra: PATCH_DST_EXTRA.SIDECHAIN,
      },
      flags: 0,
    };
  }

  if (subView === 'delayGroups' || subView === 'latencyGroups') {
    return {
      src: {
        track_type: row.trackType,
        track_idx: row.trackIdx,
        group: -1,
        sec_type: -1,
        sec_idx: -1,
        cid: -1,
        extra: -1,
      },
      dst: {
        track_type: col.trackType,
        track_idx: col.trackIdx,
        group: 0,
        sec_type: -1,
        sec_idx: -1,
        cid: -1,
        extra: PATCH_DST_EXTRA.CONTROL,
      },
      flags: 0,
    };
  }

  // internalBusses: LV1 internal bus assignment encoding
  if (col.extra === PATCH_DST_EXTRA.CONTROL) {
    return {
      src: {
        track_type: row.trackType,
        track_idx: row.trackIdx,
        group: -1,
        sec_type: -1,
        sec_idx: -1,
        cid: -1,
        extra: -1,
      },
      dst: {
        track_type: col.trackType,
        track_idx: col.trackIdx,
        group: 0,
        sec_type: -1,
        sec_idx: -1,
        cid: -1,
        extra: PATCH_DST_EXTRA.CONTROL,
      },
      flags: 0,
    };
  }

  const srcTap = internalSrcFieldsForDest(row.trackType, col.trackType);
  return {
    src: {
      track_type: row.trackType,
      track_idx: row.trackIdx,
      group: srcTap.group,
      sec_type: -1,
      sec_idx: -1,
      cid: srcTap.cid,
      extra: srcTap.extra,
    },
    dst: {
      track_type: col.trackType,
      track_idx: col.trackIdx,
      group: 0,
      sec_type: -1,
      sec_idx: -1,
      cid: -1,
      extra: 0,
    },
    flags: 0,
  };
}

export function buildBatchPlanForCells(
  view: PatchViewData,
  targets: Array<{ row: PatchAxisRow; col: PatchAxisCol }>,
  mode: 'assign' | 'unassign',
  patch: PatchSnapshot,
  strips: StripState[],
): PatchChangeRequest | null {
  const unassignMap = new Map<string, PatchAssignment>();
  const assignList: PatchAssignment[] = [];
  const conflicts: PatchConflictItem[] = [];
  const claimedOwners = new Set<string>();

  const workingAdj = new Map<number, Set<number>>();
  for (const [k, s] of view.groupAdj.entries()) {
    workingAdj.set(k, new Set(s));
  }

  for (const { row, col } of targets) {
    const key = cellKey(row.matchKey, col.matchKey);
    const existing = view.cellMap.get(key);

    if (mode === 'unassign') {
      if (existing) {
        unassignMap.set(assignmentSignature(existing.assignment), existing.assignment);
      }
      continue;
    }

    if (existing) continue;
    if (getBlockedReason(view, row, col, workingAdj)) continue;

    // Single-owner check: Output/D2D/SideChain own col; Input A/B owns row
    const ownerKey =
      col.singleOwner && col.ownerKey
        ? col.ownerKey
        : row.singleOwner && row.ownerKey
          ? row.ownerKey
          : null;
    const ownerTargetLabel = col.singleOwner ? col.fullLabel : row.fullLabel;
    const nextSourceLabel = col.singleOwner ? row.fullLabel : col.fullLabel;

    if (ownerKey) {
      if (claimedOwners.has(ownerKey)) continue;
      claimedOwners.add(ownerKey);
      const displaced = view.ownerMap.get(ownerKey);
      if (displaced) {
        unassignMap.set(assignmentSignature(displaced), displaced);
        conflicts.push({
          targetLabel: ownerTargetLabel,
          previousSourceLabel: formatFullEndpointLabel(displaced.src, patch, strips),
          nextSourceLabel,
          displaced,
        });
      }
    }

    assignList.push(buildAssignmentForCell(view.subView, row, col));

    if (
      view.subView === 'internalBusses' &&
      row.trackType === PATCH_TRACK_TYPE.GP &&
      col.trackType === PATCH_TRACK_TYPE.GP &&
      col.extra === 0
    ) {
      let set = workingAdj.get(row.trackIdx);
      if (!set) {
        set = new Set<number>();
        workingAdj.set(row.trackIdx, set);
      }
      set.add(col.trackIdx);
    }
  }

  const unassign = Array.from(unassignMap.values());
  if (unassign.length === 0 && assignList.length === 0) return null;

  let title: string;
  if (targets.length === 1) {
    const { row, col } = targets[0];
    if (mode === 'unassign') {
      title = `Disconnect ${row.fullLabel}`;
    } else if (conflicts.length > 0) {
      title = `Reassign ${conflicts[0].targetLabel}`;
    } else {
      title = `Patch ${row.fullLabel} -> ${col.fullLabel}`;
    }
  } else if (mode === 'unassign') {
    title = `Disconnect ${unassign.length} Connections`;
  } else if (conflicts.length > 0) {
    title = `Reassign ${conflicts.length} Occupied Destinations (${assignList.length} Total)`;
  } else {
    title = `Batch Patch ${assignList.length} Connections`;
  }

  return { title, unassign, assign: assignList, conflicts };
}
