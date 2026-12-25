import React, { useEffect, useMemo, useState } from 'react';
import {
  dbToNorm,
  formatLv1Db,
  formatTrimGainDb,
  getContrastText,
  getLv1PaletteColor,
  normToDb,
} from '../../faderCurve';
import {
  DynCurveCanvas,
  EqCurveCanvas,
  type DynCompSpec,
  type DynGateSpec,
  type DynLevelerSpec,
  type DynLimiterSpec,
  type DynMetersSpec,
  type EqBandSpec,
  type FilterSpec,
} from '../../guitree/custom';
import type { Lv1SkinManifest } from '../../lv1Skin';
import {
  routeKey,
  stripShortNumber,
  trackKey,
  type AuxBusInfo,
  type MeterExtReading,
  type MixerOp,
  type RouteTargets,
  type SendState,
  type StripState,
  type TrackId,
} from '../../types';
import {
  useWmsdBatch,
  useWmsdStoreVersion,
  type WmsdClientStore,
} from '../../wmsdClient';
import { readTrackDspState } from './DynEqBay';
import { getDynEqWmsdItems, getRackSlotWmsdItems } from './modes';
import { readRackSlotsFromStore } from './RackBay';
import './overview.css';

export interface ChFocusBayProps {
  strip: StripState | null;
  skin: Lv1SkinManifest;
  wmsdStore?: WmsdClientStore | null;
  auxBuses: AuxBusInfo[];
  routeSet: Set<string>;
  routeTargets: RouteTargets;
  onOp: (op: MixerOp) => void;
  onOpenPlugin?: (track: TrackId, slot: number) => void;
  onOpenChannel?: (track: TrackId) => void;
}

function stripCanSendTo(strip: StripState, bus: AuxBusInfo): boolean {
  if (strip.id.track_type !== 0 && strip.id.track_type !== 1 && strip.id.track_type !== 2) {
    return false;
  }
  return !(strip.id.track_type === bus.track.track_type && strip.id.index === bus.track.index);
}

/**
 * Full-width 276px Channel Focus Bay spanning across the 16-channel bank when any bay selects 'ch-focus'.
 * Displays the currently selected strip's compact Input + 8-slot Rack + interactive EQ/Dyn curves +
 * quick Aux Sends & Route summary.
 */
