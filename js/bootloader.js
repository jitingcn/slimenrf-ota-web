import { crc32 } from './crc32.js';

export const UF2_FAMILY_NRF52840 = 0xADA52840;
export const UF2_FAMILY_NRF52833 = 0x621E937A;
export const UF2_FAMILY_BOOTLOADER_UPDATE = 0xD663823C;

const BL_IMAGE_MAX_SIZE = 0x0000A000;
const BL_CONFIG_OFFSET  = 0x00009800;
const BL_CONFIG_SIZE    = 0x00000800;
const BL_MBR_SIZE       = 0x00001000;
const BL_UICR_START     = 0x10001000;
const BL_UICR_END       = 0x10002000;
const BL_UICR_NRFFW0    = 0x10001014;
const BL_UICR_NRFFW1    = 0x10001018;

const CF2_MAGIC0     = 0x1E9E10F1;
const CF2_MAGIC1     = 0x20227A79;
const CF2_KEY_FLASH  = 204;
const CF2_KEY_RAM    = 205;
const CF2_KEY_BOARD  = 208;
const CF2_KEY_FAMILY = 209;

export const BL_LAYOUTS = {
  0x000F4000: {
    chip: 'nrf52840',
    configAddr: 0x000FD800,
    mbrParams: 0x000FE000,
    settingsAddr: 0x000FF000,
    flashBytes: 0x00100000,
    ramStart: 0x20008000,
    ramBytes: 0x00040000,
    ramEnd: 0x20040000,
    uf2Family: UF2_FAMILY_NRF52840,
  },
  0x00074000: {
    chip: 'nrf52833',
    configAddr: 0x0007D800,
    mbrParams: 0x0007E000,
    settingsAddr: 0x0007F000,
    flashBytes: 0x00080000,
    ramStart: 0x20008000,
    ramBytes: 0x00020000,
    ramEnd: 0x20020000,
    uf2Family: UF2_FAMILY_NRF52833,
  },
};

const asciiDecoder = new TextDecoder('ascii');
const BOARD_ID_PREFIX = new TextEncoder().encode('Board-ID: ');
const VERSION_PREFIX = new TextEncoder().encode('UF2 Bootloader ');

