import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  findPluginBundleByName,
  loadBundleXml,
  parsePageTableXml,
  type ParsedPageTable,
} from '../../guitree';
import type { PluginParamEntry, TrackId } from '../../types';
import { usePluginParams, type WmsdClientStore } from '../../wmsdClient';
import '../plugins.css';

export interface PluginPanelProps {
  store: WmsdClientStore | null;
  track: TrackId;
  slot: number;
  pluginName: string;
  subcomp: string;
  bypassed?: boolean;
  disabled?: boolean;
  /** Optional externally loaded params to avoid duplicate fetches */
  paramsOverride?: PluginParamEntry[];
  /** Optional quick switcher callback when rendered inside a host with view modes */
  onSwitchViewMode?: (mode: 'native' | 'pagetable') => void;
}

// ---------------------------------------------------------------------------
// Shared Param Lookup & Normalization Helpers (used across all plugin panels)
// ---------------------------------------------------------------------------

export function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function paramToNorm(p: PluginParamEntry): number {
  if (p.num_steps > 0) {
    return clamp01(p.value / Math.max(1, p.num_steps - 1));
  }
  return clamp01(p.value / 1000);
}

export function normToParamRaw(p: PluginParamEntry, norm: number): number {
  const c = clamp01(norm);
  if (p.num_steps > 0) {
    return Math.round(c * Math.max(1, p.num_steps - 1));
  }
  return c * 1000;
}

export function parseDisplayNumber(p: PluginParamEntry | undefined, fallback: number): number {
  if (!p) return fallback;
  const cleaned = p.display.replace(/[^0-9eE.+\-]/g, '');
  const n = Number.parseFloat(cleaned);
  if (Number.isFinite(n)) return n;
  if (p.max > p.min && p.num_steps <= 0) {
    return p.min + paramToNorm(p) * (p.max - p.min);
  }
  return fallback;
}

export function realWorldToParamRaw(
  p: PluginParamEntry,
  realVal: number,
  logarithmic = false,
): number {
  if (p.num_steps > 0) {
    return Math.max(0, Math.min(p.num_steps - 1, Math.round(realVal)));
  }
  const span = p.max - p.min;
  if (span <= 0) return clamp01(realVal) * 1000;
  if (logarithmic && p.min > 0 && p.max > 0) {
    const clamped = Math.max(p.min, Math.min(p.max, realVal));
    const norm = Math.log(clamped / p.min) / Math.log(p.max / p.min);
    return clamp01(norm) * 1000;
  }
  return clamp01((realVal - p.min) / span) * 1000;
}

function normalizeParamName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Find a parameter by exact or fuzzy normalized alias (supporting both real LV1
 * GUIXML names like `Band1 On/Off-L`, `Leveller Thresh`, `Gate Rel` and sim names).
 */
export function findPluginParam(
  params: PluginParamEntry[],
  aliases: string[],
): PluginParamEntry | undefined {
  for (const alias of aliases) {
    const low = alias.trim().toLowerCase();
    const direct = params.find((p) => p.name.trim().toLowerCase() === low);
    if (direct) return direct;
  }
  for (const alias of aliases) {
    const norm = normalizeParamName(alias);
    const hit = params.find((p) => {
      const pn = normalizeParamName(p.name);
      return pn === norm || pn === `${norm}l`;
    });
    if (hit) return hit;
  }
  return undefined;
}

export function writePluginParam(
  store: WmsdClientStore | null,
  track: TrackId,
  slot: number,
  param: PluginParamEntry,
  rawValue: number,
): void {
  if (!store) return;
  void store
    .setValue(
      {
        tt: track.track_type,
        track: track.index,
        group: 4,
        sec_type: slot,
        sec_idx: param.param_idx,
        cid: 11,
      },
      rawValue,
      0,
    )
    .catch(() => {
      // WmsdClientStore handles optimistic rollback
    });
}

// ---------------------------------------------------------------------------
// Shared Interactive Rotary Knob Control (with Double-Click Numeric Entry)
// ---------------------------------------------------------------------------

export interface RotaryKnobProps {
  label: string;
  valueNorm: number;
  display: string;
  accentColor?: string;
  disabled?: boolean;
  size?: number;
  defaultNorm?: number;
  onChangeNorm: (norm: number) => void;
  onNumericSubmit?: (num: number) => void;
}

