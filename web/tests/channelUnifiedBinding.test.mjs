import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChannelWmsdQueryItems,
  createChannelGuiTreeBinding,
  resolveTalkPointerDown,
} from '../src/pages/channel/channelGuiTreeBinding.ts';
import { useMixerStore } from '../src/stores/mixerStore.ts';

function makeStrip(track_type, index, name, overrides = {}) {
  return {
    id: { track_type, index },
    name,
    fader_db: 0,
    mute: false,
    solo: false,
    pan: 0,
    pan_width: 1,
    pan_rotate: 0,
    color_index: 0,
    channels: 2,
    sends: [],
    ...overrides,
  };
}

function makeFakeWmsd(initial = new Map()) {
  const cache = new Map(initial);
  const writes = [];
  const keyOf = (a) => `${a.tt}:${a.track}:${a.group}:${a.sec_type}:${a.sec_idx}:${a.cid}`;
  return {
    writes,
    isConnected: () => true,
    getCachedValue: (a) => cache.get(keyOf(a)),
    getCachedProps: () => undefined,
    getDisplayFormat: () => undefined,
    beginGesture: () => {},
    endGesture: () => {},
    scheduleReconcile: () => {},
    batchGet: async () => [],
    setValue: async (addr, value, mode = 0) => {
      writes.push({ addr, value, mode });
      cache.set(keyOf(addr), { ok: true, value, text: String(value) });
    },
  };
}

const emptyRoutes = { groups: [], matrices: [], mains: [], dcas: [] };

test('declarative WMSD controls auto-subscribe per track_type and skip momentary buttons', () => {
  const cueItems = buildChannelWmsdQueryItems({ track_type: 7, index: 0 }, []);
  assert.ok(cueItems.some((i) => i.group === 12 && i.cid === 0));
  assert.ok(!cueItems.some((i) => i.group === 17 && i.cid === 2));

  const grpItems = buildChannelWmsdQueryItems({ track_type: 1, index: 0 }, []);
  assert.ok(grpItems.some((i) => i.group === 17 && i.cid === 2));
  assert.ok(!grpItems.some((i) => i.group === 12 && i.cid === 0));

  const tbItems = buildChannelWmsdQueryItems({ track_type: 8, index: 0 }, []);
  assert.ok(!tbItems.some((i) => i.group === 14 && (i.cid === 2 || i.cid === 3 || i.cid === 4)));
});

