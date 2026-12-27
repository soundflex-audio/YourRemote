import {
  stripShortNumber,
  type PatchAssignment,
  type PatchChannelInfo,
  type PatchDeviceInfo,
  type PatchEndpoint,
  type PatchSnapshot,
  type StripState,
  type TrackId,
} from '../types.ts';
import type {
  PatchChangeRequest,
  PatchConflictItem,
  PatchTapPoint,
} from './contract';

/** LV1 `WSMixerEndpoint.track_type` enum values. */
export const PATCH_TRACK_TYPE = {
  CH: 0,
  GP: 1,
  FX: 2,
  MAIN: 3,
  CENTER: 4,
  MONO: 5,
  MTX: 6,
  CUE: 7,
  TB: 8,
  GLOBAL: 9,
  INPUTS: 10,
  OUTPUTS: 11,
  DCA: 12,
  MUTE_GP: 13,
  STUDIO_RACK: 14,
  IO_PROXY: 15,
  SP_MUTE_GP: 16,
  DELAY_GPS: 17,
  EXT_INS: 18,
  AUTO_MIX: 19,
  AUTO_MIX_ALL: 20,
  LATENCY_GPS: 21,
  CONTROL_ROOM: 22,
  CTRL_ROOM_GRP: 23,
  HID_LINK: 24,
  MON: 25,
} as const;

/** Exact LV1 `dst.extra` assignment category enum. */
export const PATCH_DST_EXTRA = {
  AUDIO: 0,
  SIDECHAIN: 1,
  CONTROL: 2,
  MIRRORING: 3,
  PROXY_TO_IO: 4,
  TRACK_TO_PROXY: 5,
  IO_TO_EXT_INSERT: 6,
} as const;

export const PATCH_TAP_POINTS: readonly PatchTapPoint[] = ['INP', 'PRE', 'PST', 'PSP'] as const;

export interface PatchTapMeta {
  id: PatchTapPoint;
  label: string;
  fullName: string;
  color: string;
  bgColor: string;
}

export const PATCH_TAP_META: Record<PatchTapPoint, PatchTapMeta> = {
  INP: {
    id: 'INP',
    label: 'INP',
    fullName: 'Input',
    color: '#4ade80',
    bgColor: 'rgba(74, 222, 128, 0.18)',
  },
  PRE: {
    id: 'PRE',
    label: 'PRE',
    fullName: 'Pre-Fader',
    color: '#c084fc',
    bgColor: 'rgba(192, 132, 252, 0.2)',
  },
  PST: {
    id: 'PST',
    label: 'PST',
    fullName: 'Post-Fader',
    color: '#fb923c',
    bgColor: 'rgba(251, 146, 60, 0.2)',
  },
  PSP: {
    id: 'PSP',
    label: 'PSP',
    fullName: 'Post-Pan',
    color: '#38c9ff',
    bgColor: 'rgba(56, 201, 255, 0.2)',
  },
};

export interface TapSrcFields {
  group: number;
  cid: number;
  extra: number;
}

/** Encode a tap point (`INP`/`PRE`/`PST`/`PSP`) into LV1 `src` `(group, cid, extra)`. */
export function tapPointToSrcFields(tap: PatchTapPoint): TapSrcFields {
  switch (tap) {
    case 'INP':
      return { group: 0, cid: 8, extra: 1 };
    case 'PRE':
      return { group: 7, cid: 0, extra: 0 };
    case 'PST':
      return { group: 7, cid: 0, extra: 1 };
    case 'PSP':
      return { group: 7, cid: 2, extra: 1 };
  }
}

/** Decode LV1 `src` `(group, cid, extra)` into a `PatchTapPoint`, or `null` if not a standard tap. */
export function srcFieldsToTapPoint(ep: PatchEndpoint): PatchTapPoint | null {
  if (ep.group === 0 && ep.cid === 8 && ep.extra === 1) return 'INP';
  if (ep.group === 7 && ep.cid === 0 && ep.extra === 0) return 'PRE';
  if (ep.group === 7 && ep.cid === 0 && ep.extra === 1) return 'PST';
  if (ep.group === 7 && ep.cid === 2 && (ep.extra === 1 || ep.extra === 0)) return 'PSP';
  return null;
}

