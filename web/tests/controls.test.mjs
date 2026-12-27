import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandCoalescer, finishCommand } from '../src/commandAck.ts';
import { comparePointSeries } from '../../tools/web-capture/compare-curves.mjs';

test('failed write resyncs without clearing a newer drag on the same track', () => {
  const pending = new Map([[1, '0:2'], [2, '0:2'], [3, '']]);
  const errors = [];
  let syncs = 0;
  const finish = (cmd_id, ok) => finishCommand(pending,
    { type: 'ack', cmd_id, ok, rev: 7, error: ok ? null : 'rejected' },
    message => errors.push(message), () => syncs++);
  assert.deepEqual([...finish(1, false)], ['0:2']);
  assert.equal(finish(2, true).size, 0);
  assert.equal(syncs, 1);
  finish(3, false);
  assert.equal(syncs, 2);
  assert.deepEqual(errors, ['rejected', 'rejected']);
  assert.equal(pending.size, 0);
});

test('CommandCoalescer coalesces rapid fader drags and blocks stale delta bounce-back', () => {
  let now = 1000;
  let seq = 1;
  const sent = [];
  const send = (op) => {
    const id = seq++;
    sent.push({ id, op });
    return id;
  };
  const errors = [];
  let syncs = 0;
  const ch1 = { track_type: 0, index: 0 };
  const baseStrip = {
    id: ch1,
    name: 'Channel 1',
    fader_db: -20,
    mute: false,
    solo: false,
    pan: 0,
    color_index: 0,
    channels: 2,
    sends: [],
  };
  const q = new CommandCoalescer({ now: () => now, settleMs: 160 });

  // Rapid 60Hz drag sends only first frame immediately and coalesces middle frames to latest
  assert.equal(q.submit({ op: 'set_fader', track: ch1, db: -18 }, send).sent, true);
  assert.equal(q.submit({ op: 'set_fader', track: ch1, db: -14 }, send).sent, false);
  assert.equal(q.submit({ op: 'set_fader', track: ch1, db: -10 }, send).sent, false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].op.db, -18);

  // Stale delta from cmd #1 (-18 dB) arrives while -10 dB is queued, with mute=true change on same strip
  const filteredMid = q.filterIncomingStrip({ ...baseStrip, fader_db: -18, mute: true }, 10);
  assert.equal(filteredMid.fader_db, -10);
  assert.equal(filteredMid.mute, true);

  // Ack for cmd #1 immediately flushes ONLY the latest coalesced value (-10 dB)
  q.onAck({ type: 'ack', cmd_id: 1, ok: true, rev: 10, error: null }, send, (e) => errors.push(e), () => syncs++);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].op.db, -10);

  // Ack for final cmd #2 enters settle window with minRev=11
  q.onAck({ type: 'ack', cmd_id: 2, ok: true, rev: 11, error: null }, send, (e) => errors.push(e), () => syncs++);
  assert.equal(q.hasPending(), false);

  // Late echo with rev < 11 is still suppressed
  assert.equal(q.filterIncomingStrip({ ...baseStrip, fader_db: -18 }, 10).fader_db, -10);
  // Authoritative delta with rev >= 11 clears settle shield and accepts LV1 value (e.g. physical fader move)
  assert.equal(q.filterIncomingStrip({ ...baseStrip, fader_db: -5 }, 12).fader_db, -5);
  assert.equal(errors.length, 0);
  assert.equal(syncs, 0);
});

test('CommandCoalescer drops overlay and triggers sync when final write fails', () => {
  let seq = 1;
  const send = () => seq++;
  const errors = [];
  let syncs = 0;
  const ch1 = { track_type: 0, index: 0 };
  const q = new CommandCoalescer();
  q.submit({ op: 'set_fader', track: ch1, db: -6 }, send);
  q.onAck({ type: 'ack', cmd_id: 1, ok: false, rev: 5, error: 'busy' }, send, (e) => errors.push(e), () => syncs++);
  assert.equal(errors.length, 1);
  assert.equal(syncs, 1);
  const strip = {
    id: ch1, name: 'Ch 1', fader_db: -20, mute: false, solo: false, pan: 0, color_index: 0, channels: 2, sends: [],
  };
  assert.equal(q.filterIncomingStrip(strip, 5).fader_db, -20);
});

test('empty, truncated or non-finite curves cannot produce a passing comparison', () => {
  const pts = [[1, 400], [2, 500]];
  for (const bad of [[], pts.slice(1), [[1, 400], [2, NaN]]]) {
    const cmp = comparePointSeries(pts, bad, 100);
    assert.equal(cmp.n, 0);
    assert.ok(cmp.maxDyPx > 0.5);
  }
  assert.equal(comparePointSeries([], [], 100).n, 0);
  assert.equal(comparePointSeries(pts, [[1, 400], [2, 510]], 100).maxDyPx, 1);
});
