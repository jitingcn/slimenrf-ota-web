import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { firmwareTargetKey } from '../js/boardmap.js';
import { OTASession } from '../js/ota.js';
import {
  HID_OTA_ABORT, HID_OTA_ACTIVATE, HID_OTA_BEGIN, HID_OTA_DATA, HID_OTA_STATUS, HID_OTA_VERIFY,
  OTA_BEGIN_DETAIL_BUSY, OTA_BEGIN_DETAIL_DIRECT_REQUIRED, OTA_STATUS_IDLE, OTA_STATUS_READY,
  OTA_STATUS_RECEIVING, OTA_STATUS_COMPLETE, OTA_STATUS_ERROR, OTA_STATUS_VERIFY_OK,
  OTA_STATUS_FLASH_ERROR, OTA_STATUS_SEQ_ERROR, OTA_STATUS_TIMEOUT,
} from '../js/protocol.js';

const board = 'first_nrf52840';
const firmware = { data: Uint8Array.of(0x55), crc32: 1, baseAddress: 0 };

function fastClock(t) {
  let now = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => now } });
  t.after(() => Object.defineProperty(globalThis, 'performance', original));
  t.mock.method(globalThis, 'setTimeout', (fn, delay = 0, ...args) => setImmediate(() => {
    now += delay;
    fn(...args);
  }));
  t.mock.method(globalThis, 'clearTimeout', clearImmediate);
}

function sessionFixture(t, onWrite) {
  const writes = [];
  const statuses = new Map();
  const logs = [];
  const device = new EventTarget();
  const reply = (tid, status, { seq = 0, bytes = 0, detail = 0 } = {}) => {
    const frame = new Uint8Array(64);
    const off = 16;
    frame.set([HID_OTA_STATUS, tid, status], off);
    const view = new DataView(frame.buffer);
    view.setUint16(off + 3, seq);
    view.setUint32(off + 5, bytes, true);
    frame[off + 11] = detail;
    const event = new Event('inputreport');
    event.data = view;
    device.dispatchEvent(event);
  };
  device.sendReport = async (_reportId, packet) => {
    const pair = [packet[0], packet[1]];
    writes.push(pair);
    return onWrite(...pair, reply);
  };
  const session = new OTASession(device, {
    onTrackerStatus: (id, status) => statuses.set(id, status),
    onLog: (message) => logs.push(message),
  });
  t.after(() => session.destroy());
  return { session, writes, statuses, logs };
}

function successReply(type, id, reply) {
  if (type === HID_OTA_BEGIN) reply(id, OTA_STATUS_READY);
  if (type === HID_OTA_DATA) reply(id, OTA_STATUS_RECEIVING, { seq: 1, bytes: 1 });
  if (type === HID_OTA_VERIFY) reply(id, OTA_STATUS_VERIFY_OK);
  if (type === HID_OTA_ACTIVATE) reply(id, OTA_STATUS_COMPLETE);
}

// Load the production Alpine factory without browser startup or a DOM.
async function makeApp() {
  const source = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  const start = source.indexOf("Alpine.data('otaApp',");
  const end = source.indexOf('\n}));', start) + '\n}));'.length;
  let app;
  runInNewContext(source.slice(start, end), {
    Alpine: { data: (_name, factory) => { app = factory(); } },
    navigator: {}, window: {}, localStorage: { getItem: () => null },
    setTimeout, clearTimeout, firmwareTargetKey,
    isDeveloperMode: () => false, formatDate: () => '', formatSize: () => '',
  });
  return app;
}

function appTrackers(app, session, boards) {
  app._session = session;
  app.connected = true;
  app.trackers = Object.fromEntries(boards.map((boardTarget, i) => [i + 1, {
    addr: `tracker-${i + 1}`, online: true,
    info: { boardTarget, flashBase: 0, bootloader: 'adafruit_uf2' },
  }]));
  session.queryInfo = async (tid) => app.trackers[tid].info;
  session.cb.onTrackerStatus = (tid, status) => { app.trackerStatuses[tid] = status; };
  Object.defineProperties(app, {
    canUpdate: { value: true },
    selectedIds: { value: boards.map((_, i) => i + 1) },
  });
  app.mappingGuard = () => ({ level: 'ok', firmware: { parsed: firmware } });
  app._hasReceiverUpdate = () => false;
  app.log = () => {};
}