/** Cycle to the next Direct Out / Matrix tap point: INP -> PRE -> PST -> PSP -> INP. */
export function nextTapPoint(cur: PatchTapPoint): PatchTapPoint {
  const idx = PATCH_TAP_POINTS.indexOf(cur);
  return PATCH_TAP_POINTS[(idx + 1) % PATCH_TAP_POINTS.length];
}

// ---------------------------------------------------------------------------
// Endpoint constructors across all 6 Patch views
// ---------------------------------------------------------------------------

/** Hardware I/O or SG Driver input source endpoint (`tt=10`). */
export function makeIoInputEndpoint(assignIdx: number, channelIdx: number): PatchEndpoint {
  return {
    track_type: PATCH_TRACK_TYPE.INPUTS,
    track_idx: assignIdx,
    group: -1,
    sec_type: -1,
    sec_idx: channelIdx,
    cid: -1,
    extra: -1,
  };
}

/** Hardware I/O or SG Driver output destination endpoint (`tt=11`). */
export function makeIoOutputEndpoint(assignIdx: number, channelIdx: number): PatchEndpoint {
  return {
    track_type: PATCH_TRACK_TYPE.OUTPUTS,
    track_idx: assignIdx,
    group: 0,
    sec_type: -1,
    sec_idx: channelIdx,
    cid: -1,
    extra: PATCH_DST_EXTRA.AUDIO,
  };
}

/** Channel / Talkback / Control Room Input A (`bank=0`) or Input B (`bank=1`) leg destination endpoint. */
export function makeChannelInputEndpoint(
  track: TrackId,
  bank: 0 | 1,
  leg: 0 | 1 = 0,
): PatchEndpoint {
  return {
    track_type: track.track_type,
    track_idx: track.index,
    group: 0,
    sec_type: bank,
    sec_idx: leg,
    cid: -1,
    extra: PATCH_DST_EXTRA.AUDIO,
  };
}

/** Track output / Direct Out source endpoint with explicit tap point (`INP`/`PRE`/`PST`/`PSP`) and stereo leg. */
export function makeTrackOutputSrcEndpoint(
  track: TrackId,
  tap: PatchTapPoint = 'PST',
  leg = 0,
): PatchEndpoint {
  const f = tapPointToSrcFields(tap);
  return {
    track_type: track.track_type,
    track_idx: track.index,
    group: f.group,
    sec_type: -1,
    sec_idx: leg,
    cid: f.cid,
    extra: f.extra,
  };
}

/** Derive LV1 `src` `(group, cid, extra)` for Internal routing. */
export function internalSrcFieldsForDest(srcTrackType: number, dstTrackType: number): TapSrcFields {
  switch (dstTrackType) {
    case PATCH_TRACK_TYPE.GP:
    case PATCH_TRACK_TYPE.MAIN:
    case PATCH_TRACK_TYPE.CUE:
      return {
        group: 7,
        cid: srcTrackType === PATCH_TRACK_TYPE.CENTER || srcTrackType === PATCH_TRACK_TYPE.MONO ? 0 : 2,
        extra: 1,
      };
    case PATCH_TRACK_TYPE.FX:
    case PATCH_TRACK_TYPE.MON:
      return srcTrackType === PATCH_TRACK_TYPE.TB
        ? { group: 7, cid: 2, extra: 1 }
        : { group: 7, cid: 0, extra: 0 };
    case PATCH_TRACK_TYPE.CENTER:
    case PATCH_TRACK_TYPE.MONO:
    case PATCH_TRACK_TYPE.MTX:
    case PATCH_TRACK_TYPE.OUTPUTS:
    case PATCH_TRACK_TYPE.CONTROL_ROOM:
      return { group: 7, cid: 0, extra: 1 };
    case PATCH_TRACK_TYPE.AUTO_MIX:
      return { group: 16, cid: -1, extra: 1 };
    default:
      return { group: 0, cid: 8, extra: 1 };
  }
}

