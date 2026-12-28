import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bpmToIntervalMs,
  clampBpm,
  createTapTempoState,
  formatBpm,
  recordTap,
} from '../src/utils/tapTempo.ts';
import { useUiStore } from '../src/stores/uiStore.ts';

test('Tap Tempo averages intervals, resets after timeout, and clamps range', () => {
  let state = createTapTempoState();
  state = recordTap(state, 1000);
  assert.equal(state.bpm, null);

  state = recordTap(state, 1500);
  assert.equal(state.bpm, 120);

  state = recordTap(state, 2000);
  assert.equal(state.bpm, 120);

  // Timeout resets tap history
  state = recordTap(state, 6000);
  assert.equal(state.bpm, null);

  assert.equal(clampBpm(10), 20);
  assert.equal(clampBpm(999), 300);
  assert.equal(formatBpm(120, 'int'), '120');
  assert.equal(bpmToIntervalMs(120), 500);
});

test('uiStore tracks Ctrl/Alt modifier state and Latch Alt/Ctrl preference', () => {
  const st = useUiStore.getState();
  st.setCtrlHeld(true);
  st.setAltHeld(true);
  st.setLatchModifiers(true);
  assert.equal(useUiStore.getState().ctrlHeld, true);
  assert.equal(useUiStore.getState().altHeld, true);
  assert.equal(useUiStore.getState().latchModifiers, true);

  st.setCtrlHeld(false);
  st.setAltHeld(false);
  st.setLatchModifiers(false);
  assert.equal(useUiStore.getState().ctrlHeld, false);
  assert.equal(useUiStore.getState().altHeld, false);
  assert.equal(useUiStore.getState().latchModifiers, false);
});
