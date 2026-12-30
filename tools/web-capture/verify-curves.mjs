#!/usr/bin/env node
/**
 * Out-of-band native Waves curve verifier (`verify-curves.mjs`).
 *
 * Connects to a running eMotion LV1 YourRemote server (`wss://127.0.0.1:19460/ws`),
 * auto-discovers populated plugin slots, reads Waves' own C++ `WCGraphData` vertex arrays
 * directly from `cALGORITHM` memory (`wmsd_get_plugin_graph_data`), runs our exact frontend
 * curve math (imported directly from `web/src/guitree/custom/*.ts`), and asserts point-by-point
 * pixel accuracy against Waves native DSP output.
 *
 * Usage:
 *   node tools/web-capture/verify-curves.mjs
 *   node tools/web-capture/verify-curves.mjs --filter f6
 *   node tools/web-capture/verify-curves.mjs --bench-latency
 *   node tools/web-capture/verify-curves.mjs --threshold-px 0.5
 */

import process from 'node:process';
import { comparePointSeries } from './compare-curves.mjs';
import {
  F6_DEFAULT_FREQS,
  F6_DEFAULT_MAX_FREQ,
  F6_DEFAULT_MIN_FREQ,
  computeF6Curves,
} from '../../web/src/guitree/custom/f6Math.ts';
import {
  EMO_F2_MAX_FREQ,
  EMO_F2_MIN_FREQ,
  computeEmoF2Curve,
} from '../../web/src/guitree/custom/emoF2Math.ts';
import {
  EMO_Q4_MAX_FREQ,
  EMO_Q4_MIN_FREQ,
  computeEmoQ4Curve,
} from '../../web/src/guitree/custom/emoQ4Math.ts';
import {
  EMO_D5_EQ_MAX_FREQ,
  EMO_D5_EQ_MIN_FREQ,
  computeEmoD5Eq,
  computeEmoD5Transfer,
} from '../../web/src/guitree/custom/emoD5Math.ts';
import {
  C6_DEFAULT_FREQ_MULT,
  C6_MAX_FREQ,
  C6_MIN_FREQ,
  computeC6Curves,
} from '../../web/src/guitree/custom/c6Math.ts';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const args = process.argv.slice(2);
function getArg(flag, fallback = null) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}
const hasFlag = (flag) => args.includes(flag);

const WS_URL = getArg('--url', 'wss://127.0.0.1:19460/ws');
const FILTER = (getArg('--filter', '') || '').trim().toLowerCase();
const THRESHOLD_PX = Number(getArg('--threshold-px', '0.5')) || 0.5;
const BENCH_LATENCY = hasFlag('--bench-latency');
const SHOW_ALL_INVENTORY = hasFlag('--inventory');

class Lv1WsClient {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextReqId = 1;
    this.pending = new Map();
    this.snapshot = null;
    this.snapshotWaiters = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const t = setTimeout(() => reject(new Error(`Connect timeout: ${this.url}`)), 5000);
      ws.onopen = () => {
        clearTimeout(t);
        resolve();
      };
      ws.onerror = (err) => {
        clearTimeout(t);
        reject(new Error(`WebSocket error: ${err?.message || 'failed'}`));
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.type === 'snapshot') {
          this.snapshot = msg.state ?? msg;
          while (this.snapshotWaiters.length > 0) {
            this.snapshotWaiters.shift()(this.snapshot);
          }
          return;
        }
        if (typeof msg.req_id === 'number') {
          const waiter = this.pending.get(msg.req_id);
          if (waiter) {
            clearTimeout(waiter.timer);
            this.pending.delete(msg.req_id);
            waiter.resolve(msg);
          }
        }
      };
    });
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }
  }

  waitSnapshot(timeoutMs = 5000) {
    if (this.snapshot) return Promise.resolve(this.snapshot);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Timed out waiting for LV1 snapshot')), timeoutMs);
      this.snapshotWaiters.push((snap) => {
        clearTimeout(t);
        resolve(snap);
      });
      this.ws.send(JSON.stringify({ type: 'sync', last_rev: null }));
    });
  }

  rpc(payload, timeoutMs = 4000) {
    const req_id = this.nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req_id);
        reject(new Error(`RPC ${payload.type} timed out (req_id=${req_id})`));
      }, timeoutMs);
      this.pending.set(req_id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ ...payload, req_id }));
    });
  }
}