/** Internal audio source endpoint (track feeding Group, Main, Matrix, Cue). */
export function makeInternalSrcEndpoint(
  track: TrackId,
  tap?: PatchTapPoint,
  dstTrackType?: number,
): PatchEndpoint {
  const f = tap
    ? tapPointToSrcFields(tap)
    : dstTrackType !== undefined
      ? internalSrcFieldsForDest(track.track_type, dstTrackType)
      : { group: 7, cid: 2, extra: 1 };
  return {
    track_type: track.track_type,
    track_idx: track.index,
    group: f.group,
    sec_type: -1,
    sec_idx: -1,
    cid: f.cid,
    extra: f.extra,
  };
}

/** Internal audio destination endpoint (Group, Main, Matrix slot `0..11`, Cue). */
export function makeInternalDstEndpoint(
  track: TrackId,
  dstSlot = -1,
): PatchEndpoint {
  return {
    track_type: track.track_type,
    track_idx: track.index,
    group: 0,
    sec_type: dstSlot,
    sec_idx: -1,
    cid: -1,
    extra: PATCH_DST_EXTRA.AUDIO,
  };
}

/** SideChain Key source endpoint using LV1 `SCO` tap (`group=16, cid=-1, extra=-1`). */
export function makeSideChainSrcEndpoint(track: TrackId): PatchEndpoint {
  return {
    track_type: track.track_type,
    track_idx: track.index,
    group: 16,
    sec_type: -1,
    sec_idx: -1,
    cid: -1,
    extra: 1,
  };
}

/** SideChain Key destination endpoint on a track plugin rack slot (`dst_extra=1`). */
export function makeSideChainDstEndpoint(track: TrackId, slot: number): PatchEndpoint {
  return {
    track_type: track.track_type,
    track_idx: track.index,
    group: 4,
    sec_type: slot,
    sec_idx: -1,
    cid: -1,
    extra: PATCH_DST_EXTRA.SIDECHAIN,
  };
}

/** Control destination endpoint (`dst_extra=2`: DCA, MuteGp, AutoMix, Delay Group, Latency Group). */
export function makeControlDstEndpoint(trackType: number, index: number): PatchEndpoint {
  return {
    track_type: trackType,
    track_idx: index,
    group: 0,
    sec_type: -1,
    sec_idx: -1,
    cid: -1,
    extra: PATCH_DST_EXTRA.CONTROL,
  };
}

/** Delay Group destination endpoint (`tt=17`, `dst_extra=2`). */
export function makeDelayGroupDstEndpoint(groupIdx: number): PatchEndpoint {
  return makeControlDstEndpoint(PATCH_TRACK_TYPE.DELAY_GPS, groupIdx);
}

/** Latency Group destination endpoint (`tt=21`, `dst_extra=2`). */
export function makeLatencyGroupDstEndpoint(groupIdx: number): PatchEndpoint {
  return makeControlDstEndpoint(PATCH_TRACK_TYPE.LATENCY_GPS, groupIdx);
}

/** External Insert return/send destination endpoint (`tt=18`). */
export function makeExtInsDstEndpoint(
  extIdx: number,
  leg: 0 | 1 = 0,
  bank: 0 | 1 = 0,
  dstExtra: number = PATCH_DST_EXTRA.AUDIO,
): PatchEndpoint {
  return {
    track_type: PATCH_TRACK_TYPE.EXT_INS,
    track_idx: extIdx,
    group: 0,
    sec_type: bank,
    sec_idx: leg,
    cid: -1,
    extra: dstExtra,
  };
}

/** Helper to construct a `PatchAssignment`. */
export function makePatchAssignment(
  src: PatchEndpoint,
  dst: PatchEndpoint,
  flags = 0,
): PatchAssignment {
  return { src, dst, flags };
}

// ---------------------------------------------------------------------------
// Equality & Key Helpers
// ---------------------------------------------------------------------------

export function endpointsEqual(a: PatchEndpoint, b: PatchEndpoint): boolean {
  return (
    a.track_type === b.track_type &&
    a.track_idx === b.track_idx &&
    a.group === b.group &&
    a.sec_type === b.sec_type &&
    a.sec_idx === b.sec_idx &&
    a.cid === b.cid &&
    a.extra === b.extra
  );
}

export function assignmentsEqual(a: PatchAssignment, b: PatchAssignment): boolean {
  return endpointsEqual(a.src, b.src) && endpointsEqual(a.dst, b.dst);
}

