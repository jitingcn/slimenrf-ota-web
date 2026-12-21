// Board target ↔ firmware filename mapping for auto-detection.
//
// Data sources (pre-computed, updated 2025-06):
//   1. /mnt/d/uf2 flasher/config.yaml — local flasher config
//   2. jitingcn/SlimeVR-Tracker-nRF workflow.yml — CI build matrix (tracker)
//   3. jitingcn/SlimeVR-Tracker-nRF-Receiver workflow.yml — CI build matrix (receiver)
//   4. Shine-Bright-Meow/SlimeNRF-Firmware-CI boards.matrix.json — community CI
//
// Static maps updated from these sources. Online fetch refreshes at runtime.

// ── Static Tracker Map ──────────────────────────────────────────────
// boardTarget → [filename patterns (case-insensitive substring match)]
// When multiple patterns match, the longest (most specific) pattern wins.

const STATIC_MAP = {
  // ── Styria ────────────────────────────────────────────────────
  'styria_mini_uf2/nrf52840/spi': [
    'Styria_Mini_Tracker',       // workflow.yml
    'styria_mini_zephyr_spi',    // config.yaml
  ],

  // ── ProMicro StackedSmol ──────────────────────────────────────
  'promicro_uf2/nrf52840/spi': [
    'StackedSmol_Tracker_SPI',        // workflow.yml (non-SD)
    'Mag_SPI_StackedSmol_JitingCat',  // boards.matrix.json
    'Mag_SPI_StackedSmol',            // boards.matrix.json (short)
    'Tracker_SPI_StackedSmol',        // config.yaml
  ],
  'promicro_uf2/nrf52840/i2c': [
    'StackedSmol_Tracker_I2C',        // workflow.yml
    'Mag_I2C_StackedSmol_JitingCat',  // boards.matrix.json
    'Mag_I2C_StackedSmol',            // boards.matrix.json (short)
    'Tracker_I2C_StackedSmol',        // config.yaml
  ],

  // ── ProMicro Default ──────────────────────────────────────────
  'promicro_uf2/nrf52840/default_spi': [
    'ProMicro_Tracker_SPI',        // workflow.yml
    'Mag_SPI_ProMicro_JitingCat',  // boards.matrix.json
    'Mag_SPI_ProMicro',            // boards.matrix.json (short)
    'Tracker_DefaultSPI',          // config.yaml
  ],
  'promicro_uf2/nrf52840/default_i2c': [
    'ProMicro_Tracker_I2C',        // workflow.yml
    'Mag_I2C_ProMicro_JitingCat',  // boards.matrix.json
    'Mag_I2C_ProMicro',            // boards.matrix.json (short)
    'Tracker_DefaultI2C',          // config.yaml
  ],

  // ── ProMicro Special Variants ─────────────────────────────────
  'promicro_uf2/nrf52840/chrysalis': [
    'Chrysalis_Tracker',              // workflow.yml
    'Mag_Chrysalis_ProMicro_JitingCat', // boards.matrix.json
    'Chrysalis',                      // generic match
  ],
  'promicro_uf2/nrf52840/lwkj_icm45v1': [
    'LWKJ_ICM45V1',  // config.yaml
  ],
  'promicro_uf2/nrf52840/bao': [
    'Tracker_Bao_JitingCat',  // boards.matrix.json
    'Tracker_Bao',
  ],
  'promicro_uf2/nrf52840/smspi': [
    'smSPI',  // boards.matrix.json combined naming
  ],

  // ── FoxSnack ──────────────────────────────────────────────────
  'foxsnacklite_uf2/nrf52840': [
    'FoxSnackLite_Tracker',  // workflow.yml
    'FoxSnackLite',          // config.yaml
    'foxlite_tracker',       // config.yaml
  ],

  // ── Mochi ─────────────────────────────────────────────────────
  'mochi_uf2/nrf52833': [
    'Mochi_Tracker',                  // workflow.yml
    'Tracker_Mag_Mochi_JitingCat',    // boards.matrix.json
    'mochi_tracker',                  // config.yaml
  ],

  // ── Aero ──────────────────────────────────────────────────────
  'aero_tracker_uf2/nrf52840': [
    'Aero_Tracker',   // workflow.yml
    'aero_tracker',   // config.yaml
  ],
  'aero_pro_uf2/nrf52840': [
    'Aero_Tracker_Pro',  // workflow.yml
  ],


  // ── XIAO nRF54L ───────────────────────────────────────────────
  'xiao_nrf54lm20a/nrf54lm20a/cpuapp/sense': [
    'SlimeNRF_XIAO_nRF54LM20A_Sense_Tracker',  // workflow.yml
  ],
  'xiao_nrf54lm20a/nrf54lm20a/cpuapp': [
    'SlimeNRF_XIAO_nRF54LM20A_Tracker',  // workflow.yml
  ],

  // ── XIAO (sense MUST be before generic xiao) ──────────────────
  'xiao_ble/nrf52840/sense': [
    'XIAO_Sense_Tracker',  // workflow.yml
  ],
  'xiao_ble/nrf52840': [
    'XIAO_Tracker',  // workflow.yml
  ],

  // ── Dawn ──────────────────────────────────────────────────────
  'dawn_tracker_mini_uf2/nrf52833': [
    'Dawn_Tracker_Mini',  // workflow.yml
  ],

  // ── Kawazu ────────────────────────────────────────────────────
  'kawazu_uf2/nrf52833': [
    'Kawazu_Tracker',           // workflow.yml
    'Tracker_Kawazu_JitingCat', // boards.matrix.json
  ],

  // ── Miro ──────────────────────────────────────────────────────
  'miro_uf2/nrf52833': [
    'Miro_Tracker',  // workflow.yml
  ],

  // ── NiNi ──────────────────────────────────────────────────────
  'nini_slimevr_mag_uf2/nrf52833': [
    'NiNi_SlimeVR_MAG',  // workflow.yml
  ],
  // ── Other current workflow targets ─────────────────────────────
  'nekonya_tracker_uf2/nrf52833': [
    'nekonya_tracker_uf2',  // workflow.yml
  ],
  'estmini_uf2/nrf52840': [
    'Estmini_Tracker',  // workflow.yml
  ],
  'paper_smol_v1_uf2/nrf52833': [
    'paper_smol_v1_uf2',  // workflow.yml
  ],


  // ── R3 ────────────────────────────────────────────────────────
  'slimenrf_r3/nrf52840/uf2': [
    'R3_Tracker',  // boards.matrix.json combined naming
  ],
};

