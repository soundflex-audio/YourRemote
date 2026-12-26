export function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

export function clamp01(v: number): number {
  return clamp(v, 0, 1);
}

export function logToNorm(val: number, min: number, max: number): number {
  const c = clamp(val, min, max);
  return clamp01(Math.log(c / min) / Math.log(max / min));
}

export function normToLog(norm: number, min: number, max: number): number {
  return min * Math.pow(max / min, clamp01(norm));
}

export function linToNorm(val: number, min: number, max: number): number {
  if (max <= min) return 0;
  return clamp01((clamp(val, min, max) - min) / (max - min));
}

export function normToLin(norm: number, min: number, max: number): number {
  return min + clamp01(norm) * (max - min);
}

export function grDbToNorm(grDb: number | undefined): number {
  if (grDb === undefined || !Number.isFinite(grDb)) return 0;
  return clamp01(Math.abs(grDb) / 30);
}
