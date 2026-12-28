import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  bpmToIntervalMs,
  clampBpm,
  createTapTempoState,
  formatBpm,
  MAX_TEMPO_BPM,
  MIN_TEMPO_BPM,
  recordTap,
  type TapTempoState,
} from '../utils/tapTempo';
import './touchKit.css';

export interface TapTempoControlProps {
  bpm: number;
  onSetTempo: (bpm: number) => void;
  syncTempo?: boolean;
  disabled?: boolean;
  className?: string;
}

/**
 * Native LV1 topbar Tempo / Tap Tempo module:
 * beat LED bar + inline editable BPM input + `BPM` label + circular `Tap` button.
 */
export const TapTempoControl: React.FC<TapTempoControlProps> = ({
  bpm,
  onSetTempo,
  syncTempo = false,
  disabled = false,
  className,
}) => {
  const safeBpm = clampBpm(bpm);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => formatBpm(safeBpm));
  const [tapping, setTapping] = useState(false);
  const [beatPhaseKey, setBeatPhaseKey] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const tapStateRef = useRef<TapTempoState>(createTapTempoState());
  const tapFlashTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!editing) {
      setDraft(formatBpm(safeBpm));
    }
  }, [safeBpm, editing]);

  useEffect(() => {
    return () => {
      if (tapFlashTimerRef.current !== null) {
        window.clearTimeout(tapFlashTimerRef.current);
      }
    };
  }, []);

  const triggerTap = useCallback(() => {
    if (disabled) return;
    const now = performance.now();
    const next = recordTap(tapStateRef.current, now);
    tapStateRef.current = next;

    setBeatPhaseKey((k) => k + 1);
    setTapping(true);
    if (tapFlashTimerRef.current !== null) {
      window.clearTimeout(tapFlashTimerRef.current);
    }
    tapFlashTimerRef.current = window.setTimeout(() => {
      setTapping(false);
      tapFlashTimerRef.current = null;
    }, 120);

    if (next.bpm !== null) {
      onSetTempo(next.bpm);
      setDraft(formatBpm(next.bpm));
    }
  }, [disabled, onSetTempo]);

  const handleTapPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    triggerTap();
  };

  const handleTapKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      triggerTap();
    }
  };

  const commitDraft = () => {
    const parsed = Number.parseFloat(draft.trim());
    if (Number.isFinite(parsed)) {
      const clamped = clampBpm(parsed);
      onSetTempo(clamped);
      setDraft(formatBpm(clamped));
    } else {
      setDraft(formatBpm(safeBpm));
    }
  };

  const beatIntervalMs = Math.round(bpmToIntervalMs(safeBpm));

  return (
    <div
      className={`tk-tempo-pill${disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`}
    >
      <div className="tk-tempo-readout">
        <span
          key={beatPhaseKey}
          className={`tk-tempo-led${syncTempo ? ' is-synced' : ''}${disabled ? ' is-paused' : ''}`}
          style={{ animationDuration: `${beatIntervalMs}ms` }}
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          className="tk-tempo-inline-input"
          aria-label={`Tempo BPM (${MIN_TEMPO_BPM} to ${MAX_TEMPO_BPM})`}
          disabled={disabled}
          value={editing ? draft : formatBpm(safeBpm)}
          onFocus={(e) => {
            setEditing(true);
            setDraft(formatBpm(safeBpm));
            const el = e.currentTarget;
            window.requestAnimationFrame(() => el.select());
          }}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            commitDraft();
            setEditing(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitDraft();
              setEditing(false);
              inputRef.current?.blur();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setDraft(formatBpm(safeBpm));
              setEditing(false);
              inputRef.current?.blur();
            } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              const delta = e.key === 'ArrowUp' ? 1 : -1;
              const next = clampBpm(Math.round(safeBpm) + delta);
              onSetTempo(next);
              setDraft(formatBpm(next));
            }
          }}
        />
        <span className="tk-tempo-unit">BPM</span>
      </div>

      <button
        type="button"
        className={`tk-tempo-tap-btn${tapping ? ' is-tapping' : ''}`}
        disabled={disabled}
        onPointerDown={handleTapPointerDown}
        onKeyDown={handleTapKeyDown}
        onClick={(e) => e.preventDefault()}
      >
        Tap
      </button>
    </div>
  );
};
