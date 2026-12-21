import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { OTASession } from '../js/ota.js';
import { HID_OTA_FW_INFO, HID_OTA_QUERY_INFO, RECEIVER_OTA_ID } from '../js/protocol.js';

const flush = () => new Promise(setImmediate);
const board = 'long_board_name_for_tracking/nrf52840/sensor_v2';

function fwInfoChunks(id, blVersion = null) {
  const info = new Uint8Array(blVersion ? 71 : 66);
  const view = new DataView(info.buffer);
  info.set([0x22, id, 1, 2, 3]);
  view.setUint32(5, (6 << 25) | (11 << 21) | (29 << 16));
  view.setUint32(9, 0x44000, true);
  info[13] = 1;
  info[14] = 1; // legacy 260528 OTA protocol version
  info.set(new TextEncoder().encode(board), 15);
  view.setUint16(63, 0x27);
  if (blVersion) {
    info.set([0xB1, ...blVersion], 67);
  }
  return Array.from({ length: 6 }, (_, idx) => {
    const chunk = new Uint8Array(16);
    chunk.set([HID_OTA_FW_INFO, id, idx]);
    chunk.set(info.subarray(2 + idx * 13, 15 + idx * 13), 3);
    return chunk;
  });
}

class TestHid extends EventTarget {
  sent = [];
  onSend = null;

  async sendReport(reportId, report) {
    assert.equal(reportId, 0);
    assert.equal(report.length, 64);
    this.sent.push([report[0], report[1]]);
    this.onSend?.(report[0], report[1]);
  }

  reply(...chunks) {
    for (let i = 0; i < chunks.length; i += 4) {
      const buffer = new ArrayBuffer(70);
      const frame = new Uint8Array(buffer, 6, 64);
      for (let offset = 0; offset < 4 && i + offset < chunks.length; offset++) {
        frame.set(chunks[i + offset], offset * 16);
      }
      this.dispatchEvent(Object.assign(new Event('inputreport'), {
        data: new DataView(buffer, 6, 64),
      }));
    }
  }
}

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const device = new TestHid();
  const session = new OTASession(device);
  t.after(() => session.destroy());
  return { device, session, tick: (ms) => t.mock.timers.tick(ms) };
}

const infoExpected = {
  version: '1.2.3',
  buildDate: '2026-11-29 00:00:00',
  firmwareSize: 0x44000,
  bootloader: 'adafruit_uf2',
  protocolVersion: 1,
  boardTarget: board,
  flashBase: 0x27000,
};

test('handles an immediate packed response and ignores duplicate chunks and the empty trailer', async (t) => {
  const { device, session } = setup(t);
  device.onSend = (_, id) => {
    const [header, ...chunks] = fwInfoChunks(id);
    const duplicate = header.slice();
    duplicate[3] = 99;
    device.reply(header, duplicate, ...chunks);
  };
  assert.deepEqual(await session.queryInfo(7), infoExpected);
  assert.deepEqual(device.sent, [[HID_OTA_QUERY_INFO, 7]]);
});

test('retries every 1.5 seconds until a useful chunk and gives it a separate 500 ms window', async (t) => {
  const { device, session, tick } = setup(t);
  const chunks = fwInfoChunks(7);
  const result = session.queryInfo(7);
  await flush();
  device.reply(chunks[5], ...fwInfoChunks(8));
  tick(1499);
  await flush();
  assert.equal(device.sent.length, 1);
  tick(1);
  await flush();
  assert.equal(device.sent.length, 2);
  for (let i = 0; i < 16; i++) {
    tick(1500);
    await flush();
  }
  assert.equal(device.sent.length, 18);
  tick(250); // first useful chunk arrives at 25.75 s
  device.reply(chunks[3]);
  tick(499); // now past the first-chunk deadline, but within the completion window
  device.reply(chunks[0], chunks[1], chunks[2], chunks[4], chunks[5]);
  assert.deepEqual(await result, infoExpected);
  assert.equal(device.sent.length, 18);
});

test('parses tagged UF2 bootloader version from chunk 5 and falls back gracefully without chunk 5', async (t) => {
  const { device, session, tick } = setup(t);
  const chunks = fwInfoChunks(5, [0, 11, 3]);
  const withBl = session.queryInfo(5);
  await flush();
  // Deliver base chunks in one frame and chunk 5 in the next USB frame.
  device.reply(...chunks.slice(0, 5));
  tick(10);
  device.reply(chunks[5]);
  assert.deepEqual(await withBl, { ...infoExpected, bootloaderVersion: '0.11.3' });

  // 5-chunk-only legacy response still resolves after short grace window.
  const withoutChunk5 = session.queryInfo(6);
  await flush();
  device.reply(...fwInfoChunks(6).slice(0, 5));
  tick(50);
  assert.deepEqual(await withoutChunk5, infoExpected);
});

