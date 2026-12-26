import test from 'node:test';
import assert from 'node:assert/strict';
import { finishCommand } from '../src/commandAck.ts';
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
