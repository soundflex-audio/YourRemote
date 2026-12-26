import test from 'node:test';
import assert from 'node:assert/strict';
import { WmsdClientStore } from '../src/wmsdClient.ts';

const track = { track_type: 0, index: 5 };
const param = { tt: 0, track: 5, group: 4, sec_type: 2, sec_idx: 0, cid: 11 };
const other = { ...param, sec_type: 3 };
const name = { ...param, sec_idx: -1, cid: 6 };

function setup(t) {
  let receive;
  const sent = [];
  const record = (id) => { sent.push(id); return true; };
  const store = new WmsdClientStore({
    addReliableListener(listener) { receive = listener; return () => {}; },
    addStatusListener: () => () => {},
    addExtMeterListener: () => () => {},
    isConnected: () => true,
    sendWmsdEnumPluginParams: record,
    sendWmsdGetPluginDisabledParams: record,
    sendWmsdLoadPlugin: record,
    sendWmsdRemovePlugin: record,
    sendWmsdSet: record,
    sendWmsdBatchGet: record,
    sendWmsdBatchGetProps: record,
  });
  t.after(() => store.destroy());
  const send = (type, data, req_id = sent.at(-1)) => receive({ type, req_id, track, slot: 2, ...data });
  return { store, sent, send };
}

const original = {
  plugin_name: 'A', subcomp: 'A1',
  params: [{ param_idx: 0, value: 42, display: '42.0 Hz', name: 'Frequency' }],
  disabled_params: ['Q'], param_sub_seq: { Q: 2 },
  param_alg_states: { Q: 0.2 }, param_image_idx: { Q: 7 },
};

test('replacement retires the whole slot and ignores late replies without dropping adjacent results', async t => {
  const { store, sent, send } = setup(t);
  const first = store.enumPluginParams(track, 2);
  send('wmsd_plugin_params', original);
  await first;
  assert.equal(store.getCachedParamImageIdx(track, 2).get('Q'), 7);
  assert.equal(store.getDisplayFormat(param).suffix, ' Hz');
  const props = store.batchGetProps([param]);
  send('wmsd_props_result', { entries: [{ ...param, ok: true, min: 20 }] });
  await props;
  assert.equal(store.getCachedProps(param).min, 20);

  const stale = assert.rejects(store.enumPluginParams(track, 2), /slot changed/);
  const enumId = sent.at(-1);
  const disabled = assert.rejects(store.getPluginDisabledParams(track, 2), /slot changed/);
  const disabledId = sent.at(-1);
  const batch = store.batchGet([param, other]);
  const batchId = sent.at(-1);
  const load = store.loadPlugin(track, 2, 1, 'B');
  send('wmsd_rack_op_result', { ok: true });
  await Promise.all([load, stale, disabled]);
  assert.equal(store.getCachedValue(param), undefined);
  assert.equal(store.getCachedProps(param), undefined);
  assert.equal(store.getCachedParamImageIdx(track, 2), undefined);
  assert.equal(store.getCachedParamAlgStates(track, 2), undefined);
  assert.equal(store.getCachedParamSubSeq(track, 2), undefined);
  assert.equal(store.getCachedDisabledParams(track, 2), undefined);
  assert.equal(store.getDisplayFormat(param), undefined);

  const fresh = store.enumPluginParams(track, 2);
  send('wmsd_plugin_params', { plugin_name: 'B', subcomp: 'B1', params: [] });
  await fresh;
  send('wmsd_plugin_params', original, enumId);
  send('wmsd_plugin_disabled_params', { ...original, supported: true }, disabledId);
  send('wmsd_batch_result', { entries: [param, other].map(a =>
    ({ ...a, mode: 0, ok: true, text: '1', value: 1 })) }, batchId);
  assert.equal((await batch).length, 1);
  assert.equal(store.getCachedValue(other).value, 1);
  assert.equal(store.getCachedValue(param), undefined);
  assert.equal(store.getCachedPluginParams(track, 2).pluginName, 'B');
  assert.equal(store.getCachedParamImageIdx(track, 2).size, 0);
});

test('removing a plugin cancels queued gestures before a late write acknowledgement', async t => {
  const { store, sent, send } = setup(t);
  const first = assert.rejects(store.setValue(param, 1), /slot changed/);
  const id = sent.at(-1);
  const queued = assert.rejects(store.setValue(param, 2), /slot changed/);
  const removal = store.removePlugin(track, 2);
  const requestCount = sent.length;
  send('wmsd_set_result', { ok: true }, id);
  await assert.rejects(store.setValue(param, 3), /slot is changing/);
  assert.equal(sent.length, requestCount);
  send('wmsd_rack_op_result', { ok: true });
  await Promise.all([first, queued, removal]);
  assert.equal(store.getCachedValue(param), undefined);
});

test('host rename of the loaded plugin invalidates only that slot', async t => {
  const { store, send } = setup(t);
  const meta = text => send('wmsd_changed', { events: [{ ...name, text, mode: 0, ok: true, value: 1 }] });
  meta('A');
  const first = store.enumPluginParams(track, 2);
  send('wmsd_plugin_params', original);
  await first;
  meta('A');
  assert.equal(store.getCachedPluginParams(track, 2).pluginName, 'A');
  meta('B');
  assert.equal(store.getCachedPluginParams(track, 2), undefined);
  assert.equal(store.getCachedValue(name).text, 'B');
  assert.equal(store.getCachedValue(param), undefined);
  assert.equal(store.getSlotRevision(track, 3), 0);
});