export const RotaryKnob: React.FC<RotaryKnobProps> = ({
  label,
  valueNorm,
  display,
  accentColor = '#38c9ff',
  disabled = false,
  size = 44,
  defaultNorm = 0.5,
  onChangeNorm,
  onNumericSubmit,
}) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const dragRef = useRef<{ startY: number; startVal: number } | null>(null);
  const norm = clamp01(valueNorm);

  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - 5;
  const startDeg = -135;
  const endDeg = 135;
  const curDeg = startDeg + norm * (endDeg - startDeg);

  const arcPath = (degA: number, degB: number) => {
    const toRad = (d: number) => ((d - 90) * Math.PI) / 180;
    const x1 = cx + r * Math.cos(toRad(degA));
    const y1 = cy + r * Math.sin(toRad(degA));
    const x2 = cx + r * Math.cos(toRad(degB));
    const y2 = cy + r * Math.sin(toRad(degB));
    const large = Math.abs(degB - degA) > 180 ? 1 : 0;
    return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || editing) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startY: e.clientY, startVal: norm };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || disabled) return;
    const dy = dragRef.current.startY - e.clientY;
    const sensitivity = e.shiftKey ? 420 : 140;
    onChangeNorm(clamp01(dragRef.current.startVal + dy / sensitivity));
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if not captured
      }
    }
  };

  const commitNumeric = () => {
    setEditing(false);
    const n = Number.parseFloat(draft);
    if (Number.isFinite(n) && onNumericSubmit) {
      onNumericSubmit(n);
    }
  };

  return (
    <div className="yr-plg-cell">
      <div className="yr-plg-cell-label">{label}</div>
      <div
        className={`yr-knob-wrap${disabled ? ' is-disabled' : ''}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={(e) => {
          if (disabled) return;
          e.stopPropagation();
          onChangeNorm(defaultNorm);
        }}
      >
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
          <path
            d={arcPath(startDeg, endDeg)}
            fill="none"
            stroke="#263140"
            strokeWidth={3.2}
            strokeLinecap="round"
          />
          {norm > 0.005 && (
            <path
              d={arcPath(startDeg, curDeg)}
              fill="none"
              stroke={accentColor}
              strokeWidth={3.2}
              strokeLinecap="round"
            />
          )}
          <circle cx={cx} cy={cy} r={r - 5} fill="#18202c" stroke="#364458" strokeWidth={1.2} />
          <g transform={`rotate(${curDeg} ${cx} ${cy})`}>
            <line
              x1={cx}
              y1={cy}
              x2={cx}
              y2={cy - (r - 8)}
              stroke="#edf4fc"
              strokeWidth={2}
              strokeLinecap="round"
            />
          </g>
        </svg>
      </div>
      {editing ? (
        <input
          autoFocus
          className="yr-plg-val-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitNumeric}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitNumeric();
            if (e.key === 'Escape') setEditing(false);
          }}
        />
      ) : (
        <div
          className="yr-plg-cell-val"
          onDoubleClick={(e) => {
            if (disabled || !onNumericSubmit) return;
            e.stopPropagation();
            setDraft(display.replace(/[^0-9.+\-]/g, ''));
            setEditing(true);
          }}
        >
          {display || `${Math.round(norm * 100)}%`}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Universal Fallback PageTable Panel (works for 100% of Waves plugins)
// ---------------------------------------------------------------------------

const PARAMS_PER_AUTO_PAGE = 12;

export const FallbackPageTablePanel: React.FC<PluginPanelProps> = ({
  store,
  track,
  slot,
  pluginName,
  subcomp,
  disabled = false,
  paramsOverride,
}) => {
  const hookRes = usePluginParams(paramsOverride ? null : store, track, slot);
  const params = paramsOverride ?? hookRes.data?.params ?? [];
  const effectiveName = pluginName || hookRes.data?.pluginName || `Slot ${slot + 1}`;
  const effectiveSubcomp = subcomp || hookRes.data?.subcomp || '';

  const [pageTable, setPageTable] = useState<ParsedPageTable | null>(null);
  const [pageIdx, setPageIdx] = useState(0);

  // Lazily load PageTable-3950.xml or PageTable-1000.xml when bundle exists in catalog
  useEffect(() => {
    let cancelled = false;
    setPageTable(null);
    setPageIdx(0);
    const entry = findPluginBundleByName(effectiveName, effectiveSubcomp);
    if (!entry || entry.page_tables.length === 0) return;

    const ptFile = entry.page_tables.includes('3950.xml')
      ? ('PageTable-3950.xml' as const)
      : entry.page_tables.includes('1000.xml')
        ? ('PageTable-1000.xml' as const)
        : null;
    if (!ptFile) return;

    void loadBundleXml(entry.scope, entry.name, ptFile).then((xml) => {
      if (cancelled || !xml) return;
      const parsed = parsePageTableXml(xml, effectiveSubcomp || undefined);
      if (parsed.pages.length > 0) {
        setPageTable(parsed);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [effectiveName, effectiveSubcomp]);

  // Organize parameters by PageTable pages when matched, else auto-paginate by 12
  const pages = useMemo(() => {
    if (params.length === 0) return [];

    if (pageTable && pageTable.pages.length > 0) {
      const used = new Set<number>();
      const built: Array<{ title: string; items: PluginParamEntry[] }> = [];

      for (const ptPage of pageTable.pages) {
        const items: PluginParamEntry[] = [];
        for (const ctrlName of ptPage.controls) {
          const hit = findPluginParam(params, [ctrlName]);
          if (hit && !used.has(hit.param_idx)) {
            used.add(hit.param_idx);
            items.push(hit);
          }
        }
        if (items.length > 0) {
          built.push({ title: ptPage.title, items });
        }
      }

      const leftover = params.filter((p) => !used.has(p.param_idx));
      if (built.length > 0) {
        for (let i = 0; i < leftover.length; i += PARAMS_PER_AUTO_PAGE) {
          built.push({
            title: `More ${Math.floor(i / PARAMS_PER_AUTO_PAGE) + 1}`,
            items: leftover.slice(i, i + PARAMS_PER_AUTO_PAGE),
          });
        }
        return built;
      }
    }

    const autoPages: Array<{ title: string; items: PluginParamEntry[] }> = [];
    for (let i = 0; i < params.length; i += PARAMS_PER_AUTO_PAGE) {
      autoPages.push({
        title: `Page ${Math.floor(i / PARAMS_PER_AUTO_PAGE) + 1}`,
        items: params.slice(i, i + PARAMS_PER_AUTO_PAGE),
      });
    }
    return autoPages;
  }, [params, pageTable]);

  const safePageIdx = Math.min(pageIdx, Math.max(0, pages.length - 1));
  const activePage = pages[safePageIdx];

  if (!paramsOverride && hookRes.loading && params.length === 0) {
    return <div className="yr-plg-empty">Loading parameters for {effectiveName}...</div>;
  }

  if (params.length === 0) {
    return (
      <div className="yr-plg-empty">
        <div>No automated parameters reported for {effectiveName}.</div>
      </div>
    );
  }

  return (
    <div className="yr-plg-root">
      {pages.length > 1 && (
        <div className="yr-plg-bar">
          <div className="yr-plg-tabs">
            {pages.map((pg, idx) => (
              <button
                key={`${pg.title}_${idx}`}
                type="button"
                className={`yr-plg-tab${idx === safePageIdx ? ' is-active' : ''}`}
                onClick={() => setPageIdx(idx)}
              >
                {pg.title}
              </button>
            ))}
          </div>
          <span className="yr-plg-badge">{params.length} params</span>
        </div>
      )}

      <div className="yr-plg-grid">
        {(activePage?.items ?? []).map((p) => {
          // Binary toggle (num_steps === 2)
          if (p.num_steps === 2) {
            const isOn = Math.round(p.value) > 0;
            return (
              <div key={p.param_idx} className="yr-plg-cell">
                <div className="yr-plg-cell-label">{p.name}</div>
                <button
                  type="button"
                  disabled={disabled}
                  className={`yr-plg-toggle${isOn ? ' is-on' : ''}`}
                  onClick={() => writePluginParam(store, track, slot, p, isOn ? 0 : 1)}
                >
                  {p.display || (isOn ? 'On' : 'Off')}
                </button>
              </div>
            );
          }

          // Small discrete selector (3..8 steps)
          if (p.num_steps > 2 && p.num_steps <= 8) {
            const curStep = Math.round(p.value);
            return (
              <div key={p.param_idx} className="yr-plg-cell">
                <div className="yr-plg-cell-label">{p.name}</div>
                <div className="yr-plg-seg">
                  {Array.from({ length: p.num_steps }, (_, idx) => (
                    <button
                      key={idx}
                      type="button"
                      disabled={disabled}
                      className={`yr-plg-seg-btn${curStep === idx ? ' is-active' : ''}`}
                      onClick={() => writePluginParam(store, track, slot, p, idx)}
                    >
                      {idx + 1}
                    </button>
                  ))}
                </div>
                <div className="yr-plg-cell-val">{p.display || String(curStep)}</div>
              </div>
            );
          }

          // Continuous (or large discrete) rotary knob
          return (
            <RotaryKnob
              key={p.param_idx}
              label={p.name}
              valueNorm={paramToNorm(p)}
              display={p.display}
              disabled={disabled}
              onChangeNorm={(norm) =>
                writePluginParam(store, track, slot, p, normToParamRaw(p, norm))
              }
              onNumericSubmit={(num) => {
                const raw = realWorldToParamRaw(p, num, p.min > 0 && p.max / p.min > 100);
                writePluginParam(store, track, slot, p, raw);
              }}
            />
          );
        })}
      </div>
    </div>
  );
};

export default FallbackPageTablePanel;
