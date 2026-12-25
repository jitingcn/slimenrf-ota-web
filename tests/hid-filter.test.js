import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { VID, PID, MAIN_USAGE_PAGE, isMainHidInterface } from '../js/protocol.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function mockHidDevice({
  vendorId = VID,
  productId = PID,
  serialNumber,
  productName = 'SlimeNRF Receiver',
  collections,
} = {}) {
  const dev = Object.assign(new EventTarget(), {
    vendorId,
    productId,
    productName,
    opened: false,
    openCalls: 0,
    async open() {
      this.openCalls++;
      this.opened = true;
    },
    async close() {
      this.opened = false;
    },
  });
  if (serialNumber !== undefined) dev.serialNumber = serialNumber;
  if (collections !== undefined) dev.collections = collections;
  return dev;
}

async function makeApp({ getDevices = async () => [], requestDevice = async () => [] } = {}) {
  const source = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  const start = source.indexOf("Alpine.data('otaApp',");
  const end = source.indexOf('\n}));', start) + '\n}));'.length;
  const hid = Object.assign(new EventTarget(), { getDevices, requestDevice });
  let app;
  runInNewContext(source.slice(start, end), {
    Alpine: { data: (_name, factory) => { app = factory(); } },
    navigator: { hid },
    window: { isSecureContext: true },
    document: { documentElement: { setAttribute() {} } },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout,
    clearTimeout,
    VID,
    PID,
    MAIN_USAGE_PAGE,
    isMainHidInterface,
    OTASession: class { destroy() {} },
    refreshOnlineMaps: async () => ({ sources: [], errors: [], addedBoards: 0, addedPatterns: 0 }),
    isProxyAvailable: async () => false,
    isDeveloperMode: () => false,
    formatDate: () => '',
    formatSize: () => '',
  });
  app.log = () => {};
  app.scan = () => {};
  app.queryReceiverInfo = () => {};
  app._startMonitoring = () => {};
  app._stopMonitoring = () => {};
  return { app, hid };
}

test('isMainHidInterface accepts 0x01 and missing/empty collections, rejects 0xFF01 and 0xFF00', () => {
  assert.equal(isMainHidInterface(null), false);
  assert.equal(isMainHidInterface(undefined), false);
  assert.equal(isMainHidInterface({ collections: [{ usagePage: 0x01 }] }), true);
  assert.equal(isMainHidInterface({ collections: [{ usagePage: 0xff01 }, { usagePage: 0x01 }] }), true);
  assert.equal(isMainHidInterface({ collections: [{ usagePage: 0xff01 }] }), false);
  assert.equal(isMainHidInterface({ collections: [{ usagePage: 0xff00 }] }), false);
  assert.equal(isMainHidInterface({ collections: [] }), true);
  assert.equal(isMainHidInterface({}), true);
});

test('_refreshPairedDevices filters out 0xFF01/0xFF00 before serial deduplication and keeps mocks without collections', async () => {
  const consoleA = mockHidDevice({ serialNumber: 'RCV-A', collections: [{ usagePage: 0xff01 }] });
  const dataA = mockHidDevice({ serialNumber: 'RCV-A', collections: [{ usagePage: 0xff00 }] });
  const mainA = mockHidDevice({ serialNumber: 'RCV-A', collections: [{ usagePage: 0x01 }] });
  const dupMainA = mockHidDevice({ serialNumber: 'RCV-A', collections: [{ usagePage: 0x01 }] });
  const consoleB = mockHidDevice({ serialNumber: 'RCV-B', collections: [{ usagePage: 0xff01 }] });
  const mainB = mockHidDevice({ serialNumber: 'RCV-B', collections: [{ usagePage: 0x01 }] });
  const otherVid = mockHidDevice({ vendorId: 0x1234, serialNumber: 'OTHER', collections: [{ usagePage: 0x01 }] });
  const mockNoCollections = mockHidDevice({ serialNumber: 'MOCK-1' });
  const mockEmptyCollections = mockHidDevice({ collections: [] });

  const { app } = await makeApp({
    getDevices: async () => [
      consoleA, dataA, mainA, dupMainA,
      consoleB, mainB,
      otherVid,
      mockNoCollections, mockEmptyCollections,
    ],
  });

  await app._refreshPairedDevices();
  assert.deepEqual([...app.pairedDevices], [mainA, mainB, mockNoCollections, mockEmptyCollections]);
});

test('addDevice requests usagePage 0x01 and selects only a main HID interface', async () => {
  const requests = [];
  const consoleDev = mockHidDevice({ serialNumber: 'RCV-1', collections: [{ usagePage: 0xff01 }] });
  const mainDev = mockHidDevice({ serialNumber: 'RCV-1', collections: [{ usagePage: 0x01 }] });
  const { app } = await makeApp({
    getDevices: async () => [consoleDev, mainDev],
    requestDevice: async (options) => {
      requests.push(JSON.parse(JSON.stringify(options)));
      return [consoleDev, mainDev];
    },
  });

  await app.addDevice();
  assert.deepEqual(requests, [{
    filters: [{ vendorId: VID, productId: PID, usagePage: MAIN_USAGE_PAGE }],
  }]);
  assert.equal(app.selectedDevice, mainDev);
  assert.equal(mainDev.openCalls, 1);
  assert.equal(consoleDev.openCalls, 0);

  const { app: appReject } = await makeApp({
    requestDevice: async () => [consoleDev],
  });
  await appReject.addDevice();
  assert.equal(appReject.connected, false);
  assert.equal(appReject.selectedDevice, null);
  assert.equal(consoleDev.openCalls, 0);
});

test('hot-plug connect/disconnect ignores 0xFF01/0xFF00 and reconnects to the original main interface', async () => {
  const consoleA = mockHidDevice({ serialNumber: 'RCV-A', collections: [{ usagePage: 0xff01 }] });
  const dataA = mockHidDevice({ serialNumber: 'RCV-A', collections: [{ usagePage: 0xff00 }] });
  const mainA = mockHidDevice({ serialNumber: 'RCV-A', collections: [{ usagePage: 0x01 }] });
  const mainB = mockHidDevice({ serialNumber: 'RCV-B', collections: [{ usagePage: 0x01 }] });

  let attached = [consoleA, dataA, mainA, mainB];
  const { app, hid } = await makeApp({ getDevices: async () => attached });
  app.init();
  await flush();
  await flush();
  assert.equal(app.selectedDevice, mainA);

  attached = [dataA, mainA, mainB];
  hid.dispatchEvent(Object.assign(new Event('disconnect'), { device: consoleA }));
  await flush();
  assert.equal(app.connected, true);
  assert.equal(app.selectedDevice, mainA);

  attached = [mainB];
  hid.dispatchEvent(Object.assign(new Event('disconnect'), { device: mainA }));
  await flush();
  assert.equal(app.connected, false);
  assert.equal(app.selectedDevice, null);

  attached = [consoleA, dataA, mainB];
  hid.dispatchEvent(Object.assign(new Event('connect'), { device: consoleA }));
  hid.dispatchEvent(Object.assign(new Event('connect'), { device: dataA }));
  await flush();
  assert.equal(app.connected, false);
  assert.equal(app.selectedDevice, null);
  assert.equal(consoleA.openCalls, 0);
  assert.equal(mainB.openCalls, 0);

  attached = [consoleA, dataA, mainA, mainB];
  hid.dispatchEvent(Object.assign(new Event('connect'), { device: mainA }));
  await flush();
  await flush();
  assert.equal(app.connected, true);
  assert.equal(app.selectedDevice, mainA);
});