export function endpointKey(ep: PatchEndpoint): string {
  return `${ep.track_type}:${ep.track_idx}:${ep.group}:${ep.sec_type}:${ep.sec_idx}:${ep.cid}:${ep.extra}`;
}

export function assignmentKey(a: PatchAssignment): string {
  return `${endpointKey(a.src)}>${endpointKey(a.dst)}`;
}

/**
 * Check whether two source endpoints refer to the same logical audio origin
 * (ignoring tap-point differences on the same track/leg so changing Direct Out tap
 * from PRE to PST does not trigger a false overwrite warning against itself).
 */
export function isSameLogicalSource(a: PatchEndpoint, b: PatchEndpoint): boolean {
  if (a.track_type !== b.track_type || a.track_idx !== b.track_idx) return false;
  if (a.track_type === PATCH_TRACK_TYPE.INPUTS) {
    return a.sec_idx === b.sec_idx;
  }
  const legA = a.sec_idx >= 0 ? a.sec_idx : 0;
  const legB = b.sec_idx >= 0 ? b.sec_idx : 0;
  return legA === legB;
}

/**
 * Return the canonical single-owner destination key for endpoints that accept at most
 * ONE source connection at a time, or `null` for multi-source/summing destinations.
 *
 * Single-owner destinations in LV1:
 * - Channel / Talkback / Control Room Input A/B leg (`dst_sec_type = 0|1`, `dst_extra = 0`)
 * - Physical hardware / DAW output (`tt = 11`, `dst_extra = 0`) — covers Output & Device-to-Device
 * - Plugin SideChain Key (`dst_extra = 1`)
 * - External Insert (`tt = 18`)
 * - Matrix explicit input slot (`tt = 6`, `sec_type >= 0`, `dst_extra = 0`)
 *
 * Note: Input source fan-out (`tt = 10` feeding multiple channels) has distinct destination keys
 * and is therefore always allowed without conflict.
 */