test('Cue page binds Operation Mode, Solo Behavior, all 6 Cue Sources, Alternate Source & Track', () => {
  const ops = [];
  const wmsd = makeFakeWmsd(new Map([['7:0:12:-1:-1:0', { ok: true, value: 1, text: 'PFL' }]]));
  const ch1 = makeStrip(0, 0, 'Kick');
  const grp1 = makeStrip(1, 0, 'Drums');
  const cueStrip = makeStrip(7, 0, 'Cue');
  const tbStrip = makeStrip(8, 0, 'Talk Back');

  const binding = createChannelGuiTreeBinding({
    strip: cueStrip,
    allStrips: [ch1, grp1, cueStrip, tbStrip],
    wmsdStore: wmsd,
    auxBuses: [],
    eligibleAuxBuses: [],
    routeTargets: emptyRoutes,
    activeRouteKeys: new Set(),
    muteGroups: [],
    globalControls: {
      talk: false,
      mute_all: false,
      cue: {
        operation_mode: 1,
        solo_behavior: 1,
        source_inputs: 1,
        source_groups: 2,
        source_fx: 3,
        source_mon: 0,
        source_mains: 2,
        source_matrix: 1,
        source_alternate: 3,
        alternate_track: ch1.id,
      },
    },
    meterSnap: null,
    mixBussActive: false,
    auxPage: 0,
    outputListOpen: false,
    inputListOpen: false,
    selectedPluginSlot: null,
    onOp: (op) => ops.push(op),
    onToggleMixBuss: () => {},
    onSetAuxPage: () => {},
    onToggleOutputList: () => {},
    onToggleInputList: () => {},
    onClosePluginView: () => {},
  });

  assert.equal(binding.getValue('Cue Operation Mode'), 1);
  assert.equal(binding.getValue('Cue Solo Behavior'), 1);
  assert.equal(binding.getValue('Cue Source Inputs'), 1 / 3);
  assert.equal(binding.getValue('Cue Source Groups'), 2 / 3);
  assert.equal(binding.getValue('Cue Source Aux 1'), 1);
  assert.equal(binding.getValue('Cue Source Aux 9'), 0);
  assert.equal(binding.getValue('Cue Source Main'), 2 / 3);
  assert.equal(binding.getValue('Cue Source Matrix'), 1 / 3);
  assert.equal(binding.getValue('Cue Source Alternate'), 1);
  assert.equal(binding.getDisplay('Input Alternate'), 'Kick');
  assert.deepEqual(binding.getMenuItems('Input Alternate'), ['None', 'Kick', 'Drums']);
  assert.equal(binding.isVisible('Input List Remove'), false);

  binding.setValue('Cue Operation Mode', 0);
  binding.setValue('Cue Solo Behavior', 0);
  binding.setValue('Cue Source Inputs', 2 / 3);
  binding.setValue('Cue Source Alternate', 1 / 3);
  binding.onAction('Input Alternate', { index: 2, label: 'Drums' });
  binding.onAction('Input Alternate', { index: 0, label: 'None' });

  assert.deepEqual(ops, [
    { op: 'set_cue_operation_mode', mode: 0 },
    { op: 'set_cue_source_by_category', category: 'inputs', tap: 2 },
    { op: 'set_cue_alternate_source', tap: 1 },
    { op: 'set_cue_alternate_track', track: grp1.id },
    { op: 'set_cue_alternate_track', track: null },
  ]);
  assert.equal(wmsd.writes.length, 1);
  assert.deepEqual(wmsd.writes[0].addr, { tt: 7, track: 0, group: 12, sec_type: -1, sec_idx: -1, cid: 0 });
  assert.equal(wmsd.writes[0].value, 0);
});

test('Talk Back TB All/Save/Clear and Group Pre Post Fx write verified WMSD addresses', () => {
  const tbWmsd = makeFakeWmsd();
  const tbBinding = createChannelGuiTreeBinding({
    strip: makeStrip(8, 0, 'Talk Back'),
    wmsdStore: tbWmsd,
    auxBuses: [],
    eligibleAuxBuses: [],
    routeTargets: emptyRoutes,
    activeRouteKeys: new Set(),
    muteGroups: [],
    meterSnap: null,
    mixBussActive: false,
    auxPage: 0,
    outputListOpen: false,
    inputListOpen: false,
    selectedPluginSlot: null,
    onOp: () => {},
    onToggleMixBuss: () => {},
    onSetAuxPage: () => {},
    onToggleOutputList: () => {},
    onToggleInputList: () => {},
    onClosePluginView: () => {},
  });

  tbBinding.setValue('TB All', 1);
  tbBinding.setValue('TB Save', 1);
  tbBinding.setValue('TB Clear', 1);
  assert.deepEqual(
    tbWmsd.writes.map((w) => [w.addr.group, w.addr.cid, w.value]),
    [
      [14, 2, 1],
      [14, 3, 1],
      [14, 4, 1],
    ],
  );

  const grpWmsd = makeFakeWmsd(new Map([['1:0:17:-1:-1:2', { ok: true, value: 1, text: 'Post' }]]));
  const grpBinding = createChannelGuiTreeBinding({
    strip: makeStrip(1, 0, 'Group 1', { channels: 2 }),
    wmsdStore: grpWmsd,
    auxBuses: [],
    eligibleAuxBuses: [],
    routeTargets: emptyRoutes,
    activeRouteKeys: new Set(),
    muteGroups: [],
    meterSnap: { dbL: -12, dbR: -10, inL: -18, inR: -16, gateGr: 0, compGr: 0 },
    mixBussActive: false,
    auxPage: 0,
    outputListOpen: false,
    inputListOpen: false,
    selectedPluginSlot: null,
    onOp: () => {},
    onToggleMixBuss: () => {},
    onSetAuxPage: () => {},
    onToggleOutputList: () => {},
    onToggleInputList: () => {},
    onClosePluginView: () => {},
  });

  assert.equal(grpBinding.getValue('Pre Post Fx'), 1);
  grpBinding.setValue('Pre Post Fx', 0);
  assert.deepEqual(grpWmsd.writes[0].addr, { tt: 1, track: 0, group: 17, sec_type: -1, sec_idx: -1, cid: 2 });
  assert.equal(grpWmsd.writes[0].value, 0);
  assert.equal(grpBinding.getValue('Channel Format'), 1);
  assert.equal(grpBinding.isDisabled('Channel Format'), true);
  assert.equal(grpBinding.isVisible('Disable NX Overlay'), false);
  assert.ok(grpBinding.getMeter('Input VU Left Long') > 0);
  assert.ok(grpBinding.getMeter('Input VU Right Long') > 0);
});