async function discoverLiveSlots(client) {
  const snap = await client.waitSnapshot();
  const strips = (snap?.strips || []).filter((s) => s?.id && s.id.track_type !== 12);
  const queries = [];
  for (const s of strips) {
    for (let slot = 0; slot < 8; slot++) {
      queries.push({ tt: s.id.track_type, track: s.id.index, group: 4, sec_type: slot, sec_idx: -1, cid: 6, mode: 0 });
      queries.push({ tt: s.id.track_type, track: s.id.index, group: 4, sec_type: slot, sec_idx: -1, cid: 1, mode: 0 });
      queries.push({ tt: s.id.track_type, track: s.id.index, group: 4, sec_type: slot, sec_idx: -1, cid: 3, mode: 0 });
    }
  }
  const byKey = new Map();
  for (let i = 0; i < queries.length; i += 200) {
    const chunk = queries.slice(i, i + 200);
    const res = await client.rpc({ type: 'wmsd_batch_get', items: chunk }, 6000);
    for (const e of res.entries || []) {
      const k = `${e.tt}:${e.track}:${e.sec_type}`;
      let rec = byKey.get(k);
      if (!rec) {
        rec = { track: { track_type: e.tt, index: e.track }, slot: e.sec_type, name: '', subcomp: '', bypassed: false };
        byKey.set(k, rec);
      }
      if (e.cid === 6 && e.ok && e.text) rec.name = e.text.trim();
      if (e.cid === 1 && e.ok && e.text) rec.subcomp = e.text.trim();
      if (e.cid === 3 && e.ok) rec.bypassed = Number(e.value) >= 0.5;
    }
  }
  const slots = [];
  for (const rec of byKey.values()) {
    if (!rec.name) continue;
    const strip = strips.find((s) => s.id.track_type === rec.track.track_type && s.id.index === rec.track.index);
    rec.trackName = strip?.name || `T${rec.track.track_type}:${rec.track.index}`;
    slots.push(rec);
  }
  return slots;
}

function getParamNormalized(params, name) {
  const low = name.toLowerCase();
  const p = params.find((x) => x.name.trim().toLowerCase() === low);
  if (!p) return null;
  if (p.options && p.options.length > 1) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < p.options.length; i++) {
      const d = Math.abs(p.options[i].value - p.value);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx / (p.options.length - 1);
  }
  if (p.num_steps > 0) {
    return p.value / Math.max(1, p.num_steps - 1);
  }
  return p.value / 1000;
}

function getParamDiscrete(params, name, fallback) {
  const low = name.toLowerCase();
  const p = params.find((x) => x.name.trim().toLowerCase() === low);
  if (!p) return fallback;
  if (p.options && p.options.length > 1) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < p.options.length; i++) {
      const d = Math.abs(p.options[i].value - p.value);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  }
  return Math.round(p.value);
}

function logNormToRealWorld(norm, min, max) {
  const n = Math.max(0, Math.min(1, norm));
  return min * Math.pow(max / min, n);
}

function linNormToRealWorld(norm, min, max) {
  const n = Math.max(0, Math.min(1, norm));
  return min + (max - min) * n;
}

function quantize(val, res) {
  return Math.round(val / res) * res;
}