test('incomplete unique payload cannot supply board or flash base, and receiver queries share the queue', async (t) => {
  const { device, session, tick } = setup(t);
  const tracker = session.queryInfo(3);
  const receiver = session.queryReceiverInfo();
  await flush();
  const [header, firstBoard, , nextBoard, , trailer] = fwInfoChunks(3);
  device.reply(header, firstBoard, nextBoard, trailer, firstBoard, nextBoard);
  tick(499);
  await flush();
  assert.deepEqual(device.sent, [[HID_OTA_QUERY_INFO, 3]]);
  tick(1);
  assert.equal(await tracker, null);
  await flush();
  assert.deepEqual(device.sent, [[HID_OTA_QUERY_INFO, 3], [HID_OTA_QUERY_INFO, RECEIVER_OTA_ID]]);
  tick(5000);
  assert.equal(await receiver, null);
  assert.equal(device.sent.length, 2); // no radio-style retries for the local receiver
});

test('destroy releases current and queued waiters and ignores old-device data', async (t) => {
  const { device, session, tick } = setup(t);
  const active = session.queryInfo(3);
  const waiting = session.queryReceiverInfo();
  await flush();
  session.destroy();
  device.reply(...fwInfoChunks(3));
  assert.deepEqual(await Promise.all([active, waiting, session.queryInfo(7)]), [null, null, null]);
  tick(26000);
  assert.deepEqual(device.sent, [[HID_OTA_QUERY_INFO, 3]]);
});

test('a queued tracker query with a replaced target never sends', async (t) => {
  const { device, session } = setup(t);
  const first = session.queryInfo(3);
  let current = true;
  const stale = session.queryInfo(7, { isCurrent: () => current });
  await flush();
  current = false;
  device.reply(...fwInfoChunks(3));
  assert.deepEqual(await first, infoExpected);
  assert.equal(await stale, null);
  assert.deepEqual(device.sent, [[HID_OTA_QUERY_INFO, 3]]);
});

test('update start cancels discovery and abort cancels authorized preflight queries', async (t) => {
  const { device, session, tick } = setup(t);
  const active = session.queryInfo(3);
  const waiting = session.queryInfo(4);
  await flush();
  session.beginUpdate();
  const preflight = session.queryInfo(7, { preflight: true });
  const afterPreflight = session.queryReceiverInfo({ preflight: true });
  assert.deepEqual(await Promise.all([active, waiting, session.queryInfo(2)]), [null, null, null]);
  await flush();
  await session.abort();
  assert.deepEqual(await Promise.all([preflight, afterPreflight]), [null, null]);
  tick(26000);
  assert.deepEqual(device.sent, [[HID_OTA_QUERY_INFO, 3], [HID_OTA_QUERY_INFO, 7]]);
  session.endUpdate();
  device.onSend = (_, id) => device.reply(...fwInfoChunks(id));
  assert.deepEqual(await session.queryInfo(9), infoExpected);
});

async function makeApp(session) {
  const source = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  const start = source.indexOf("Alpine.data('otaApp',");
  const end = source.indexOf('\n}));', start) + '\n}));'.length;
  let app;
  runInNewContext(source.slice(start, end), {
    Alpine: { data: (_name, factory) => { app = factory(); } },
    navigator: {}, window: {}, localStorage: { getItem: () => null },
    setTimeout, clearTimeout, isDeveloperMode: () => false,
    formatDate: () => '', formatSize: () => '',
  });
  app._session = session;
  app.connected = true;
  return app;
}

test('update preflight never begins any selected target when another has only cached identity', async (t) => {
  const { device, session, tick } = setup(t);
  const app = await makeApp(session);
  const logs = [];
  app.log = (line) => logs.push(line);
  Object.defineProperty(app, 'canUpdate', { value: true });
  app.trackers = { 1: { online: true, info: infoExpected }, 2: { online: true, info: infoExpected } };
  app.selectedTrackers = { 1: true, 2: true };
  device.onSend = (_, id) => device.reply(...(id === 1 ? fwInfoChunks(id) : fwInfoChunks(id).slice(0, 1)));

  const update = app.startUpdate();
  await flush();
  assert.deepEqual(device.sent, [[HID_OTA_QUERY_INFO, 1], [HID_OTA_QUERY_INFO, 2]]);
  tick(500);
  await update;
  assert.equal(app.updateSuccess, false);
  assert.equal(app.updating, false);
  assert.equal(app.trackers[2].info, null);
  assert.match(logs.at(-1), /Update not started: Tracker 2: no firmware info response/);
  assert.deepEqual(device.sent, [[HID_OTA_QUERY_INFO, 1], [HID_OTA_QUERY_INFO, 2]]);
});

test('pending tracker refresh cannot populate the same ID after reconnecting to another receiver', async (t) => {
  const { device, session } = setup(t);
  const app = await makeApp(session);
  app.log = () => {};
  app.trackers = { 7: { online: true, info: null } };
  const refresh = app.refreshTracker(7);
  await flush();
  await app.disconnect();

  const replacement = new OTASession(new TestHid());
  t.after(() => replacement.destroy());
  app._session = replacement;
  app.connected = true;
  const newTracker = { online: true, info: null };
  app.trackers = { 7: newTracker };
  device.reply(...fwInfoChunks(7));
  await refresh;
  assert.equal(app.trackers[7], newTracker);
  assert.equal(newTracker.info, null);
  assert.equal(app.queryingTrackers[7], undefined);
});
