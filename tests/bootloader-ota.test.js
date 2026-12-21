import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseUF2 } from '../js/uf2.js';
import { parseHex } from '../js/hex.js';
import { OTASession } from '../js/ota.js';
import { UF2_FAMILY_BOOTLOADER_UPDATE, UF2_FAMILY_NRF52840 } from '../js/bootloader.js';
import {
  bootloaderSpecForTarget,
  compareBootloaderTarget,
  compareFirmwareTarget,
  firmwareTargetKey,
  matchBootloaderAssetBoard,
} from '../js/boardmap.js';

function buildBootloaderImage({
  blStart = 0xF4000,
  flashBytes = 0x100000,
  ramBytes = 0x40000,
  ramEnd = 0x20040000,
  uf2Family = 0xADA52840,
  boardId = 'nRF52840-SlimeNRFTracker-ProMicro',
  size = 0x9850,
} = {}) {
  const buf = new Uint8Array(size).fill(0xFF);
  buf.fill(0x00, 0, 0x9800);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, ramEnd, true);
  dv.setUint32(4, blStart + 0x201, true);
  dv.setUint32(0x200, 0x4770BF00, true);
  const banner = new TextEncoder().encode(`UF2 Bootloader 0.11.3-slimenrf\r\nBoard-ID: ${boardId}\r\n`);
  buf.set(banner, 0x400);
  dv.setUint32(0x9800, 0x1E9E10F1, true);
  dv.setUint32(0x9804, 0x20227A79, true);
  dv.setUint32(0x9808, 4, true);
  dv.setUint32(0x980C, 4, true);
  dv.setUint32(0x9810, 204, true);
  dv.setUint32(0x9814, flashBytes, true);
  dv.setUint32(0x9818, 205, true);
  dv.setUint32(0x981C, ramBytes, true);
  dv.setUint32(0x9820, 208, true);
  dv.setUint32(0x9824, 0x239A00B3, true);
  dv.setUint32(0x9828, 209, true);
  dv.setUint32(0x982C, uf2Family, true);
  return buf;
}

function makeUf2Buffer(blocks) {
  const out = new Uint8Array(blocks.length * 512);
  const dv = new DataView(out.buffer);
  blocks.forEach(({ addr, payload, flags = 0x2000, family = UF2_FAMILY_BOOTLOADER_UPDATE }, idx) => {
    const off = idx * 512;
    dv.setUint32(off + 0, 0x0A324655, true);
    dv.setUint32(off + 4, 0x9E5D5157, true);
    dv.setUint32(off + 8, flags, true);
    dv.setUint32(off + 12, addr, true);
    dv.setUint32(off + 16, payload.length, true);
    dv.setUint32(off + 20, idx, true);
    dv.setUint32(off + 24, blocks.length, true);
    dv.setUint32(off + 28, family, true);
    out.set(payload, off + 32);
    dv.setUint32(off + 508, 0x0AB16F30, true);
  });
  return out.buffer;
}

function ihexLine(recType, addr, data) {
  const bytes = [data.length, (addr >> 8) & 0xFF, addr & 0xFF, recType, ...data];
  const sum = bytes.reduce((a, b) => (a + b) & 0xFF, 0);
  const chk = ((~sum + 1) & 0xFF);
  return ':' + [...bytes, chk].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('') + '\n';
}

function makeHexText(segments) {
  let out = '';
  let curUpper = -1;
  for (const { addr, data } of segments) {
    for (let pos = 0; pos < data.length; pos += 16) {
      const cur = (addr + pos) >>> 0;
      const upper = cur >>> 16;
      if (upper !== curUpper) {
        out += ihexLine(0x04, 0, [(upper >> 8) & 0xFF, upper & 0xFF]);
        curUpper = upper;
      }
      out += ihexLine(0x00, cur & 0xFFFF, data.subarray(pos, Math.min(data.length, pos + 16)));
    }
  }
  out += ':00000001FF\n';
  return out;
}