function verifyF6Slot(slot, enumRes, graphRes) {
  const params = enumRes.params || [];
  const sampleRate = graphRes.sample_rate || 48000;
  const curvesByName = new Map((graphRes.curves || []).map((c) => [c.param_name, c]));

  const bands = [1, 2, 3, 4, 5, 6].map((i) => {
    const freqNorm = getParamNormalized(params, `Band ${i} Freq`);
    const qNorm = getParamNormalized(params, `Band ${i} Q`);
    const gainNorm = getParamNormalized(params, `Band ${i} Gain`);
    const rangeNorm = getParamNormalized(params, `Band ${i} Range`);
    const typeIdx = getParamDiscrete(params, `Band ${i} Type`, 1);
    const onIdx = getParamDiscrete(params, `Band ${i} On/Off`, 1);
    return {
      enabled: onIdx >= 1,
      type: typeIdx === 0 ? 0 : typeIdx === 2 ? 2 : 1,
      freq: freqNorm !== null ? quantize(logNormToRealWorld(freqNorm, F6_DEFAULT_MIN_FREQ, F6_DEFAULT_MAX_FREQ), 0.01) : F6_DEFAULT_FREQS[i - 1],
      q: qNorm !== null ? quantize(logNormToRealWorld(qNorm, 0.35, 60.0), 0.1) : 1.0,
      gainDb: gainNorm !== null ? quantize(linNormToRealWorld(gainNorm, -18, 18), 0.1) : 0,
      rangeDb: rangeNorm !== null ? quantize(linNormToRealWorld(rangeNorm, -18, 18), 0.1) : 0,
    };
  });

  const hpfFreqNorm = getParamNormalized(params, 'HPF Freq');
  const lpfFreqNorm = getParamNormalized(params, 'LPF Freq');
  const hpf = {
    enabled: getParamDiscrete(params, 'HPF On/Off', 0) >= 1,
    freq: hpfFreqNorm !== null ? logNormToRealWorld(hpfFreqNorm, F6_DEFAULT_MIN_FREQ, F6_DEFAULT_MAX_FREQ) : 19,
    slopeIdx: getParamDiscrete(params, 'HPF Q', 1),
  };
  const lpf = {
    enabled: getParamDiscrete(params, 'LPF On/Off', 0) >= 1,
    freq: lpfFreqNorm !== null ? logNormToRealWorld(lpfFreqNorm, F6_DEFAULT_MIN_FREQ, F6_DEFAULT_MAX_FREQ) : 17500,
    slopeIdx: getParamDiscrete(params, 'LPF Q', 1),
  };

  const jsCurves = computeF6Curves(
    { bands, hpf, lpf, bypassed: false },
    { sampleRate, minFreq: F6_DEFAULT_MIN_FREQ, maxFreq: F6_DEFAULT_MAX_FREQ },
  );

  const DRAW_AREA_H = 323;
  const rows = [];
  let allPass = true;

  for (let i = 1; i <= 8; i++) {
    const pName = `PARAM_BAND_${i}_FRQ`;
    const native = curvesByName.get(pName);
    const jsPipe = i <= 6 ? jsCurves.bands[i - 1] : i === 7 ? jsCurves.hpf : jsCurves.lpf;
    if (!native) {
      rows.push({ curve: pName, status: 'MISSING_NATIVE' });
      allPass = false;
      continue;
    }
    const topCmp = comparePointSeries(native.top || [], jsPipe.top, DRAW_AREA_H);
    const botCmp = comparePointSeries(native.bottom || [], jsPipe.bottom, DRAW_AREA_H);
    const maxDyPx = Math.max(topCmp.maxDyPx, botCmp.maxDyPx);
    const rmsDyPx = Math.max(topCmp.rmsDyPx, botCmp.rmsDyPx);
    const maxDx = Math.max(topCmp.maxDx, botCmp.maxDx);
    const pass = topCmp.n > 0 && botCmp.n > 0 && maxDyPx <= THRESHOLD_PX && maxDx <= 1;
    if (!pass) allPass = false;
    rows.push({
      curve: pName,
      n: topCmp.n,
      maxDx,
      maxDyShort: Math.max(topCmp.maxDyShort, botCmp.maxDyShort),
      maxDyPx,
      rmsDyPx,
      worst: topCmp.maxDyShort >= botCmp.maxDyShort ? topCmp.worst : botCmp.worst,
      status: pass ? 'PASS' : 'FAIL',
    });
  }

  // Also inspect PARAM_GRAPH_ATTN (note: when audio is inactive in LV1, F6 sets ATTN flat=500)
  const nativeAttn = curvesByName.get('PARAM_GRAPH_ATTN');
  let attnNote = 'MISSING';
  if (nativeAttn && nativeAttn.top?.length) {
    const all500 = nativeAttn.top.every((p) => p[1] === 500);
    if (all500) {
      attnNote = 'flat-500 (LV1 audio inactive)';
    } else {
      const cmp = comparePointSeries(nativeAttn.top, jsCurves.total, DRAW_AREA_H);
      attnNote = `maxDyPx=${cmp.maxDyPx} rmsDyPx=${cmp.rmsDyPx} (n=${cmp.n})`;
    }
  }

  return {
    slotLabel: `${slot.trackName} S${slot.slot} ${slot.name} [${slot.subcomp}]`,
    sampleRate,
    allPass,
    rows,
    attnNote,
  };
}

function readAlgOrParamNorm(params, algStates, paramName, algName) {
  const n = getParamNormalized(params, paramName);
  if (n !== null) return n;
  if (algStates && typeof algStates[algName] === 'number') return algStates[algName];
  return null;
}