export function singleOwnerDestKey(dst: PatchEndpoint): string | null {
  if (dst.extra === PATCH_DST_EXTRA.SIDECHAIN) {
    return `sc:${dst.track_type}:${dst.track_idx}:s${dst.sec_type}`;
  }
  if (dst.track_type === PATCH_TRACK_TYPE.OUTPUTS && (dst.extra === 0 || dst.extra === -1)) {
    return `out:${dst.track_idx}:${dst.sec_idx}`;
  }
  if (dst.track_type === PATCH_TRACK_TYPE.EXT_INS) {
    return `ext:${dst.track_idx}:${dst.sec_type}:${dst.sec_idx}:${dst.extra}`;
  }
  if (
    (dst.track_type === PATCH_TRACK_TYPE.CH ||
      dst.track_type === PATCH_TRACK_TYPE.TB ||
      dst.track_type === PATCH_TRACK_TYPE.CONTROL_ROOM) &&
    dst.extra === PATCH_DST_EXTRA.AUDIO &&
    (dst.sec_type === 0 || dst.sec_type === 1)
  ) {
    const leg = dst.sec_idx >= 0 ? dst.sec_idx : 0;
    return `in:${dst.track_type}:${dst.track_idx}:b${dst.sec_type}:l${leg}`;
  }
  if (
    dst.track_type === PATCH_TRACK_TYPE.MTX &&
    dst.extra === PATCH_DST_EXTRA.AUDIO &&
    dst.sec_type >= 0
  ) {
    return `mtx:${dst.track_idx}:slot${dst.sec_type}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fast Lookup Helpers on PatchSnapshot
// ---------------------------------------------------------------------------

export function findDeviceByAssignIdx(
  snapshot: PatchSnapshot,
  assignIdx: number,
): PatchDeviceInfo | undefined {
  return snapshot.devices.find((d) => d.assign_idx === assignIdx);
}

export function findDeviceChannel(
  device: PatchDeviceInfo | undefined,
  direction: 'in' | 'out',
  channelIdx: number,
): PatchChannelInfo | undefined {
  if (!device) return undefined;
  const list = direction === 'in' ? device.in_channels : device.out_channels;
  return list.find((ch) => ch.index === channelIdx) ?? list[channelIdx];
}

/** Find the current hardware / DAW input assignment feeding `(track, bank, leg)`. */
export function findInputSourceForTrack(
  snapshot: PatchSnapshot,
  track: TrackId,
  bank: 0 | 1,
  leg: 0 | 1 = 0,
): PatchAssignment | null {
  for (const a of snapshot.assignments) {
    if (a.src.track_type !== PATCH_TRACK_TYPE.INPUTS) continue;
    if (a.dst.track_type !== track.track_type || a.dst.track_idx !== track.index) continue;
    if (a.dst.extra !== PATCH_DST_EXTRA.AUDIO) continue;
    if (a.dst.sec_type !== bank) continue;
    const dstLeg = a.dst.sec_idx >= 0 ? a.dst.sec_idx : 0;
    if (dstLeg === leg) return a;
  }
  return null;
}

/** Find all hardware / DAW output or Direct Out assignments sourced from `track`. */
export function findHardwareOutputsForTrack(
  snapshot: PatchSnapshot,
  track: TrackId,
): PatchAssignment[] {
  const out: PatchAssignment[] = [];
  for (const a of snapshot.assignments) {
    if (a.src.track_type !== track.track_type || a.src.track_idx !== track.index) continue;
    if (a.dst.track_type !== PATCH_TRACK_TYPE.OUTPUTS) continue;
    if (a.dst.extra !== PATCH_DST_EXTRA.AUDIO && a.dst.extra !== -1) continue;
    out.push(a);
  }
  out.sort((a, b) => {
    const legA = a.src.sec_idx >= 0 ? a.src.sec_idx : 0;
    const legB = b.src.sec_idx >= 0 ? b.src.sec_idx : 0;
    if (legA !== legB) return legA - legB;
    if (a.dst.track_idx !== b.dst.track_idx) return a.dst.track_idx - b.dst.track_idx;
    return a.dst.sec_idx - b.dst.sec_idx;
  });
  return out;
}

/** Find whichever assignment currently occupies physical hardware output `(assignIdx, channelIdx)`. */
export function findOutputOccupant(
  snapshot: PatchSnapshot,
  assignIdx: number,
  channelIdx: number,
): PatchAssignment | null {
  for (const a of snapshot.assignments) {
    if (a.dst.track_type !== PATCH_TRACK_TYPE.OUTPUTS) continue;
    if (a.dst.extra !== PATCH_DST_EXTRA.AUDIO && a.dst.extra !== -1) continue;
    if (a.dst.track_idx === assignIdx && a.dst.sec_idx === channelIdx) {
      return a;
    }
  }
  return null;
}

/** Find the current SideChain Key assignment for `(track, slot)`. */
export function findSideChainSource(
  snapshot: PatchSnapshot,
  track: TrackId,
  slot: number,
): PatchAssignment | null {
  let trackFallback: PatchAssignment | null = null;
  for (const a of snapshot.assignments) {
    if (a.dst.extra !== PATCH_DST_EXTRA.SIDECHAIN) continue;
    if (a.dst.track_type !== track.track_type || a.dst.track_idx !== track.index) continue;
    if (a.dst.sec_type === slot) return a;
    if (a.dst.sec_type === -1 && !trackFallback) {
      trackFallback = a;
    }
  }
  return trackFallback;
}

// ---------------------------------------------------------------------------
// Compact & Human-Readable Label Formatters
// ---------------------------------------------------------------------------

/** Native LV1 numbered device label (e.g. `2-SG4000-2`, `1-DAW-1`). */
export function formatDeviceSlotPrefix(device: PatchDeviceInfo): string {
  const raw = (device.name || device.model || '').trim();
  const slot = device.assign_idx + 1;
  if (!raw) return `${slot}-IO`;
  return `${slot}-${raw}`;
}

/** Derive a concise console prefix for a SoundGrid device (e.g. `2-SG4000-2`, `1-DAW-1`). */
export function formatDeviceShortPrefix(device: PatchDeviceInfo): string {
  return formatDeviceSlotPrefix(device);
}

function findStripByEndpoint(
  strips: ReadonlyArray<StripState> | undefined,
  trackType: number,
  trackIdx: number,
): StripState | undefined {
  if (!strips) return undefined;
  return strips.find((s) => s.id.track_type === trackType && s.id.index === trackIdx);
}

function defaultTrackLabel(trackType: number, trackIdx: number): string {
  const n = trackIdx + 1;
  switch (trackType) {
    case PATCH_TRACK_TYPE.CH:
      return `Ch ${n}`;
    case PATCH_TRACK_TYPE.GP:
      return `Grp ${n}`;
    case PATCH_TRACK_TYPE.FX:
      return `FX ${n}`;
    case PATCH_TRACK_TYPE.MAIN:
      return 'Main LR';
    case PATCH_TRACK_TYPE.CENTER:
      return 'Center';
    case PATCH_TRACK_TYPE.MONO:
      return 'Mono';
    case PATCH_TRACK_TYPE.MTX:
      return `Mtx ${n}`;
    case PATCH_TRACK_TYPE.CUE:
      return 'Cue';
    case PATCH_TRACK_TYPE.TB:
      return 'Talkback';
    case PATCH_TRACK_TYPE.DCA:
      return `DCA ${n}`;
    case PATCH_TRACK_TYPE.MUTE_GP:
      return `Mute Gp ${n}`;
    case PATCH_TRACK_TYPE.DELAY_GPS:
      return `Delay Gp ${n}`;
    case PATCH_TRACK_TYPE.EXT_INS:
      return `ExtIns ${n}`;
    case PATCH_TRACK_TYPE.AUTO_MIX:
      return `AutoMix ${n}`;
    case PATCH_TRACK_TYPE.LATENCY_GPS:
      return `Latency Gp ${n}`;
    case PATCH_TRACK_TYPE.CONTROL_ROOM:
      return 'Control Room';
    case PATCH_TRACK_TYPE.MON:
      return `Mon ${n}`;
    default:
      return `T${trackType} #${n}`;
  }
}

