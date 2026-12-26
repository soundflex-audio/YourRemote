export function comparePointSeries(nativePts, jsPts, heightPx) {
  const n = nativePts?.length;
  const invalid = { n: 0, maxDx: Infinity, maxDyShort: Infinity, maxDyPx: Infinity, rmsDyPx: Infinity, worst: null };
  if (!n || n !== jsPts?.length) return invalid;
  let maxDx = 0;
  let maxDyShort = 0;
  let sumSq = 0;
  let worst = null;
  for (let i = 0; i < n; i++) {
    const dx = Math.abs(nativePts[i][0] - jsPts[i][0]);
    const dy = Math.abs(nativePts[i][1] - jsPts[i][1]);
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return invalid;
    if (dx > maxDx) maxDx = dx;
    if (dy > maxDyShort) {
      maxDyShort = dy;
      worst = { idx: i, x: nativePts[i][0], nativeY: nativePts[i][1], jsY: jsPts[i][1], dy };
    }
    sumSq += dy * dy;
  }
  const pxScale = heightPx / 1000;
  return {
    n,
    maxDx,
    maxDyShort,
    maxDyPx: +(maxDyShort * pxScale).toFixed(3),
    rmsDyPx: +(Math.sqrt(sumSq / n) * pxScale).toFixed(3),
    worst,
  };
}