test('parses valid bootloader UF2 and HEX images and strips MBR/UICR', () => {
  const bl = buildBootloaderImage();
  const blocks = [{ addr: 0x0, payload: new Uint8Array(256) }];
  for (let off = 0; off < bl.length; off += 256) {
    blocks.push({ addr: 0xF4000 + off, payload: bl.subarray(off, Math.min(bl.length, off + 256)) });
  }
  const uf2 = parseUF2(makeUf2Buffer(blocks));
  assert.equal(uf2.isBootloader, true);
  assert.equal(uf2.baseAddress, 0xF4000);
  assert.equal(uf2.bootloaderChip, 'nrf52840');
  assert.equal(uf2.bootloaderBoardId, 'nRF52840-SlimeNRFTracker-ProMicro');
  assert.equal(uf2.bootloaderVersion, '0.11.3-slimenrf');
  assert.deepEqual(uf2.data, bl);

  const uicr = new Uint8Array(8);
  const udv = new DataView(uicr.buffer);
  udv.setUint32(0, 0xF4000, true);
  udv.setUint32(4, 0xFE000, true);
  const hex = parseHex(makeHexText([
    { addr: 0x0, data: new Uint8Array(32) },
    { addr: 0xF4000, data: bl },
    { addr: 0x10001014, data: uicr },
  ]));
  assert.equal(hex.isBootloader, true);
  assert.equal(hex.baseAddress, 0xF4000);
  assert.deepEqual(hex.data, bl);
});

test('rejects invalid or mixed bootloader images without falling back to application', () => {
  const bl = buildBootloaderImage();

  // Mixed SoftDevice + Bootloader HEX rejected.
  assert.throws(() => parseHex(makeHexText([
    { addr: 0x1000, data: new Uint8Array(32).fill(0xAA) },
    { addr: 0xF4000, data: bl },
  ])), /unsupported flash range/);

  // Bad UICR NRFFW[0] rejected.
  const badUicr = new Uint8Array(8);
  const udv = new DataView(badUicr.buffer);
  udv.setUint32(0, 0xF0000, true);
  udv.setUint32(4, 0xFE000, true);
  assert.throws(() => parseHex(makeHexText([
    { addr: 0xF4000, data: bl },
    { addr: 0x10001014, data: badUicr },
  ])), /UICR/);

  // Wrong UF2 family on bootloader blocks rejected.
  const wrongFamilyBlocks = [];
  for (let off = 0; off < bl.length; off += 256) {
    wrongFamilyBlocks.push({
      addr: 0xF4000 + off,
      payload: bl.subarray(off, Math.min(bl.length, off + 256)),
      family: 0xADA52840,
    });
  }
  assert.throws(() => parseUF2(makeUf2Buffer(wrongFamilyBlocks)), /unexpected family/);
});

test('bootloader boardmap and hard guards enforce purpose, device bootloader, and chip checks', () => {
  assert.equal(bootloaderSpecForTarget('promicro_uf2/nrf52840/spi')?.board, 'slimenrf_promicro');
  assert.equal(bootloaderSpecForTarget('promicro_uf2/nrf52840')?.board, 'slimenrf_promicro');
  assert.equal(bootloaderSpecForTarget('sk_cheesecake_recv33/nrf52833/uf2')?.board, 'slimenrf_receiver_cheesecake_r33');
  assert.equal(matchBootloaderAssetBoard('update-slimenrf_promicro_bootloader-0.11.3-slimenrf_nosd.uf2'), 'slimenrf_promicro');

  const blParsed = {
    isBootloader: true,
    bootloaderChip: 'nrf52840',
    bootloaderBoardId: 'nRF52840-SlimeNRFTracker-ProMicro',
  };
  assert.equal(
    compareBootloaderTarget('tracker', 'promicro_uf2/nrf52840/spi', [{ bootloader: 'adafruit_uf2' }], blParsed).code,
    'bl-exact',
  );
  // Non-Adafruit bootloader is a hard error.
  const openDfu = compareBootloaderTarget('receiver', 'promicro_uf2/nrf52840', [{ bootloader: 'nrf5_opendfu' }], blParsed);
  assert.equal(openDfu.code, 'bootloader-unsupported');
  assert.equal(openDfu.hard, true);
  // Chip mismatch is a hard error.
  const chipBad = compareBootloaderTarget('receiver', 'sk_cheesecake_recv33/nrf52833/uf2', [{ bootloader: 'adafruit_uf2' }], blParsed);
  assert.equal(chipBad.code, 'chip-mismatch');
  assert.equal(chipBad.hard, true);
});

