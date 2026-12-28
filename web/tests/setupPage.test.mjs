import assert from 'node:assert/strict';
import test from 'node:test';
import {
  celsiusToFahrenheit,
  formatSampleRateFull,
  formatSampleRateShort,
  getHealthSeverity,
  getOfflineRackDevices,
  getServerSlots,
  inferMixerConfigIndex,
  placeDevicesInRackSlots,
  summarizeRoutingView,
} from '../src/pages/setup/setupModel.ts';

test('sample rate formatters and temperature conversion match v17 display', () => {
  assert.equal(formatSampleRateShort(48000), '48kHz');
  assert.equal(formatSampleRateShort(44100), '44.1kHz');
  assert.equal(formatSampleRateShort(0), '—');
  assert.equal(formatSampleRateFull(48000), '48000 Hz');
  assert.equal(celsiusToFahrenheit(50), 122);
});

test('server slots and health severity reflect offline rack devices and server load', () => {
  const health = {
    sample_rate_hz: 48000,
    clock_master: 'aa:bb:cc:dd:ee:ff',
    soundgrid_status: 1,
    host_locked: false,
    servers: [
      { slot: 0, name: 'SG Server-4', online: true, cpu_pct: 42, mem_used_pct: 30, temp_c: 50, drop_count: 0 },
    ],
    offline_devices: [],
  };
  const cleanPatch = {
    devices: [
      { gender: 'io', assign_idx: 0, mac: 'aa', name: 'SG4000-1', model: 'SG4000', online: true, in_channels: [], out_channels: [] },
    ],
    assignments: [],
  };
  assert.equal(getHealthSeverity(health, cleanPatch), 'ok');
  const slots = getServerSlots(health);
  assert.equal(slots.length, 4);
  assert.equal(slots[0].status, 'ok');
  assert.equal(slots[1].status, 'offline');

  const warnPatch = {
    devices: [
      ...cleanPatch.devices,
      { gender: 'io', assign_idx: 1, mac: 'bb', name: 'SG4000-2', model: 'SG4000', online: false, in_channels: [], out_channels: [] },
    ],
    assignments: [],
  };
  assert.equal(getOfflineRackDevices(warnPatch).length, 1);
  assert.equal(getHealthSeverity(health, warnPatch), 'warn');
});

test('inferMixerConfigIndex and summarizeRoutingView derive live config and routes', () => {
  const mkStrip = (track_type, index) => ({ id: { track_type, index } });
  const strips16 = Array.from({ length: 16 }, (_, i) => mkStrip(0, i));
  assert.equal(inferMixerConfigIndex(strips16), 0);
  const strips64 = Array.from({ length: 64 }, (_, i) => mkStrip(0, i));
  assert.equal(inferMixerConfigIndex(strips64), 2);

  const patch = {
    devices: [
      { gender: 'io', assign_idx: 0, mac: 'aa', name: 'SG4000-1', model: 'SG4000', online: true, in_channels: [], out_channels: [] },
    ],
    assignments: [
      {
        src: { track_type: 10, track_idx: 0, group: -1, sec_type: -1, sec_idx: 0, cid: -1, extra: -1 },
        dst: { track_type: 0, track_idx: 0, group: 0, sec_type: 0, sec_idx: 0, cid: 0, extra: 0 },
        flags: 0,
      },
      {
        src: { track_type: 10, track_idx: 0, group: -1, sec_type: -1, sec_idx: 1, cid: -1, extra: -1 },
        dst: { track_type: 0, track_idx: 1, group: 0, sec_type: 0, sec_idx: 0, cid: 0, extra: 0 },
        flags: 0,
      },
    ],
  };
  const rows = summarizeRoutingView(patch);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'SG4000-1');
  assert.equal(rows[0].destination, 'LV1 Mixer');
  assert.equal(rows[0].channels, 2);
});

test('placeDevicesInRackSlots preserves sparse LV1 Rack A and Rack B slot indices', () => {
  const mkDev = (assign_idx, name) => ({
    gender: 'io',
    assign_idx,
    mac: `00:00:00:00:00:0${assign_idx}`,
    name,
    model: name,
    online: true,
    in_channels: [],
    out_channels: [],
  });
  const { rackA, rackB } = placeDevicesInRackSlots([
    mkDev(0, 'xy-thirtyseven'),
    mkDev(1, 'SG4000-2'),
    mkDev(5, 'D-2'),
    mkDev(8, 'DN32-WSG-1'),
  ]);
  assert.equal(rackA[0]?.name, 'xy-thirtyseven');
  assert.equal(rackA[1]?.name, 'SG4000-2');
  assert.equal(rackA[2], null);
  assert.equal(rackA[3], null);
  assert.equal(rackA[4], null);
  assert.equal(rackA[5]?.name, 'D-2');
  assert.equal(rackB[0]?.name, 'DN32-WSG-1');
  assert.equal(rackB[1], null);
});