/**
 * Format a compact console-strip label for an endpoint (e.g. `SG4000 ML 1`, `DAW 1`, `Ch 3`).
 */
export function formatCompactEndpointLabel(
  ep: PatchEndpoint | null | undefined,
  snapshot: PatchSnapshot,
  strips?: ReadonlyArray<StripState>,
): string {
  if (!ep) return 'None';
  if (ep.track_type === PATCH_TRACK_TYPE.INPUTS || ep.track_type === PATCH_TRACK_TYPE.OUTPUTS) {
    const dir = ep.track_type === PATCH_TRACK_TYPE.INPUTS ? 'in' : 'out';
    const dev = findDeviceByAssignIdx(snapshot, ep.track_idx);
    const ch = findDeviceChannel(dev, dir, ep.sec_idx);
    const chLabel = ch?.short_name?.trim() || `${ep.sec_idx + 1}`;
    if (!dev) return `IO${ep.track_idx + 1} ${chLabel}`;
    const prefix = formatDeviceShortPrefix(dev);
    if (chLabel.toUpperCase().startsWith(prefix.toUpperCase())) {
      return chLabel;
    }
    return `${prefix} ${chLabel}`;
  }

  const strip = findStripByEndpoint(strips, ep.track_type, ep.track_idx);
  const shortNum = stripShortNumber({ track_type: ep.track_type, index: ep.track_idx });
  if (strip) {
    return `${shortNum} ${strip.name}`;
  }
  return defaultTrackLabel(ep.track_type, ep.track_idx);
}

/**
 * Format a full human-readable label for confirmation dialogs and status displays.
 */