test('mixerStore optimistically updates Cue settings ops', () => {
  useMixerStore.getState().reset();
  useMixerStore.getState().applyOptimisticOp({ op: 'set_cue_operation_mode', mode: 1 });
  useMixerStore.getState().applyOptimisticOp({ op: 'set_cue_source_by_category', category: 'groups', tap: 2 });
  useMixerStore.getState().applyOptimisticOp({ op: 'set_cue_alternate_source', tap: 3 });
  useMixerStore.getState().applyOptimisticOp({ op: 'set_cue_alternate_track', track: { track_type: 0, index: 4 } });

  const cue = useMixerStore.getState().globalControls.cue;
  assert.equal(cue?.operation_mode, 1);
  assert.equal(cue?.source_groups, 2);
  assert.equal(cue?.source_alternate, 3);
  assert.deepEqual(cue?.alternate_track, { track_type: 0, index: 4 });
});

test('Talkback PTT and Ctrl-latch state machine + TB Talk binding', () => {
  assert.deepEqual(resolveTalkPointerDown(false, false), { nextActive: true, armPtt: true });
  assert.deepEqual(resolveTalkPointerDown(false, true), { nextActive: true, armPtt: false });
  assert.deepEqual(resolveTalkPointerDown(true, false), { nextActive: false, armPtt: false });
  assert.deepEqual(resolveTalkPointerDown(true, true), { nextActive: false, armPtt: false });

  const ops = [];
  const binding = createChannelGuiTreeBinding({
    strip: makeStrip(8, 0, 'Talk Back', { channels: 1 }),
    wmsdStore: makeFakeWmsd(new Map()),
    auxBuses: [],
    eligibleAuxBuses: [],
    routeTargets: { groups: [], matrix: [], links: [], mainL: null, mainC: null, mainM: null },
    activeRouteKeys: new Set(),
    muteGroups: [],
    meterSnap: null,
    mixBussActive: false,
    auxPage: 0,
    outputListOpen: false,
    inputListOpen: false,
    selectedPluginSlot: null,
    globalControls: { talk: false, talk_preset: 0, mute_all: false },
    onOp: (op) => ops.push(op),
    onToggleMixBuss: () => {},
    onSetAuxPage: () => {},
    onToggleOutputList: () => {},
    onToggleInputList: () => {},
    onClosePluginView: () => {},
  });
  assert.equal(binding.isPttLatch('TB Talk'), true);
  assert.equal(binding.isPttLatch('TB All'), false);
  binding.setValue('TB Talk', 1);
  binding.setValue('TB Talk', 0);
  assert.deepEqual(ops, [
    { op: 'set_talk', active: true },
    { op: 'set_talk', active: false },
  ]);
});