function verifyEmoF2Slot(slot, enumRes, graphRes) {
  const params = enumRes.params || [];
  const alg = enumRes.param_alg_states || {};
  const sampleRate = graphRes.sample_rate || 48000;
  const curvesByName = new Map((graphRes.curves || []).map((c) => [c.param_name, c]));
  const isMono = /m$/i.test(slot.subcomp);

  const readCh = (ch) => {
    const sfx = isMono ? '' : `-${ch}`;
    const hpfOn = getParamDiscrete(params, `HpfOn${sfx}`, 0) >= 1;
    const lpfOn = getParamDiscrete(params, `LpfOn${sfx}`, 0) >= 1;
    const hpfFreqN = getParamNormalized(params, `HpfFreq${sfx}`);
    const lpfFreqN = getParamNormalized(params, `LpfFreq${sfx}`);
    const hpfQN = readAlgOrParamNorm(params, alg, `HpfQ${sfx}`, `PARAM_${ch}_HPF_Q`);
    const lpfQN = readAlgOrParamNorm(params, alg, `LpfQ${sfx}`, `PARAM_${ch}_LPF_Q`);
    return {
      hpfOn,
      hpfFreq: hpfFreqN !== null ? logNormToRealWorld(hpfFreqN, EMO_F2_MIN_FREQ, EMO_F2_MAX_FREQ) : 60,
      hpfQ: hpfQN !== null ? logNormToRealWorld(hpfQN, 0.5, 1.5) : 1.0,
      lpfOn,
      lpfFreq: lpfFreqN !== null ? logNormToRealWorld(lpfFreqN, EMO_F2_MIN_FREQ, EMO_F2_MAX_FREQ) : 16000,
      lpfQ: lpfQN !== null ? logNormToRealWorld(lpfQN, 0.5, 1.5) : 1.0,
    };
  };

  const DRAW_H = 197;
  const rows = [];
  let allPass = true;
  const channels = isMono ? [['L', 'PARAM_L_GRAPH']] : [['L', 'PARAM_L_GRAPH'], ['R', 'PARAM_R_GRAPH']];
  for (const [ch, pName] of channels) {
    const native = curvesByName.get(pName);
    if (!native) {
      rows.push({ curve: pName, status: 'MISSING_NATIVE' });
      allPass = false;
      continue;
    }
    const jsPts = computeEmoF2Curve(readCh(ch), sampleRate);
    const cmp = comparePointSeries(native.top, jsPts, DRAW_H);
    const pass = cmp.n > 0 && cmp.maxDx === 0 && cmp.maxDyPx <= THRESHOLD_PX;
    if (!pass) allPass = false;
    rows.push({ curve: pName, status: pass ? 'PASS' : 'FAIL', ...cmp });
  }
  return {
    slotLabel: `${slot.trackName} S${slot.slot} ${slot.name} [${slot.subcomp}]`,
    sampleRate,
    allPass,
    rows,
  };
}

function verifyEmoQ4Slot(slot, enumRes, graphRes) {
  const params = enumRes.params || [];
  const sampleRate = graphRes.sample_rate || 48000;
  const curvesByName = new Map((graphRes.curves || []).map((c) => [c.param_name, c]));
  const isMono = /m$/i.test(slot.subcomp);

  const readCh = (ch) => {
    const sfx = isMono ? '' : `-${ch}`;
    return [1, 2, 3, 4].map((i) => {
      const enabled = getParamDiscrete(params, `Band${i} On/Off${sfx}`, 1) >= 1;
      const type = getParamDiscrete(params, `Band${i} Type${sfx}`, 0);
      const gainN = getParamNormalized(params, `Band${i} Gain${sfx}`);
      const freqN = getParamNormalized(params, `Band${i} Frq${sfx}`);
      const qN = getParamNormalized(params, `Band${i} Q${sfx}`);
      return {
        enabled,
        type,
        isLowBand: i === 1,
        freq: freqN !== null ? logNormToRealWorld(freqN, EMO_Q4_MIN_FREQ, EMO_Q4_MAX_FREQ) : 1000,
        q: qN !== null ? logNormToRealWorld(qN, 0.05, 6.5) : 0.8,
        gainDb: gainN !== null ? linNormToRealWorld(gainN, -18, 18) : 0,
      };
    });
  };

  const DRAW_H = 197;
  const rows = [];
  let allPass = true;
  const channels = isMono ? [['L', 'PARAM_GRAPH_L']] : [['L', 'PARAM_GRAPH_L'], ['R', 'PARAM_GRAPH_R']];
  for (const [ch, pName] of channels) {
    const native = curvesByName.get(pName);
    if (!native) {
      rows.push({ curve: pName, status: 'MISSING_NATIVE' });
      allPass = false;
      continue;
    }
    const jsPts = computeEmoQ4Curve(readCh(ch), sampleRate);
    const cmp = comparePointSeries(native.top, jsPts, DRAW_H);
    const pass = cmp.n > 0 && cmp.maxDx === 0 && cmp.maxDyPx <= THRESHOLD_PX;
    if (!pass) allPass = false;
    rows.push({ curve: pName, status: pass ? 'PASS' : 'FAIL', ...cmp });
  }
  return {
    slotLabel: `${slot.trackName} S${slot.slot} ${slot.name} [${slot.subcomp}]`,
    sampleRate,
    allPass,
    rows,
  };
}

