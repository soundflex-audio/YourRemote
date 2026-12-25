import React, { useEffect, useMemo, useState } from 'react';
import {
  DynCurveCanvas,
  EqCurveCanvas,
  type DynMetersSpec,
  type DynSpec,
  type EqBandSpec,
  type EqBandType,
  type FilterSpec,
} from '../../guitree/custom';
import { lv1SpriteUrl, useZipAssetsVersion, type Lv1SkinManifest } from '../../lv1Skin';
import { trackKey, type MeterExtReading, type StripState, type TrackId } from '../../types';
import {
  useWmsdBatch,
  useWmsdStoreVersion,
  type WmsdCachedValue,
  type WmsdClientStore,
} from '../../wmsdClient';
import { getDynEqWmsdItems } from './modes';
import './overview.css';

export interface DynEqBayProps {
  strip: StripState;
  skin: Lv1SkinManifest;
  wmsdStore?: WmsdClientStore | null;
  selected?: boolean;
  onOpenChannel?: (track: TrackId) => void;
  onSelect?: (key: string) => void;
  skipFetch?: boolean;
}

export interface ParsedTrackDspState {
  hasF2: boolean;
  f2Bypassed: boolean;
  hpf: FilterSpec | undefined;
  lpf: FilterSpec | undefined;
  hasD5: boolean;
  d5Bypassed: boolean;
  dyn: DynSpec;
  hasQ4: boolean;
  q4Bypassed: boolean;
  bands: EqBandSpec[];
}

function readRealWorld(
  entry: WmsdCachedValue | undefined,
  props: { ok?: boolean; min: number; max: number; num_steps?: number } | undefined,
  minRw: number,
  maxRw: number,
  logScale: boolean,
  fallback: number,
): number {
  if (!entry || !entry.ok) return fallback;
  const txt = entry.text.trim();
  if (txt !== '') {
    if (/-inf/i.test(txt)) return minRw;
    const m = txt.match(/^([+-]?\d+(?:\.\d+)?)\s*([kK])?/);
    if (m) {
      const n = Number.parseFloat(m[1]);
      if (Number.isFinite(n)) return m[2] ? n * 1000 : n;
    }
  }
  if (!Number.isFinite(entry.value)) return fallback;
  if (entry.mode === 3) return entry.value;
  // Optimistic mode=0 write while text is empty: convert normalized state back to real-world preview.
  const hasRange = Boolean(props?.ok && props.max > props.min);
  const minS = hasRange ? props!.min : 0;
  const maxS = hasRange
    ? props!.max
    : props?.ok && (props.num_steps ?? 0) >= 2
      ? props.num_steps! - 1
      : 1000;
  const norm = maxS > minS ? Math.max(0, Math.min(1, (entry.value - minS) / (maxS - minS))) : 0;
  if (logScale && minRw > 0 && maxRw > minRw) {
    return minRw * Math.pow(maxRw / minRw, norm);
  }
  return minRw + norm * (maxRw - minRw);
}

function readBool(entry: WmsdCachedValue | undefined): boolean {
  if (!entry || !entry.ok) return false;
  if (entry.value > 0.5) return true;
  const txt = entry.text.trim().toLowerCase();
  return txt === 'on' || txt === 'in' || txt === 'true';
}

function parseEqShape(entry: WmsdCachedValue | undefined): EqBandType {
  if (!entry || !entry.ok) return 'bell';
  const txt = entry.text.trim().toLowerCase();
  if (txt.includes('hishelf') || txt.includes('highshelf') || txt.includes('hi shelf')) {
    return 'highshelf';
  }
  if (txt.includes('loshelf') || txt.includes('lowshelf') || txt.includes('lo shelf')) {
    return 'lowshelf';
  }
  if (txt.includes('hp') || txt.includes('highpass')) return 'highpass';
  if (txt.includes('lp') || txt.includes('lowpass')) return 'lowpass';
  if (txt.includes('notch')) return 'notch';
  switch (Math.round(entry.value)) {
    case 1:
      return 'lowshelf';
    case 2:
      return 'highshelf';
    case 3:
      return 'highpass';
    case 4:
      return 'lowpass';
    default:
      return 'bell';
  }
}

