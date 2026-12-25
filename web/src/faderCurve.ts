/**
 * Exact eMotion LV1 fader, digital trim, and meter taper tables extracted from
 * LV1's native `OVVFaderLarge` / `EMO-Track` ParamXML `<ScaleType Type="linearRanges">`.
 */
export const MIN_DB = -144.0;
export const MAX_DB = 10.0;

/**
 * Exact LV1 fader & digital trim linearRanges knots:
 *   State:     0    59   176   529   764  1000
 *   RealWorld: -144 -60  -40   -10     0    10
 */
const FADER_KNOTS: ReadonlyArray<readonly [number, number]> = [
  [0.0, -144.0],
  [0.059, -60.0],
  [0.176, -40.0],
  [0.529, -10.0],
  [0.764, 0.0],
  [1.0, 10.0],
];

/**
 * Exact LV1 output VU meter linearRanges knots (`PARAM_METER_M`):
 *   State:     0    59   176   529   764  1000
 *   RealWorld: -81  -60  -40   -10     0    10
 * Color switches in `OVVFaderLarge`:
 *   #8cff00 (bottom .. -10 dB = 52.9%)
 *   #f3fa1d (-10 dB .. 0 dB   = 52.9% .. 76.4%)
 *   #ff4f4f (0 dB .. +10 dB   = 76.4% .. 100%)
 */
const METER_KNOTS: ReadonlyArray<readonly [number, number]> = [
  [0.0, -81.0],
  [0.059, -60.0],
  [0.176, -40.0],
  [0.529, -10.0],
  [0.764, 0.0],
  [1.0, 10.0],
];

export function dbToNorm(db: number): number {
  if (!Number.isFinite(db) || db <= MIN_DB) return 0;
  if (db >= MAX_DB) return 1;
  for (let i = 1; i < FADER_KNOTS.length; i++) {
    const [n0, d0] = FADER_KNOTS[i - 1];
    const [n1, d1] = FADER_KNOTS[i];
    if (db <= d1) {
      const t = (db - d0) / (d1 - d0);
      return n0 + t * (n1 - n0);
    }
  }
  return 1;
}

export function normToDb(norm: number): number {
  const n = Math.max(0, Math.min(1, norm));
  if (n <= 0.001) return MIN_DB;
  for (let i = 1; i < FADER_KNOTS.length; i++) {
    const [n0, d0] = FADER_KNOTS[i - 1];
    const [n1, d1] = FADER_KNOTS[i];
    if (n <= n1) {
      const t = (n - n0) / (n1 - n0);
      const raw = d0 + t * (d1 - d0);
      return Math.round(raw * 10) / 10;
    }
  }
  return MAX_DB;
}

export function meterDbToRatio(db: number): number {
  if (!Number.isFinite(db) || db <= -81.0) return 0;
  if (db >= 10.0) return 1;
  for (let i = 1; i < METER_KNOTS.length; i++) {
    const [n0, d0] = METER_KNOTS[i - 1];
    const [n1, d1] = METER_KNOTS[i];
    if (db <= d1) {
      const t = (db - d0) / (d1 - d0);
      return n0 + t * (n1 - n0);
    }
  }
  return 1;
}

/** Exact dB ticks shown alongside LV1's Big Fader track. */
export const LV1_FADER_TICKS: ReadonlyArray<{ db: number; label: string; pos: number }> = [
  { db: 10, label: '10', pos: dbToNorm(10) },
  { db: 5, label: '5', pos: dbToNorm(5) },
  { db: 0, label: '0', pos: dbToNorm(0) },
  { db: -5, label: '-5', pos: dbToNorm(-5) },
  { db: -10, label: '-10', pos: dbToNorm(-10) },
  { db: -20, label: '-20', pos: dbToNorm(-20) },
  { db: -30, label: '-30', pos: dbToNorm(-30) },
  { db: -40, label: '-40', pos: dbToNorm(-40) },
  { db: -50, label: '-50', pos: dbToNorm(-50) },
  { db: -60, label: '-60', pos: dbToNorm(-60) },
  { db: -144, label: '-∞', pos: 0 },
];

/** Format fader dB exactly as LV1 displays it (`-16.0`, `-144.0`, `-5.7`, `0.0`, `3.5`). */
export function formatLv1Db(db: number): string {
  if (!Number.isFinite(db) || db <= -143.95) return '-144.0';
  if (Math.abs(db) < 0.05) return '0.0';
  return db.toFixed(1);
}

/** Format peak-hold dB exactly as LV1 displays it (`-Inf`, `-4.1`, `0.0`, `2.6`). */
export function formatPeakDb(db: number): string {
  if (!Number.isFinite(db) || db <= -80.9) return '-Inf';
  if (Math.abs(db) < 0.05) return '0.0';
  return db.toFixed(1);
}

/** Format preamp gain / digital trim dB (`0.0`, `20.0`, `-3.5`). */
export function formatTrimGainDb(db: number): string {
  if (!Number.isFinite(db) || db <= -143.95) return '-Inf';
  if (Math.abs(db) < 0.05) return '0.0';
  return db.toFixed(1);
}

/**
 * Exact 32-color eMotion LV1 track palette indexed directly by 0-based `group 18, cid -1`:
 * verified live on LV1 v17 (Ch 1..16 = 13 -> #0fa2ab, LR & Matrix = 8 -> #1b6cff,
 * FX = 2 -> #61ac61, Link/DCA = 24 -> #fa7b14).
 */
export const LV1_PALETTE: ReadonlyArray<string> = [
  '#3c5f7b',
  '#6455af',
  '#61ac61',
  '#1a8e66',
  '#87ccd1',
  '#6c869b',
  '#d9a964',
  '#d96464',
  '#1b6cff',
  '#239dcb',
  '#05ffff',
  '#136a84',
  '#87a5d2',
  '#0fa2ab',
  '#718f76',
  '#64ffa5',
  '#8c51c0',
  '#cd878c',
  '#ffe664',
  '#e14040',
  '#ffffff',
  '#b4055a',
  '#8cff12',
  '#a0a0a0',
  '#fa7b14',
  '#ff00ff',
  '#cc8ec1',
  '#e4618d',
  '#98845c',
  '#946b7c',
  '#a04182',
  '#5e98a0',
];

export function getLv1PaletteColor(colorIndex: number): string {
  const idx = ((Math.round(colorIndex) % LV1_PALETTE.length) + LV1_PALETTE.length) % LV1_PALETTE.length;
  return LV1_PALETTE[idx] ?? '#0fa2ab';
}

export function getContrastText(hex: string): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#111111';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.34 ? '#111111' : '#f2f2f2';
}