export function formatFullEndpointLabel(
  ep: PatchEndpoint | null | undefined,
  snapshot: PatchSnapshot,
  strips?: ReadonlyArray<StripState>,
): string {
  if (!ep) return 'None';
  if (ep.track_type === PATCH_TRACK_TYPE.INPUTS || ep.track_type === PATCH_TRACK_TYPE.OUTPUTS) {
    const dir = ep.track_type === PATCH_TRACK_TYPE.INPUTS ? 'in' : 'out';
    const dev = findDeviceByAssignIdx(snapshot, ep.track_idx);
    const ch = findDeviceChannel(dev, dir, ep.sec_idx);
    const devName = dev ? `${dev.assign_idx + 1}. ${dev.name.trim() || dev.model.trim() || 'Device'}` : `Device ${ep.track_idx + 1}`;
    const chName =
      ch?.friendly_name?.trim() ||
      ch?.short_name?.trim() ||
      `${dir === 'in' ? 'In' : 'Out'} ${ep.sec_idx + 1}`;
    return `${devName} - ${chName}`;
  }

  const strip = findStripByEndpoint(strips, ep.track_type, ep.track_idx);
  const baseName = strip
    ? `${stripShortNumber(strip.id)} ${strip.name}`
    : defaultTrackLabel(ep.track_type, ep.track_idx);

  if (ep.extra === PATCH_DST_EXTRA.SIDECHAIN) {
    const slotText = ep.sec_type >= 0 ? `Slot ${ep.sec_type + 1} SideChain` : 'SideChain';
    return `${baseName} (${slotText})`;
  }

  if (
    (ep.track_type === PATCH_TRACK_TYPE.CH ||
      ep.track_type === PATCH_TRACK_TYPE.TB ||
      ep.track_type === PATCH_TRACK_TYPE.CONTROL_ROOM) &&
    ep.extra === PATCH_DST_EXTRA.AUDIO &&
    (ep.sec_type === 0 || ep.sec_type === 1)
  ) {
    const bankLabel = ep.sec_type === 1 ? 'In B' : 'In A';
    const isStereo = (strip?.channels ?? 1) >= 2;
    const legLabel = isStereo ? (ep.sec_idx === 1 ? ' R' : ' L') : '';
    return `${baseName} (${bankLabel}${legLabel})`;
  }

  if (ep.track_type === PATCH_TRACK_TYPE.MTX && ep.extra === PATCH_DST_EXTRA.AUDIO && ep.sec_type >= 0) {
    return `${baseName} (In ${ep.sec_type + 1})`;
  }

  if (ep.track_type === PATCH_TRACK_TYPE.EXT_INS) {
    const legLabel = ep.sec_idx === 1 ? ' R' : ' L';
    return `${baseName}${legLabel}`;
  }

  // Output / Direct Out source leg & tap annotations
  const tap = srcFieldsToTapPoint(ep);
  if (ep.track_type === PATCH_TRACK_TYPE.CH && tap) {
    const isStereo = (strip?.channels ?? 1) >= 2;
    const legLabel = isStereo ? (ep.sec_idx === 1 ? ' R' : ' L') : '';
    return `${baseName}${legLabel} (${tap})`;
  }

  if (strip && strip.channels >= 2 && (ep.sec_idx === 0 || ep.sec_idx === 1)) {
    return `${baseName} ${ep.sec_idx === 1 ? 'R' : 'L'}`;
  }

  return baseName;
}

/** Compact label for a track's active Input A/B source (`2-SG4000-2 ML 1`, `1-DAW-1 ASIO 1`, `None`). */
export function formatInputShortLabel(
  snapshot: PatchSnapshot,
  track: TrackId,
  bank: 0 | 1,
  leg: 0 | 1 = 0,
): string {
  const asgn = findInputSourceForTrack(snapshot, track, bank, leg);
  if (!asgn) return 'None';
  return formatCompactEndpointLabel(asgn.src, snapshot);
}

/** Ultra-compact LV1 Overview top-cap label (`1- AS 1`, `7- ML 3`, `2- ML 1`, or empty `''` when unassigned). */
export function formatStripInputCapLabel(
  snapshot: PatchSnapshot,
  track: TrackId,
  bank: 0 | 1,
  leg: 0 | 1 = 0,
): string {
  const asgn = findInputSourceForTrack(snapshot, track, bank, leg);
  if (!asgn) return '';
  const ep = asgn.src;
  if (ep.track_type !== PATCH_TRACK_TYPE.INPUTS) return '';
  const dev = findDeviceByAssignIdx(snapshot, ep.track_idx);
  const ch = findDeviceChannel(dev, 'in', ep.sec_idx);
  const slot = (dev ? dev.assign_idx : ep.track_idx) + 1;
  const num = ch?.label?.trim() || String(ep.sec_idx + 1);
  const conn = (ch?.connector || ch?.short_name || '').trim().toLowerCase();
  let code = '';
  if (conn.startsWith('mic') || conn.startsWith('ml')) code = 'ML';
  else if (conn.startsWith('asio') || conn.startsWith('daw')) code = 'AS';
  else if (conn.startsWith('line') || conn.startsWith('ln')) code = 'LN';
  else if (conn.startsWith('aes')) code = 'AE';
  else if (conn.startsWith('adat')) code = 'AD';
  else if (conn.startsWith('madi')) code = 'MA';
  else if (conn.startsWith('exp')) code = 'EX';
  else if (conn.startsWith('phone') || conn.startsWith('ph')) code = 'PH';
  else if (conn) code = conn.slice(0, 2).toUpperCase();
  else code = dev?.gender === 'driver' ? 'AS' : 'IN';
  return `${slot}- ${code} ${num}`;
}