export function readTrackDspState(
  store: WmsdClientStore | null | undefined,
  track: TrackId,
): ParsedTrackDspState {
  const get = (group: number, sec_type: number, cid: number) =>
    store?.getCachedValue({
      tt: track.track_type,
      track: track.index,
      group,
      sec_type,
      sec_idx: -1,
      cid,
    });
  const getRw = (
    group: number,
    sec_type: number,
    cid: number,
    minRw: number,
    maxRw: number,
    logScale: boolean,
    fallback: number,
  ) => {
    const addr = {
      tt: track.track_type,
      track: track.index,
      group,
      sec_type,
      sec_idx: -1,
      cid,
    };
    return readRealWorld(
      store?.getCachedValue(addr),
      store?.getCachedProps(addr),
      minRw,
      maxRw,
      logScale,
      fallback,
    );
  };

  // 1. Filter (group=1, eMo F2)
  const hasF2 = readBool(get(1, 0, 0));
  const f2Bypassed = readBool(get(1, 0, 1));
  const sec1On = readBool(get(1, 1, 1));
  const sec1Freq = getRw(1, 1, 2, 16, 21357, true, 16000);
  const sec2On = readBool(get(1, 2, 1));
  const sec2Freq = getRw(1, 2, 2, 16, 21357, true, 80);

  // Determine HPF / LPF honestly from live frequencies
  let lpf: FilterSpec | undefined;
  let hpf: FilterSpec | undefined;
  if (hasF2) {
    if (sec1On) {
      if (sec1Freq >= 1000) {
        lpf = { enabled: true, freq: sec1Freq, slope: 12 };
      } else {
        hpf = { enabled: true, freq: sec1Freq, slope: 12 };
      }
    }
    if (sec2On) {
      if (!hpf && sec2Freq < 2000) {
        hpf = { enabled: true, freq: sec2Freq, slope: 12 };
      } else if (!lpf) {
        lpf = { enabled: true, freq: sec2Freq, slope: 12 };
      }
    }
  }

  // 2. Dynamics (group=2, eMo D5)
  const hasD5 =
    readBool(get(2, 0, 0)) || Boolean(get(2, 2, 3)?.ok) || Boolean(get(2, 1, 3)?.ok);
  const d5Bypassed = readBool(get(2, 0, 1));
  const dyn: DynSpec = hasD5
    ? {
        bypassed: d5Bypassed,
        outputGainDb: getRw(2, 0, 10, -18, 18, false, 0),
        gate: {
          enabled: readBool(get(2, 1, 1)),
          mode: readBool(get(2, 1, 2)) ? 'expander' : 'gate',
          threshDb: getRw(2, 1, 3, -144, 0, false, -42),
          floorDb: getRw(2, 1, 4, -144, 0, false, -24),
        },
        comp: {
          enabled: readBool(get(2, 2, 1)),
          threshDb: getRw(2, 2, 3, -48, 0, false, -18),
          ratio: Math.max(1, getRw(2, 2, 4, 1, 20, true, 3)),
          kneeDb: readBool(get(2, 2, 9)) ? 8 : 0,
        },
        limiter: {
          enabled: readBool(get(2, 3, 1)),
          threshDb: getRw(2, 3, 3, -48, 0, false, -2),
        },
        leveler: {
          enabled: readBool(get(2, 4, 1)),
          threshDb: getRw(2, 4, 3, -50, 0, false, -20),
        },
        deEsser: {
          enabled: readBool(get(2, 5, 1)),
          threshDb: getRw(2, 5, 3, -60, 0, false, -24),
          freqHz: getRw(2, 5, 14, 1000, 16000, true, 6500),
        },
      }
    : { bypassed: true };

  // 3. EQ (group=3, eMo Q4)
  const hasQ4 = readBool(get(3, 0, 0));
  const q4Bypassed = readBool(get(3, 0, 1));
  const defaultFreqs = [100, 350, 2000, 8000];
  const bands: EqBandSpec[] = hasQ4
    ? [1, 2, 3, 4].map((bandIdx, idx) => ({
        id: bandIdx,
        label: String(bandIdx),
        enabled: readBool(get(3, bandIdx, 1)),
        freq: getRw(3, bandIdx, 2, 16, 21357, true, defaultFreqs[idx]),
        gain: getRw(3, bandIdx, 3, -18, 18, false, 0),
        q: Math.max(0.1, getRw(3, bandIdx, 4, 0.26, 6.5, true, 1.0)),
        type: parseEqShape(get(3, bandIdx, 5)),
      }))
    : [];

  return {
    hasF2,
    f2Bypassed,
    hpf,
    lpf,
    hasD5,
    d5Bypassed,
    dyn,
    hasQ4,
    q4Bypassed,
    bands,
  };
}

