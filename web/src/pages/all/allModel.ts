import type { AuxBusInfo, StripState, TrackId } from '../../types';

/** Official LV1 OVLA (All page) logical canvas dimensions from Overview.bundle GUIXML. */
export const OVLA_STAGE_W = 1920;
export const OVLA_STAGE_H = 984;
export const OVLA_STRIP_W = 39;
export const OVLA_STRIP_H = 231;

/** Official LV1 OVVFaderSmall (ovFS) slider geometry inside each 39x231 strip. */
export const OVFS_FADER_RECT = {
  l: 2,
  t: 50,
  w: 35,
  h: 163,
  thumbW: 35,
  thumbH: 25,
} as const;

export interface OvlaTextHeader {
  id: string;
  label: string;
  left: number;
  top: number;
  width: number;
  height: number;
  align?: 'left' | 'center' | 'right';
}

/** Exact OVLA section headers from Overview.bundle/Contents/Resources/GUIXML/1000.xml. */
export const OVLA_HEADERS: ReadonlyArray<OvlaTextHeader> = [
  { id: 'input', label: 'Input', left: 595, top: 15, width: 90, height: 24, align: 'center' },
  { id: 'mix-busses', label: 'Mix Busses', left: 1285, top: 15, width: 140, height: 24, align: 'left' },
  { id: 'dca', label: 'DCA', left: 644, top: 849, width: 70, height: 24, align: 'left' },
  { id: 'master', label: 'Master', left: 969, top: 849, width: 100, height: 24, align: 'right' },
];

export interface OvlaSlotSpec {
  slotId: string;
  left: number;
  top: number;
  trackType: number;
  index: number;
}

export interface OvlaResolvedSlot extends OvlaSlotSpec {
  strip: StripState | null;
}

function buildBankSlots(
  bankId: string,
  left: number,
  top: number,
  trackType: number,
  startIndex: number,
  count: number,
): OvlaSlotSpec[] {
  const out: OvlaSlotSpec[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      slotId: `${bankId}-${i}`,
      left: left + i * OVLA_STRIP_W,
      top,
      trackType,
      index: startIndex + i,
    });
  }
  return out;
}

/**
 * Exact 13-bank OVLA slot grid from Overview.bundle/Contents/Resources/GUIXML/1000.xml.
 * Unpopulated slots render native OVVEmpty (ovEF) frames so console topology (16/32/64/80ch)
 * preserves exact LV1 spatial alignment.
 */
export const OVLA_SLOT_SPECS: ReadonlyArray<OvlaSlotSpec> = [
  // Row 1 (t = 52)
  ...buildBankSlots('ch1-16', 9, 52, 0, 0, 16),
  ...buildBankSlots('ch17-32', 648, 52, 0, 16, 16),
  ...buildBankSlots('grp1-16', 1287, 52, 1, 0, 16),
  // Row 2 (t = 283)
  ...buildBankSlots('ch33-48', 9, 283, 0, 32, 16),
  ...buildBankSlots('ch49-64', 648, 283, 0, 48, 16),
  ...buildBankSlots('fx1-8', 1287, 283, 2, 0, 8),
  // Row 3 (t = 514)
  ...buildBankSlots('ch65-80', 9, 514, 0, 64, 16),
  ...buildBankSlots('mon1-16', 1287, 514, 25, 0, 16),
  // Row 4 (t = 745)
  ...buildBankSlots('dca1-16', 9, 745, 12, 0, 16),
  { slotId: 'main-lr', left: 1077, top: 745, trackType: 3, index: 0 },
  { slotId: 'main-c', left: 1116, top: 745, trackType: 4, index: 0 },
  { slotId: 'main-m', left: 1155, top: 745, trackType: 5, index: 0 },
  { slotId: 'util-cue', left: 1194, top: 745, trackType: 7, index: 0 },
  { slotId: 'util-tb', left: 1233, top: 745, trackType: 8, index: 0 },
  ...buildBankSlots('mon17-24', 1287, 745, 25, 16, 8),
  ...buildBankSlots('mtx1-8', 1599, 745, 6, 0, 8),
];