test('observes immediate BEGIN, VERIFY and ACTIVATE replies without resending', async (t) => {
  fastClock(t);
  const { session, writes, statuses } = sessionFixture(t, successReply);
  assert.equal(await session.performUpdate([1], firmware, board), true);
  assert.deepEqual(writes, [HID_OTA_BEGIN, HID_OTA_DATA, HID_OTA_VERIFY, HID_OTA_ACTIVATE].map((type) => [type, 1]));
  assert.equal(statuses.get(1), 'Complete');
});

test('retries BUSY, ignores stale status after BUSY, and retains a terminal BEGIN rejection', async (t) => {
  fastClock(t);
  let begins = 0;
  const { session, writes, statuses, logs } = sessionFixture(t, (type, id, reply) => {
    if (type !== HID_OTA_BEGIN) return successReply(type, id, reply);
    if (id === 2) return reply(id, OTA_STATUS_ERROR, { detail: OTA_BEGIN_DETAIL_DIRECT_REQUIRED });
    if (++begins === 1) {
      reply(id, OTA_STATUS_IDLE, { detail: OTA_BEGIN_DETAIL_BUSY });
      reply(id, OTA_STATUS_READY);
    } else {
      reply(id, OTA_STATUS_RECEIVING);
    }
  });
  assert.equal(await session.performUpdate([1, 2], firmware, board), false);
  assert.deepEqual(writes, [
    [HID_OTA_BEGIN, 1], [HID_OTA_BEGIN, 2], [HID_OTA_BEGIN, 1],
    [HID_OTA_DATA, 1], [HID_OTA_VERIFY, 1], [HID_OTA_ACTIVATE, 1],
  ]);
  assert.equal(statuses.get(1), 'Complete');
  assert.equal(statuses.get(2), 'Direct Link Required');
  assert.ok(logs.some((msg) => msg.includes('BEGIN busy (retrying)')));
});

for (const [stage, terminal, label] of [
  [HID_OTA_BEGIN, OTA_STATUS_SEQ_ERROR, 'Sequence Error'],
  [HID_OTA_DATA, OTA_STATUS_SEQ_ERROR, 'Sequence Error'],
  [HID_OTA_VERIFY, OTA_STATUS_FLASH_ERROR, 'Flash Error'],
  [HID_OTA_ACTIVATE, OTA_STATUS_TIMEOUT, 'Timeout'],
]) {
  test(`retains ${label} from phase 0x${stage.toString(16)} in a partially completed batch`, async (t) => {
    fastClock(t);
    const { session, writes, statuses } = sessionFixture(t, (type, id, reply) => {
      if (type === HID_OTA_DATA) {
        successReply(type, 1, reply);
        if (stage === type) reply(2, terminal);
        else successReply(type, 2, reply);
      } else if (type === stage && id === 2) {
        reply(id, terminal);
      } else {
        successReply(type, id, reply);
      }
    });
    assert.equal(await session.performUpdate([1, 2], firmware, board), false);
    const allowed = [HID_OTA_BEGIN, HID_OTA_VERIFY, HID_OTA_ACTIVATE].filter((type) => type <= stage);
    assert.deepEqual(writes.filter(([, id]) => id === 2).map(([type]) => type), allowed);
    assert.equal(writes.some(([type]) => type === HID_OTA_ABORT), false);
    assert.equal(statuses.get(1), 'Complete');
    assert.equal(statuses.get(2), label);
  });
}