function verifyEmoD5Slot(slot, enumRes, graphRes) {
  const params = enumRes.params || [];
  const alg = enumRes.param_alg_states || {};
  const sampleRate = graphRes.sample_rate || 48000;
  const curvesByName = new Map((graphRes.curves || []).map((c) => [c.param_name, c]));

  const gThreshN = getParamNormalized(params, 'Gate Thresh');
  const gFloorN = getParamNormalized(params, 'Gate Floor');
  const gRatioN = readAlgOrParamNorm(params, alg, 'Gate Ratio', 'PARAM_GATE_RATIO');
  const gKneeN = readAlgOrParamNorm(params, alg, 'Gate Knee', 'PARAM_GATE_KNEE');
  const cThreshN = getParamNormalized(params, 'Comp Thresh');
  const cRatioN = getParamNormalized(params, 'Comp Ratio');
  const cMixN = getParamNormalized(params, 'Comp Mix');
  const limThreshN = getParamNormalized(params, 'Limiter Thresh');
  const limMakeupN = readAlgOrParamNorm(params, alg, 'Limiter Makeup', 'PARAM_LIMITER_MAKEUP');
  const lvlTargetN = getParamNormalized(params, 'Leveller Thresh');
  const lvlRangeN = getParamNormalized(params, 'Leveller Range');

  const transferJs = computeEmoD5Transfer({
    gateOn: getParamDiscrete(params, 'Gate On', 0) >= 1,
    gateExp: getParamDiscrete(params, 'GateExp', 0),
    gateThreshDb: gThreshN !== null ? linNormToRealWorld(gThreshN, -144, 0) : -24,
    gateFloorDb: gFloorN !== null ? linNormToRealWorld(gFloorN, -144, 0) : -144,
    gateRatio: gRatioN !== null ? linNormToRealWorld(gRatioN, 1.0, 10.0) : 4.0,
    gateKnee: gKneeN !== null ? logNormToRealWorld(gKneeN, 0.5, 10.0) : 5.0,
    compOn: getParamDiscrete(params, 'Comp On', 0) >= 1,
    compThreshDb: cThreshN !== null ? linNormToRealWorld(cThreshN, -48, 0) : -14,
    compRatio: cRatioN !== null ? logNormToRealWorld(cRatioN, 1.0, 20.0) : 3.0,
    compKneeIdx: getParamDiscrete(params, 'Comp Knee', 1),
    compMixPct: cMixN !== null ? linNormToRealWorld(cMixN, 0, 100) : 100,
    limOn: getParamDiscrete(params, 'Limiter On', 0) >= 1,
    limThreshDb: limThreshN !== null ? linNormToRealWorld(limThreshN, -48, 0) : 0,
    limAutoMakeup: (alg['PARAM_LIMITER_AUTO_MAKEUP'] ?? 0) >= 0.5,
    limMakeupDb: limMakeupN !== null ? linNormToRealWorld(limMakeupN, -18, 18) : 0,
    lvlOn: getParamDiscrete(params, 'Leveller On', 0) >= 1,
    lvlTargetDb: lvlTargetN !== null ? linNormToRealWorld(lvlTargetN, -48, 0) : -14,
    lvlRangeDb: lvlRangeN !== null ? linNormToRealWorld(lvlRangeN, 0, 48) : 6,
  });

  const cHpfN = getParamNormalized(params, 'Comp HPF Freq');
  const cLpfN = getParamNormalized(params, 'Comp LPF Freq');
  const gHpfN = getParamNormalized(params, 'Gate HPF Freq');
  const gLpfN = getParamNormalized(params, 'Gate LPF Freq');
  const dFreqN = getParamNormalized(params, 'DeEsser Freq');
  const dQN = readAlgOrParamNorm(params, alg, 'DeEsser Q', 'PARAM_DEESSER_Q');
  const dRangeN = getParamNormalized(params, 'DeEsser Range');

  const eqJs = computeEmoD5Eq(
    {
      compHpfOn: getParamDiscrete(params, 'Comp HPF On', 0) >= 1,
      compHpfFreq: cHpfN !== null ? logNormToRealWorld(cHpfN, 15.625, 18000) : 60,
      compLpfOn: getParamDiscrete(params, 'Comp LPF On', 0) >= 1,
      compLpfFreq: cLpfN !== null ? logNormToRealWorld(cLpfN, 15.625, 18000) : 15000,
      gateHpfOn: getParamDiscrete(params, 'Gate HPF On', 0) >= 1,
      gateHpfFreq: gHpfN !== null ? logNormToRealWorld(gHpfN, 15.625, 18000) : 60,
      gateLpfOn: getParamDiscrete(params, 'Gate LPF On', 0) >= 1,
      gateLpfFreq: gLpfN !== null ? logNormToRealWorld(gLpfN, 15.625, 18000) : 15000,
      deesserOn: getParamDiscrete(params, 'DeEsser On', 0) >= 1,
      deesserMode: getParamDiscrete(params, 'DeEsser Type', 0),
      deesserFreq: dFreqN !== null ? logNormToRealWorld(dFreqN, EMO_D5_EQ_MIN_FREQ, EMO_D5_EQ_MAX_FREQ) : 4490,
      deesserQ: dQN !== null ? logNormToRealWorld(dQN, 0.25, 4.0) : Math.SQRT1_2,
      deesserRangeDb: dRangeN !== null ? linNormToRealWorld(dRangeN, -12, 0) : -6,
    },
    sampleRate,
  );

  const checks = [
    ['PARAM_COMP_GATE_GRAPH', 'top', transferJs.compGate, 242],
    ['PARAM_LIM_GRAPH(top)', 'PARAM_LIM_GRAPH', 'top', transferJs.limTop, 242],
    ['PARAM_LIM_GRAPH(bot)', 'PARAM_LIM_GRAPH', 'bottom', transferJs.limBottom, 242],
    ['PARAM_LEVELLER_TARGET', 'top', transferJs.levellerTarget, 242],
    ['PARAM_COMP_EQ_GRAPH', 'top', eqJs.compEq, 75],
    ['PARAM_GATE_EQ_GRAPH', 'top', eqJs.gateEq, 75],
    ['PARAM_DEESSER_RANGE(top)', 'PARAM_DEESSER_RANGE_GRAPH', 'top', eqJs.deesserRangeTop, 75],
    ['PARAM_DEESSER_RANGE(bot)', 'PARAM_DEESSER_RANGE_GRAPH', 'bottom', eqJs.deesserRangeBottom, 75],
  ];

  const rows = [];
  let allPass = true;
  for (const item of checks) {
    const label = item[0];
    const pName = item.length === 5 ? item[1] : item[0];
    const field = item.length === 5 ? item[2] : item[1];
    const jsPts = item.length === 5 ? item[3] : item[2];
    const hPx = item.length === 5 ? item[4] : item[3];
    const native = curvesByName.get(pName);
    if (!native) {
      rows.push({ curve: label, status: 'MISSING_NATIVE' });
      allPass = false;
      continue;
    }
    const cmp = comparePointSeries(native[field] || [], jsPts, hPx);
    const pass = cmp.n > 0 && cmp.maxDx === 0 && cmp.maxDyPx <= THRESHOLD_PX;
    if (!pass) allPass = false;
    rows.push({ curve: label, status: pass ? 'PASS' : 'FAIL', ...cmp });
  }
  return {
    slotLabel: `${slot.trackName} S${slot.slot} ${slot.name} [${slot.subcomp}]`,
    sampleRate,
    allPass,
    rows,
  };
}

