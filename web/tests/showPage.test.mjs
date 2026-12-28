import assert from 'node:assert/strict';
import test from 'node:test';
import {
  V17_FILTER_BUTTONS,
  buildSetAllFiltersOps,
  buildToggleFilterGroupOps,
  buildToggleTrackFilterOp,
  findAdjacentSceneIndex,
  getActiveFilterIds,
  isFilterGroupActive,
  isTrackIncluded,
  resolveSelectedSceneIndex,
} from '../src/pages/show/showModel.ts';

test('v17 Show filter layout has exactly 24 parameter buttons', () => {
  assert.equal(V17_FILTER_BUTTONS.length, 24);
  assert.equal(V17_FILTER_BUTTONS[0].label, 'Name');
  assert.equal(V17_FILTER_BUTTONS[9].label, 'Route');
  assert.deepEqual(V17_FILTER_BUTTONS[9].filterIds, [18]);
  assert.equal(V17_FILTER_BUTTONS[23].label, 'Dyn');
});

test('resolveSelectedSceneIndex and findAdjacentSceneIndex track selection cleanly', () => {
  const scenes = {
    list: [
      { index: 0, name: 'Intro' },
      { index: 1, name: 'Verse' },
      { index: 2, name: 'Chorus' },
    ],
    current: 1,
  };
  assert.equal(resolveSelectedSceneIndex(scenes, null), 1);
  assert.equal(resolveSelectedSceneIndex(scenes, 2), 2);
  assert.equal(resolveSelectedSceneIndex(scenes, 99), 1);
  assert.equal(findAdjacentSceneIndex(scenes.list, 1, -1), 0);
  assert.equal(findAdjacentSceneIndex(scenes.list, 1, 1), 2);
  assert.equal(findAdjacentSceneIndex(scenes.list, 0, -1), null);
});

test('Recall Safe track inclusion and filter op builders emit 1003-aligned ops', () => {
  const ch1 = { track_type: 0, index: 0 };
  const ch2 = { track_type: 0, index: 1 };
  const filters = {
    recall_safe_global: [18],
    recall_safe_tracks: [
      { track: ch1, enabled: true, filters: [], use_global: true },
      { track: ch2, enabled: true, filters: [17], use_global: false },
    ],
    scope_scene_index: 0,
    scope_global: [1, 17],
    scope_tracks: [],
  };

  assert.equal(isTrackIncluded(filters, 'recallSafe', ch1), true);
  assert.equal(isTrackIncluded(filters, 'recallSafe', { track_type: 0, index: 5 }), false);

  const globalSet = getActiveFilterIds(filters, 'recallSafe', null);
  assert.equal(isFilterGroupActive(globalSet, [18]), true);
  assert.equal(isFilterGroupActive(globalSet, [17]), false);

  const ch2Set = getActiveFilterIds(filters, 'recallSafe', ch2);
  assert.equal(isFilterGroupActive(ch2Set, [17]), true);

  const trackOp = buildToggleTrackFilterOp('recallSafe', null, ch1, false, true);
  assert.deepEqual(trackOp, {
    op: 'set_recall_safe_track',
    track: ch1,
    enabled: false,
    use_global: true,
  });

  const grpOps = buildToggleFilterGroupOps('scope', 2, null, [18], true);
  assert.deepEqual(grpOps, [
    { op: 'set_scene_scope_filter', scene_index: 2, track: null, filter_id: 18, enabled: true },
  ]);

  const allOps = buildSetAllFiltersOps('recallSafe', null, null, true);
  assert.ok(allOps.length >= 25);
});
