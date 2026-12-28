import React, { useEffect, useState } from 'react';
import { useMixerStore } from '../stores/mixerStore';
import {
  formatSampleRateShort,
  getHealthSeverity,
  getOfflineRackDevices,
  getServerSlots,
} from '../pages/setup/setupModel';

export interface TopbarStatusClockProps {
  isSetupActive?: boolean;
  onOpenSetup: () => void;
}

function formatClock(now: Date): string {
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Merged rightmost topbar status card: wall clock + RTT on top,
 * compact network / I/O / Server A-D indicators (`NET IO A B C D`) underneath.
 * Clicking navigates directly to Setup -> System Inventory.
 */
export const TopbarStatusClock: React.FC<TopbarStatusClockProps> = React.memo(
  function TopbarStatusClock({ isSetupActive = false, onOpenSetup }) {
    const status = useMixerStore((s) => s.status);
    const mode = useMixerStore((s) => s.mode);
    const rttMs = useMixerStore((s) => s.rttMs);
    const health = useMixerStore((s) => s.systemHealth);
    const patch = useMixerStore((s) => s.patchSnapshot);
    const [clockText, setClockText] = useState<string>(() => formatClock(new Date()));

    useEffect(() => {
      const id = window.setInterval(() => setClockText(formatClock(new Date())), 1000);
      return () => window.clearInterval(id);
    }, []);

    const statusDotClass =
      status === 'connected' ? (mode === 'webtransport' ? 'ok' : 'warn') : 'err';
    const offlineDevs = getOfflineRackDevices(patch);
    const slots = getServerSlots(health);
    const severity = getHealthSeverity(health, patch);
    const srText = formatSampleRateShort(health.sample_rate_hz);
    const ioClass =
      health.sample_rate_hz <= 0
        ? ''
        : offlineDevs.length > 0
          ? 'is-warn'
          : 'is-ok';
    const netLabel =
      status === 'connected'
        ? mode === 'webtransport'
          ? 'Connected'
          : 'Connected (WebSocket)'
        : 'Disconnected';

    return (
      <button
        type="button"
        className={`lv1-clock-brand${isSetupActive ? ' is-active' : ''}${severity === 'error' || status !== 'connected' ? ' is-error' : ''}`}
        aria-pressed={isSetupActive}
        aria-label={`Setup: ${netLabel}, IO ${srText}, ${offlineDevs.length} offline`}
        onClick={onOpenSetup}
      >
        <span className="lv1-clock-top">
          <span className="lv1-clock">{clockText}</span>
          {status === 'connected' && rttMs !== null && (
            <span className="lv1-clock-rtt">{Math.round(rttMs)}ms</span>
          )}
        </span>
        <span className="lv1-clock-status">
          <span className={`lv1-clock-tag is-${statusDotClass}`}>
            <span className={`lv1-status-dot ${statusDotClass}`} />
            NET
          </span>
          <span className={`lv1-clock-tag ${ioClass}`}>IO</span>
          <span className="lv1-clock-srvs">
            {slots.map((s) => (
              <span key={s.letter} className={`lv1-clock-srv is-${s.status}`}>
                {s.letter}
              </span>
            ))}
          </span>
        </span>
      </button>
    );
  },
);
