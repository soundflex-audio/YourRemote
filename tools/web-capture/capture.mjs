#!/usr/bin/env node
/**
 * Automated headless Edge CDP batch screenshotter & VST3 pixel-diff comparator
 * for YourRemote's offline WavesGUITreeRenderer preview mode (`/?preview_plugin=...&bare=1`).
 *
 * Zero external dependencies — uses Node 22+ native WebSocket, fetch, zlib, and local Edge/Chrome.
 *
 * Usage:
 *   node capture.mjs                      # Capture all catalog plugin bundles + match VST3 captures
 *   node capture.mjs --vst-only           # Capture only plugins that have a VST3 ground-truth PNG
 *   node capture.mjs --limit 20           # Capture first 20 plugins
 *   node capture.mjs --filter "H-Delay"   # Capture matching plugins
 *   node capture.mjs --skip-existing      # Skip PNGs already written
 *   node capture.mjs --live               # Auto-discover all plugins in running LV1 & capture live state
 *   node capture.mjs --live --all-slots   # Capture every populated LV1 slot without deduplicating
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const WEB_DIR = path.join(REPO_ROOT, 'web');
const VST_CAPTURES_DIR = path.join(REPO_ROOT, 'tools/vst-capture/captures');
const WAVES_PLUGINS_DIR = 'C:/Program Files (x86)/Waves/Plug-Ins V17';
const OUT_DIR = path.join(__dirname, 'captures');
const OUT_DIR_LIVE = path.join(__dirname, 'captures-live');
const DEV_PORT = 19465;
const BASE_URL = `http://localhost:${DEV_PORT}`;

/**
 * Scan Waves `Plug-Ins V17/*.bundle/Contents/Resources/ProcessXML/1001.xml` to build an exact
 * `(pluginName, channelKind) -> { bundle, subComp }` lookup table (handles multi-plugin bundles
 * like API-550 -> A5AS/A5BS, Q10 -> EQ1S..EQXS, REQ -> RQ2S/RQ4S/RQ6S, C1 -> C1CS/C1GS/C1SS).
 */
function buildProcessXmlIndex() {
  const byExact = new Map();
  const byCompact = new Map();
  if (!fs.existsSync(WAVES_PLUGINS_DIR)) return { byExact, byCompact };

  const compact = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

  for (const dirent of fs.readdirSync(WAVES_PLUGINS_DIR, { withFileTypes: true })) {
    if (!dirent.isDirectory() || !dirent.name.endsWith('.bundle')) continue;
    const bundle = dirent.name.slice(0, -'.bundle'.length);
    const xmlPath = path.join(WAVES_PLUGINS_DIR, dirent.name, 'Contents/Resources/ProcessXML/1001.xml');
    if (!fs.existsSync(xmlPath)) continue;
    let xml = '';
    try {
      xml = fs.readFileSync(xmlPath, 'utf8');
    } catch {
      continue;
    }
    const blocks = xml.match(/<SubComponent>[\s\S]*?<\/SubComponent>/g) || [];
    for (const block of blocks) {
      const m = block.match(/<SubComponentType\s+Name="([^"]+)"[^>]*>\s*'?([A-Za-z0-9_]{4})'?\s*<\/SubComponentType>/i);
      if (!m) continue;
      const name = m[1].trim();
      const subComp = m[2].trim();
      let ch = 'stereo';
      if (/mono_to_stereo/i.test(block)) ch = 'm2s';
      else if (/5dot0|5dot1|surround/i.test(block)) ch = 'surround';
      else if (/(?:default_mono(?:_side_chain)?|mono_to_\d+)\b/i.test(block) && !/stereo/i.test(block)) ch = 'mono';

      const entry = { bundle, subComp };
      const keyExact = `${name.toLowerCase()}::${ch}`;
      if (!byExact.has(keyExact)) byExact.set(keyExact, entry);
      const keyComp = `${compact(name)}::${ch}`;
      if (!byCompact.has(keyComp)) byCompact.set(keyComp, entry);
    }
  }
  return { byExact, byCompact };
}

function resolveVstNameFromProcessXml(vstName, pxml) {
  const compact = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  let base = vstName.trim();
  let ch = 'stereo';
  if (/\s+Mono\/Stereo$/i.test(base)) {
    base = base.replace(/\s+Mono\/Stereo$/i, '').trim();
    ch = 'm2s';
  } else if (/\s+Stereo$/i.test(base)) {
    base = base.replace(/\s+Stereo$/i, '').trim();
    ch = 'stereo';
  } else if (/\s+Mono$/i.test(base)) {
    base = base.replace(/\s+Mono$/i, '').trim();
    ch = 'mono';
  }
  return (
    pxml.byExact.get(`${base.toLowerCase()}::${ch}`) ??
    pxml.byCompact.get(`${compact(base)}::${ch}`) ??
    pxml.byExact.get(`${base.toLowerCase()}::stereo`) ??
    pxml.byCompact.get(`${compact(base)}::stereo`) ??
    null
  );
}

