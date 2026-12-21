import { crc32 } from './crc32.js';
import {
  hexSegmentsIndicateBootloader,
  parseAndValidateBootloaderSegments,
} from './bootloader.js';

/**
 * Parse an Intel HEX file and extract the contiguous application or bootloader image.
 *
 * Supports record types:
 *  00 - Data
 *  01 - End Of File
 *  02 - Extended Segment Address
 *  04 - Extended Linear Address
 */
export function parseHex(text, flashOffset = 0x1000) {
  const lines = text.split(/\r?\n/);
  const allRecords = [];
  let baseAddr = 0;
  let totalRecords = 0;
  let eofSeen = false;

  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const line = lines[lineNo].trim();
    if (!line) continue;
    if (eofSeen) {
      throw new Error(`Line ${lineNo + 1}: unexpected data after Intel HEX EOF record`);
    }
    if (line[0] !== ':') {
      throw new Error(`Line ${lineNo + 1}: invalid Intel HEX record (missing leading ':')`);
    }

    // Parse Intel HEX record: :LLAAAATT[DD...]CC
    const hex = line.slice(1);
    if (hex.length < 10 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new Error(`Line ${lineNo + 1}: malformed Intel HEX record`);
    }

    const raw = new Uint8Array(hex.length / 2);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }

    const byteCount = raw[0];
    if (raw.length !== 5 + byteCount) {
      throw new Error(`Line ${lineNo + 1}: record length mismatch`);
    }
    const address = (raw[1] << 8) | raw[2];
    const recType = raw[3];
    const data = raw.slice(4, 4 + byteCount);
    const checksum = raw[4 + byteCount];

    // Verify checksum
    let sum = 0;
    for (let i = 0; i < 4 + byteCount; i++) sum += raw[i];
    const expected = (~sum + 1) & 0xFF;
    if (checksum !== expected) {
      throw new Error(
        `Line ${lineNo + 1}: checksum mismatch (got 0x${checksum.toString(16).padStart(2, '0')}, expected 0x${expected.toString(16).padStart(2, '0')})`
      );
    }

    totalRecords++;

    if (recType === 0x00) {
      const fullAddr = (baseAddr + address) >>> 0;
      allRecords.push({ addr: fullAddr, payload: data });
    } else if (recType === 0x01) {
      if (byteCount !== 0) throw new Error(`Line ${lineNo + 1}: invalid EOF record length`);
      eofSeen = true;
    } else if (recType === 0x02) {
      if (byteCount !== 2) throw new Error(`Line ${lineNo + 1}: invalid extended segment record`);
      baseAddr = (((data[0] << 8) | data[1]) << 4) >>> 0;
    } else if (recType === 0x04) {
      if (byteCount !== 2) throw new Error(`Line ${lineNo + 1}: invalid extended linear record`);
      baseAddr = (((data[0] << 8) | data[1]) << 16) >>> 0;
    } else if (recType === 0x03 || recType === 0x05) {
      if (byteCount !== 4) throw new Error(`Line ${lineNo + 1}: invalid start address record`);
    } else {
      throw new Error(`Line ${lineNo + 1}: unsupported Intel HEX record type 0x${recType.toString(16)}`);
    }
  }

  if (!eofSeen) {
    throw new Error('Intel HEX file is missing an EOF record (:00000001FF)');
  }

  if (hexSegmentsIndicateBootloader(allRecords)) {
    return parseAndValidateBootloaderSegments(allRecords, {
      totalRecords,
      appRecords: allRecords.length,
    });
  }

  const records = allRecords.filter((r) => r.addr >= flashOffset);
  if (records.length === 0) {
    throw new Error('No application data found in HEX file');
  }

  records.sort((a, b) => a.addr - b.addr);
  const base = records[0].addr;
  const end = records[records.length - 1].addr + records[records.length - 1].payload.length;
  const imageSize = end - base;

  // Allocate and fill (0xFF for gaps — erased flash)
  const image = new Uint8Array(imageSize).fill(0xFF);
  for (const { addr, payload } of records) {
    image.set(payload, addr - base);
  }

  return {
    data: image,
    baseAddress: base,
    crc32: crc32(image),
    totalRecords,
    appRecords: records.length,
    isBootloader: false,
  };
}