async function makeApp({ developerMode = false } = {}) {
  const source = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  const start = source.indexOf("Alpine.data('otaApp',");
  const end = source.indexOf('\n}));', start) + '\n}));'.length;
  const store = { files: [] };
  let app;
  runInNewContext(source.slice(start, end), {
    Alpine: {
      data: (_name, factory) => { app = factory(); },
      store: () => store,
    },
    navigator: {}, window: {}, localStorage: { getItem: () => null },
    setTimeout, clearTimeout,
    bootloaderSpecForTarget, compareBootloaderTarget, compareFirmwareTarget,
    firmwareTargetKey, matchBootloaderAssetBoard,
    isDeveloperMode: () => developerMode,
    formatDate: () => '', formatSize: () => '',
  });
  return { app, store };
}

test('developerMode cannot bypass bootloader purpose/chip/device guards, and Serial DFU store excludes bootloaders', async () => {
  const { app, store } = await makeApp({ developerMode: true });
  app.log = () => {};
  app.connected = true;
  app.receiverInfo = {
    boardTarget: 'sk_cheesecake_recv33/nrf52833/uf2',
    bootloader: 'adafruit_uf2',
    protocolVersion: 1,
    flashBase: 0x1000,
  };
  const blFw = {
    id: 1,
    file: { name: 'update-slimenrf_promicro_bootloader-0.11.3-slimenrf_nosd.uf2' },
    raw: new ArrayBuffer(8),
    parsed: {
      data: new Uint8Array(8),
      baseAddress: 0xF4000,
      crc32: 1,
      isBootloader: true,
      bootloaderChip: 'nrf52840',
      bootloaderBoardId: 'nRF52840-SlimeNRFTracker-ProMicro',
    },
    identity: { role: 'bootloader', boardTarget: 'nRF52840-SlimeNRFTracker-ProMicro', ambiguous: false },
  };
  const appFw = {
    id: 2,
    file: { name: 'SlimeNRF_ProMicro_Receiver.uf2' },
    raw: new ArrayBuffer(8),
    parsed: { data: new Uint8Array(8), baseAddress: 0x1000, crc32: 2, isBootloader: false },
    identity: { role: 'receiver', boardTarget: 'promicro_uf2/nrf52840', ambiguous: false },
  };
  app.firmwareFiles = [blFw, appFw];
  app._syncFirmwareStore();
  assert.deepEqual(store.files.map((f) => f.id), [2]);

  const target = { key: 'receiver:sk_cheesecake_recv33/nrf52833/uf2', role: 'receiver', boardTarget: 'sk_cheesecake_recv33/nrf52833/uf2' };
  // Application mode rejects bootloader file even in developerMode.
  app.updateMode = 'application';
  assert.equal(app.mappingGuard(target, 1).code, 'purpose-mismatch');
  assert.equal(app.mappingGuard(target, 1).level, 'error');

  // Bootloader mode rejects app file and rejects nRF52840 image on nRF52833 receiver even in developerMode.
  app.updateMode = 'bootloader';
  assert.equal(app.mappingGuard(target, 2).code, 'purpose-mismatch');
  assert.equal(app.mappingGuard(target, 1).code, 'chip-mismatch');
  assert.equal(app.mappingGuard(target, 1).level, 'error');
});

test('confirmation dialog freezes the confirmed mode and firmware plan against subsequent mutations', async () => {
  const { app } = await makeApp();
  app.log = () => {};
  app.$t = (k) => k;
  app.connected = true;
  app.updateMode = 'bootloader';
  app.receiverInfo = {
    boardTarget: 'promicro_uf2/nrf52840',
    bootloader: 'adafruit_uf2',
    protocolVersion: 1,
    flashBase: 0x1000,
  };
  const blFw = {
    id: 1,
    file: { name: 'update-slimenrf_promicro_bootloader-0.11.3-slimenrf_nosd.uf2' },
    raw: new ArrayBuffer(8),
    parsed: {
      data: new Uint8Array(8),
      baseAddress: 0xF4000,
      crc32: 1,
      isBootloader: true,
      bootloaderChip: 'nrf52840',
      bootloaderBoardId: 'nRF52840-SlimeNRFTracker-ProMicro',
    },
    identity: { role: 'bootloader', boardTarget: 'nRF52840-SlimeNRFTracker-ProMicro', ambiguous: false },
  };
  app.firmwareFiles = [blFw];
  app.firmwareMapping = { 'receiver:promicro_uf2/nrf52840': 1 };

  app.requestUpdate();
  assert.ok(app.updateConfirmation);
  assert.equal(app.updateConfirmation.mode, 'bootloader');
  assert.equal(app.updateConfirmation.firmwareByTarget['receiver:promicro_uf2/nrf52840'], blFw);

  // Mutating mode & mapping while dialog is open must not alter the frozen plan passed to startUpdate.
  let capturedPlan = null;
  app.startUpdate = (plan) => { capturedPlan = plan; };
  app.updateMode = 'application';
  app.firmwareMapping = {};
  app.confirmUpdate();
  assert.equal(capturedPlan.mode, 'bootloader');
  assert.equal(capturedPlan.firmwareByTarget['receiver:promicro_uf2/nrf52840'], blFw);
});

