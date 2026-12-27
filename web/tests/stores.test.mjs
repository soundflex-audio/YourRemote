import test from 'node:test';
import assert from 'node:assert/strict';
import { useMixerStore } from '../src/stores/mixerStore.ts';
import { useUiStore } from '../src/stores/uiStore.ts';

const ch1 = { track_type: 0, index: 0 };
const ch2 = { track_type: 0, index: 1 };
const dca1 = { track_type: 12, index: 0 };

function makeStrip(id, name, overrides = {}) {
  return {
    id,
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

test('mixerStore applies snapshot, deltas, and optimistic writes cleanly', () => {
  useMixerStore.getState().reset();
  useMixerStore.getState().applySnapshot({
    type: 'snapshot',
    rev: 1,
    strips: [
      makeStrip(ch1, 'Ch 1', { solo: true }),
      makeStrip(ch2, 'Ch 2', { solo: false }),
    ],
    mute_groups: [true, false, false, false, false, false, false, false],
    global: { talk: false, talk_preset: 1, mute_all: false },
    scenes: { list: [{ index: 0, name: 'Init' }], current: 0 },
  });

  assert.equal(useMixerStore.getState().stripsMap.size, 2);
  assert.equal(useMixerStore.getState().muteGroups[0], true);

  useMixerStore.getState().applyOptimisticOp({ op: 'set_fader', track: ch1, db: -6.5 });
  assert.equal(useMixerStore.getState().stripsMap.get('0:0')?.fader_db, -6.5);

  useMixerStore.getState().applyOptimisticOp({ op: 'clear_all_solos' });
  assert.equal(useMixerStore.getState().stripsMap.get('0:0')?.solo, false);

  useMixerStore.getState().applyDelta({ kind: 'mute_group_updated', group: 2, muted: true });
  assert.equal(useMixerStore.getState().muteGroups[2], true);

  const epA = { track_type: 10, track_idx: 0, group: -1, sec_type: 0, sec_idx: 0, cid: -1, extra: -1 };
  const epB = { track_type: 0, track_idx: 0, group: 0, sec_type: 0, sec_idx: 0, cid: -1, extra: 0 };
  useMixerStore.getState().applyOptimisticOp({
    op: 'apply_patch_changes',
    unassign: [],
    assign: [{ src: epA, dst: epB, flags: 0 }],
  });
  assert.equal(useMixerStore.getState().patchSnapshot.assignments.length, 1);
  useMixerStore.getState().applyOptimisticOp({
    op: 'apply_patch_changes',
    unassign: [{ src: epA, dst: epB, flags: 0 }],
    assign: [],
  });
  assert.equal(useMixerStore.getState().patchSnapshot.assignments.length, 0);
});

test('uiStore manages independent mixer views, spill toggle, channel/plugin navigation, and patch selection', () => {
  useUiStore.getState().resetWithRoute({
    page: 'mixer1',
    layer: 'ch1',
    mode: 'factory',
    sof: null,
    track: ch1,
    pluginSlot: null,
    mixBuss: false,
    patchTab: 'inputA',
    patchTopDevs: [1],
    patchLeftDevs: [],
    bayConfig: null,
  });

  const strips = new Map([
    ['0:0', makeStrip(ch1, 'Ch 1')],
    ['12:0', makeStrip(dca1, 'DCA 1')],
  ]);
  const spills = [{ owner: dca1, members: [ch1] }];

  // Spill resolves owner from selected member and toggles back to previous bankMode
  useUiStore.getState().changeBankMode('spill', strips, spills);
  assert.equal(useUiStore.getState().mixerViews[0].bankMode, 'spill');
  assert.equal(useUiStore.getState().mixerViews[0].spillOwnerKey, '12:0');
  useUiStore.getState().changeBankMode('spill', strips, spills);
  assert.equal(useUiStore.getState().mixerViews[0].bankMode, 'factory');

  // Opening a plugin sets channel page, active slot, and increments seq
  useUiStore.getState().openPlugin(ch1, 3);
  assert.equal(useUiStore.getState().activePage, 'channel');
  assert.equal(useUiStore.getState().activeChannelPluginSlot, 3);
  assert.equal(useUiStore.getState().channelPluginTarget?.slot, 3);

  // Patch device selection avoids redundant updates on identical arrays
  useUiStore.getState().setPatchDeviceSelection([1, 6], [2]);
  const prevTop = useUiStore.getState().patchTopDevs;
  useUiStore.getState().setPatchDeviceSelection([1, 6], [2]);
  assert.equal(useUiStore.getState().patchTopDevs, prevTop);

  // Functional updaters work for portrait mode & drawer toggle
  useUiStore.getState().setPortraitMode((m) => (m === 'vertical' ? 'horizontal' : 'vertical'));
  assert.equal(useUiStore.getState().portraitMode, 'horizontal');
  useUiStore.getState().setLayerDrawerOpen((v) => !v);
  assert.equal(useUiStore.getState().layerDrawerOpen, true);

  // Web-local Mix Buss flip never mutates strip objects
  useUiStore.getState().toggleMixBussFlip('0:0', strips);
  assert.equal(useUiStore.getState().mixBussFlips['0:0'], true);
  assert.equal(strips.get('0:0')?.mix_buss_mode, undefined);
});