export const ChFocusBay = React.memo(function ChFocusBay({
  strip,
  wmsdStore = null,
  auxBuses,
  routeSet,
  routeTargets,
  onOp,
  onOpenPlugin,
  onOpenChannel,
}: ChFocusBayProps) {
  const storeVersion = useWmsdStoreVersion(wmsdStore);
  const [selectedBandId, setSelectedBandId] = useState<number | string | null>(1);
  const [extMeter, setExtMeter] = useState<MeterExtReading | undefined>(undefined);

  const queryItems = useMemo(() => {
    if (!strip) return [];
    return [...getRackSlotWmsdItems(strip.id), ...getDynEqWmsdItems(strip.id)];
  }, [strip?.id.track_type, strip?.id.index]);

  const { values } = useWmsdBatch(wmsdStore, queryItems, 'ovv-ch-focus');

  useEffect(() => {
    if (!wmsdStore || !strip) {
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
    const id = window.setInterval(tick, 50);
    return () => window.clearInterval(id);
  }, [wmsdStore, strip?.id.track_type, strip?.id.index]);

  const rackSlots = useMemo(() => {
    void values;
    void storeVersion;
    return strip ? readRackSlotsFromStore(wmsdStore, strip.id) : [];
  }, [wmsdStore, strip, values, storeVersion]);

  const dsp = useMemo(() => {
    void values;
    void storeVersion;
    return strip ? readTrackDspState(wmsdStore, strip.id) : null;
  }, [wmsdStore, strip, values, storeVersion]);

  const dynMeters = useMemo<DynMetersSpec | undefined>(() => {
    if (!extMeter || !strip) return undefined;
    const inPeak = strip.channels >= 2 ? Math.max(extMeter.inL, extMeter.inR) : extMeter.inL;
    return {
      inputDb: inPeak > -140 ? inPeak : undefined,
      gateGrDb: extMeter.gateGr,
      compGrDb: extMeter.compGr,
      limGrDb: extMeter.limGr,
      combGrDb: extMeter.combGr,
    };
  }, [extMeter, strip]);

  if (!strip || !dsp) {
    return (
      <div className="ovv-chfocus-root empty">
        <span>Select a channel strip to inspect in Channel Focus</span>
      </div>
    );
  }

  const stripColor = getLv1PaletteColor(strip.color_index);
  const stripTextColor = getContrastText(stripColor);
  const isStereo = strip.channels >= 2;
  const input = strip.input;
  const sendBuses = auxBuses.filter((b) => stripCanSendTo(strip, b)).slice(0, 8);

  const canRouteMain =
    strip.id.track_type === 0 ||
    strip.id.track_type === 1 ||
    strip.id.track_type === 2 ||
    strip.id.track_type === 25;
  const canRouteGroups = strip.id.track_type === 0 || strip.id.track_type === 2;
  const canRouteMatrices =
    strip.id.track_type === 0 ||
    strip.id.track_type === 1 ||
    strip.id.track_type === 2 ||
    strip.id.track_type === 3 ||
    strip.id.track_type === 4 ||
    strip.id.track_type === 5 ||
    strip.id.track_type === 25;
  const canRouteDca = strip.id.track_type !== 12 && strip.id.track_type !== 3;

  const writeWmsd = (group: number, sec_type: number, cid: number, value: number, mode = 0) => {
    if (!wmsdStore) return;
    void wmsdStore
      .setValue(
        {
          tt: strip.id.track_type,
          track: strip.id.index,
          group,
          sec_type,
          sec_idx: -1,
          cid,
        },
        value,
        mode,
      )
      .catch(() => {
        // Store handles rollback on failure
      });
  };

  const writeWmsdState = (
    group: number,
    sec_type: number,
    cid: number,
    norm: number,
  ) => {
    if (!wmsdStore) return;
    const addr = {
      tt: strip.id.track_type,
      track: strip.id.index,
      group,
      sec_type,
      sec_idx: -1,
      cid,
    };
    const props = wmsdStore.getCachedProps(addr);
    const min = props?.ok && props.max > props.min ? props.min : 0;
    const max = props?.ok && props.max > props.min ? props.max : 1000;
    const clamped = Math.max(0, Math.min(1, norm));
    const raw = min + clamped * (max - min);
    writeWmsd(group, sec_type, cid, max - min >= 50 ? Math.round(raw) : raw, 0);
  };

  const toLogNorm = (val: number, lo: number, hi: number) =>
    Math.log(Math.max(lo, Math.min(hi, val)) / lo) / Math.log(hi / lo);
  const toLinNorm = (val: number, lo: number, hi: number) => (val - lo) / (hi - lo);

  const handleChangeBand = (
    id: number | string,
    patch: Partial<Pick<EqBandSpec, 'freq' | 'gain' | 'q' | 'enabled'>>,
  ) => {
    const bandIdx = typeof id === 'number' ? id : Number.parseInt(String(id), 10);
    if (!Number.isInteger(bandIdx) || bandIdx < 1 || bandIdx > 4) return;
    if (patch.enabled !== undefined) writeWmsd(3, bandIdx, 1, patch.enabled ? 1 : 0, 0);
    if (patch.freq !== undefined) writeWmsdState(3, bandIdx, 2, toLogNorm(patch.freq, 16, 21357));
    if (patch.gain !== undefined) writeWmsdState(3, bandIdx, 3, toLinNorm(patch.gain, -18, 18));
    if (patch.q !== undefined) writeWmsdState(3, bandIdx, 4, toLogNorm(patch.q, 0.26, 6.5));
  };

  const handleChangeFilter = (
    kind: 'hpf' | 'lpf',
    patch: Partial<Pick<FilterSpec, 'freq' | 'enabled'>>,
  ) => {
    const secType = kind === 'lpf' ? 1 : 2;
    if (patch.enabled !== undefined) writeWmsd(1, secType, 1, patch.enabled ? 1 : 0, 0);
    if (patch.freq !== undefined) writeWmsdState(1, secType, 2, toLogNorm(patch.freq, 16, 21357));
  };

  const handleChangeGate = (patch: Partial<DynGateSpec>) => {
    if (patch.threshDb !== undefined) writeWmsdState(2, 1, 3, toLinNorm(patch.threshDb, -80, 0));
    if (patch.floorDb !== undefined) writeWmsdState(2, 1, 4, toLinNorm(patch.floorDb, -80, 0));
  };

  const handleChangeComp = (patch: Partial<DynCompSpec>) => {
    if (patch.threshDb !== undefined) writeWmsdState(2, 2, 3, toLinNorm(patch.threshDb, -60, 0));
    if (patch.ratio !== undefined) writeWmsdState(2, 2, 4, toLogNorm(patch.ratio, 1, 50));
  };

  const handleChangeLimiter = (patch: Partial<DynLimiterSpec>) => {
    if (patch.threshDb !== undefined) writeWmsdState(2, 3, 3, toLinNorm(patch.threshDb, -30, 0));
  };

  const handleChangeLeveler = (patch: Partial<DynLevelerSpec>) => {
    if (patch.threshDb !== undefined) writeWmsdState(2, 4, 3, toLinNorm(patch.threshDb, -50, 0));
  };

  return (
    <div className="ovv-chfocus-root">
      {/* Column 1: Strip Header & Compact Input */}
      <section className="ovv-chfocus-col ovv-chfocus-input">
        <div
          className="ovv-chfocus-strip-banner"
          style={{ backgroundColor: stripColor, color: stripTextColor }}
        >
          <span className="ovv-chfocus-num">{stripShortNumber(strip.id)}</span>
          <span className="ovv-chfocus-name">{strip.name}</span>
          <span className="ovv-chfocus-chtag">{isStereo ? 'ST' : 'MN'}</span>
        </div>

        <div className="ovv-chfocus-actions">
          <button
            type="button"
            className={`ovv-chfocus-mini-btn mute ${strip.mute ? 'on' : ''}`}
            onClick={() => onOp({ op: 'set_mute', track: strip.id, muted: !strip.mute })}
          >
            MUTE
          </button>
          <button
            type="button"
            className={`ovv-chfocus-mini-btn solo ${strip.solo ? 'on' : ''}`}
            onClick={() => onOp({ op: 'set_solo', track: strip.id, solo: !strip.solo })}
          >
            CUE
          </button>
          {onOpenChannel && (
            <button
              type="button"
              className="ovv-chfocus-mini-btn open"
              onClick={() => onOpenChannel(strip.id)}
            >
              Channel
            </button>
          )}
        </div>

        {input ? (
          <div className="ovv-chfocus-input-grid">
            {input.bank !== undefined && (
              <div className="ovv-chfocus-row">
                <span className="ovv-chfocus-lbl">Input</span>
                <div className="ovv-chfocus-seg">
                  <button
                    type="button"
                    className={input.bank === 0 ? 'on' : ''}
                    onClick={() => onOp({ op: 'set_input_bank', track: strip.id, bank: 0 })}
                  >
                    A
                  </button>
                  <button
                    type="button"
                    className={input.bank === 1 ? 'on' : ''}
                    onClick={() => onOp({ op: 'set_input_bank', track: strip.id, bank: 1 })}
                  >
                    B
                  </button>
                </div>
              </div>
            )}

            {input.preamp_gain_l !== undefined && (
              <div className="ovv-chfocus-row">
                <span className="ovv-chfocus-lbl">Preamp</span>
                <input
                  type="range"
                  className="ovv-chfocus-range"
                  min={-4}
                  max={60}
                  step={0.5}
                  value={input.preamp_gain_l}
                  onChange={(e) =>
                    onOp({
                      op: 'set_preamp_gain',
                      track: strip.id,
                      leg: 0,
                      db: Number.parseFloat(e.target.value),
                    })
                  }
                />
                <span className="ovv-chfocus-val">{formatTrimGainDb(input.preamp_gain_l)}</span>
              </div>
            )}

            {input.trim_l !== undefined && (
              <div className="ovv-chfocus-row">
                <span className="ovv-chfocus-lbl">Trim</span>
                <input
                  type="range"
                  className="ovv-chfocus-range"
                  min={0}
                  max={1}
                  step={0.005}
                  value={dbToNorm(input.trim_l)}
                  onChange={(e) =>
                    onOp({
                      op: 'set_trim',
                      track: strip.id,
                      leg: 0,
                      db: normToDb(Number.parseFloat(e.target.value)),
                    })
                  }
                />
                <span className="ovv-chfocus-val">{formatTrimGainDb(input.trim_l)}</span>
              </div>
            )}

            <div className="ovv-chfocus-toggles">
              {input.phantom_l !== undefined && (
                <button
                  type="button"
                  className={`ovv-chfocus-chip red ${input.phantom_l ? 'on' : ''}`}
                  onClick={() =>
                    onOp({
                      op: 'set_phantom',
                      track: strip.id,
                      leg: 0,
                      enabled: !input.phantom_l,
                    })
                  }
                >
                  48V
                </button>
              )}
              {input.polarity_l !== undefined && (
                <button
                  type="button"
                  className={`ovv-chfocus-chip cyan ${input.polarity_l ? 'on' : ''}`}
                  onClick={() =>
                    onOp({
                      op: 'set_polarity',
                      track: strip.id,
                      leg: 0,
                      inverted: !input.polarity_l,
                    })
                  }
                >
                  Phase L
                </button>
              )}
              {isStereo && input.polarity_r !== undefined && (
                <button
                  type="button"
                  className={`ovv-chfocus-chip cyan ${input.polarity_r ? 'on' : ''}`}
                  onClick={() =>
                    onOp({
                      op: 'set_polarity',
                      track: strip.id,
                      leg: 1,
                      inverted: !input.polarity_r,
                    })
                  }
                >
                  Phase R
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="ovv-chfocus-muted-note">No hardware input controls on this bus</div>
        )}
      </section>

      {/* Column 2: 8-Slot Rack Grid */}
      <section className="ovv-chfocus-col ovv-chfocus-rack">
        <div className="ovv-chfocus-sec-hdr">
          <span>Plugin Rack</span>
          <span className="ovv-chfocus-sub">
            {rackSlots.filter((s) => s.populated).length}/8
          </span>
        </div>
        <div className="ovv-chfocus-rack-grid">
          {rackSlots.map((s) => {
            const cls = !s.populated
              ? 'empty'
              : s.disabled
                ? 'disabled'
                : s.bypassed
                  ? 'bypassed'
                  : 'active';
            return (
              <div key={s.slot} className={`ovv-chfocus-slot ${cls}`}>
                {s.populated ? (
                  <>
                    <button
                      type="button"
                      className="ovv-chfocus-slot-open"
                      onClick={() => onOpenPlugin?.(strip.id, s.slot)}
                    >
                      <span className="ovv-chfocus-slot-idx">{s.slot + 1}</span>
                      <span className="ovv-chfocus-slot-nm">{s.name || `Slot ${s.slot + 1}`}</span>
                    </button>
                    <button
                      type="button"
                      className={`ovv-chfocus-slot-byp ${s.bypassed ? 'on' : ''}`}
                      disabled={s.disabled || !wmsdStore}
                      onClick={() => writeWmsd(4, s.slot, 3, s.bypassed ? 0 : 1, 0)}
                    >
                      {s.bypassed ? 'BYP' : 'IN'}
                    </button>
                  </>
                ) : (
                  <span className="ovv-chfocus-slot-empty">Slot {s.slot + 1}</span>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Column 3: Interactive EQ & Filter Curve */}
      <section className="ovv-chfocus-col ovv-chfocus-eq">
        <div className="ovv-chfocus-sec-hdr">
          <span>EQ / Filter</span>
          <div className="ovv-chfocus-hdr-pills">
            <button
              type="button"
              className={`ovv-dsp-pill ${!dsp.hasF2 ? 'absent' : dsp.f2Bypassed ? 'bypassed' : 'active'}`}
              disabled={!dsp.hasF2 || !wmsdStore}
              onClick={() => writeWmsd(1, 0, 1, dsp.f2Bypassed ? 0 : 1, 0)}
            >
              F2
            </button>
            <button
              type="button"
              className={`ovv-dsp-pill ${!dsp.hasQ4 ? 'absent' : dsp.q4Bypassed ? 'bypassed' : 'active'}`}
              disabled={!dsp.hasQ4 || !wmsdStore}
              onClick={() => writeWmsd(3, 0, 1, dsp.q4Bypassed ? 0 : 1, 0)}
            >
              Q4
            </button>
          </div>
        </div>
        <div className="ovv-chfocus-canvas-wrap">
          {dsp.hasQ4 || dsp.hasF2 ? (
            <EqCurveCanvas
              bands={dsp.bands}
              hpf={dsp.f2Bypassed ? undefined : dsp.hpf}
              lpf={dsp.f2Bypassed ? undefined : dsp.lpf}
              bypassed={dsp.hasQ4 ? dsp.q4Bypassed : dsp.f2Bypassed}
              selectedBandId={selectedBandId}
              onSelectBand={setSelectedBandId}
              onChangeBand={wmsdStore ? handleChangeBand : undefined}
              onChangeFilter={wmsdStore ? handleChangeFilter : undefined}
            />
          ) : (
            <div className="ovv-dyneq-empty">eMo Q4 / F2 not loaded</div>
          )}
        </div>
      </section>

      {/* Column 4: Interactive Dynamics Curve + Live GR */}
      <section className="ovv-chfocus-col ovv-chfocus-dyn">
        <div className="ovv-chfocus-sec-hdr">
          <span>Dynamics</span>
          <button
            type="button"
            className={`ovv-dsp-pill ${!dsp.hasD5 ? 'absent' : dsp.d5Bypassed ? 'bypassed' : 'active'}`}
            disabled={!dsp.hasD5 || !wmsdStore}
            onClick={() => writeWmsd(2, 0, 1, dsp.d5Bypassed ? 0 : 1, 0)}
          >
            D5
          </button>
        </div>
        <div className="ovv-chfocus-canvas-wrap">
          {dsp.hasD5 ? (
            <DynCurveCanvas
              dyn={dsp.dyn}
              meters={dynMeters}
              onChangeGate={wmsdStore ? handleChangeGate : undefined}
              onChangeComp={wmsdStore ? handleChangeComp : undefined}
              onChangeLimiter={wmsdStore ? handleChangeLimiter : undefined}
              onChangeLeveler={wmsdStore ? handleChangeLeveler : undefined}
            />
          ) : (
            <div className="ovv-dyneq-empty">eMo D5 not loaded</div>
          )}
        </div>
      </section>

      {/* Column 5: Quick Aux Sends & Route Summary */}
      <section className="ovv-chfocus-col ovv-chfocus-auxroute">
        <div className="ovv-chfocus-sec-hdr">
          <span>Sends &amp; Route</span>
          <span className="ovv-chfocus-sub">{formatLv1Db(strip.fader_db)} dB</span>
        </div>

        <div className="ovv-chfocus-sends-list">
          {sendBuses.length === 0 ? (
            <div className="ovv-chfocus-muted-note">No aux sends for this track</div>
          ) : (
            sendBuses.map((bus) => {
              const send: SendState = strip.sends?.find((s) => s.aux_index === bus.aux_index) ?? {
                aux_index: bus.aux_index,
                on: false,
                level_db: -144.0,
              };
              const isMon = bus.track.track_type === 25;
              return (
                <div key={bus.aux_index} className="ovv-chfocus-send-row">
                  <button
                    type="button"
                    className={`ovv-chfocus-send-on ${send.on ? (isMon ? 'mon' : 'fx') : ''}`}
                    onClick={() =>
                      onOp({
                        op: 'set_send_on',
                        track: strip.id,
                        aux_index: bus.aux_index,
                        on: !send.on,
                      })
                    }
                  >
                    {bus.name}
                  </button>
                  <input
                    type="range"
                    className="ovv-chfocus-range"
                    min={0}
                    max={1}
                    step={0.005}
                    value={dbToNorm(send.level_db)}
                    onChange={(e) =>
                      onOp({
                        op: 'set_send_level',
                        track: strip.id,
                        aux_index: bus.aux_index,
                        db: normToDb(Number.parseFloat(e.target.value)),
                      })
                    }
                  />
                  <span className="ovv-chfocus-val">{formatLv1Db(send.level_db)}</span>
                </div>
              );
            })
          )}
        </div>

        <div className="ovv-chfocus-route-pills">
          {canRouteMain &&
            routeTargets.mains.map((m) => {
              const assigned = routeSet.has(routeKey(strip.id, m.id));
              const lbl = m.id.track_type === 3 ? 'LR' : m.id.track_type === 4 ? 'C' : 'M';
              return (
                <button
                  key={trackKey(m.id)}
                  type="button"
                  className={`ovv-chfocus-rt ${assigned ? 'on' : ''}`}
                  onClick={() =>
                    onOp({
                      op: 'set_internal_route',
                      src: strip.id,
                      dst: m.id,
                      assigned: !assigned,
                    })
                  }
                >
                  {lbl}
                </button>
              );
            })}
          {canRouteGroups &&
            routeTargets.groups.slice(0, 8).map((g) => {
              const assigned = routeSet.has(routeKey(strip.id, g.id));
              return (
                <button
                  key={trackKey(g.id)}
                  type="button"
                  className={`ovv-chfocus-rt grp ${assigned ? 'on' : ''}`}
                  onClick={() =>
                    onOp({
                      op: 'set_internal_route',
                      src: strip.id,
                      dst: g.id,
                      assigned: !assigned,
                    })
                  }
                >
                  G{g.id.index + 1}
                </button>
              );
            })}
          {canRouteMatrices &&
            routeTargets.matrices.slice(0, 4).map((mx) => {
              const assigned = routeSet.has(routeKey(strip.id, mx.id));
              return (
                <button
                  key={trackKey(mx.id)}
                  type="button"
                  className={`ovv-chfocus-rt mtx ${assigned ? 'on' : ''}`}
                  onClick={() =>
                    onOp({
                      op: 'set_internal_route',
                      src: strip.id,
                      dst: mx.id,
                      assigned: !assigned,
                    })
                  }
                >
                  X{mx.id.index + 1}
                </button>
              );
            })}
          {canRouteDca &&
            routeTargets.dcas.slice(0, 4).map((d) => {
              const assigned = routeSet.has(routeKey(strip.id, d.id));
              return (
                <button
                  key={trackKey(d.id)}
                  type="button"
                  className={`ovv-chfocus-rt dca ${assigned ? 'on' : ''}`}
                  onClick={() =>
                    onOp({
                      op: 'set_internal_route',
                      src: strip.id,
                      dst: d.id,
                      assigned: !assigned,
                    })
                  }
                >
                  L{d.id.index + 1}
                </button>
              );
            })}
        </div>
      </section>
    </div>
  );
});