test('bootloader UF2/HEX strictness: missing blocks, large nRF52840 app, HEX EOF/UICR, Reset_Handler', () => {
  const bl = buildBootloaderImage();
  const blocks = [{ addr: 0x0, payload: new Uint8Array(256) }];
  for (let off = 0; off < bl.length; off += 256) {
    blocks.push({ addr: 0xF4000 + off, payload: bl.subarray(off, Math.min(bl.length, off + 256)) });
  }
  const fullUf2 = new Uint8Array(makeUf2Buffer(blocks));

  // Missing middle UF2 block with original numBlocks must fail.
  const dropped = new Uint8Array(fullUf2.length - 512);
  dropped.set(fullUf2.subarray(0, 512 * 5), 0);
  dropped.set(fullUf2.subarray(512 * 6), 512 * 5);
  assert.throws(() => parseUF2(dropped.buffer), /block count mismatch/);

  // Duplicate blockNo must fail.
  const dup = new Uint8Array(fullUf2);
  new DataView(dup.buffer).setUint32(512 * 2 + 20, 1, true);
  assert.throws(() => parseUF2(dup.buffer), /duplicate blockNo/);

  // Large nRF52840 Application spanning 0x27000..0x80000 (crossing nRF52833 BL window 0x74000) stays Application.
  const appUf2 = parseUF2(makeUf2Buffer([
    { addr: 0x27000, payload: new Uint8Array(256).fill(0x11), family: UF2_FAMILY_NRF52840 },
    { addr: 0x74000, payload: new Uint8Array(256).fill(0x22), family: UF2_FAMILY_NRF52840 },
    { addr: 0x80000, payload: new Uint8Array(256).fill(0x33), family: UF2_FAMILY_NRF52840 },
  ]));
  assert.equal(appUf2.isBootloader, false);
  assert.equal(appUf2.baseAddress, 0x27000);

  const appHex = parseHex(makeHexText([
    { addr: 0x27000, data: new Uint8Array(32).fill(0xAA) },
    { addr: 0x74000, data: new Uint8Array(32).fill(0xBB) },
  ]));
  assert.equal(appHex.isBootloader, false);
  assert.equal(appHex.baseAddress, 0x27000);

  // HEX missing EOF, data after EOF, malformed record, conflicting MBR, extra UICR byte rejected.
  const validHex = makeHexText([{ addr: 0xF4000, data: bl }]);
  assert.throws(() => parseHex(validHex.replace(':00000001FF\n', '')), /EOF/);
  assert.throws(() => parseHex(validHex + ':02000004000FF0\n'), /after Intel HEX EOF/);
  assert.throws(() => parseHex('garbage line\n' + validHex), /missing leading/);
  assert.throws(() => parseHex(makeHexText([
    { addr: 0x0, data: new Uint8Array(16).fill(0x11) },
    { addr: 0x0, data: new Uint8Array(16).fill(0x22) },
    { addr: 0xF4000, data: bl },
  ])), /Conflicting overlapping MBR/);
  assert.throws(() => parseHex(makeHexText([
    { addr: 0xF4000, data: bl },
    { addr: 0x10001200, data: new Uint8Array([0x12, 0x34, 0x56, 0x78]) },
  ])), /unexpected non-erased UICR/);

  // Reset_Handler pointing to MSP vector or erased first halfword rejected.
  const badReset = new Uint8Array(bl);
  new DataView(badReset.buffer).setUint32(4, 0xF4001, true);
  assert.throws(() => parseHex(makeHexText([{ addr: 0xF4000, data: badReset }])), /Reset_Handler/);
  const badHalfword = new Uint8Array(bl);
  new DataView(badHalfword.buffer).setUint32(0x200, 0xBF00FFFF, true);
  assert.throws(() => parseHex(makeHexText([{ addr: 0xF4000, data: badHalfword }])), /erased or missing/);
});