const BROWSER_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

function sanitizeFilename(name) {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Minimal Pure-JS PNG Decoder (8-bit RGB / RGBA) for MAE Pixel Diff vs VST3
// ---------------------------------------------------------------------------

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngRgb(buf) {
  if (buf.length < 33 || buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) {
    return null;
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;
    if (type === 'IHDR' && len >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }
  if (!width || !height || bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    return null;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  if (raw.length < height * (stride + 1)) return null;

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ftype = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const xByte = raw[srcOff + x];
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0;
      const b = y > 0 ? recon[dstOff - stride + x] : 0;
      const c = y > 0 && x >= bpp ? recon[dstOff - stride + x - bpp] : 0;
      let val = xByte;
      if (ftype === 1) val = (xByte + a) & 0xff;
      else if (ftype === 2) val = (xByte + b) & 0xff;
      else if (ftype === 3) val = (xByte + ((a + b) >> 1)) & 0xff;
      else if (ftype === 4) val = (xByte + paethPredictor(a, b, c)) & 0xff;
      recon[dstOff + x] = val;
    }
  }
  return { width, height, bpp, data: recon };
}

/**
 * Compare web-rendered PNG against VST3 ground-truth PNG.
 * VST3 screenshots include WaveSystem's top preset toolbar (~26–36px tall), so we align the
 * bottom-left of both canvases (offsetY = max(0, vstH - webH) when vstH > webH and delta <= 44).
 */
function comparePngs(webBuf, vstBuf) {
  const web = decodePngRgb(webBuf);
  const vst = decodePngRgb(vstBuf);
  if (!web || !vst) return null;

  // Handle HiDPI-captured VST3 reference PNGs (e.g. 1.25x on SSL EV2, Atlas Reverb, Waves Harmony)
  const scaleRatioW = vst.width / Math.max(1, web.width);
  const isDpi125 = Math.abs(scaleRatioW - 1.25) < 0.025;
  const vstEffW = isDpi125 ? Math.round(vst.width / 1.25) : vst.width;
  const vstEffH = isDpi125 ? Math.round(vst.height / 1.25) : vst.height;
  const vstScale = isDpi125 ? 1.25 : 1;

  const dy = vstEffH - web.height;
  const vstYOffset = dy > 0 && dy <= 48 ? dy : 0;
  const w = Math.min(web.width, vstEffW);
  const h = Math.min(web.height, vstEffH - vstYOffset);
  if (w <= 0 || h <= 0) return null;

  let sumAbs = 0;
  let diffPixels = 0;
  const totalPixels = w * h;
  for (let y = 0; y < h; y++) {
    const wRow = y * web.width * web.bpp;
    const vy = Math.min(vst.height - 1, Math.round((y + vstYOffset) * vstScale));
    const vRow = vy * vst.width * vst.bpp;
    for (let x = 0; x < w; x++) {
      const wi = wRow + x * web.bpp;
      const vx = Math.min(vst.width - 1, Math.round(x * vstScale));
      const vi = vRow + vx * vst.bpp;
      const dr = Math.abs(web.data[wi] - vst.data[vi]);
      const dg = Math.abs(web.data[wi + 1] - vst.data[vi + 1]);
      const db = Math.abs(web.data[wi + 2] - vst.data[vi + 2]);
      const avg = (dr + dg + db) / 3;
      sumAbs += avg;
      if (avg > 24) diffPixels++;
    }
  }

  return {
    webW: web.width,
    webH: web.height,
    vstW: vst.width,
    vstH: vst.height,
    vstScale,
    vstYOffset,
    sizeDeltaW: web.width - vstEffW,
    sizeDeltaH: web.height - (vstEffH - vstYOffset),
    mae: Number((sumAbs / totalPixels).toFixed(2)),
    diffPct: Number(((diffPixels / totalPixels) * 100).toFixed(1)),
  };
}

// ---------------------------------------------------------------------------
// Minimal Headless Edge/Chrome CDP Client
// ---------------------------------------------------------------------------

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(`CDP WS error: ${e.message || e}`)), {
        once: true,
      });
    });
    this.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      } catch {
        // ignore parse error
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 25000);
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'JS eval exception');
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function ensureDevServer() {
  try {
    const r = await fetch(`${BASE_URL}/lv1-assets/catalog`);
    if (r.ok) return { proc: null, catalog: await r.json() };
  } catch {
    // not running yet
  }

  console.log(`Starting Rsbuild dev server on ${BASE_URL} ...`);
  const proc = spawn('cmd.exe', ['/c', 'pnpm run dev'], {
    cwd: WEB_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    await sleep(500);
    try {
      const r = await fetch(`${BASE_URL}/lv1-assets/catalog`);
      if (r.ok) {
        return { proc, catalog: await r.json() };
      }
    } catch {
      // wait
    }
  }
  proc.kill();
  throw new Error(`Dev server failed to start on ${BASE_URL}`);
}

async function launchBrowser(debugPort) {
  const exe = BROWSER_CANDIDATES.find((p) => fs.existsSync(p));
  if (!exe) throw new Error('No Edge or Chrome executable found.');

  const userDataDir = path.join(__dirname, '.edge-profile');
  fs.mkdirSync(userDataDir, { recursive: true });

  const proc = spawn(
    exe,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--window-size=1600,1200',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await sleep(250);
    try {
      const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (r.ok) {
        const targets = await r.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return { proc, wsUrl: page.webSocketDebuggerUrl };
      }
    } catch {
      // wait
    }
  }
  proc.kill();
  throw new Error('Headless browser CDP endpoint failed to start.');
}

function buildVstLookupBySubComp(vstMap, pxml) {
  const bySubComp = new Map();
  const byCompactName = new Map();
  const compact = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

  for (const [vstName, info] of vstMap.entries()) {
    if (/\s+(5\.0|5\.1|Stereo\/5\.0|Stereo\/5\.1|Mono\/5\.0|Mono\/5\.1)$/.test(vstName)) {
      continue;
    }
    const mapped = resolveVstNameFromProcessXml(vstName, pxml);
    const entry = { vstName, ...info, mapped };
    if (mapped?.subComp) {
      const scKey = mapped.subComp.toUpperCase();
      if (!bySubComp.has(scKey)) bySubComp.set(scKey, entry);
    }
    const cName = compact(vstName);
    if (!byCompactName.has(cName)) byCompactName.set(cName, entry);
  }
  return { bySubComp, byCompactName, compact };
}

function matchLiveSlotToVst(slotInfo, lookup) {
  const sc = (slotInfo.subcomp || '').trim().toUpperCase();
  if (sc && lookup.bySubComp.has(sc)) {
    return { ...lookup.bySubComp.get(sc), exactSubComp: true };
  }
  const name = (slotInfo.pluginName || '').trim();
  if (!name) return null;
  const c = lookup.compact(name);
  const isMonoSc = sc.length === 4 && sc.endsWith('M');
  if (isMonoSc) {
    if (lookup.byCompactName.has(`${c}mono`)) {
      return { ...lookup.byCompactName.get(`${c}mono`), exactSubComp: false };
    }
    if (lookup.byCompactName.has(c)) {
      return { ...lookup.byCompactName.get(c), exactSubComp: false };
    }
    // Fallback to stereo baseline only for same-size panels (caller checks sizeDeltaW/H)
    if (lookup.byCompactName.has(`${c}stereo`)) {
      return { ...lookup.byCompactName.get(`${c}stereo`), exactSubComp: false, channelFallback: 'mono_vs_stereo' };
    }
    return null;
  }
  if (lookup.byCompactName.has(c)) return { ...lookup.byCompactName.get(c), exactSubComp: false };
  if (lookup.byCompactName.has(`${c}stereo`)) return { ...lookup.byCompactName.get(`${c}stereo`), exactSubComp: false };
  if (lookup.byCompactName.has(`${c}mono`)) return { ...lookup.byCompactName.get(`${c}mono`), exactSubComp: false };
  return null;
}

async function runLiveCapture({ cdp, vstMap, pxml, filterSub, limit, allSlots }) {
  fs.mkdirSync(OUT_DIR_LIVE, { recursive: true });
  const vstLookup = buildVstLookupBySubComp(vstMap, pxml);

  console.log('Navigating to live LV1 auto-discovery harness (/?preview&live=1&bare=1)...');
  await cdp.send('Page.navigate', { url: `${BASE_URL}/?preview&live=1&bare=1` });

  // Wait for live LV1 connection & full-console rack scan
  const scanDeadline = Date.now() + 25000;
  let liveState = null;
  while (Date.now() < scanDeadline) {
    liveState = await cdp.evalJson(
      `({ status: window.__YR_LIVE_STATUS || 'booting', slots: window.__YR_LIVE_SLOTS || [], error: window.__YR_LIVE_ERROR || '' })`,
    );
    if (liveState && (liveState.status === 'ready' || liveState.status === 'error')) break;
    await sleep(200);
  }

  if (!liveState || liveState.status !== 'ready') {
    throw new Error(
      `Live LV1 discovery failed (status=${liveState?.status ?? 'timeout'}): ${liveState?.error || 'Could not connect to LV1 or scan rack slots'}`,
    );
  }

  const allDiscovered = Array.isArray(liveState.slots) ? liveState.slots : [];
  console.log(`\nDiscovered ${allDiscovered.length} populated rack slot(s) across running LV1.`);

  if (allDiscovered.length === 0) {
    console.log('No populated plugin rack slots found in the running LV1 session.');
    return;
  }

  // Deduplicate by (subcomp || pluginName) preferring active (non-disabled, non-bypassed) slots
  let targetSlots = allDiscovered;
  if (!allSlots) {
    const chosen = new Map();
    for (const s of allDiscovered) {
      const dedupKey = (s.subcomp || '').trim().toUpperCase() || s.pluginName.trim().toLowerCase();
      const prev = chosen.get(dedupKey);
      if (!prev) {
        chosen.set(dedupKey, s);
      } else {
        const prevScore = (prev.disabled ? 2 : 0) + (prev.bypassed ? 1 : 0);
        const curScore = (s.disabled ? 2 : 0) + (s.bypassed ? 1 : 0);
        if (curScore < prevScore) chosen.set(dedupKey, s);
      }
    }
    targetSlots = Array.from(chosen.values());
  }

  targetSlots = targetSlots
    .filter((s) => {
      if (!filterSub) return true;
      const hay = `${s.pluginName} ${s.subcomp} ${s.trackLabel}`.toLowerCase();
      return hay.includes(filterSub);
    })
    .slice(0, limit);

  console.log(`Selected ${targetSlots.length} unique plugin slot(s) to capture:`);
  for (const s of targetSlots) {
    const flags = [s.bypassed ? 'BYP' : '', s.disabled ? 'DIS' : ''].filter(Boolean).join(',');
    console.log(
      `  - ${s.trackLabel} S${s.slot}: ${s.pluginName}${s.subcomp ? ` [${s.subcomp}]` : ''}${flags ? ` (${flags})` : ''}`,
    );
  }
  console.log('');

  const results = [];
  let okCount = 0;
  let notFoundCount = 0;
  let emptyCount = 0;
  let failCount = 0;

  for (let idx = 0; idx < targetSlots.length; idx++) {
    const s = targetSlots[idx];
    const vstMatch = matchLiveSlotToVst(s, vstLookup);
    const scUpper = (s.subcomp || '').trim().toUpperCase();
    const stemBase =
      vstMatch && vstMatch.exactSubComp
        ? vstMatch.stem
        : sanitizeFilename(`${vstMatch ? vstMatch.stem : s.pluginName}${scUpper ? `_${scUpper}` : ''}`);
    const safeStem = allSlots
      ? `${stemBase}_t${s.track.track_type}_${s.track.index}_s${s.slot}`
      : stemBase;
    const outPng = path.join(OUT_DIR_LIVE, `${safeStem}.png`);
    const slotTag = `${s.trackLabel} S${s.slot}`;

    const t0 = Date.now();
    try {
      const token = await cdp.evalJson(
        `window.__YR_SET_LIVE_SLOT(${s.track.track_type}, ${s.track.index}, ${s.slot})`,
      );

      let readyPayload = null;
      const deadline = Date.now() + 18000;
      while (Date.now() < deadline) {
        readyPayload = await cdp.evalJson(
          `window.__YR_PREVIEW_READY && window.__YR_PREVIEW_READY.token === ${token} ? window.__YR_PREVIEW_READY : null`,
        );
        if (readyPayload) break;
        await sleep(50);
      }

      if (!readyPayload) {
        failCount++;
        console.log(`[timeout] (${idx + 1}/${targetSlots.length}) ${slotTag} | ${s.pluginName}`);
        results.push({ slot: s, label: s.pluginName, status: 'timeout' });
        continue;
      }

      if (readyPayload.status === 'not_found') {
        notFoundCount++;
        console.log(`[not_found] (${idx + 1}/${targetSlots.length}) ${slotTag} | ${s.pluginName} [${s.subcomp}]`);
        results.push({ slot: s, label: s.pluginName, ...readyPayload });
        continue;
      }

      if (readyPayload.status !== 'ok' || readyPayload.width <= 0 || readyPayload.height <= 0) {
        emptyCount++;
        console.log(
          `[${readyPayload.status}] (${idx + 1}/${targetSlots.length}) ${slotTag} | ${s.pluginName}: ${readyPayload.error || ''}`,
        );
        results.push({ slot: s, label: s.pluginName, ...readyPayload });
        continue;
      }

      const clipW = Math.max(1, Math.round(readyPayload.width));
      const clipH = Math.max(1, Math.round(readyPayload.height));
      if (clipW > 1600 || clipH > 1200) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: Math.max(1600, clipW + 32),
          height: Math.max(1200, clipH + 32),
          deviceScaleFactor: 1,
          mobile: false,
        });
      }

      const shot = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width: clipW, height: clipH, scale: 1 },
      });
      const webBuf = Buffer.from(shot.data, 'base64');
      fs.writeFileSync(outPng, webBuf);

      const rawDiff = vstMatch?.pngPath ? comparePngs(webBuf, fs.readFileSync(vstMatch.pngPath)) : null;
      // Ignore bogus MAE when a Mono live slot fell back to a differently-sized Stereo VST3 baseline
      const isChannelWidthMismatch =
        Boolean(vstMatch?.channelFallback && rawDiff && (Math.abs(rawDiff.sizeDeltaW) > 12 || Math.abs(rawDiff.sizeDeltaH) > 12));
      const diff = isChannelWidthMismatch ? null : rawDiff;
      const offlinePng = vstMatch ? path.join(OUT_DIR, `${vstMatch.stem}.png`) : null;
      const offlineDiff =
        vstMatch?.pngPath && offlinePng && fs.existsSync(offlinePng)
          ? comparePngs(fs.readFileSync(offlinePng), fs.readFileSync(vstMatch.pngPath))
          : null;

      okCount++;
      const dt = Date.now() - t0;
      const maeDelta =
        diff && offlineDiff ? Number((diff.mae - offlineDiff.mae).toFixed(2)) : null;
      const diffStr = diff
        ? ` | liveMAE=${diff.mae} diff=${diff.diffPct}% dSize=(${diff.sizeDeltaW},${diff.sizeDeltaH})${
            offlineDiff ? ` (offlineMAE=${offlineDiff.mae}, delta=${maeDelta >= 0 ? '+' : ''}${maeDelta})` : ''
          }`
        : isChannelWidthMismatch
          ? ' | (mono slot, no mono VST3 baseline)'
          : ' | (no VST3 baseline)';
      const liveMetaStr = ` params=${readyPayload.liveParamCount ?? 0} disabled=${readyPayload.liveDisabledCount ?? 0}`;
      console.log(
        `[ok] (${idx + 1}/${targetSlots.length}) ${slotTag} | ${s.pluginName} -> ${readyPayload.bundle}[${readyPayload.subComp}] ${clipW}x${clipH}${diffStr}${liveMetaStr} (${dt}ms)`,
      );
      results.push({
        slot: s,
        label: vstMatch ? vstMatch.vstName : s.pluginName,
        safeStem,
        outPng,
        vstName: vstMatch?.vstName ?? null,
        ...readyPayload,
        diff,
        offlineDiff,
        maeDelta,
      });
    } catch (err) {
      failCount++;
      console.log(`[err] (${idx + 1}/${targetSlots.length}) ${slotTag} | ${s.pluginName}: ${err.message}`);
      results.push({ slot: s, label: s.pluginName, status: 'error', error: err.message });
    }
  }

  const withDiff = results.filter((r) => r.diff).sort((a, b) => b.diff.mae - a.diff.mae);
  const summary = {
    mode: 'live',
    generatedAt: new Date().toISOString(),
    totalDiscovered: allDiscovered.length,
    totalQueued: targetSlots.length,
    okCount,
    emptyCount,
    notFoundCount,
    failCount,
    comparedWithVst: withDiff.length,
    avgMae:
      withDiff.length > 0
        ? Number((withDiff.reduce((s, r) => s + r.diff.mae, 0) / withDiff.length).toFixed(2))
        : null,
    medianMae:
      withDiff.length > 0 ? withDiff[Math.floor(withDiff.length / 2)].diff.mae : null,
    results,
  };

  fs.writeFileSync(path.join(__dirname, 'report-live.json'), JSON.stringify(summary, null, 2));

  const mdLines = [
    `# Live LV1 Web vs VST3 Visual Capture Report`,
    ``,
    `- Discovered slots: **${allDiscovered.length}** | Captured: **${targetSlots.length}** | OK: **${okCount}** | Empty: **${emptyCount}** | Not found: **${notFoundCount}** | Failed: **${failCount}**`,
    `- Paired with VST3 ground-truth: **${withDiff.length}** | Live Avg MAE: **${summary.avgMae}** | Live Median MAE: **${summary.medianMae}**`,
    ``,
    `| Track Slot | Plugin | Bundle [SubComp] | Size | Live MAE | Offline MAE | Delta | Disabled | Params |`,
    `| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: |`,
    ...results.map((r) => {
      const slotStr = `${r.slot.trackLabel} S${r.slot.slot}`;
      const sizeStr = r.width && r.height ? `${r.width}x${r.height}` : '-';
      const liveMae = r.diff ? String(r.diff.mae) : '-';
      const offMae = r.offlineDiff ? String(r.offlineDiff.mae) : '-';
      const dStr =
        r.maeDelta !== null && r.maeDelta !== undefined
          ? `${r.maeDelta >= 0 ? '+' : ''}${r.maeDelta}`
          : '-';
      return `| ${slotStr} | ${r.label} | ${r.bundle ?? ''} [${r.subComp ?? ''}] | ${sizeStr} | ${liveMae} | ${offMae} | ${dStr} | ${r.liveDisabledCount ?? 0} | ${r.liveParamCount ?? 0} |`;
    }),
  ];
  fs.writeFileSync(path.join(__dirname, 'report-live.md'), mdLines.join('\n') + '\n');

  console.log(
    `\nLive capture done: ${okCount} OK, ${emptyCount} empty, ${notFoundCount} not_found, ${failCount} failed. Paired=${withDiff.length}, liveAvgMAE=${summary.avgMae}, liveMedianMAE=${summary.medianMae}.`,
  );
  console.log(`Live PNGs written to ${OUT_DIR_LIVE}`);
  console.log(`Live report written to ${path.join(__dirname, 'report-live.md')}`);
}

