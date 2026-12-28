import React, { useMemo, useState } from 'react';
import type {
  MixerOp,
  MixerSettingsState,
  PatchDeviceInfo,
  PatchSnapshot,
  StripState,
  SystemHealthState,
  UserKeysState,
} from '../../types';
import { useUiStore } from '../../stores/uiStore';
import {
  celsiusToFahrenheit,
  formatSampleRateFull,
  formatSampleRateShort,
  getServerSlots,
  inferMixerConfigIndex,
  placeDevicesInRackSlots,
  summarizeRoutingView,
  type SetupSubTabId,
} from './setupModel';
import './setup.css';

export interface SetupPageProps {
  strips: ReadonlyArray<StripState>;
  health: SystemHealthState;
  mixerSettings: MixerSettingsState;
  patch: PatchSnapshot;
  userKeys: UserKeysState;
  connectionStatus: string;
  transportMode: string;
  rttMs: number | null;
  onOp: (op: MixerOp) => void;
}

const MIXER_CONFIG_ROWS = [
  { title: '16 Input Channel', sub: '8 Aux / 1 Main / 8 Matrix / Cue' },
  { title: '32 Input Channel', sub: '8 Groups / 24 Aux / 3 Main / 8 Matrix / Cue' },
  { title: '64 Input Channel', sub: '8 Groups / 24 Aux / 3 Main / 8 Matrix / Cue' },
  { title: '80 Input Channel', sub: '16 Groups / 24 Aux / 3 Main / 8 Matrix / Cue' },
  { title: '80 Input Channel', sub: '8 Groups / 32 Aux / 3 Main / 8 Matrix / Cue' },
] as const;

/**
 * LV1 v17 Setup Page with 3 left vertical tabs:
 * - System Inventory (top info strip + Rack A / Rack B / Servers A-D / Controls / Routing View)
 * - Mixer Settings (exact 4-column v17 layout)
 * - U/I Settings (exact 4-column v17 layout incl. Top Bar Latch Alt/Ctrl & User Assignable Keys 1..16)
 */