function findBytes(haystack, needle, from = 0) {
  outer:
  for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function extractBoardId(codeRegion) {
  const found = [];
  let pos = 0;
  while (true) {
    const idx = findBytes(codeRegion, BOARD_ID_PREFIX, pos);
    if (idx < 0) break;
    const start = idx + BOARD_ID_PREFIX.length;
    let end = start;
    while (end < codeRegion.length && codeRegion[end] !== 0x0D && codeRegion[end] !== 0x0A) {
      const ch = codeRegion[end];
      if (ch < 0x21 || ch > 0x7E) {
        throw new Error('Invalid non-ASCII byte in bootloader Board-ID string');
      }
      end++;
    }
    if (end + 1 >= codeRegion.length || codeRegion[end] !== 0x0D || codeRegion[end + 1] !== 0x0A) {
      throw new Error('Unterminated Board-ID string in bootloader image');
    }
    const len = end - start;
    if (len === 0 || len >= 64) {
      throw new Error('Invalid Board-ID length in bootloader image');
    }
    found.push(asciiDecoder.decode(codeRegion.subarray(start, end)));
    pos = end + 2;
  }
  if (found.length !== 1) {
    throw new Error(`Expected exactly 1 Board-ID in bootloader image, found ${found.length}`);
  }
  return found[0];
}

function extractBootloaderVersion(codeRegion) {
  const idx = findBytes(codeRegion, VERSION_PREFIX, 0);
  if (idx < 0) return '';
  const start = idx + VERSION_PREFIX.length;
  let end = start;
  while (end + 1 < codeRegion.length && !(codeRegion[end] === 0x0D && codeRegion[end + 1] === 0x0A)) {
    const ch = codeRegion[end];
    if (ch < 0x20 || ch > 0x7E || end - start > 64) return '';
    end++;
  }
  if (end + 1 >= codeRegion.length || codeRegion[end] !== 0x0D || codeRegion[end + 1] !== 0x0A) {
    return '';
  }
  return asciiDecoder.decode(codeRegion.subarray(start, end)).trim();
}

export function hexSegmentsIndicateBootloader(segments) {
  let minFlash = null;
  for (const { addr, payload } of segments) {
    if (!payload.length) continue;
    const end = addr + payload.length;
    if (addr < BL_UICR_END && end > BL_UICR_START) return true;
    if (end <= BL_MBR_SIZE) continue;
    if (addr < 0x000F4000 + BL_IMAGE_MAX_SIZE && end > 0x000F4000) return true;
    if (minFlash === null || addr < minFlash) minFlash = addr;
  }
  if (minFlash === null) return false;
  for (const startStr of Object.keys(BL_LAYOUTS)) {
    const blStart = Number(startStr);
    if (minFlash >= blStart && minFlash < blStart + BL_IMAGE_MAX_SIZE) return true;
  }
  return false;
}

export function uf2BlocksIndicateBootloader(allBlocks) {
  for (const { addr, payload, flags, family } of allBlocks) {
    if (!payload.length) continue;
    const end = addr + payload.length;
    if ((flags & 0x00002000) && family === UF2_FAMILY_BOOTLOADER_UPDATE) return true;
    if (addr < BL_UICR_END && end > BL_UICR_START) return true;
    if (addr < 0x000F4000 + BL_IMAGE_MAX_SIZE && end > 0x000F4000) return true;
    if ((flags & 0x00002000) && family === UF2_FAMILY_NRF52833 &&
        addr < 0x00074000 + BL_IMAGE_MAX_SIZE && end > 0x00074000) {
      return true;
    }
  }
  return false;
}

export function parseAndValidateBootloaderSegments(segments, extraMeta = {}) {
  if (!segments || segments.length === 0) {
    throw new Error('Bootloader image contains no data');
  }

  const blStartsHit = new Set();
  const blSegments = [];
  const mbrBytes = new Map();
  const uicrBytes = new Map();

  for (const { addr, payload } of segments) {
    if (!payload.length) continue;
    const end = addr + payload.length;
    if (end <= BL_MBR_SIZE) {
      for (let i = 0; i < payload.length; i++) {
        const pos = addr + i;
        if (mbrBytes.has(pos) && mbrBytes.get(pos) !== payload[i]) {
          throw new Error(`Conflicting overlapping MBR byte at 0x${pos.toString(16)}`);
        }
        mbrBytes.set(pos, payload[i]);
      }
      continue;
    }
    if (addr >= BL_UICR_START && end <= BL_UICR_END) {
      for (let i = 0; i < payload.length; i++) {
        const pos = addr + i;
        if (uicrBytes.has(pos) && uicrBytes.get(pos) !== payload[i]) {
          throw new Error(`Conflicting overlapping UICR byte at 0x${pos.toString(16)}`);
        }
        uicrBytes.set(pos, payload[i]);
      }
      continue;
    }

    let matchedStart = null;
    for (const startStr of Object.keys(BL_LAYOUTS)) {
      const blStart = Number(startStr);
      if (addr >= blStart && end <= blStart + BL_IMAGE_MAX_SIZE) {
        matchedStart = blStart;
        break;
      }
    }
    if (matchedStart !== null) {
      blStartsHit.add(matchedStart);
      blSegments.push({ addr, payload });
      continue;
    }

    throw new Error(
      `Bootloader image contains unsupported flash range 0x${addr.toString(16)}..0x${end.toString(16)} ` +
      '(use bootloader-only update-*_nosd.uf2 or *_nosd.hex without SoftDevice/application data)'
    );
  }

  if (blStartsHit.size !== 1) {
    throw new Error('Bootloader image must target exactly one nRF52840 or nRF52833 bootloader region');
  }

  const blStart = [...blStartsHit][0];
  const layout = BL_LAYOUTS[blStart];

  for (const [pos, val] of uicrBytes.entries()) {
    const inNrffw0 = pos >= BL_UICR_NRFFW0 && pos < BL_UICR_NRFFW0 + 4;
    const inNrffw1 = pos >= BL_UICR_NRFFW1 && pos < BL_UICR_NRFFW1 + 4;
    if (!inNrffw0 && !inNrffw1 && val !== 0xFF) {
      throw new Error(`Bootloader image contains unexpected non-erased UICR byte 0x${val.toString(16)} at 0x${pos.toString(16)}`);
    }
  }

  for (const [regAddr, expected, name] of [
    [BL_UICR_NRFFW0, blStart, 'NRFFW[0] (bootloader start)'],
    [BL_UICR_NRFFW1, layout.mbrParams, 'NRFFW[1] (MBR params)'],
  ]) {
    let present = 0;
    for (let i = 0; i < 4; i++) {
      if (uicrBytes.has(regAddr + i)) present++;
    }
    if (present > 0) {
      if (present !== 4) throw new Error(`Partial UICR ${name} record in bootloader image`);
      const val = (
        uicrBytes.get(regAddr) |
        (uicrBytes.get(regAddr + 1) << 8) |
        (uicrBytes.get(regAddr + 2) << 16) |
        (uicrBytes.get(regAddr + 3) << 24)
      ) >>> 0;
      if (val !== expected) {
        throw new Error(`Bootloader UICR ${name} mismatch: 0x${val.toString(16)} != 0x${expected.toString(16)}`);
      }
    }
  }

  blSegments.sort((a, b) => a.addr - b.addr);
  if (blSegments[0].addr !== blStart) {
    throw new Error(
      `Bootloader image must start at 0x${blStart.toString(16)} (got 0x${blSegments[0].addr.toString(16)})`
    );
  }
  let maxEnd = blStart;
  for (const seg of blSegments) {
    const segEnd = seg.addr + seg.payload.length;
    if (segEnd > maxEnd) maxEnd = segEnd;
  }
  const imageSize = maxEnd - blStart;
  if (imageSize < BL_CONFIG_OFFSET + 16 || imageSize > BL_IMAGE_MAX_SIZE) {
    throw new Error(`Bootloader image size ${imageSize} out of range (${BL_CONFIG_OFFSET + 16}..${BL_IMAGE_MAX_SIZE})`);
  }

  const image = new Uint8Array(imageSize).fill(0xFF);
  const written = new Uint8Array(imageSize);
  for (const { addr, payload } of blSegments) {
    const offset = addr - blStart;
    for (let i = 0; i < payload.length; i++) {
      const pos = offset + i;
      if (written[pos] && image[pos] !== payload[i]) {
        throw new Error(`Conflicting overlapping bootloader byte at 0x${(blStart + pos).toString(16)}`);
      }
      image[pos] = payload[i];
      written[pos] = 1;
    }
  }

  const isCovered = (start, len) => {
    if (start < 0 || start + len > written.length) return false;
    for (let i = start; i < start + len; i++) {
      if (!written[i]) return false;
    }
    return true;
  };

  if (!isCovered(0, 8)) {
    throw new Error('Bootloader vector table (MSP/Reset_Handler) is incomplete');
  }
  const dv = new DataView(image.buffer);
  const msp = dv.getUint32(0, true);
  const reset = dv.getUint32(4, true);
  if (msp <= layout.ramStart || msp > layout.ramEnd || (msp & 3) !== 0 || (reset & 1) === 0) {
    throw new Error(`Invalid bootloader vector table (MSP=0x${msp.toString(16)}, Reset=0x${reset.toString(16)})`);
  }
  const resetPc = (reset & ~1) >>> 0;
  if (resetPc < blStart + 8 || resetPc > layout.configAddr - 4) {
    throw new Error(`Bootloader Reset_Handler 0x${reset.toString(16)} outside code region`);
  }
  const resetOff = resetPc - blStart;
  if (
    resetOff > imageSize - 4 ||
    !isCovered(resetOff, 4) ||
    dv.getUint16(resetOff, true) === 0xFFFF ||
    dv.getUint32(resetOff, true) === 0xFFFFFFFF
  ) {
    throw new Error('Bootloader Reset_Handler points to erased or missing flash');
  }

  if (!isCovered(BL_CONFIG_OFFSET, 16)) {
    throw new Error('Bootloader CF2 config header is incomplete');
  }
  const magic0 = dv.getUint32(BL_CONFIG_OFFSET, true);
  const magic1 = dv.getUint32(BL_CONFIG_OFFSET + 4, true);
  const used = dv.getUint32(BL_CONFIG_OFFSET + 8, true);
  const total = dv.getUint32(BL_CONFIG_OFFSET + 12, true);
  const maxEntries = (BL_CONFIG_SIZE - 16) / 8;
  if (magic0 !== CF2_MAGIC0 || magic1 !== CF2_MAGIC1) {
    throw new Error('Bootloader CF2 config header magic mismatch');
  }
  if (used === 0 || used > total || total > maxEntries) {
    throw new Error(`Invalid bootloader CF2 entry counts (used=${used}, total=${total})`);
  }
  if (BL_CONFIG_OFFSET + 16 + used * 8 > imageSize) {
    throw new Error('Bootloader CF2 config table truncated');
  }
  if (!isCovered(BL_CONFIG_OFFSET + 16, used * 8)) {
    throw new Error('Bootloader CF2 config entries contain missing bytes');
  }

  const cf2 = new Map();
  for (let i = 0; i < used; i++) {
    const key = dv.getUint32(BL_CONFIG_OFFSET + 16 + i * 8, true);
    const val = dv.getUint32(BL_CONFIG_OFFSET + 20 + i * 8, true);
    if (key === CF2_KEY_FLASH || key === CF2_KEY_RAM || key === CF2_KEY_BOARD || key === CF2_KEY_FAMILY) {
      if (cf2.has(key)) throw new Error(`Duplicate bootloader CF2 key ${key}`);
      cf2.set(key, val);
    }
  }
  if (!cf2.has(CF2_KEY_FLASH) || !cf2.has(CF2_KEY_RAM) || !cf2.has(CF2_KEY_BOARD) || !cf2.has(CF2_KEY_FAMILY)) {
    throw new Error('Bootloader CF2 config table missing required keys');
  }
  if (
    cf2.get(CF2_KEY_FLASH) !== layout.flashBytes ||
    cf2.get(CF2_KEY_RAM) !== layout.ramBytes ||
    cf2.get(CF2_KEY_FAMILY) !== layout.uf2Family ||
    cf2.get(CF2_KEY_BOARD) === 0 ||
    cf2.get(CF2_KEY_BOARD) === 0xFFFFFFFF
  ) {
    throw new Error('Bootloader CF2 hardware parameters do not match chip layout');
  }

  const codeRegion = image.subarray(0, BL_CONFIG_OFFSET);
  const bootloaderBoardId = extractBoardId(codeRegion);
  const bootloaderVersion = extractBootloaderVersion(codeRegion);

  return {
    data: image,
    baseAddress: blStart,
    crc32: crc32(image),
    isBootloader: true,
    bootloaderBoardId,
    bootloaderVersion,
    bootloaderChip: layout.chip,
    ...extraMeta,
  };
}