async function main() {
  const args = process.argv.slice(2);
  let vstOnly = false;
  let skipExisting = false;
  let liveMode = false;
  let allSlots = false;
  let filterSub = '';
  let limit = Infinity;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--vst-only') vstOnly = true;
    else if (args[i] === '--skip-existing') skipExisting = true;
    else if (args[i] === '--live') liveMode = true;
    else if (args[i] === '--all-slots') allSlots = true;
    else if (args[i] === '--filter') filterSub = (args[++i] || '').toLowerCase();
    else if (args[i] === '--limit') limit = Number(args[++i] || Infinity);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Collect VST3 ground-truth metadata
  const vstMap = new Map();
  if (fs.existsSync(VST_CAPTURES_DIR)) {
    for (const f of fs.readdirSync(VST_CAPTURES_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(VST_CAPTURES_DIR, f), 'utf8'));
        const stem = f.replace(/\.json$/, '');
        const pngPath = path.join(VST_CAPTURES_DIR, `${stem}.png`);
        if (fs.existsSync(pngPath) && meta.name) {
          vstMap.set(meta.name, { stem, pngPath, meta });
        }
      } catch {
        // ignore bad json
      }
    }
  }

  const { proc: devProc, catalog } = await ensureDevServer();
  const debugPort = 19479;
  const { proc: browserProc, wsUrl } = await launchBrowser(debugPort);

  const cleanup = () => {
    try {
      browserProc.kill();
    } catch {}
    if (devProc) {
      try {
        spawn('taskkill', ['/PID', String(devProc.pid), '/T', '/F'], { windowsHide: true });
      } catch {}
    }
  };
  process.on('SIGINT', () => {
    cleanup();
    process.exit(1);
  });

  const cdp = new CdpClient(wsUrl);
  try {
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1600,
      height: 1200,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const pxml = buildProcessXmlIndex();
    if (liveMode) {
      await runLiveCapture({ cdp, vstMap, pxml, filterSub, limit, allSlots });
      return;
    }

    // Build capture job list:
    // 1) All VST3 ground-truth captures (primary 1:1 diff pairs, deduplicated by Stereo/Mono)
    // 2) Plus any remaining installed GUIXML plugin bundles not covered by VST3 list
    const jobs = [];
    const seenBundles = new Set();

    for (const [vstName, info] of vstMap.entries()) {
      // Skip 5.0/5.1 surround duplicates if Stereo already exists
      if (/\s+(5\.0|5\.1|Stereo\/5\.0|Stereo\/5\.1|Mono\/5\.0|Mono\/5\.1)$/.test(vstName)) {
        continue;
      }
      const mapped = resolveVstNameFromProcessXml(vstName, pxml);
      jobs.push({
        label: vstName,
        safeStem: info.stem,
        query: mapped ? mapped.bundle : vstName,
        subComp: mapped ? mapped.subComp : '',
        vstPngPath: info.pngPath,
        vstMeta: info.meta,
      });
      if (mapped) seenBundles.add(mapped.bundle.toLowerCase());
      seenBundles.add(vstName.toLowerCase());
    }

    if (!vstOnly && catalog?.bundles) {
      const pluginBundles = catalog.bundles
        .filter((b) => b.scope === 'plugins' && b.has_gui_xml)
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const b of pluginBundles) {
        const key = b.name.toLowerCase();
        const alreadyCovered =
          seenBundles.has(key) ||
          seenBundles.has(`${key} stereo`) ||
          seenBundles.has(`${key} mono`);
        if (!alreadyCovered) {
          jobs.push({
            label: b.name,
            safeStem: sanitizeFilename(b.name),
            query: b.name,
            subComp: '',
            vstPngPath: null,
            vstMeta: null,
          });
        }
      }
    }

    const filteredJobs = jobs
      .filter((j) => !filterSub || j.label.toLowerCase().includes(filterSub))
      .slice(0, limit);

    console.log(
      `Navigating to bare preview harness (${filteredJobs.length} plugins queued, ${vstMap.size} VST3 baselines available)...`,
    );
    await cdp.send('Page.navigate', { url: `${BASE_URL}/?preview_plugin=&bare=1` });

    // Wait for __YR_SET_PREVIEW and catalog load
    const bootDeadline = Date.now() + 20000;
    while (Date.now() < bootDeadline) {
      const ready = await cdp.evalJson(
        `Boolean(window.__YR_SET_PREVIEW && Array.isArray(window.__YR_PREVIEW_CATALOG))`,
      );
      if (ready) break;
      await sleep(150);
    }

    const results = [];
    let okCount = 0;
    let notFoundCount = 0;
    let emptyCount = 0;
    let failCount = 0;

    for (let idx = 0; idx < filteredJobs.length; idx++) {
      const job = filteredJobs[idx];
      const outPng = path.join(OUT_DIR, `${job.safeStem}.png`);

      if (skipExisting && fs.existsSync(outPng)) {
        const webBuf = fs.readFileSync(outPng);
        const diff = job.vstPngPath ? comparePngs(webBuf, fs.readFileSync(job.vstPngPath)) : null;
        results.push({ label: job.label, status: 'skipped_existing', diff });
        continue;
      }

      const t0 = Date.now();
      try {
        const token = await cdp.evalJson(
          `window.__YR_SET_PREVIEW(${JSON.stringify(job.query)}, ${JSON.stringify(job.subComp)})`,
        );

        let readyPayload = null;
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline) {
          readyPayload = await cdp.evalJson(
            `window.__YR_PREVIEW_READY && window.__YR_PREVIEW_READY.token === ${token} ? window.__YR_PREVIEW_READY : null`,
          );
          if (readyPayload) break;
          await sleep(40);
        }

        if (!readyPayload) {
          failCount++;
          console.log(`[timeout] (${idx + 1}/${filteredJobs.length}) ${job.label}`);
          results.push({ label: job.label, status: 'timeout' });
          continue;
        }

        if (readyPayload.status === 'not_found') {
          notFoundCount++;
          results.push({ label: job.label, status: 'not_found' });
          continue;
        }

        if (readyPayload.status !== 'ok' || readyPayload.width <= 0 || readyPayload.height <= 0) {
          emptyCount++;
          console.log(
            `[empty] (${idx + 1}/${filteredJobs.length}) ${job.label} -> bundle=${readyPayload.bundle} (${readyPayload.controllers} ctrls)`,
          );
          results.push({ label: job.label, ...readyPayload });
          continue;
        }

        // Resize viewport if plugin exceeds current viewport
        const clipW = Math.max(1, Math.round(readyPayload.width));
        const clipH = Math.max(1, Math.round(readyPayload.height));
        if (clipW > 1600 || clipH > 1200) {
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: Math.max(1600, clipW + 32),
            height: Math.max(1200, clipH + 32),
            deviceScaleFactor: 1,
            mobile: false,
          });
        }

        const shot = await cdp.send('Page.captureScreenshot', {
          format: 'png',
          clip: { x: 0, y: 0, width: clipW, height: clipH, scale: 1 },
        });
        const webBuf = Buffer.from(shot.data, 'base64');
        fs.writeFileSync(outPng, webBuf);

        const diff = job.vstPngPath ? comparePngs(webBuf, fs.readFileSync(job.vstPngPath)) : null;
        okCount++;
        const dt = Date.now() - t0;
        const diffStr = diff
          ? ` | diff=${diff.diffPct}% mae=${diff.mae} dSize=(${diff.sizeDeltaW},${diff.sizeDeltaH})`
          : '';
        const brokenStr = readyPayload.brokenImgs > 0 ? ` brokenImgs=${readyPayload.brokenImgs}` : '';
        console.log(
          `[ok] (${idx + 1}/${filteredJobs.length}) ${job.label} -> ${readyPayload.bundle}[${readyPayload.subComp}] ${clipW}x${clipH}${diffStr}${brokenStr} (${dt}ms)`,
        );
        results.push({
          label: job.label,
          safeStem: job.safeStem,
          ...readyPayload,
          diff,
        });
      } catch (err) {
        failCount++;
        console.log(`[err] (${idx + 1}/${filteredJobs.length}) ${job.label}: ${err.message}`);
        results.push({ label: job.label, status: 'error', error: err.message });
      }
    }

    // Write structured JSON + Markdown visual diff leaderboard
    const withDiff = results
      .filter((r) => r.diff)
      .sort((a, b) => b.diff.mae - a.diff.mae);
    const brokenList = results.filter((r) => r.brokenImgs > 0 || r.status === 'empty' || r.status === 'timeout');
    const summary = {
      generatedAt: new Date().toISOString(),
      totalQueued: filteredJobs.length,
      okCount,
      emptyCount,
      notFoundCount,
      failCount,
      comparedWithVst: withDiff.length,
      avgMae:
        withDiff.length > 0
          ? Number((withDiff.reduce((s, r) => s + r.diff.mae, 0) / withDiff.length).toFixed(2))
          : null,
      medianMae:
        withDiff.length > 0 ? withDiff[Math.floor(withDiff.length / 2)].diff.mae : null,
      results,
    };

    fs.writeFileSync(path.join(__dirname, 'report.json'), JSON.stringify(summary, null, 2));

    const mdLines = [
      `# Web vs VST3 Visual Capture Report`,
      ``,
      `- Total queued: **${summary.totalQueued}** | Rendered OK: **${okCount}** | Empty: **${emptyCount}** | Not found in GUIXML catalog: **${notFoundCount}** | Errors/Timeouts: **${failCount}**`,
      `- Paired with VST3 ground-truth: **${withDiff.length}** | Avg MAE: **${summary.avgMae}** | Median MAE: **${summary.medianMae}**`,
      ``,
      `## Top 40 Highest Visual Diff vs VST3 (by MAE)`,
      ``,
      `| Plugin | Bundle | SubComp | Web Size | VST Size | MAE | Diff% | Broken Imgs |`,
      `| :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: |`,
      ...withDiff.slice(0, 40).map(
        (r) =>
          `| ${r.label} | ${r.bundle} | ${r.subComp} | ${r.diff.webW}x${r.diff.webH} | ${r.diff.vstW}x${r.diff.vstH} | ${r.diff.mae} | ${r.diff.diffPct}% | ${r.brokenImgs ?? 0} |`,
      ),
      ``,
      `## Best 20 Closest Matches vs VST3`,
      ``,
      `| Plugin | Bundle | SubComp | Web Size | VST Size | MAE | Diff% |`,
      `| :--- | :--- | :--- | :--- | :--- | ---: | ---: |`,
      ...withDiff
        .slice(-20)
        .reverse()
        .map(
          (r) =>
            `| ${r.label} | ${r.bundle} | ${r.subComp} | ${r.diff.webW}x${r.diff.webH} | ${r.diff.vstW}x${r.diff.vstH} | ${r.diff.mae} | ${r.diff.diffPct}% |`,
        ),
      ``,
      `## Empty / Broken / Timed-out Plugins (${brokenList.length})`,
      ``,
      ...brokenList.map(
        (r) => `- ${r.label}: status=${r.status} bundle=${r.bundle ?? ''} brokenImgs=${r.brokenImgs ?? 0}`,
      ),
    ];
    fs.writeFileSync(path.join(__dirname, 'report.md'), mdLines.join('\n') + '\n');

    console.log(
      `\nDone: ${okCount} rendered OK, ${emptyCount} empty, ${notFoundCount} not_found, ${failCount} failed. Paired=${withDiff.length}, avgMAE=${summary.avgMae}, medianMAE=${summary.medianMae}.`,
    );
    console.log(`Report written to ${path.join(__dirname, 'report.md')}`);
  } finally {
    cdp.close();
    cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
