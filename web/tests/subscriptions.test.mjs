import test from 'node:test';
import assert from 'node:assert/strict';
import { YourRemoteTransport } from '../src/transport.ts';
import { WmsdClientStore, pluginSlotKey, wmsdKey } from '../src/wmsdClient.ts';
import { trackKey } from '../src/types.ts';
import { getVisibleBayWmsdItems } from '../src/pages/overview/modes.ts';

const a = { track_type: 0, index: 1 };
const b = { track_type: 0, index: 2 };

test('overlapping subscriptions are sent once, with exact track sets and wildcard coverage', async t => {
  const sent = [];
  const store = new WmsdClientStore({
    addStatusListener: () => () => {},
    addReliableListener: () => () => {},
    addExtMeterListener: () => () => {},
    isConnected: () => true,
    sendWmsdSubscribe: subs => sent.push(subs),
  });
  t.after(() => store.destroy());
  const cleanup = store.subscribe('page', [{ tracks: [a, b], groups: [3, 4] }]);
  cleanup();
  const stopPage = store.subscribe('page', [{ tracks: [b, a], groups: [4, 3] }]);
  await Promise.resolve();
  const stopSlot = store.subscribe('slot', [{ tracks: [a], groups: [4] }]);
  assert.deepEqual(sent, [[{ tracks: [a, b], groups: [3, 4] }]]);
  const stopAll = store.subscribe('all', [{ tracks: [], groups: [4] }]);
  assert.deepEqual(sent.at(-1), [{ tracks: [a, b], groups: [3] }, { tracks: [], groups: [4] }]);
  stopAll();
  stopPage();
  await Promise.resolve();
  assert.deepEqual(sent.at(-1), [{ tracks: [a], groups: [4] }]);
  stopSlot();
  await Promise.resolve();
  assert.deepEqual(sent.at(-1), []);
});

test('one WMSD replay per connection through the real transport and store', async t => {
  const sent = [];
  let socket;
  let reconnect;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    close() {}
    send(text) { sent.push(JSON.parse(text)); }
  }
  const globals = {
    WebSocket: Socket,
    location: { protocol: 'https:', host: 'offline.invalid' },
    window: { setInterval() {}, setTimeout(fn) { reconnect = fn; }, clearInterval() {}, clearTimeout() {} },
    fetch: async () => ({ json: async () => ({ ws_path: '/ws' }) }),
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else delete globalThis[key];
    });
  }
  const tr = new YourRemoteTransport({ onStatusChange() {} });
  const store = new WmsdClientStore(tr);
  try {
    store.subscribe('page', [{ tracks: [a], groups: [4] }]);
    tr.start();
    await new Promise(setImmediate);
    socket.onopen();
    socket.onclose();
    store.subscribe('page', [{ tracks: [b], groups: [3] }]);
    reconnect();
    await new Promise(setImmediate);
    socket.onopen();
    assert.deepEqual(sent, [
      { type: 'wmsd_subscribe', subs: [{ tracks: [a], groups: [4] }] },
      { type: 'wmsd_subscribe', subs: [{ tracks: [b], groups: [3] }] },
    ]);
  } finally {
    store.destroy();
    tr.destroy();
  }
});

test('a packet only notifies changed tracks, plugin slots and dialogs, once per scope', t => {
  let emit;
  const store = new WmsdClientStore({
    addStatusListener: () => () => {},
    addReliableListener: fn => { emit = fn; return () => {}; },
    addExtMeterListener: () => () => {},
  });
  t.after(() => store.destroy());
  const updates = [];
  for (const key of [trackKey(a), trackKey(b), pluginSlotKey(a, 0), pluginSlotKey(a, 1), 'dialog']) {
    store.subscribeVersion(key, () => updates.push(key));
  }
  const entry = { tt: 0, track: 1, group: 3, sec_type: 0, sec_idx: -1, cid: 1, mode: 0, value: 5, text: '5', ok: true };
  const eq = { type: 'wmsd_changed', events: [entry, { ...entry, cid: 2 }] };
  emit(eq);
  emit(eq);
  assert.deepEqual(updates.splice(0), [trackKey(a)]);
  emit({ type: 'wmsd_changed', events: [entry, { ...entry, group: 4, cid: 11, sec_idx: 1 }] });
  assert.deepEqual(updates.splice(0), [pluginSlotKey(a, 0)]);
  const name = { ...entry, group: 4, cid: 6, text: 'EQ' };
  emit({ type: 'wmsd_changed', events: [name] });
  assert.deepEqual(updates.splice(0), [trackKey(a)]);
  emit({ type: 'dialog_prompt', dialog_id: 1, caption: 'Confirm', text: 'OK?', style: 0 });
  assert.deepEqual(updates.splice(0), ['dialog']);
});

test('Overview combines Ch Focus details, visible and pinned rack reads with no duplicates', () => {
  const bank = [{ id: a }, { id: b }];
  const items = getVisibleBayWmsdItems(bank, ['rack', 'dyn-eq', 'ch-focus', 'ch-focus'], a, bank[0]);
  assert.equal(new Set(items.map(item => wmsdKey(item) + '@' + item.mode)).size, items.length);
  assert.equal(items.filter(item => item.group === 4).length, 2 * 8 * 6);
  assert.equal(items.filter(item => item.group === 0 && item.track === a.index).length, 6);
  assert.ok(!items.some(item => item.group === 0 && item.track === b.index));
  const pinned = getVisibleBayWmsdItems([bank[0]], ['rack'], a, bank[1]);
  assert.equal(pinned.filter(item => item.track === b.index).length, 8 * 6);
  const iemFlipped = getVisibleBayWmsdItems([{ id: a, sends: [{ aux_index: 0 }] }], ['iem'], a, null, 5);
  assert.ok(iemFlipped.some(item => item.group === 5 && item.sec_type === 5));
});