// ── Static Receiver Map ────────────────────────────────────────────
// Same structure: boardTarget → [filename patterns]

const RECEIVER_STATIC_MAP = {
  // ── Styria ────────────────────────────────────────────────────
  'styria_r1_uf2/nrf52840': ['Styria_R1_Receiver', 'styria_receiver_r1'],
  // ── AeroRX ────────────────────────────────────────────────────
  'aerorx_r1_uf2/nrf52840': ['AeroRX_R1_Receiver', 'aerorx_receiver_r1'],
  // ── ProMicro ──────────────────────────────────────────────────
  'promicro_uf2/nrf52840': ['ProMicro_Receiver', 'promicro-receiver', 'promicro_receiver'],
  // ── HolyIoT ───────────────────────────────────────────────────
  'holyiot_21017/nrf52840': ['Holyiot_Dongle_Receiver', 'holyiot_receiver'],
  // ── Nordic / eByte Dongle ─────────────────────────────────────
  'nrf52840dongle/nrf52840': ['Nordic_eByte_Dongle_Receiver', 'dongle_receiver'],
  // ── Seeed XIAO ────────────────────────────────────────────────
  'xiao_ble/nrf52840': ['XIAO_Receiver'],
  // ── etee ──────────────────────────────────────────────────────
  'etee_dongle_uf2/nrf52840': ['etee_Receiver'],
  // ── nRF52840 DK ───────────────────────────────────────────────
  'nrf52840dk/nrf52840': ['nRF52840dk_Receiver'],
};

