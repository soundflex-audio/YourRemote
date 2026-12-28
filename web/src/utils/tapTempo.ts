export const MIN_TEMPO_BPM = 20;
export const MAX_TEMPO_BPM = 300;
export const DEFAULT_TEMPO_BPM = 120;
export const DEFAULT_TEMPO_WINDOW_SIZE = 8;
export const DEFAULT_TEMPO_GAP_RESET_MS = 2500;

export interface TapTempoState {
  readonly lastTapMs: number | null;
  readonly intervalsMs: readonly number[];
  readonly bpm: number | null;
  readonly tapCount: number;
}

export interface TapTempoOptions {
  maxIntervals?: number;
  resetGapMs?: number;
  minBpm?: number;
  maxBpm?: number;
}

export function clampBpm(
  bpm: number,
  minBpm = MIN_TEMPO_BPM,
  maxBpm = MAX_TEMPO_BPM,
): number {
  const lo = Number.isFinite(minBpm) ? minBpm : MIN_TEMPO_BPM;
  const hi = Number.isFinite(maxBpm) ? Math.max(lo, maxBpm) : MAX_TEMPO_BPM;
  if (!Number.isFinite(bpm)) {
    return Math.round(Math.max(lo, Math.min(hi, DEFAULT_TEMPO_BPM)) * 10) / 10;
  }
  const clamped = Math.max(lo, Math.min(hi, bpm));
  return Math.round(clamped * 10) / 10;
}

export function formatBpm(
  bpm: number,
  precision: 'auto' | 'int' | 'tenth' = 'auto',
): string {
  const clamped = clampBpm(bpm);
  if (precision === 'int') {
    return String(Math.round(clamped));
  }
  if (precision === 'tenth') {
    return clamped.toFixed(1);
  }
  return Math.abs(clamped - Math.round(clamped)) < 0.05
    ? String(Math.round(clamped))
    : clamped.toFixed(1);
}

export function bpmToIntervalMs(bpm: number): number {
  return 60000 / clampBpm(bpm);
}

export function createTapTempoState(): TapTempoState {
  return {
    lastTapMs: null,
    intervalsMs: [],
    bpm: null,
    tapCount: 0,
  };
}

/**
 * Records a tap timestamp and computes tempo from a rolling average of up to
 * `maxIntervals` (default 8) intervals, automatically resetting if the gap
 * exceeds `resetGapMs` (default 2500 ms).
 */
export function recordTap(
  state: TapTempoState,
  nowMs: number,
  options?: TapTempoOptions,
): TapTempoState {
  if (!Number.isFinite(nowMs)) return state;

  const maxIntervals = Math.max(1, Math.floor(options?.maxIntervals ?? DEFAULT_TEMPO_WINDOW_SIZE));
  const resetGapMs = options?.resetGapMs ?? DEFAULT_TEMPO_GAP_RESET_MS;
  const minBpm = options?.minBpm ?? MIN_TEMPO_BPM;
  const maxBpm = options?.maxBpm ?? MAX_TEMPO_BPM;

  if (state.lastTapMs === null) {
    return {
      lastTapMs: nowMs,
      intervalsMs: [],
      bpm: null,
      tapCount: 1,
    };
  }

  const gapMs = nowMs - state.lastTapMs;
  if (gapMs <= 0) {
    return state;
  }

  if (gapMs > resetGapMs) {
    return {
      lastTapMs: nowMs,
      intervalsMs: [],
      bpm: null,
      tapCount: 1,
    };
  }

  const nextIntervals = [...state.intervalsMs, gapMs].slice(-maxIntervals);
  const sum = nextIntervals.reduce((acc, dt) => acc + dt, 0);
  const avgMs = sum / nextIntervals.length;
  const bpm = clampBpm(60000 / avgMs, minBpm, maxBpm);

  return {
    lastTapMs: nowMs,
    intervalsMs: nextIntervals,
    bpm,
    tapCount: state.tapCount + 1,
  };
}