export function resolveOvlaSlots(strips: ReadonlyArray<StripState>): OvlaResolvedSlot[] {
  const byId = new Map<string, StripState>();
  for (const s of strips) {
    byId.set(`${s.id.track_type}:${s.id.index}`, s);
  }
  return OVLA_SLOT_SPECS.map((spec) => ({
    ...spec,
    strip: byId.get(`${spec.trackType}:${spec.index}`) ?? null,
  }));
}

/**
 * Format strip names inside the 39x32 two-line OVVFaderSmall header to match native LV1
 * abbreviations (`Chn 1`, `Group 1`, `Fx 1`, `Mon 1`, `Matrx 1`, `Link 1`, `Centr`, `Talk Back`)
 * while preserving user-customized channel names across two lines.
 */
export function formatAllStripName(strip: Pick<StripState, 'id' | 'name'>): string {
  const raw = strip.name.trim();
  const chMatch = raw.match(/^Channel\s+(\d+)$/i);
  if (chMatch) return `Chn\n${chMatch[1]}`;

  const grpMatch = raw.match(/^Group\s+(\d+)$/i);
  if (grpMatch) return `Group\n${grpMatch[1]}`;

  const fxMatch = raw.match(/^Fx\s+(\d+)$/i);
  if (fxMatch) return `Fx\n${fxMatch[1]}`;

  const monMatch = raw.match(/^Mon\s+(\d+)$/i);
  if (monMatch) return `Mon\n${monMatch[1]}`;

  const mtxMatch = raw.match(/^Matrix\s+(\d+)$/i);
  if (mtxMatch) return `Matrx\n${mtxMatch[1]}`;

  const linkMatch = raw.match(/^Link\s+(\d+)$/i);
  if (linkMatch) return `Link\n${linkMatch[1]}`;

  if (/^Center$/i.test(raw)) return 'Centr';
  if (/^Talk\s*Back$/i.test(raw)) return 'Talk\nBack';

  if (raw.length > 0) return raw;
  return formatAllStripNumber(strip.id);
}

/**
 * Bottom-right channel number shown beside the Cue icon on OVVFaderSmall
 * (`1..80`, `1..16`, `1..8`, `1..24`, `LR`, `C`, `M`, `CUE`, `TB`).
 */
export function formatAllStripNumber(id: TrackId): string {
  const n = id.index + 1;
  switch (id.track_type) {
    case 0:
    case 1:
    case 2:
    case 6:
    case 12:
    case 25:
      return String(n);
    case 3:
      return 'LR';
    case 4:
      return 'C';
    case 5:
      return 'M';
    case 7:
      return 'CUE';
    case 8:
      return 'TB';
    default:
      return String(n);
  }
}

export function stripCanSendToAux(strip: Pick<StripState, 'id'>, bus: Pick<AuxBusInfo, 'track'>): boolean {
  if (strip.id.track_type !== 0 && strip.id.track_type !== 1 && strip.id.track_type !== 2) {
    return false;
  }
  return !(strip.id.track_type === bus.track.track_type && strip.id.index === bus.track.index);
}

export interface AllStageFit {
  scale: number;
  scaledW: number;
  scaledH: number;
  scrollable: boolean;
}

const MIN_TOUCH_SCALE = 0.55;

export function computeAllStageFit(viewportW: number, viewportH: number): AllStageFit {
  const w = Math.max(1, viewportW);
  const h = Math.max(1, viewportH);
  const fitScale = Math.min(w / OVLA_STAGE_W, h / OVLA_STAGE_H);
  const scrollable = fitScale < MIN_TOUCH_SCALE;
  const scale = scrollable ? MIN_TOUCH_SCALE : fitScale;
  return {
    scale,
    scaledW: Math.floor(OVLA_STAGE_W * scale),
    scaledH: Math.floor(OVLA_STAGE_H * scale),
    scrollable,
  };
}