async function runLatencyBenchmark(client, track, slot) {
  const times = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    await client.rpc({ type: 'wmsd_get_plugin_disabled_params', track, slot });
    times.push(+(performance.now() - t0).toFixed(2));
  }
  const avg = +(times.reduce((a, b) => a + b, 0) / times.length).toFixed(2);
  console.log(`\n[Latency Benchmark] 10x wmsd_get_plugin_disabled_params on T${track.track_type}:${track.index} S${slot}:`);
  console.log(`  rtts_ms = [${times.join(', ')}]`);
  console.log(`  min=${Math.min(...times)}ms  avg=${avg}ms  max=${Math.max(...times)}ms`);
}

function verifyC6Slot(slot, enumRes, graphRes) {
  const params = enumRes.params || [];
  const sampleRate = graphRes.sample_rate || 48000;
  const curvesByName = new Map((graphRes.curves || []).map((c) => [c.param_name, c]));

  const readFreq = (name, fb) => {
    const n = getParamNormalized(params, name);
    return n !== null ? quantize(logNormToRealWorld(n, C6_MIN_FREQ, C6_MAX_FREQ), 1) : fb;
  };
  const readGain = (name, fb = 0) => {
    const n = getParamNormalized(params, name);
    return n !== null ? quantize(linNormToRealWorld(n, -18, 18), 0.1) : fb;
  };
  const readRange = (name, fb = 0) => {
    const n = getParamNormalized(params, name);
    return n !== null ? quantize(linNormToRealWorld(n, -24, 18), 0.1) : fb;
  };
  const readQ = (name, fb = 1.65) => {
    const n = getParamNormalized(params, name);
    return n !== null ? quantize(logNormToRealWorld(n, 0.35, 60.0), 0.05) : fb;
  };
  const readMainBand = (guiNum) => ({
    gainDb: readGain(`Band ${guiNum} Gain`, 0),
    rangeDb: readRange(`Band ${guiNum} Range`, 0),
    bypass: getParamDiscrete(params, `Band ${guiNum} Bypass`, 0) >= 1,
    solo: getParamDiscrete(params, `Band ${guiNum} Solo`, 0) >= 1,
    listenSc: false,
  });
  const readExtraBand = (guiNum, fbFreq) => ({
    ...readMainBand(guiNum),
    freq: readFreq(`Band ${guiNum} Frequency`, fbFreq),
    q: readQ(`Band ${guiNum} Q`, 1.65),
    freqMult: C6_DEFAULT_FREQ_MULT,
  });

  const xoQN = getParamNormalized(params, 'Crossover Q');
  const computed = computeC6Curves(
    {
      lowMidFreq: readFreq('Low Crossover', 92),
      midPrsncFreq: readFreq('Mid Crossover', 4000),
      prsncHighFreq: readFreq('High Crossover', 11071),
      xoverQ: xoQN !== null ? quantize(linNormToRealWorld(xoQN, 0.1, 0.75), 0.01) : 0.6,
      mainBands: [readMainBand(2), readMainBand(3), readMainBand(4), readMainBand(5)],
      extraBands: [readExtraBand(1, 200), readExtraBand(6, 5003)],
    },
    { sampleRate },
  );

  const DRAW_H = 160;
  const rows = [];
  let allPass = true;
  const checks = [
    ['PARAM_LOW_MID_FRQ', 'top', computed.main0],
    ['PARAM_MID_PRSNC_FRQ', 'top', computed.main1],
    ['PARAM_PRSNC_HIGH_FRQ', 'top', computed.main2],
    ['PARAM_XOVER_Q', 'top', computed.main3],
    ['PARAM_WNS_FILTER_BAND_01_FC', 'top', computed.extra0],
    ['PARAM_WNS_FILTER_BAND_02_FC', 'top', computed.extra1],
    ['PARAM_GRAPH_SHADE', 'top', computed.shadeTop],
    ['PARAM_GRAPH_SHADE', 'bottom', computed.shadeBottom],
  ];
  for (const [pName, side, jsPts] of checks) {
    const native = curvesByName.get(pName);
    const natPts = native ? native[side] : null;
    if (!natPts || natPts.length === 0) {
      rows.push({ curve: `${pName}:${side}`, status: 'MISSING_NATIVE' });
      allPass = false;
      continue;
    }
    const cmp = comparePointSeries(natPts, jsPts, DRAW_H);
    const pass = cmp.n > 0 && cmp.maxDx === 0 && cmp.maxDyPx <= THRESHOLD_PX;
    if (!pass) allPass = false;
    rows.push({ curve: `${pName}:${side}`, status: pass ? 'PASS' : 'FAIL', ...cmp });
  }
  const attnNat = curvesByName.get('PARAM_GRAPH_ATTN')?.top;
  const attnCmp = attnNat && attnNat.length > 0 ? comparePointSeries(attnNat, computed.attn, DRAW_H) : null;
  const attnNote = attnCmp
    ? `idle baseline maxDx=${attnCmp.maxDx} maxDy=${attnCmp.maxDyShort}/1000 (${attnCmp.maxDyPx} px) rms=${attnCmp.rmsDyPx} px`
    : 'missing in native WCGraphData';
  return {
    slotLabel: `${slot.trackName} S${slot.slot} ${slot.name} [${slot.subcomp}]`,
    sampleRate,
    allPass,
    rows,
    attnNote,
  };
}