/**
 * Native LV1 OVVDynEq Bay (94x276):
 * Renders compact EqCurveCanvas + DynCurveCanvas with live v2 GR meters and F2 / D5 / Q4 bypass pills.
 * Clicking the curves jumps directly to the Channel page.
 */
export const DynEqBay = React.memo(function DynEqBay({
  strip,
  skin,
  wmsdStore = null,
  selected = false,
  onOpenChannel,
  onSelect,
  skipFetch = false,
}: DynEqBayProps) {
  useZipAssetsVersion();
  const storeVersion = useWmsdStoreVersion(wmsdStore);
  const items = useMemo(
    () => (skipFetch ? [] : getDynEqWmsdItems(strip.id)),
    [skipFetch, strip.id.track_type, strip.id.index],
  );
  const { values } = useWmsdBatch(wmsdStore, items, skipFetch ? undefined : 'ovv-dyneq');

  const [extMeter, setExtMeter] = useState<MeterExtReading | undefined>(() =>
    wmsdStore?.getExtMeter(strip.id),
  );

  // Poll live v2 extended GR meters cleanly at ~16 Hz only while mounted
  useEffect(() => {
    if (!wmsdStore) {
      setExtMeter(undefined);
      return;
    }
    const tick = () => {
      const next = wmsdStore.getExtMeter(strip.id);
      setExtMeter((prev) => {
        if (!next && !prev) return prev;
        if (
          prev &&
          next &&
          prev.inL === next.inL &&
          prev.inR === next.inR &&
          prev.gateGr === next.gateGr &&
          prev.compGr === next.compGr &&
          prev.limGr === next.limGr &&
          prev.combGr === next.combGr
        ) {
          return prev;
        }
        return next ? { ...next } : undefined;
      });
    };
    tick();
    const id = window.setInterval(tick, 60);
    return () => window.clearInterval(id);
  }, [wmsdStore, strip.id.track_type, strip.id.index]);

  const dsp = useMemo(() => {
    void values;
    void storeVersion;
    return readTrackDspState(wmsdStore, strip.id);
  }, [wmsdStore, strip.id, values, storeVersion]);

  const dynMeters = useMemo<DynMetersSpec | undefined>(() => {
    if (!extMeter) return undefined;
    const inPeak = strip.channels >= 2 ? Math.max(extMeter.inL, extMeter.inR) : extMeter.inL;
    return {
      inputDb: inPeak > -140 ? inPeak : undefined,
      gateGrDb: extMeter.gateGr,
      compGrDb: extMeter.compGr,
      limGrDb: extMeter.limGr,
      combGrDb: extMeter.combGr,
    };
  }, [extMeter, strip.channels]);

  const useSprites = skin.available;
  const bgUrl = useSprites ? lv1SpriteUrl('OVVDynEq', 546) : '';
  const key = trackKey(strip.id);
  const hasAnyDsp = dsp.hasF2 || dsp.hasD5 || dsp.hasQ4;

  const toggleProcessorBypass = (
    e: React.MouseEvent,
    group: 1 | 2 | 3,
    currentlyBypassed: boolean,
  ) => {
    e.stopPropagation();
    onSelect?.(key);
    if (!wmsdStore) return;
    void wmsdStore
      .setValue(
        {
          tt: strip.id.track_type,
          track: strip.id.index,
          group,
          sec_type: 0,
          sec_idx: -1,
          cid: 1,
        },
        currentlyBypassed ? 0 : 1,
      )
      .catch(() => {
        // Store handles rollback on failure
      });
  };

  const openChannel = () => {
    onSelect?.(key);
    onOpenChannel?.(strip.id);
  };

  return (
    <div
      className={`ovv-bay-canvas ovv-dyneq-canvas ${selected ? 'selected' : ''}`}
      style={{
        backgroundImage: bgUrl ? `url("${bgUrl}")` : undefined,
      }}
      onClick={(e) => {
        e.stopPropagation();
        openChannel();
      }}
    >
      {/* F2 / D5 / Q4 Bypass Toggle Pills */}
      <div className="ovv-dyneq-pills">
        <button
          type="button"
          className={`ovv-dsp-pill ${!dsp.hasF2 ? 'absent' : dsp.f2Bypassed ? 'bypassed' : 'active'}`}
          disabled={!dsp.hasF2 || !wmsdStore}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => toggleProcessorBypass(e, 1, dsp.f2Bypassed)}
        >
          F2
        </button>
        <button
          type="button"
          className={`ovv-dsp-pill ${!dsp.hasD5 ? 'absent' : dsp.d5Bypassed ? 'bypassed' : 'active'}`}
          disabled={!dsp.hasD5 || !wmsdStore}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => toggleProcessorBypass(e, 2, dsp.d5Bypassed)}
        >
          D5
        </button>
        <button
          type="button"
          className={`ovv-dsp-pill ${!dsp.hasQ4 ? 'absent' : dsp.q4Bypassed ? 'bypassed' : 'active'}`}
          disabled={!dsp.hasQ4 || !wmsdStore}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => toggleProcessorBypass(e, 3, dsp.q4Bypassed)}
        >
          Q4
        </button>
      </div>

      {/* Compact EQ + Filter Response Thumbnail */}
      <div className="ovv-dyneq-plot">
        {dsp.hasQ4 || dsp.hasF2 ? (
          <EqCurveCanvas
            bands={dsp.bands}
            hpf={dsp.f2Bypassed ? undefined : dsp.hpf}
            lpf={dsp.f2Bypassed ? undefined : dsp.lpf}
            bypassed={dsp.hasQ4 ? dsp.q4Bypassed : dsp.f2Bypassed}
            compact
            onClick={openChannel}
          />
        ) : (
          <div className="ovv-dyneq-empty">EQ Off</div>
        )}
      </div>

      {/* Compact Dynamics Transfer + Live GR Meter Thumbnail */}
      <div className="ovv-dyneq-plot">
        {dsp.hasD5 ? (
          <DynCurveCanvas
            dyn={dsp.dyn}
            meters={dynMeters}
            compact
            onClick={openChannel}
          />
        ) : (
          <div className="ovv-dyneq-empty">{hasAnyDsp ? 'Dyn Off' : 'No DSP'}</div>
        )}
      </div>

      <div className="ovv-dyneq-footer">
        <span className="ovv-dyneq-gr-readout">
          {dsp.hasD5 && extMeter && Math.abs(extMeter.combGr) >= 0.1
            ? `GR -${Math.abs(extMeter.combGr).toFixed(1)}`
            : hasAnyDsp
              ? 'Edit'
              : 'Idle'}
        </span>
      </div>
    </div>
  );
});