// ── Static Bootloader Board Map ─────────────────────────────────────
// Explicit many-to-one mapping from Zephyr boardTarget (or board/soc prefix)
// to Adafruit_nRF52_Bootloader board directory and accepted UF2 Board-IDs.
const BOOTLOADER_BOARD_MAP = {
  'promicro_uf2/nrf52840': {
    board: 'slimenrf_promicro',
    chip: 'nrf52840',
    boardIds: ['nRF52840-SlimeNRFTracker-ProMicro'],
  },
  'styria_mini_uf2/nrf52840/spi': {
    board: 'slimenrf_tracker_styria_mini',
    chip: 'nrf52840',
    boardIds: ['slimevr-styria-mini'],
  },
  'styria_r1_uf2/nrf52840': {
    board: 'slimenrf_receiver_styria_r1',
    chip: 'nrf52840',
    boardIds: ['slimevr-styria-receiver-r1'],
  },
  'aerorx_r1_uf2/nrf52840': {
    board: 'slimenrf_receiver_aerorx_r1',
    chip: 'nrf52840',
    boardIds: ['slimevr-aerorx-receiver-r1'],
  },
  'aero_tracker_uf2/nrf52840': {
    board: 'slimenrf_tracker_aerotracker',
    chip: 'nrf52840',
    boardIds: ['slimevr-tracker-aerotracker'],
  },
  'foxsnacklite_uf2/nrf52840': {
    board: 'foxsnacklitev2_nrf52840',
    chip: 'nrf52840',
    boardIds: ['FoxSnackLite-v2'],
  },
  'foxsnacklitev3_uf2/nrf52840': {
    board: 'foxsnackv3_nrf52840',
    chip: 'nrf52840',
    boardIds: ['FoxSnack-v3'],
  },
  'foxdongleneo_uf2/nrf52840': {
    board: 'foxdongleneo_nrf52840',
    chip: 'nrf52840',
    boardIds: ['FoxDongleNEO-v1'],
  },
  'etee_dongle_uf2/nrf52840': {
    board: 'slimenrf_receiver_eteedongle',
    chip: 'nrf52840',
    boardIds: ['nRF52840-SlimeNRFReceiver-eteeDongle'],
  },
  'xiao_ble/nrf52840': {
    board: 'xiao_nrf52840_ble',
    chip: 'nrf52840',
    boardIds: ['nRF52840-SeeedXiao-v1'],
  },
  'xiao_ble/nrf52840/sense': {
    board: 'xiao_nrf52840_ble_sense',
    chip: 'nrf52840',
    boardIds: ['nRF52840-SeeedXiaoSense-v1'],
  },
  'sk_cheesecake_nrf_p00/nrf52840/uf2': {
    board: 'sk_cheesecake_nrf_p00',
    chip: 'nrf52840',
    boardIds: ['nRF52840-SK-Cheesecake-P00'],
  },
  'sk_cheesecake_nrf_p10/nrf52840/uf2': {
    board: 'sk_cheesecake_nrf_p10',
    chip: 'nrf52840',
    boardIds: ['nRF52840-SK-Cheesecake-P10'],
  },
  'sk_cheesecake_recv33/nrf52833/uf2': {
    board: 'slimenrf_receiver_cheesecake_r33',
    chip: 'nrf52833',
    boardIds: ['nRF52833-sorakage-Cheesecake-R33'],
  },
  'slimenrf_r3/nrf52840/uf2': {
    board: 'slimenrf_tracker_r3',
    chip: 'nrf52840',
    boardIds: ['nRF52840-SlimeNRFTracker-R3'],
  },
  'mochi_uf2/nrf52833': {
    board: 'mochaelec_mochi',
    chip: 'nrf52833',
    boardIds: ['mochi'],
  },
  'kawazu_uf2/nrf52833': {
    board: 'kawazu',
    chip: 'nrf52833',
    boardIds: ['Kawazu'],
  },
  'miro_uf2/nrf52833': {
    board: 'spiro_miro',
    chip: 'nrf52833',
    boardIds: ['nRF52833-spiro-miro'],
  },
};

export function bootloaderSpecForTarget(boardTarget) {
  if (!boardTarget) return null;
  if (BOOTLOADER_BOARD_MAP[boardTarget]) return BOOTLOADER_BOARD_MAP[boardTarget];
  if (boardTarget.startsWith('promicro_uf2/nrf52840/')) {
    return BOOTLOADER_BOARD_MAP['promicro_uf2/nrf52840'];
  }
  return null;
}