async function main() {
  const client = new Lv1WsClient(WS_URL);
  await client.connect();
  try {
    const slots = await discoverLiveSlots(client);
    console.log(`Connected to ${WS_URL}. Discovered ${slots.length} populated plugin slot(s).`);

    if (BENCH_LATENCY && slots.length > 0) {
      const target = slots.find((s) => /f6/i.test(s.name)) || slots[0];
      await runLatencyBenchmark(client, target.track, target.slot);
    }

    const dedup = new Map();
    for (const s of slots) {
      if (FILTER && !`${s.name} ${s.subcomp} ${s.trackName}`.toLowerCase().includes(FILTER)) continue;
      const key = `${s.name}::${s.subcomp}`;
      const existing = dedup.get(key);
      if (!existing || (existing.bypassed && !s.bypassed)) {
        dedup.set(key, s);
      }
    }

    let verifiedCount = 0;
    let failedCount = 0;

    for (const slot of dedup.values()) {
      const isF6 = /^f6(\b|-rta)/i.test(slot.name);
      const isEmoF2 = /^emo-f2$/i.test(slot.name);
      const isEmoQ4 = /^emo-q4$/i.test(slot.name);
      const isEmoD5 = /^emo-d5$/i.test(slot.name);
      const isC6 = /^c6$/i.test(slot.name);
      const isVerifiable = isF6 || isEmoF2 || isEmoQ4 || isEmoD5 || isC6;
      if (!isVerifiable && !SHOW_ALL_INVENTORY && !FILTER) continue;

      const [enumRes, graphRes] = await Promise.all([
        client.rpc({ type: 'wmsd_enum_plugin_params', track: slot.track, slot: slot.slot }),
        client.rpc({ type: 'wmsd_get_plugin_graph_data', track: slot.track, slot: slot.slot }),
      ]);

      if (!graphRes.supported) {
        console.log(`[SKIP] ${slot.trackName} S${slot.slot} ${slot.name} [${slot.subcomp}]: native graph data unsupported (is updated DLL loaded?)`);
        continue;
      }

      if (SHOW_ALL_INVENTORY || !isVerifiable) {
        const summary = (graphRes.curves || [])
          .map((c) => `${c.param_name}(t=${c.draw_class_type},top=${c.top?.length || 0},bot=${c.bottom?.length || 0})`)
          .join(', ');
        console.log(`[INVENTORY] ${slot.trackName} S${slot.slot} ${slot.name} [${slot.subcomp}] fs=${graphRes.sample_rate}: ${summary || '(none)'}`);
      }

      if (isVerifiable) {
        verifiedCount++;
        const res = isF6
          ? verifyF6Slot(slot, enumRes, graphRes)
          : isEmoF2
            ? verifyEmoF2Slot(slot, enumRes, graphRes)
            : isEmoQ4
              ? verifyEmoQ4Slot(slot, enumRes, graphRes)
              : isC6
                ? verifyC6Slot(slot, enumRes, graphRes)
                : verifyEmoD5Slot(slot, enumRes, graphRes);
        console.log(`\n=== ${res.slotLabel} (fs=${res.sampleRate} Hz, threshold=${THRESHOLD_PX} px) ===`);
        for (const r of res.rows) {
          if (r.status === 'MISSING_NATIVE') {
            console.log(`  [FAIL] ${r.curve}: missing in native WCGraphData`);
          } else {
            const worstStr = r.worst ? ` worst@k=${r.worst.idx}(nat=${r.worst.nativeY},js=${r.worst.jsY})` : '';
            console.log(`  [${r.status}] ${r.curve.padEnd(28)} n=${r.n} maxDx=${r.maxDx} maxDy=${r.maxDyShort}/1000 (${r.maxDyPx} px) rms=${r.rmsDyPx} px${worstStr}`);
          }
        }
        if (res.attnNote) console.log(`  [INFO] PARAM_GRAPH_ATTN: ${res.attnNote}`);
        if (!res.allPass) failedCount++;
      }
    }

    if (verifiedCount === 0 && !SHOW_ALL_INVENTORY && !BENCH_LATENCY) {
      console.error('No matching verifiable plugin slots found.');
      process.exitCode = 1;
    } else if (verifiedCount > 0) {
      console.log(`\nCurve verification summary: ${verifiedCount - failedCount}/${verifiedCount} slots PASS (threshold <= ${THRESHOLD_PX} px).`);
      if (failedCount > 0) process.exitCode = 1;
    }
  } finally {
    client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
