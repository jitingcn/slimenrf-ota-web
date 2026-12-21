import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OTASession } from '../js/ota.js';
import {
  HID_OTA_ABORT, HID_OTA_ACTIVATE, HID_OTA_BEGIN, HID_OTA_DATA,
  HID_OTA_STATUS, HID_OTA_VERIFY, OTA_BEGIN_DETAIL_BUSY,
  OTA_STATUS_ACTIVATING, OTA_STATUS_COMPLETE, OTA_STATUS_ERROR,
  OTA_STATUS_FLASH_ERROR, OTA_STATUS_READY, OTA_STATUS_RECEIVING,
  OTA_STATUS_SEQ_ERROR, OTA_STATUS_VERIFY_OK, RECEIVER_OTA_ID, REPORT_SIZE,
} from '../js/protocol.js';

const boardTarget = 'test-receiver';
const firmware = { data: Uint8Array.of(1, 2, 3), crc32: 0, baseAddress: 0x1000 };
const throughVerify = [HID_OTA_BEGIN, HID_OTA_DATA, HID_OTA_VERIFY];
const throughActivate = [...throughVerify, HID_OTA_ACTIVATE];

function receiver(t, { begin = OTA_STATUS_READY, verify = OTA_STATUS_VERIFY_OK, activate } = {}) {
  const device = new EventTarget();
  const hid = new EventTarget();
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { hid } });

  const sent = [];
  const logs = [];
  const phases = [];
  const session = new OTASession(device, {
    onLog: (message) => logs.push(message),
    onPhase: (phase) => phases.push(phase),
  });
  const status = (code) => {
    const packet = new Uint8Array(REPORT_SIZE);
    packet.set([HID_OTA_STATUS, 1, OTA_STATUS_FLASH_ERROR]);
    packet.set([HID_OTA_STATUS, RECEIVER_OTA_ID, code], 16);
    const event = Object.assign(new Event('inputreport'), { data: new DataView(packet.buffer) });
    device.dispatchEvent(event);
  };
  const disconnect = () => {
    hid.dispatchEvent(Object.assign(new Event('disconnect'), { device }));
  };
  // The app tears down the old session as soon as WebHID disconnects.
  hid.addEventListener('disconnect', () => session.destroy());
  device.sendReport = async (reportId, packet) => {
    assert.equal(reportId, 0);
    assert.equal(packet[1], RECEIVER_OTA_ID);
    const type = packet[0];
    sent.push(type);
    if (type === HID_OTA_BEGIN) status(begin);
    if (type === HID_OTA_VERIFY) status(verify);
    if (type === HID_OTA_ACTIVATE) await activate({ status, disconnect });
  };
  t.after(() => {
    session.destroy();
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    else delete globalThis.navigator;
  });
  return { update: () => session.performReceiverUpdate(firmware, boardTarget), sent, logs, phases };
}

test('receiver consumes immediate BEGIN, VERIFY and COMPLETE replies without resending', async (t) => {
  const r = receiver(t, { activate: ({ status }) => status(OTA_STATUS_COMPLETE) });
  assert.equal(await r.update(), 'complete');
  assert.deepEqual(r.sent, throughActivate);
  assert.deepEqual(r.phases, ['begin', 'stream', 'verify', 'activate']);
});

test('receiver BEGIN observes a terminal flash error', async (t) => {
  const r = receiver(t, { begin: OTA_STATUS_FLASH_ERROR });
  assert.equal(await r.update(), 'failed');
  assert.deepEqual(r.sent, [HID_OTA_BEGIN]);
  assert.ok(r.logs.some((message) => message.includes('rejected OTA (Flash Error)')));
});

test('receiver VERIFY observes a terminal sequence error and does not activate', async (t) => {
  const r = receiver(t, { verify: OTA_STATUS_SEQ_ERROR });
  assert.equal(await r.update(), 'failed');
  assert.deepEqual(r.sent, [...throughVerify, HID_OTA_ABORT]);
  assert.ok(r.logs.some((message) => message.includes('Verification FAILED (Sequence Error)')));
});

test('receiver ACTIVATING followed by FLASH_ERROR is failure, not acceptance', async (t) => {
  const r = receiver(t, {
    activate: ({ status }) => {
      status(OTA_STATUS_ACTIVATING);
      setTimeout(() => status(OTA_STATUS_FLASH_ERROR), 10);
    },
  });
  assert.equal(await r.update(), 'failed');
  assert.deepEqual(r.sent, throughActivate);
  assert.ok(r.logs.some((message) => message.includes('activation failed (Flash Error)')));
});

for (const accepted of [false, true]) {
  const outcome = accepted ? 'accepted' : 'noAck';
  test(`receiver disconnect preserves ${outcome} even when sendReport rejects`, async (t) => {
    const r = receiver(t, {
      activate: ({ status, disconnect }) => {
        if (accepted) status(OTA_STATUS_ACTIVATING);
        disconnect();
        throw new DOMException('Device disconnected', 'NetworkError');
      },
    });
    assert.equal(await r.update(), outcome);
    assert.deepEqual(r.sent, throughActivate);
  });

  test(`receiver activation deadline yields ${outcome} without completion evidence`, async (t) => {
    const now = performance.now.bind(performance);
    let expired = false;
    t.mock.method(performance, 'now', () => now() + (expired ? 11_000 : 0));
    const r = receiver(t, {
      activate: ({ status }) => {
        if (accepted) status(OTA_STATUS_ACTIVATING);
        expired = true;
      },
    });
    assert.equal(await r.update(), outcome);
    assert.deepEqual(r.sent, throughActivate);
  });
}

test('receiver BEGIN returning stale non-zero progress or BUSY aborts without streaming or activating', async (t) => {
  for (const [label, replyBytes] of [
    ['stale RECEIVING seq=5', [HID_OTA_STATUS, RECEIVER_OTA_ID, OTA_STATUS_RECEIVING, 0, 5, 44, 1, 0, 0, 0, 0, 0]],
    ['mismatched BEGIN BUSY', [HID_OTA_STATUS, RECEIVER_OTA_ID, OTA_STATUS_ERROR, 0, 0, 0, 0, 0, 0, 0, 0, OTA_BEGIN_DETAIL_BUSY]],
  ]) {
    const device = new EventTarget();
    const sent = [];
    const session = new OTASession(device);
    device.sendReport = async (_rid, packet) => {
      sent.push(packet[0]);
      if (packet[0] === HID_OTA_BEGIN) {
        const rep = new Uint8Array(REPORT_SIZE);
        rep.set(replyBytes, 0);
        device.dispatchEvent(Object.assign(new Event('inputreport'), { data: new DataView(rep.buffer) }));
      }
    };
    const res = await session.performReceiverUpdate(firmware, boardTarget);
    session.destroy();
    assert.equal(res, 'failed', label);
    assert.deepEqual(sent, [HID_OTA_BEGIN, HID_OTA_ABORT], label);
  }
});