test('ProMicro unidirectional check, unknown chip hard block, session-bound confirm, mode switch cleanup, and parallel=1', async () => {
  // ProMicro reverse nicenano is rejected as board mismatch.
  const nicenano = {
    isBootloader: true,
    bootloaderChip: 'nrf52840',
    bootloaderBoardId: 'nRF52840-nicenano',
  };
  assert.equal(
    compareBootloaderTarget('tracker', 'promicro_uf2/nrf52840/spi', [{ bootloader: 'adafruit_uf2' }], nicenano).code,
    'bl-board-mismatch',
  );

  // Unknown chip returns hard error even in developerMode.
  const unknownChip = compareBootloaderTarget('tracker', 'custom_board_no_soc', [{ bootloader: 'adafruit_uf2' }], nicenano);
  assert.equal(unknownChip.code, 'chip-unknown');
  assert.equal(unknownChip.hard, true);

  const { app } = await makeApp({ developerMode: true });
  app.log = () => {};
  app.$t = (k) => k;
  app.connected = true;
  const sessionA = { id: 'A' };
  const deviceA = { id: 'devA', removeEventListener: () => {} };
  app._session = sessionA;
  app.selectedDevice = deviceA;
  app.updateMode = 'bootloader';
  app.receiverInfo = {
    boardTarget: 'promicro_uf2/nrf52840',
    bootloader: 'adafruit_uf2',
    protocolVersion: 1,
    flashBase: 0x1000,
  };
  const blFw = {
    id: 1,
    file: { name: 'update-slimenrf_promicro_bootloader-0.11.3-slimenrf_nosd.uf2' },
    raw: new ArrayBuffer(8),
    parsed: {
      data: new Uint8Array(8),
      baseAddress: 0xF4000,
      crc32: 1,
      isBootloader: true,
      bootloaderChip: 'nrf52840',
      bootloaderBoardId: 'nRF52840-SlimeNRFTracker-ProMicro',
    },
    identity: { role: 'bootloader', boardTarget: 'nRF52840-SlimeNRFTracker-ProMicro', ambiguous: false },
  };
  app.firmwareFiles = [blFw];
  app.firmwareMapping = { 'receiver:promicro_uf2/nrf52840': 1 };

  // Confirmation bound to session/device: swapping device invalidates confirmation.
  app.requestUpdate();
  assert.ok(app.updateConfirmation);
  app._session = { id: 'B' };
  app.selectedDevice = { id: 'devB', removeEventListener: () => {} };
  let started = false;
  app.startUpdate = () => { started = true; };
  app.confirmUpdate();
  assert.equal(started, false);

  // _stopMonitoring clears updateConfirmation.
  app.requestUpdate();
  assert.ok(app.updateConfirmation);
  app._stopMonitoring();
  assert.equal(app.updateConfirmation, null);

  // setUpdateMode clears previous selections, results, statuses, and batchInfo.
  app.selectedTrackers = { 0: true };
  app.updateSuccess = false;
  app.receiverUpdateResult = 'failed';
  app.trackerStatuses = { 0: 'Error' };
  app.batchInfo = { current: 1, total: 2, trackerIds: [0] };
  app.setUpdateMode('application');
  assert.equal(Object.keys(app.selectedTrackers).length, 0);
  assert.equal(app.updateSuccess, null);
  assert.equal(app.receiverUpdateResult, null);
  assert.equal(Object.keys(app.trackerStatuses).length, 0);
  assert.equal(app.batchInfo.current, 0);
  assert.equal(app.batchInfo.total, 0);
  assert.equal(app.batchInfo.trackerIds.length, 0);

  // OTASession.performUpdate enforces parallel=1 for bootloader images.
  const fakeDevice = new EventTarget();
  const otaSession = new OTASession(fakeDevice);
  await assert.rejects(
    () => otaSession.performUpdate([0, 1], blFw.parsed, 'promicro_uf2/nrf52840/spi'),
    /one tracker at a time/,
  );
  otaSession.destroy();
});