export function matchBootloaderAssetBoard(filename) {
  if (!filename) return null;
  const m = filename.match(/^(?:update-)?([a-z0-9_]+)_bootloader-/i);
  return m ? m[1].toLowerCase() : null;
}

export function chipFromBoardTarget(boardTarget) {
  if (!boardTarget) return null;
  if (boardTarget.includes('nrf52840')) return 'nrf52840';
  if (boardTarget.includes('nrf52833')) return 'nrf52833';
  return null;
}

/**
 * Evaluate bootloader OTA compatibility.
 * Hard checks (purpose, Adafruit UF2 bootloader, chip match) always return
 * `hard: true` so developerMode cannot bypass them.
 */
export function compareBootloaderTarget(role, boardTarget, deviceInfos, parsedBootloader) {
  if (!parsedBootloader?.isBootloader) {
    return { level: 'error', code: 'purpose-mismatch', hard: true };
  }
  const infos = Array.isArray(deviceInfos) ? deviceInfos.filter(Boolean) : (deviceInfos ? [deviceInfos] : []);
  if (infos.length > 0 && infos.some((info) => info.bootloader !== 'adafruit_uf2')) {
    return { level: 'error', code: 'bootloader-unsupported', hard: true };
  }
  const spec = bootloaderSpecForTarget(boardTarget);
  const targetChip = chipFromBoardTarget(boardTarget) || spec?.chip || null;
  if (!targetChip) {
    return { level: 'error', code: 'chip-unknown', hard: true };
  }
  if (!parsedBootloader.bootloaderChip || targetChip !== parsedBootloader.bootloaderChip) {
    return { level: 'error', code: 'chip-mismatch', hard: true, chip: parsedBootloader.bootloaderChip || 'unknown' };
  }
  if (spec) {
    if (!spec.boardIds.includes(parsedBootloader.bootloaderBoardId)) {
      return {
        level: 'error',
        code: 'bl-board-mismatch',
        hard: false,
        expected: spec.boardIds[0],
        actual: parsedBootloader.bootloaderBoardId,
      };
    }
    if (role === 'tracker' && targetChip === 'nrf52833') {
      return { level: 'warning', code: 'bl-low-flash-warning', hard: false, exactBoardMatch: true };
    }
    return { level: 'ok', code: 'bl-exact', hard: false, exactBoardMatch: true };
  }
  return { level: 'warning', code: 'bl-board-unknown', hard: false };
}

// Merged runtime maps (static + online, static has priority)
let _mergedMap = { ...STATIC_MAP };
let _mergedReceiverMap = { ...RECEIVER_STATIC_MAP };

// ── Matching ────────────────────────────────────────────────────────

/** Return the board whose longest filename pattern matches. */
function matchTargetInMap(filename, map) {
  const lower = filename.toLowerCase();
  let bestBoard = null;
  let bestPatternLength = -1;

  for (const [board, patterns] of Object.entries(map)) {
    for (const pattern of patterns) {
      const normalizedPattern = pattern.toLowerCase();
      if (normalizedPattern.length > bestPatternLength && lower.includes(normalizedPattern)) {
        bestBoard = board;
        bestPatternLength = normalizedPattern.length;
      }
    }
  }

  return bestBoard;
}

/**
 * Match a firmware filename to a tracker board target.
 * Returns the board target string or null if no match.
 */
export function matchBoardTarget(filename) {
  return matchTargetInMap(filename, _mergedMap);
}

/**
 * Match a firmware filename to a receiver board target.
 * Returns the board target string or null if no match.
 */
export function matchReceiverBoardTarget(filename) {
  return matchTargetInMap(filename, _mergedReceiverMap);
}

/**
 * Infer a firmware role and target from its filename.
 * Filename matching is a host-side safety hint, not authenticated metadata.
 */