test('stale progress cannot admit a tracker; mixed timeout sends neither DATA nor a later batch', async (t) => {
  fastClock(t);
  const { session, writes } = sessionFixture(t, (type, id, reply) => {
    if (type !== HID_OTA_BEGIN) return;
    if (id === 1) {
      reply(1, OTA_STATUS_READY);
      reply(2, OTA_STATUS_READY); // Tracker 2's BEGIN has not been written yet.
    } else if (id === 2) {
      reply(2, OTA_STATUS_READY, { seq: 1 });
      reply(2, OTA_STATUS_RECEIVING, { bytes: 1 });
      reply(2, OTA_STATUS_COMPLETE);
    }
  });
  const app = await makeApp();
  appTrackers(app, session, [board, board, 'other_nrf52833']);
  await app.startUpdate();
  assert.equal(app.updateSuccess, false);
  assert.equal(app.trackerStatuses[2], 'No Response');
  assert.deepEqual(writes.filter(([type]) => type !== HID_OTA_BEGIN), [[HID_OTA_ABORT, 1]]);
  assert.ok(writes.filter(([type, id]) => type === HID_OTA_BEGIN && id === 2).length > 1);
  assert.equal(writes.some(([, id]) => id === 3), false);
});

test('an explicit BEGIN rejection permits the next batch without clearing its failure', async (t) => {
  fastClock(t);
  const { session, writes } = sessionFixture(t, (type, id, reply) => {
    if (type === HID_OTA_BEGIN && id === 1) reply(id, OTA_STATUS_SEQ_ERROR);
    else successReply(type, id, reply);
  });
  const app = await makeApp();
  appTrackers(app, session, [board, 'other_nrf52833']);
  await app.startUpdate();
  assert.equal(app.updateSuccess, false);
  assert.equal(app.trackerStatuses[1], 'Sequence Error');
  assert.equal(app.trackerStatuses[2], 'Complete');
  assert.deepEqual(writes, [
    [HID_OTA_BEGIN, 1], [HID_OTA_BEGIN, 2], [HID_OTA_DATA, 2],
    [HID_OTA_VERIFY, 2], [HID_OTA_ACTIVATE, 2],
  ]);
});

test('persistent BUSY remains unresolved and does not cause an unowned ABORT', async (t) => {
  fastClock(t);
  const { session, writes, statuses } = sessionFixture(t, (type, id, reply) => {
    if (type === HID_OTA_BEGIN) reply(id, OTA_STATUS_IDLE, { detail: OTA_BEGIN_DETAIL_BUSY });
  });
  await assert.rejects(session.performUpdate([2], firmware, board), /Unconfirmed BEGIN/);
  assert.equal(statuses.get(2), 'Busy');
  assert.ok(writes.length > 1);
  assert.ok(writes.every(([type]) => type === HID_OTA_BEGIN));
});

test('an exception after a synchronous confirmation aborts only the confirmed tracker', async (t) => {
  fastClock(t);
  const { session, writes } = sessionFixture(t, (type, id, reply) => {
    if (type === HID_OTA_BEGIN && id === 1) reply(1, OTA_STATUS_READY);
    if (type === HID_OTA_BEGIN && id === 2) throw new Error('write failed');
  });
  await assert.rejects(session.performUpdate([1, 2], firmware, board), /write failed/);
  assert.deepEqual(writes, [[HID_OTA_BEGIN, 1], [HID_OTA_BEGIN, 2], [HID_OTA_ABORT, 1]]);
});

for (const confirmsBeforeWriteFinishes of [false, true]) {
  test(`the abort control cleans up only confirmed trackers (second confirmed: ${confirmsBeforeWriteFinishes})`, async (t) => {
    fastClock(t);
    const app = await makeApp();
    const { session, writes } = sessionFixture(t, (type, id, reply) => {
      if (type !== HID_OTA_BEGIN) return;
      if (id === 1) reply(1, OTA_STATUS_READY);
      if (id === 2) {
        const cancel = app.abortUpdate();
        if (confirmsBeforeWriteFinishes) reply(2, OTA_STATUS_READY);
        return cancel;
      }
    });
    appTrackers(app, session, [board, board, 'other_nrf52833']);
    await app.startUpdate();
    assert.equal(app.updateSuccess, false);
    const expected = [[HID_OTA_BEGIN, 1], [HID_OTA_BEGIN, 2], [HID_OTA_ABORT, 1]];
    if (confirmsBeforeWriteFinishes) expected.push([HID_OTA_ABORT, 2]);
    assert.deepEqual(writes, expected);
  });
}