export const SetupPage: React.FC<SetupPageProps> = ({
  strips,
  health,
  mixerSettings,
  patch,
  userKeys,
  connectionStatus,
  transportMode,
  rttMs,
  onOp,
}) => {
  const [subTab, setSubTab] = useState<SetupSubTabId>('inventory');

  const patchOverwriteWarning = useUiStore((s) => s.patchOverwriteWarning);
  const setPatchOverwriteWarning = useUiStore((s) => s.setPatchOverwriteWarning);
  const latchModifiers = useUiStore((s) => s.latchModifiers);
  const setLatchModifiers = useUiStore((s) => s.setLatchModifiers);

  const serverSlots = useMemo(() => getServerSlots(health), [health]);
  const routingRows = useMemo(() => summarizeRoutingView(patch), [patch]);
  const activeConfigIdx = useMemo(() => inferMixerConfigIndex(strips), [strips]);

  const srShort = formatSampleRateShort(health.sample_rate_hz);
  const srFull = formatSampleRateFull(health.sample_rate_hz);

  const { rackA: rackADevices, rackB: rackBDevices } = useMemo(
    () => placeDevicesInRackSlots(patch.devices),
    [patch.devices],
  );

  const renderIoSlot = (dev: PatchDeviceInfo | null, displayNum: number) => {
    if (!dev) {
      return (
        <div key={displayNum} className="lv1-inv-slot is-empty">
          <div className="lv1-inv-slot-hdr is-empty">
            <span className="lv1-inv-slot-name">{displayNum}.</span>
            <span className="lv1-inv-slot-caret" aria-hidden="true">⌄</span>
          </div>
          <div className="lv1-inv-slot-body" />
        </div>
      );
    }
    const hdrClass = !dev.online
      ? 'is-offline'
      : dev.gender === 'driver'
        ? 'is-driver'
        : 'is-online';
    const isMaster =
      Boolean(health.clock_master) &&
      dev.mac.toLowerCase() === health.clock_master.toLowerCase();

    return (
      <div key={displayNum} className="lv1-inv-slot">
        <div className={`lv1-inv-slot-hdr ${hdrClass}`}>
          <span className="lv1-inv-slot-name">
            {displayNum}. {dev.name || dev.model}
          </span>
          <span className="lv1-inv-slot-caret" aria-hidden="true">⌄</span>
        </div>
        <div className="lv1-inv-slot-body">
          <div className="lv1-inv-status-row">
            <span className={dev.online ? 'lv1-inv-on' : 'lv1-inv-off'}>
              {dev.online ? 'ON' : 'OFFLINE'}
            </span>
            <span className="lv1-inv-meta is-dim">
              {dev.in_channels.length}/{dev.out_channels.length}ch
            </span>
          </div>
          <div className="lv1-inv-body-bottom">
            <div className="lv1-inv-status-row">
              <span className="lv1-inv-meta">
                {dev.gender === 'driver' ? `(${srShort})` : `${isMaster ? 'INT' : 'SOE'} (${srShort})`}
              </span>
              {isMaster && <span className="lv1-inv-master-badge">M</span>}
            </div>
            {dev.gender === 'io' && (
              <div className="lv1-inv-btn-row">
                <button
                  type="button"
                  className="lv1-inv-id-btn"
                  disabled={!dev.online}
                  onClick={() => onOp({ op: 'identify_device', mac: dev.mac, active: true })}
                >
                  ID
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="lv1-setup-root">
      {/* Left 3 vertical tabs matching v17 (no Quit button) */}
      <nav className="lv1-setup-rail" aria-label="Setup Views">
        <button
          type="button"
          className={`lv1-setup-rail-btn${subTab === 'inventory' ? ' is-active' : ''}`}
          aria-pressed={subTab === 'inventory'}
          onClick={() => setSubTab('inventory')}
        >
          System Inventory
        </button>
        <button
          type="button"
          className={`lv1-setup-rail-btn${subTab === 'mixer' ? ' is-active' : ''}`}
          aria-pressed={subTab === 'mixer'}
          onClick={() => setSubTab('mixer')}
        >
          Mixer Settings
        </button>
        <button
          type="button"
          className={`lv1-setup-rail-btn${subTab === 'ui' ? ' is-active' : ''}`}
          aria-pressed={subTab === 'ui'}
          onClick={() => setSubTab('ui')}
        >
          U/I Settings
        </button>
      </nav>

      {/* Subtab 1: System Inventory */}
      {subTab === 'inventory' && (
        <div className="lv1-setup-inv-wrap">
          <div className="lv1-inv-topbar">
            <div className="lv1-inv-field">
              <span className="lv1-inv-field-lbl">System</span>
              <span className="lv1-inv-field-box is-ro is-wide">eMotion LV1</span>
            </div>
            <div className="lv1-inv-field">
              <span className="lv1-inv-field-lbl">Clock Master</span>
              <span className="lv1-inv-field-box is-ro is-wide">
                {health.clock_master || '—'}
              </span>
            </div>
            <div className="lv1-inv-field">
              <span className="lv1-inv-field-lbl">Link</span>
              <span className="lv1-inv-field-box is-ro">
                {connectionStatus === 'connected' ? 'Up' : 'Down'}
              </span>
            </div>
            <div className="lv1-inv-field">
              <span className="lv1-inv-field-lbl">Transport</span>
              <span className="lv1-inv-field-box is-ro">
                {transportMode.toUpperCase()}
                {rttMs !== null ? ` (${Math.round(rttMs)}ms)` : ''}
              </span>
            </div>
            <div className="lv1-inv-field">
              <span className="lv1-inv-field-lbl">Sample Rate</span>
              <div className="lv1-inv-field-row">
                <span className="lv1-inv-field-box is-select">{srFull}</span>
                <span className="lv1-inv-field-box is-select">MASTER</span>
              </div>
            </div>
          </div>

          <div className="lv1-inv-racks">
            {/* Rack A (column-major: 1..4 left col, 5..8 right col) */}
            <section className="lv1-inv-col" aria-label="Rack A I/O Devices">
              <div className="lv1-inv-col-hdr is-blue">Rack A - I/O Devices</div>
              <div className="lv1-inv-slot-grid-io">
                {rackADevices.map((dev, i) => renderIoSlot(dev, i + 1))}
              </div>
            </section>

            {/* Rack B (column-major: 9..12 left col, 13..16 right col) */}
            <section className="lv1-inv-col" aria-label="Rack B I/O Devices">
              <div className="lv1-inv-col-hdr is-green">Rack B - I/O Devices</div>
              <div className="lv1-inv-slot-grid-io">
                {rackBDevices.map((dev, i) => renderIoSlot(dev, 9 + i))}
              </div>
            </section>

            {/* Servers A-D (gutter letter outside + 4x2 = 8 slots) */}
            <section className="lv1-inv-col" aria-label="Servers">
              <div className="lv1-inv-col-hdr is-orange is-srv-offset">Servers</div>
              <div className="lv1-inv-srv-grid">
                {serverSlots.flatMap((slot) => {
                  const primaryNum = slot.slot * 2 + 1;
                  const redundantNum = slot.slot * 2 + 2;
                  const info = slot.info;
                  const online = Boolean(info && info.online);
                  const litBars = online ? Math.min(4, Math.max(1, Math.ceil((info?.cpu_pct ?? 0) / 25))) : 0;

                  return [
                    <div key={`lbl-${slot.letter}`} className="lv1-inv-srv-letter">
                      {slot.letter}
                    </div>,
                    <div key={primaryNum} className={`lv1-inv-slot${online ? '' : ' is-empty'}`}>
                      <div className={`lv1-inv-slot-hdr${online ? ' is-server' : ' is-empty'}`}>
                        <span className="lv1-inv-slot-name">
                          {primaryNum}. {online ? info?.name || 'SG Server' : ''}
                        </span>
                        <span className="lv1-inv-slot-caret" aria-hidden="true">⌄</span>
                      </div>
                      <div className="lv1-inv-slot-body">
                        {online && info ? (
                          <>
                            <div className="lv1-inv-status-row">
                              <span className="lv1-inv-on">{slot.letter} Actv</span>
                              <span className="lv1-inv-cpu-bars" aria-label={`CPU ${Math.round(info.cpu_pct)}%`}>
                                {[1, 2, 3, 4].map((b) => (
                                  <span
                                    key={b}
                                    className={`lv1-inv-cpu-bar${b <= litBars ? (slot.status === 'error' ? ' is-hot' : slot.status === 'warn' ? ' is-warn' : ' is-lit') : ''}`}
                                    style={{ height: `${b * 3 + 2}px` }}
                                  />
                                ))}
                              </span>
                            </div>
                            <div className="lv1-inv-meta">
                              CPU: {Math.round(info.cpu_pct)}%
                              {info.temp_c !== null && info.temp_c !== undefined
                                ? ` ${Math.round(info.temp_c)}C / ${celsiusToFahrenheit(info.temp_c)}F`
                                : ''}
                            </div>
                            <div className="lv1-inv-meta is-dim">
                              Mem: {Math.round(info.mem_used_pct)}%
                            </div>
                          </>
                        ) : null}
                      </div>
                    </div>,
                    <div key={redundantNum} className="lv1-inv-slot is-empty">
                      <div className="lv1-inv-slot-hdr is-empty">
                        <span className="lv1-inv-slot-name">{redundantNum}.</span>
                        <span className="lv1-inv-slot-caret" aria-hidden="true">⌄</span>
                      </div>
                      <div className="lv1-inv-slot-body" />
                    </div>,
                  ];
                })}
              </div>
            </section>

            {/* Controls 1..4 */}
            <section className="lv1-inv-col" aria-label="Controls">
              <div className="lv1-inv-col-hdr is-yellow">Controls</div>
              <div className="lv1-inv-slot-grid-1x4">
                <div className="lv1-inv-slot">
                  <div className="lv1-inv-slot-hdr is-control">
                    <span className="lv1-inv-slot-name">1. YourRemote</span>
                    <span className="lv1-inv-slot-caret" aria-hidden="true">⌄</span>
                  </div>
                  <div className="lv1-inv-slot-body">
                    <span className={connectionStatus === 'connected' ? 'lv1-inv-on' : 'lv1-inv-off'}>
                      {connectionStatus === 'connected' ? 'ON' : 'OFFLINE'}
                    </span>
                    <span className="lv1-inv-meta is-dim">
                      {transportMode.toUpperCase()}
                    </span>
                  </div>
                </div>
                {[2, 3, 4].map((n) => (
                  <div key={n} className="lv1-inv-slot is-empty">
                    <div className="lv1-inv-slot-hdr is-empty">
                      <span className="lv1-inv-slot-name">{n}.</span>
                      <span className="lv1-inv-slot-caret" aria-hidden="true">⌄</span>
                    </div>
                    <div className="lv1-inv-slot-body" />
                  </div>
                ))}
              </div>
            </section>

            {/* Routing View */}
            <section className="lv1-inv-col" aria-label="Routing View">
              <div className="lv1-inv-col-hdr is-white">Routing View</div>
              <div className="lv1-inv-routing">
                <table className="lv1-inv-routing-table">
                  <thead>
                    <tr>
                      <th>Source</th>
                      <th>Destination</th>
                      <th>Ch</th>
                    </tr>
                  </thead>
                  <tbody>
                    {routingRows.map((row) => (
                      <tr key={`${row.source}->${row.destination}`}>
                        <td>{row.source}</td>
                        <td>{row.destination}</td>
                        <td className="is-num">{row.channels}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      )}

      {/* Subtab 2: Mixer Settings (exact 4-column v17 layout) */}
      {subTab === 'mixer' && (
        <div className="lv1-setup-cols">
          {/* Column 1 */}
          <div className="lv1-setup-col">
            <section className="lv1-setup-card">
              <div className="lv1-setup-card-title">Mixer Configuration</div>
              {MIXER_CONFIG_ROWS.map((row, idx) => (
                <button
                  key={idx}
                  type="button"
                  disabled
                  className="lv1-setup-radio-row"
                >
                  <span className={`lv1-setup-dot${activeConfigIdx === idx ? ' is-on' : ''}`} />
                  <span className="lv1-setup-radio-copy">
                    <span>{row.title}</span>
                    <span className="lv1-setup-radio-sub">{row.sub}</span>
                  </span>
                </button>
              ))}
            </section>

            <section className="lv1-setup-card is-grow">
              <div className="lv1-setup-card-title">Mixer Startup</div>
              <button type="button" disabled className="lv1-setup-radio-row">
                <span className="lv1-setup-dot is-on" />
                <span>Previous Session</span>
              </button>
              <button type="button" disabled className="lv1-setup-radio-row">
                <span className="lv1-setup-dot" />
                <span>Empty Session</span>
              </button>
            </section>
          </div>

          {/* Column 2 */}
          <div className="lv1-setup-col">
            <section className="lv1-setup-card">
              <div className="lv1-setup-card-title">Mixing Engine Performance</div>
              <button
                type="button"
                className="lv1-setup-radio-row"
                onClick={() =>
                  onOp({ op: 'set_mixer_setting', key: 'plugin_delay_comp', value: 1 })
                }
              >
                <span className={`lv1-setup-dot${mixerSettings.plugin_delay_comp ? ' is-on' : ''}`} />
                <span>Plugin Delay Compensation On</span>
              </button>
              <button
                type="button"
                className="lv1-setup-radio-row"
                onClick={() =>
                  onOp({ op: 'set_mixer_setting', key: 'plugin_delay_comp', value: 0 })
                }
              >
                <span className={`lv1-setup-dot${!mixerSettings.plugin_delay_comp ? ' is-on' : ''}`} />
                <span>Plugin Delay Compensation Off</span>
              </button>
            </section>

            <section className="lv1-setup-card">
              <div className="lv1-setup-card-title">Output Latency Alignment</div>
              <button
                type="button"
                className="lv1-setup-radio-row"
                onClick={() =>
                  onOp({ op: 'set_mixer_setting', key: 'delay_group_scheme', value: 0 })
                }
              >
                <span className={`lv1-setup-dot${mixerSettings.delay_group_scheme === 0 ? ' is-on' : ''}`} />
                <span>Entire Mixer Aligned</span>
              </button>
              <button
                type="button"
                className="lv1-setup-radio-row"
                onClick={() =>
                  onOp({ op: 'set_mixer_setting', key: 'delay_group_scheme', value: 1 })
                }
              >
                <span className={`lv1-setup-dot${mixerSettings.delay_group_scheme !== 0 ? ' is-on' : ''}`} />
                <span>Aligned By Mix Buss / Delay Groups</span>
              </button>
            </section>

            <section className="lv1-setup-card is-grow">
              <div className="lv1-setup-card-title">Global Source Mute Settings</div>
              <div className="lv1-setup-sublabel">Apply Mute to:</div>
              <div className="lv1-setup-mute-row">
                <span>Input Channel</span>
                <button
                  type="button"
                  className={`lv1-setup-pill-btn${(mixerSettings.mute_pos & 1) === 0 ? ' is-red' : ''}`}
                  onClick={() => onOp({ op: 'set_mixer_setting', key: 'mute_pos', value: 0 })}
                >
                  INP
                </button>
                <button
                  type="button"
                  className={`lv1-setup-pill-btn${(mixerSettings.mute_pos & 1) !== 0 ? ' is-red' : ''}`}
                  onClick={() => onOp({ op: 'set_mixer_setting', key: 'mute_pos', value: 1 })}
                >
                  PRE
                </button>
              </div>
              <div className="lv1-setup-mute-row">
                <span>Mute Mode</span>
                <button
                  type="button"
                  className={`lv1-setup-pill-btn${mixerSettings.mute_mode === 0 ? ' is-red' : ''}`}
                  onClick={() => onOp({ op: 'set_mixer_setting', key: 'mute_mode', value: 0 })}
                >
                  STD
                </button>
                <button
                  type="button"
                  className={`lv1-setup-pill-btn${mixerSettings.mute_mode !== 0 ? ' is-red' : ''}`}
                  onClick={() => onOp({ op: 'set_mixer_setting', key: 'mute_mode', value: 1 })}
                >
                  ALT
                </button>
              </div>
            </section>
          </div>

          {/* Column 3 */}
          <div className="lv1-setup-col">
            <section className="lv1-setup-card">
              <div className="lv1-setup-card-title">History</div>
              <button
                type="button"
                className="lv1-setup-radio-row"
                onClick={() =>
                  onOp({
                    op: 'set_mixer_setting',
                    key: 'auto_save_on_snapshot_edit',
                    value: mixerSettings.auto_save_on_snapshot_edit ? 0 : 1,
                  })
                }
              >
                <span className={`lv1-setup-dot${mixerSettings.auto_save_on_snapshot_edit ? ' is-on' : ''}`} />
                <span>On Scene Update</span>
              </button>
            </section>

            <section className="lv1-setup-card">
              <div className="lv1-setup-card-title">Lock</div>
              <button type="button" disabled className="lv1-setup-radio-row">
                <span className={`lv1-setup-dot${health.host_locked ? ' is-on' : ''}`} />
                <span>Host Surface Lock ({health.host_locked ? 'Locked' : 'Unlocked'})</span>
              </button>
            </section>

            <section className="lv1-setup-card is-grow">
              <div className="lv1-setup-card-title">Troubleshoot</div>
              <button
                type="button"
                className="lv1-setup-radio-row"
                onClick={() => setPatchOverwriteWarning(!patchOverwriteWarning)}
              >
                <span className={`lv1-setup-dot${patchOverwriteWarning ? ' is-on' : ''}`} />
                <span>Show Patch Warnings</span>
              </button>
            </section>
          </div>

          {/* Column 4 */}
          <div className="lv1-setup-col">
            <section className="lv1-setup-card">
              <div className="lv1-setup-card-title">Tempo</div>
              <button
                type="button"
                className="lv1-setup-radio-row"
                onClick={() =>
                  onOp({ op: 'set_sync_tempo', enabled: !mixerSettings.sync_tempo })
                }
              >
                <span className={`lv1-setup-dot${mixerSettings.sync_tempo ? ' is-on' : ''}`} />
                <span>Sync Tempo</span>
              </button>
            </section>
          </div>
        </div>
      )}

      {/* Subtab 3: U/I Settings (exact 4-column v17 layout, no invented web preferences) */}
      {subTab === 'ui' && (
        <div className="lv1-setup-cols">
          {/* Column 1: Meters (read-only host settings) */}
          <div className="lv1-setup-col">
            <section className="lv1-setup-card">
              <div className="lv1-setup-card-title">Input Meter</div>
              <div className="lv1-setup-mute-row">
                <span>Trim</span>
                <button type="button" disabled className="lv1-setup-pill-btn is-purple">
                  PRE
                </button>
                <button type="button" disabled className="lv1-setup-pill-btn">
                  PST
                </button>
              </div>
            </section>

            <section className="lv1-setup-card is-grow">
              <div className="lv1-setup-card-title">Output Meter</div>
              {(['Channels', 'Groups', 'Aux', 'Masters'] as const).map((lbl) => (
                <div key={lbl} className="lv1-setup-mute-row">
                  <span>{lbl}</span>
                  <button type="button" disabled className="lv1-setup-pill-btn is-purple">
                    PRE
                  </button>
                  <button type="button" disabled className="lv1-setup-pill-btn">
                    PST
                  </button>
                </div>
              ))}
            </section>
          </div>

          {/* Column 2: Delay Units & Display */}
          <div className="lv1-setup-col">
            <section className="lv1-setup-card">
              <div className="lv1-setup-card-title">Delay Units</div>
              {(['Milliseconds', 'Feet', 'Meters', 'Samples'] as const).map((u, idx) => (
                <button key={u} type="button" disabled className="lv1-setup-radio-row">
                  <span className={`lv1-setup-dot${idx === 0 ? ' is-on' : ''}`} />
                  <span>{u}</span>
                </button>
              ))}
            </section>

            <section className="lv1-setup-card is-grow">
              <div className="lv1-setup-card-title">Display</div>
              <button type="button" disabled className="lv1-setup-radio-row">
                <span className="lv1-setup-dot is-on" />
                <span>Auto-Scaling</span>
              </button>
            </section>
          </div>

          {/* Column 3: Mixing & Top Bar (Latch Alt / Ctrl is authentic v17!) */}
          <div className="lv1-setup-col">
            <section className="lv1-setup-card">
              <div className="lv1-setup-card-title">Mixing</div>
              <button type="button" disabled className="lv1-setup-radio-row">
                <span className="lv1-setup-dot is-on" />
                <span>Aux Cue On Flip</span>
              </button>
              <button type="button" disabled className="lv1-setup-radio-row">
                <span className="lv1-setup-dot is-on" />
                <span>Channel Select Follows Fader</span>
              </button>
            </section>

            <section className="lv1-setup-card is-grow">
              <div className="lv1-setup-card-title">Top Bar</div>
              <button
                type="button"
                className="lv1-setup-radio-row"
                aria-pressed={latchModifiers}
                onClick={() => setLatchModifiers(!latchModifiers)}
              >
                <span className={`lv1-setup-dot${latchModifiers ? ' is-on' : ''}`} />
                <span>Latch Alt / Ctrl</span>
              </button>
            </section>
          </div>

          {/* Column 4: User Assignable Keys 1..16 (live from LV1) */}
          <div className="lv1-setup-col">
            <section className="lv1-setup-card is-grow">
              <div className="lv1-setup-card-title">User Assignable Keys</div>
              <div className="lv1-setup-uk-hdr">
                <span>User</span>
                <span>Function</span>
              </div>
              <div className="lv1-setup-uk-list">
                {Array.from({ length: 16 }, (_, idx) => {
                  const key = userKeys.keys.find((k) => k.index === idx);
                  const isAssigned = Boolean(
                    key &&
                      (key.action_type !== 0 ||
                        (key.custom_name.trim().length > 0 &&
                          key.custom_name.trim() !== key.default_name.trim())),
                  );
                  const name = key?.custom_name?.trim() || key?.default_name?.trim() || `User ${idx + 1}`;
                  const fnLabel = isAssigned
                    ? key?.label?.trim() || key?.default_name?.trim() || `Action #${key?.action_type ?? 0}`
                    : `User ${idx + 1}`;
                  return (
                    <div key={idx} className="lv1-setup-uk-row">
                      <span className="lv1-setup-uk-num">{idx + 1}</span>
                      <span className="lv1-setup-uk-name">{name}</span>
                      <button
                        type="button"
                        className={`lv1-setup-uk-fn${isAssigned ? '' : ' is-unassigned'}`}
                        onClick={() => onOp({ op: 'trigger_user_key', index: idx })}
                      >
                        <span className="lv1-setup-uk-fn-lbl">{fnLabel}</span>
                        <span className="lv1-setup-uk-fn-caret" aria-hidden="true">⌄</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          </div>
        </div>
      )}
    </div>
  );
};