export function detectFirmwareIdentity(filename) {
  const trackerTarget = matchBoardTarget(filename);
  const receiverTarget = matchReceiverBoardTarget(filename);

  if (trackerTarget && receiverTarget) {
    return {
      role: null,
      boardTarget: null,
      ambiguous: true,
      candidates: [
        { role: 'tracker', boardTarget: trackerTarget },
        { role: 'receiver', boardTarget: receiverTarget },
      ],
    };
  }
  if (trackerTarget) {
    return { role: 'tracker', boardTarget: trackerTarget, ambiguous: false, candidates: [] };
  }
  if (receiverTarget) {
    return { role: 'receiver', boardTarget: receiverTarget, ambiguous: false, candidates: [] };
  }
  return { role: null, boardTarget: null, ambiguous: false, candidates: [] };
}

/** Return a stable role-qualified key so tracker/receiver targets cannot collide. */
export function firmwareTargetKey(role, boardTarget) {
  return `${role}:${boardTarget}`;
}

/**
 * Compare a filename-derived firmware identity with a device target.
 * Same-board mode changes remain possible, but require an explicit warning.
 */
export function compareFirmwareTarget(role, boardTarget, identity) {
  if (identity?.ambiguous) {
    return { level: 'error', code: 'ambiguous' };
  }
  if (!identity?.role || !identity?.boardTarget) {
    return { level: 'warning', code: 'unknown' };
  }
  if (identity.role !== role) {
    return { level: 'error', code: 'role-mismatch' };
  }
  if (identity.boardTarget === boardTarget) {
    return { level: 'ok', code: 'exact' };
  }

  const deviceParts = boardTarget.split('/');
  const firmwareParts = identity.boardTarget.split('/');
  const sameBoardAndSoc = deviceParts[0] === firmwareParts[0]
    && deviceParts[1] === firmwareParts[1];
  if (sameBoardAndSoc) {
    return { level: 'warning', code: 'mode-change' };
  }
  return { level: 'error', code: 'target-mismatch' };
}

/**
 * Get a friendly short name for a board target.
 */
export function boardFriendlyName(boardTarget) {
  const parts = boardTarget.split('/');
  const board = parts[0].replace(/_uf2$/, '').replace(/_/g, ' ');
  const variant = parts.slice(2).join('/');
  return variant ? `${board} (${variant})` : board;
}

/**
 * Return the current merged tracker map (for display/debugging).
 */
export function getBoardMap() {
  return { ..._mergedMap };
}

/**
 * Return the current merged receiver map (for display/debugging).
 */
export function getReceiverBoardMap() {
  return { ..._mergedReceiverMap };
}

// ── Online Sources ──────────────────────────────────────────────────

const WORKFLOW_URL = 'https://raw.githubusercontent.com/jitingcn/SlimeVR-Tracker-nRF/refs/heads/dev/.github/workflows/workflow.yml';
const RECEIVER_WORKFLOW_URL = 'https://raw.githubusercontent.com/jitingcn/SlimeVR-Tracker-nRF-Receiver/refs/heads/dev/.github/workflows/workflow.yml';
const BOARDS_MATRIX_URL = 'https://raw.githubusercontent.com/Shine-Bright-Meow/SlimeNRF-Firmware-CI/refs/heads/main/boards.matrix.json';

/**
 * Fetch board→filename mapping from jitingcn tracker workflow.yml.
 * Parses the YAML matrix section via regex.
 */
