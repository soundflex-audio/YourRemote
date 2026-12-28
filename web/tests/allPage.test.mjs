import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OVLA_SLOT_SPECS,
  OVLA_STAGE_H,
  OVLA_STAGE_W,
  computeAllStageFit,
  formatAllStripName,
  formatAllStripNumber,
  resolveOvlaSlots,
  stripCanSendToAux,
} from '../src/pages/all/allModel.ts';

function makeStrip(track_type, index, name) {
  return {
    id: { track_type, index },
    name,
    fader_db: 0,
    mute: false,
    solo: false,
    pan: 0,
    color_index: 13,
    channels: 2,
  };
}

test('OVLA slot grid matches official 1920x984 Overview.bundle bank geometry', () => {
  // 80 channels + 16 groups + 8 fx + 24 mon + 16 dca + 3 mains + 2 cue/tb + 8 mtx = 157 total slots
  assert.equal(OVLA_SLOT_SPECS.length, 157);
  assert.equal(OVLA_STAGE_W, 1920);
  assert.equal(OVLA_STAGE_H, 984);

  const ch1 = OVLA_SLOT_SPECS.find((s) => s.trackType === 0 && s.index === 0);
  const ch17 = OVLA_SLOT_SPECS.find((s) => s.trackType === 0 && s.index === 16);
  const grp1 = OVLA_SLOT_SPECS.find((s) => s.trackType === 1 && s.index === 0);
  const lr = OVLA_SLOT_SPECS.find((s) => s.trackType === 3 && s.index === 0);
  const cue = OVLA_SLOT_SPECS.find((s) => s.trackType === 7 && s.index === 0);
  const mtx1 = OVLA_SLOT_SPECS.find((s) => s.trackType === 6 && s.index === 0);

  assert.deepEqual({ left: ch1.left, top: ch1.top }, { left: 9, top: 52 });
  assert.deepEqual({ left: ch17.left, top: ch17.top }, { left: 648, top: 52 });
  assert.deepEqual({ left: grp1.left, top: grp1.top }, { left: 1287, top: 52 });
  assert.deepEqual({ left: lr.left, top: lr.top }, { left: 1077, top: 745 });
  assert.deepEqual({ left: cue.left, top: cue.top }, { left: 1194, top: 745 });
  assert.deepEqual({ left: mtx1.left, top: mtx1.top }, { left: 1599, top: 745 });
});

test('resolveOvlaSlots populates active strips and leaves unconfigured banks as empty slots', () => {
  const strips = [];
  for (let i = 0; i < 32; i++) strips.push(makeStrip(0, i, `Channel ${i + 1}`));
  for (let i = 0; i < 8; i++) strips.push(makeStrip(1, i, `Group ${i + 1}`));
  strips.push(makeStrip(3, 0, 'LR'));

  const resolved = resolveOvlaSlots(strips);
  assert.equal(resolved.length, 157);
  assert.equal(resolved.filter((r) => r.strip !== null).length, 41);
  assert.equal(resolved.find((r) => r.trackType === 0 && r.index === 31)?.strip?.name, 'Channel 32');
  assert.equal(resolved.find((r) => r.trackType === 0 && r.index === 32)?.strip, null);
  assert.equal(resolved.find((r) => r.trackType === 1 && r.index === 8)?.strip, null);
  assert.equal(resolved.find((r) => r.trackType === 3 && r.index === 0)?.strip?.name, 'LR');
});

test('formatAllStripName and formatAllStripNumber follow native LV1 All conventions', () => {
  assert.equal(formatAllStripName(makeStrip(0, 0, 'Channel 1')), 'Chn\n1');
  assert.equal(formatAllStripName(makeStrip(1, 0, 'Group 1')), 'Group\n1');
  assert.equal(formatAllStripName(makeStrip(2, 0, 'Fx 1')), 'Fx\n1');
  assert.equal(formatAllStripName(makeStrip(25, 0, 'Mon 1')), 'Mon\n1');
  assert.equal(formatAllStripName(makeStrip(6, 0, 'Matrix 1')), 'Matrx\n1');
  assert.equal(formatAllStripName(makeStrip(12, 0, 'Link 1')), 'Link\n1');
  assert.equal(formatAllStripName(makeStrip(4, 0, 'Center')), 'Centr');
  assert.equal(formatAllStripName(makeStrip(8, 0, 'Talk Back')), 'Talk\nBack');
  assert.equal(formatAllStripName(makeStrip(0, 5, 'Lead Vox')), 'Lead Vox');

  assert.equal(formatAllStripNumber({ track_type: 0, index: 15 }), '16');
  assert.equal(formatAllStripNumber({ track_type: 1, index: 7 }), '8');
  assert.equal(formatAllStripNumber({ track_type: 25, index: 15 }), '16');
  assert.equal(formatAllStripNumber({ track_type: 3, index: 0 }), 'LR');
  assert.equal(formatAllStripNumber({ track_type: 4, index: 0 }), 'C');
  assert.equal(formatAllStripNumber({ track_type: 5, index: 0 }), 'M');
  assert.equal(formatAllStripNumber({ track_type: 7, index: 0 }), 'CUE');
  assert.equal(formatAllStripNumber({ track_type: 8, index: 0 }), 'TB');
});

test('stripCanSendToAux and computeAllStageFit enforce send rules and viewport scaling', () => {
  const fx1 = { track: { track_type: 2, index: 0 } };
  assert.equal(stripCanSendToAux(makeStrip(0, 0, 'Channel 1'), fx1), true);
  assert.equal(stripCanSendToAux(makeStrip(1, 0, 'Group 1'), fx1), true);
  assert.equal(stripCanSendToAux(makeStrip(2, 0, 'Fx 1'), fx1), false);
  assert.equal(stripCanSendToAux(makeStrip(2, 1, 'Fx 2'), fx1), true);
  assert.equal(stripCanSendToAux(makeStrip(3, 0, 'LR'), fx1), false);
  assert.equal(stripCanSendToAux(makeStrip(12, 0, 'Link 1'), fx1), false);

  const desktop = computeAllStageFit(1600, 856);
  assert.equal(desktop.scrollable, false);
  assert.ok(desktop.scaledW <= 1600 && desktop.scaledH <= 856);

  const small = computeAllStageFit(640, 480);
  assert.equal(small.scrollable, true);
  assert.equal(small.scale, 0.55);
});