/** Human label for a plugin slot's SideChain Key source (`Ch 1 Kick`, or `not connected`). */
export function formatSideChainLabel(
  snapshot: PatchSnapshot,
  strips: ReadonlyArray<StripState>,
  track: TrackId,
  slot: number,
): string {
  const asgn = findSideChainSource(snapshot, track, slot);
  if (!asgn) return 'not connected';
  return formatCompactEndpointLabel(asgn.src, snapshot, strips);
}

// ---------------------------------------------------------------------------
// Single-Owner Overwrite Conflict Detector
// ---------------------------------------------------------------------------

/**
 * Inspect proposed `unassign` and `assign` patch mutations against the live `PatchSnapshot`,
 * detect any displaced existing connections on single-owner destinations (Channel Input A/B leg,
 * physical hardware output `tt=11`, SideChain Key `dst_extra=1`, External Insert `tt=18`,
 * Matrix explicit input slot), auto-append displaced entries to `unassign`, and populate
 * `conflicts[]` for the native overwrite confirmation modal.
 *
 * Input source fan-out (one mic feeding multiple channels) is allowed and never flagged.
 */
export function buildPatchChangeWithConflicts(
  snapshot: PatchSnapshot,
  strips: ReadonlyArray<StripState>,
  unassign: PatchAssignment[],
  assign: PatchAssignment[],
  title?: string,
): PatchChangeRequest {
  const unassignKeys = new Set<string>();
  const finalUnassign: PatchAssignment[] = [];

  for (const item of unassign) {
    const k = assignmentKey(item);
    if (!unassignKeys.has(k)) {
      unassignKeys.add(k);
      finalUnassign.push(item);
    }
  }

  // Index live snapshot assignments by single-owner destination key
  const liveByDest = new Map<string, PatchAssignment[]>();
  for (const existing of snapshot.assignments) {
    const dKey = singleOwnerDestKey(existing.dst);
    if (!dKey) continue;
    const list = liveByDest.get(dKey);
    if (list) list.push(existing);
    else liveByDest.set(dKey, [existing]);
  }

  const conflicts: PatchConflictItem[] = [];
  const conflictKeys = new Set<string>();

  for (const next of assign) {
    const dKey = singleOwnerDestKey(next.dst);
    if (!dKey) continue;
    const existingList = liveByDest.get(dKey);
    if (!existingList || existingList.length === 0) continue;

    for (const existing of existingList) {
      if (assignmentsEqual(existing, next)) continue;

      const exKey = assignmentKey(existing);
      if (!unassignKeys.has(exKey)) {
        unassignKeys.add(exKey);
        finalUnassign.push(existing);
      }

      // Same logical source updating its tap point on the same destination is not an overwrite conflict
      if (isSameLogicalSource(existing.src, next.src)) continue;

      const cKey = `${dKey}::${exKey}`;
      if (conflictKeys.has(cKey)) continue;
      conflictKeys.add(cKey);

      conflicts.push({
        targetLabel: formatFullEndpointLabel(next.dst, snapshot, strips),
        previousSourceLabel: formatFullEndpointLabel(existing.src, snapshot, strips),
        nextSourceLabel: formatFullEndpointLabel(next.src, snapshot, strips),
        displaced: existing,
      });
    }
  }

  return {
    title,
    unassign: finalUnassign,
    assign,
    conflicts,
  };
}