async function fetchWorkflowMap() {
  const resp = await fetch(WORKFLOW_URL, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const text = await resp.text();
  const map = {};
  const re = /\{boardname:\s*"([^"]+)",\s*filename:\s*"([^"]+)"/g;
  for (const m of text.matchAll(re)) {
    const [, board, filename] = m;
    if (!map[board]) map[board] = [];
    if (!map[board].includes(filename)) map[board].push(filename);
  }
  return map;
}

/**
 * Fetch board→filename mapping from jitingcn receiver workflow.yml.
 */
async function fetchReceiverWorkflowMap() {
  const resp = await fetch(RECEIVER_WORKFLOW_URL, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const text = await resp.text();
  const map = {};
  const re = /\{boardname:\s*"([^"]+)",\s*filename:\s*"([^"]+)"/g;
  for (const m of text.matchAll(re)) {
    const [, board, filename] = m;
    if (!map[board]) map[board] = [];
    if (!map[board].includes(filename)) map[board].push(filename);
  }
  return map;
}

/**
 * Fetch board→filename mapping from Shine-Bright-Meow boards.matrix.json.
 * Returns { tracker: {…}, receiver: {…} }.
 */
async function fetchBoardsMatrixMaps() {
  const resp = await fetch(BOARDS_MATRIX_URL, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  const tracker = {};
  const receiver = {};
  for (const v of data.variants || []) {
    if (!v.filename || !v.filename.includes('JitingCat')) continue;
    const target = v.type === 'receiver' ? receiver : tracker;
    if (!target[v.boardname]) target[v.boardname] = [];
    if (!target[v.boardname].includes(v.filename)) target[v.boardname].push(v.filename);
  }
  return { tracker, receiver };
}

/**
 * Refresh the merged maps by fetching online sources.
 * Falls back gracefully — static maps always stay.
 * Returns { updated: boolean, sources: string[], errors: string[], addedBoards: number, addedPatterns: number }.
 */
export async function refreshOnlineMaps() {
  const sources = [];
  const errors = [];
  const onlineTracker = {};
  const onlineReceiver = {};

  const results = await Promise.allSettled([
    fetchWorkflowMap(),
    fetchReceiverWorkflowMap(),
    fetchBoardsMatrixMaps(),
  ]);

  // Tracker workflow.yml
  if (results[0].status === 'fulfilled') {
    const m = results[0].value;
    if (Object.keys(m).length > 0) {
      Object.assign(onlineTracker, m);
      sources.push('workflow.yml');
    }
  } else {
    errors.push(`workflow.yml: ${results[0].reason?.message || 'unknown error'}`);
  }

  // Receiver workflow.yml
  if (results[1].status === 'fulfilled') {
    const m = results[1].value;
    if (Object.keys(m).length > 0) {
      _mergeInto(onlineReceiver, m);
      sources.push('receiver-workflow.yml');
    }
  } else {
    errors.push(`receiver-workflow.yml: ${results[1].reason?.message || 'unknown error'}`);
  }

  // boards.matrix.json (tracker + receiver)
  if (results[2].status === 'fulfilled') {
    const { tracker, receiver } = results[2].value;
    if (Object.keys(tracker).length > 0 || Object.keys(receiver).length > 0) {
      _mergeInto(onlineTracker, tracker);
      _mergeInto(onlineReceiver, receiver);
      sources.push('boards.matrix.json');
    }
  } else {
    errors.push(`boards.matrix.json: ${results[2].reason?.message || 'unknown error'}`);
  }

  // Merge into tracker map
  _mergedMap = { ...STATIC_MAP };
  let addedBoards = 0;
  let addedPatterns = 0;
  const trackerCounts = _mergeOnlineIntoMap(_mergedMap, onlineTracker);
  addedBoards += trackerCounts.boards;
  addedPatterns += trackerCounts.patterns;

  // Merge into receiver map
  _mergedReceiverMap = { ...RECEIVER_STATIC_MAP };
  const receiverCounts = _mergeOnlineIntoMap(_mergedReceiverMap, onlineReceiver);
  addedBoards += receiverCounts.boards;
  addedPatterns += receiverCounts.patterns;

  return { updated: sources.length > 0, sources, errors, addedBoards, addedPatterns };
}

/** Merge source map entries into target map (mutates target). */
function _mergeInto(target, source) {
  for (const [board, patterns] of Object.entries(source)) {
    if (!target[board]) target[board] = [];
    for (const p of patterns) {
      if (!target[board].includes(p)) target[board].push(p);
    }
  }
}

/** Merge online map into a static base map, count new additions. */
function _mergeOnlineIntoMap(baseMap, online) {
  let boards = 0;
  let patterns = 0;
  for (const [board, pats] of Object.entries(online)) {
    if (!baseMap[board]) {
      baseMap[board] = [];
      boards++;
    }
    for (const p of pats) {
      if (!baseMap[board].some((s) => s.toLowerCase() === p.toLowerCase())) {
        baseMap[board].push(p);
        patterns++;
      }
    }
  }
  return { boards, patterns };
}
