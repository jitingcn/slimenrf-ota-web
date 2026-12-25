// SlimeNRF OTA Web Updater — Alpine.js application

import Alpine from 'alpinejs';
import { OTASession } from './ota.js';
import { parseUF2 } from './uf2.js';
import { parseHex } from './hex.js';
import {
  VID, PID, MAIN_USAGE_PAGE, OTA_DATA_MAX_PAYLOAD, RECEIVER_OTA_ID,
  isMainHidInterface,
} from './protocol.js';
import {
  bootloaderSpecForTarget,
  compareBootloaderTarget,
  compareFirmwareTarget,
  detectFirmwareIdentity,
  firmwareTargetKey,
  matchBoardTarget,
  matchBootloaderAssetBoard,
  matchReceiverBoardTarget,
  refreshOnlineMaps,
} from './boardmap.js';
import { isDeveloperMode } from './dev-mode.js';
import { requestConsoleDfu } from './console-dfu.js';
import {
  fetchReleases, fetchBootloaderReleases, fetchCIRuns, fetchRunArtifacts,
  fetchReceiverCIRuns, fetchReceiverRunArtifacts,
  downloadArtifact, downloadReleaseAsset, openDownloadUrl,
  extractUF2FromZip, isProxyAvailable, formatDate, formatSize,
} from './github.js';

/**
 * Check if a firmware image contains SoftDevice + Application by looking
 * for a valid ARM Cortex-M vector table at the expected app base address.
 *
 * @param {Uint8Array} fwData  Firmware image data
 * @param {number} fwBase     Base address of the firmware image
 * @param {number} deviceBase Device's expected app start address (e.g., 0x27000)
 * @returns {boolean} true if a valid vector table exists at deviceBase within the image
 */
function looksLikeSdPlusApp(fwData, fwBase, deviceBase) {
  if (fwBase >= deviceBase) return false;
  const offset = deviceBase - fwBase;
  if (offset + 8 > fwData.length) return false;

  // Read initial SP and reset vector at the device's app base
  const dv = new DataView(fwData.buffer, fwData.byteOffset + offset, 8);
  const initialSP = dv.getUint32(0, true);
  const resetVector = dv.getUint32(4, true);

  // SP should point to RAM (0x20000000 - 0x20040000 for nRF52)
  const spValid = (initialSP >= 0x20000000 && initialSP <= 0x20040000);
  // Reset vector should be in flash at/after device base (odd = Thumb mode)
  const rvValid = (resetVector >= deviceBase && resetVector < 0x100000 && (resetVector & 1) === 1);

  return spValid && rvValid;
}

// ── Alpine.js Component ─────────────────────────────────────────────

Alpine.data('otaApp', () => ({
  // ── Feature detection ───────────────────────────────────────
  webHIDSupported: 'hid' in navigator,
  webSerialSupported: 'serial' in navigator,
  secureContext: window.isSecureContext,
  developerMode: isDeveloperMode(),

  // ── UI state ────────────────────────────────────────────────
  otaNoticeHidden: false,

  // ── Connection state ────────────────────────────────────────
  pairedDevices: [],   // Previously paired HIDDevices from getDevices()
  selectedDevice: null, // Currently active HIDDevice
  connected: false,
  connecting: false,
  _receiverCache: {},  // { [serial]: { trackerCount, lastSeen } } — persisted in localStorage

  // ── Tracker state ───────────────────────────────────────────
  scanning: false,
  trackers: {},         // { [tid]: { addr, online, info } }
  selectedTrackers: {}, // { [tid]: boolean }
  queryingTrackers: {}, // { [tid]: symbol } — pending firmware info query
  trackerTps: {},       // { [tid]: number } — packets per second
  _packetCounts: {},    // internal per-second counters
  _lastSeen: {},        // { [tid]: timestamp }
  _monitorHandler: null,
  _tpsInterval: null,

  // ── Firmware state ──────────────────────────────────────────
  updateMode: 'application', // 'application' | 'bootloader'
  firmwareFiles: [],     // [{ id, file, raw, parsed, identity }]
  firmwareMapping: {},   // { ["role:boardTarget"]: firmwareFileId }
  _nextFwId: 1,
  _activeFirmware: null, // firmware being flashed (for progress display)

  // ── GitHub download state ──────────────────────────────────
  ghTab: 'releases',          // 'releases' | 'bootloaders' | 'ci' | 'receiver-ci'
  ghExpanded: false,
  ghLoading: false,
  ghReleases: [],             // [{ tag, name, date, assets }]
  ghSelectedRelease: null,    // tag string
  ghReleaseFilter: 'tracker', // 'tracker' | 'receiver' | 'all'
  ghBootloaderReleases: [],   // [{ tag, name, date, assets }]
  ghSelectedBootloaderRelease: null,
  ghCIRuns: [],               // [{ id, number, title, date, sha }]
  ghSelectedRun: null,        // run id
  ghRunArtifacts: [],         // [{ name, size, downloadUrl }]
  ghReceiverCIRuns: [],       // [{ id, number, title, date, sha }]
  ghSelectedReceiverRun: null, // run id
  ghReceiverRunArtifacts: [], // [{ name, size, downloadUrl }]
  ghDownloading: {},          // { [key]: { progress, error } }
  ghArtifactsLoading: false,
  ghFilterByTarget: true,     // filter firmware list by detected tracker board targets
  ghProxyAvailable: false,    // whether CORS proxy is available (CF Pages deployment)

  // ── Update state ────────────────────────────────────────────
  updating: false,
  updatePhase: '',       // begin, stream, verify, activate, complete
  updateStep: 0,         // 1–4 (or 5 for complete)
  progress: { consumed: 0, total: 1, speed: 0, inFlight: 0 },
  trackerStatuses: {},   // { [tid]: statusString }
  batchInfo: { current: 0, total: 0, trackerIds: [] },
  updateSuccess: null,   // true/false/null
  _updateDismissTimer: null,
  _autoRescanTimer: null,
  updateConfirmation: null,

  // ── Receiver OTA state ──────────────────────────────────────
  receiverInfo: null,           // parsed firmware info from receiver
  receiverInfoQueried: false,   // whether receiver info has been queried
  queryingReceiver: false,      // currently querying receiver info
  receiverUpdating: false,      // receiver OTA in progress
  receiverUpdateResult: null,
  enteringDfu: false,           // sending DFU command via serial

  // ── Session ─────────────────────────────────────────────────
  _session: null,
  // Alpine expressions resolve component properties, not ES module imports.
  formatDate,
  formatSize,

  // ── Log ─────────────────────────────────────────────────────
  logs: [],
  logExpanded: false,

  // ── Theme ───────────────────────────────────────────────────
  theme: localStorage.getItem('slimevr-ota-theme') || 'dark',

  // ── Lifecycle ───────────────────────────────────────────────
  init() {
    document.documentElement.setAttribute('data-theme', this.theme);

    // Listen for device connect/disconnect (hot-plug)
    if (this.webHIDSupported) {
      this._loadReceiverCache();

      navigator.hid.addEventListener('disconnect', (e) => {
        if (this.selectedDevice && e.device === this.selectedDevice) {
          this.log('⚠ Device disconnected');
          this._lastDeviceSerial = this.selectedDevice.serialNumber ?? null;
          this._lastDeviceName = this.selectedDevice.productName ?? null;
          this._stopMonitoring();
          this.connected = false;
          this.selectedDevice = null;
          this._session?.destroy();
          this._session = null;
        }
        this._refreshPairedDevices();
      });

      navigator.hid.addEventListener('connect', (e) => {
        if (e?.device && (
          e.device.vendorId !== VID
          || e.device.productId !== PID
          || !isMainHidInterface(e.device)
        )) {
          return;
        }
        // Auto-reconnect if we were previously connected and lost connection
        if (!this.connected && !this.connecting) {
          this._autoConnect();
        } else {
          this._refreshPairedDevices();
        }
      });

      // Auto-connect on page load
      this._autoConnect();
    }

    // Fetch online board mappings in background
    refreshOnlineMaps().then(({ sources, errors, addedBoards, addedPatterns }) => {
      if (sources.length > 0) {
        const detail = (addedBoards || addedPatterns)
          ? ` (+${addedBoards} boards, +${addedPatterns} patterns)`
          : ' (no new entries)';
        this.log(`Board map synced from: ${sources.join(', ')}${detail}`);
      }
      if (errors.length > 0) {
        this.log(`Board map fetch errors: ${errors.join('; ')}`);
      }
    }).catch((e) => {
      console.warn('[BoardMap] refreshOnlineMaps failed:', e);
    });

    // Check for CORS proxy availability
    isProxyAvailable().then((available) => {
      this.ghProxyAvailable = available;
      if (available) {
        this.log('CORS proxy available — direct firmware downloads enabled');
      }
    });
  },

  // ── Computed ────────────────────────────────────────────────

  get allTrackerIds() {
    return Object.keys(this.trackers).map(Number).sort((a, b) => a - b);
  },

  get onlineTrackerIds() {
    return Object.keys(this.trackers)
      .filter((tid) => this.trackers[tid].online)
      .map(Number)
      .sort((a, b) => a - b);
  },

  get offlineTrackerIds() {
    return Object.keys(this.trackers)
      .filter((tid) => !this.trackers[tid].online)
      .map(Number)
      .sort((a, b) => a - b);
  },

  get selectedCount() {
    return Object.values(this.selectedTrackers).filter(Boolean).length;
  },

  get selectedIds() {
    return Object.keys(this.selectedTrackers)
      .filter((tid) => this.selectedTrackers[tid])
      .map(Number)
      .sort((a, b) => a - b);
  },

  get modeFirmwareFiles() {
    const wantBl = this.updateMode === 'bootloader';
    return this.firmwareFiles.filter((fw) => Boolean(fw.parsed?.isBootloader) === wantBl);
  },

  get canUpdate() {
    if (!this.connected || this.modeFirmwareFiles.length === 0 || this.updating) return false;

    const targets = this.selectedUpdateTargets;
    if (targets.length === 0) return false;
    return targets.every((target) => {
      const guard = this.mappingGuard(target);
      return guard.firmware && guard.level !== 'error';
    });
  },

  get uniqueBoardTargets() {
    const targets = new Set();
    for (const tid of this.onlineTrackerIds) {
      const bt = this.trackers[tid]?.info?.boardTarget;
      if (bt) targets.add(bt);
    }
    return [...targets].sort();
  },

  /** Receiver board target (if known and supports self-OTA). */
  get receiverBoardTarget() {
    return this.receiverInfo?.boardTarget || null;
  },

  /** Role-qualified targets avoid tracker/receiver collisions such as XIAO. */
  get updateTargets() {
    const targets = this.uniqueBoardTargets.map((boardTarget) => ({
      key: firmwareTargetKey('tracker', boardTarget),
      role: 'tracker',
      boardTarget,
    }));
    if (this.receiverBoardTarget) {
      targets.push({
        key: firmwareTargetKey('receiver', this.receiverBoardTarget),
        role: 'receiver',
        boardTarget: this.receiverBoardTarget,
      });
    }
    return targets;
  },

  get selectedUpdateTargets() {
    const targets = new Map();
    for (const tid of this.selectedIds) {
      const boardTarget = this.trackers[tid]?.info?.boardTarget;
      if (!boardTarget) continue;
      const key = firmwareTargetKey('tracker', boardTarget);
      targets.set(key, { key, role: 'tracker', boardTarget });
    }
    if (this.receiverInfo && this.receiverInfo.protocolVersion !== 0 && this.receiverInfo.bootloader !== 'nrf5_opendfu') {
      const boardTarget = this.receiverInfo.boardTarget;
      const key = firmwareTargetKey('receiver', boardTarget);
      const guard = this.mappingGuard({ key, role: 'receiver', boardTarget });
      if (guard.firmware && guard.level !== 'error') targets.set(key, { key, role: 'receiver', boardTarget });
    }
    return [...targets.values()];
  },
  get showMapping() {
    return this.updateTargets.length > 0 && this.modeFirmwareFiles.length > 0;
  },

  get allMapped() {
    return this.updateTargets.every((target) => Boolean(this.firmwareMapping[target.key]));
  },

  get progressPercent() {
    if (this.progress.total === 0) return 0;
    return Math.round((this.progress.consumed / this.progress.total) * 100);
  },

  get progressKB() {
    const fw = this._activeFirmware || this.firmwareFiles[0]?.parsed;
    const consumed = Math.min(
      this.progress.consumed * OTA_DATA_MAX_PAYLOAD,
      fw?.data?.length ?? 0,
    );
    return (consumed / 1024).toFixed(0);
  },

  get totalKB() {
    const fw = this._activeFirmware || this.firmwareFiles[0]?.parsed;
    return ((fw?.data?.length ?? 0) / 1024).toFixed(1);
  },

  // ── Theme ───────────────────────────────────────────────────

  toggleTheme() {
    this.theme = this.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', this.theme);
    localStorage.setItem('slimevr-ota-theme', this.theme);
  },

  // ── Logging ─────────────────────────────────────────────────

  log(msg) {
    const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
    this.logs.push({ time, msg });
    // Auto-scroll log
    this.$nextTick(() => {
      const el = document.getElementById('log-container');
      if (el) el.scrollTop = el.scrollHeight;
    });
  },

  // ── Connection ──────────────────────────────────────────────

  /** Load receiver metadata cache from localStorage. */
  _loadReceiverCache() {
    try {
      this._receiverCache = JSON.parse(localStorage.getItem('slimevr-ota-receivers') || '{}');
    } catch { this._receiverCache = {}; }
  },

  /** Save receiver metadata cache to localStorage. */
  _saveReceiverCache() {
    try {
      localStorage.setItem('slimevr-ota-receivers', JSON.stringify(this._receiverCache));
    } catch { /* quota exceeded */ }
  },

  /** Update cached info for current receiver after scan. */
  _cacheReceiverInfo() {
    if (!this.selectedDevice?.serialNumber) return;
    const key = this._deviceKey(this.selectedDevice);
    const trackerCount = Object.keys(this.trackers).length;
    const onlineCount = Object.values(this.trackers).filter((t) => t.online).length;
    this._receiverCache[key] = { trackerCount, onlineCount, lastSeen: Date.now() };
    this._saveReceiverCache();
  },

  /** Get cached info for a device. */
  getReceiverCache(device) {
    if (!device) return null;
    const key = this._deviceKey(device);
    return this._receiverCache[key] || null;
  },

  /** Refresh the list of previously paired devices (no dialog). */
  async _refreshPairedDevices() {
    if (!this.webHIDSupported) return;
    try {
      const all = await navigator.hid.getDevices();
      const matching = all.filter(
        (d) => d.vendorId === VID && d.productId === PID && isMainHidInterface(d)
      );
      const seen = new Map();
      const result = [];
      for (const d of matching) {
        if (d.serialNumber) {
          if (!seen.has(d.serialNumber)) {
            seen.set(d.serialNumber, true);
            result.push(d);
          }
        } else {
          result.push(d);
        }
      }
      this.pairedDevices = result;
    } catch {
      this.pairedDevices = [];
    }
  },

  /** Get a stable key for a device (for cache lookups). */
  _deviceKey(device) {
    if (device?.serialNumber) return device.serialNumber;
    if (!device) return 'unknown';
    // No serial: use index in pairedDevices as part of key
    const idx = this.pairedDevices.indexOf(device);
    return `noSerial-${idx >= 0 ? idx : 'x'}`;
  },

  /** Get a display label for a device. */
  deviceLabel(device) {
    if (!device) return 'Disconnected';
    const name = device.productName || 'SlimeNRF Receiver';
    if (device.serialNumber) return `${name}  (${device.serialNumber})`;
    // Fallback: use index in paired list
    const idx = this.pairedDevices.indexOf(device);
    return idx >= 0 && this.pairedDevices.length > 1 ? `${name}  #${idx + 1}` : name;
  },

  /** Auto-connect to a previously paired device on page load / replug. */
  async _autoConnect() {
    await this._refreshPairedDevices();
    if (this.connected || this.connecting) return;
    if (this.pairedDevices.length === 0) return;

    // Prefer reconnecting to the device that was previously connected
    let target = this.pairedDevices[0];
    if (this._lastDeviceSerial) {
      const prev = this.pairedDevices.find(d => d.serialNumber === this._lastDeviceSerial);
      if (prev) target = prev;
    } else if (this._lastDeviceName) {
      // No serial available — pick the LAST device with the same product name
      // (after reboot, the reconnected device typically appears last in the list)
      const candidates = this.pairedDevices.filter(d => d.productName === this._lastDeviceName);
      if (candidates.length > 0) target = candidates[candidates.length - 1];
    }
    this._lastDeviceSerial = null;
    this._lastDeviceName = null;

    this.connecting = true;
    try {
      await this._openDevice(target);
    } catch (e) {
      console.warn('[AutoConnect]', e.message);
    } finally {
      this.connecting = false;
    }
  },

  /** Connect to a specific paired device (from custom picker). */
  async connectDevice(device) {
    if (this.connecting || this.updating) return;
    this.connecting = true;
    if (this.connected) await this.disconnect();
    try {
      await this._openDevice(device);
    } catch (e) {
      this.log(`✗ Connection failed: ${e.message}`);
    } finally {
      this.connecting = false;
    }
  },

  /** Add a new device via browser permission dialog. */
  async addDevice() {
    if (!this.webHIDSupported) return;
    this.connecting = true;
    try {
      const devices = await navigator.hid.requestDevice({
        filters: [{ vendorId: VID, productId: PID, usagePage: MAIN_USAGE_PAGE }],
      });
      const device = devices.find(isMainHidInterface);
      if (!device) { this.connecting = false; return; }
      await this._refreshPairedDevices();
      await this._openDevice(device);
    } catch (e) {
      if (e.name !== 'NotAllowedError') {
        this.log(`✗ Connection failed: ${e.message}`);
      }
    } finally {
      this.connecting = false;
    }
  },

  /** Shorthand for the old connect() — now routes to addDevice(). */
  async connect() {
    return this.addDevice();
  },

  async _openDevice(device) {
    if (!device.opened) await device.open();
    this._stopMonitoring();
    this.selectedDevice = device;
    this.connected = true;
    this._session?.destroy();
    // Process pairing announcements before resolving info in the same HID frame.
    this._startMonitoring();
    this._session = new OTASession(device, {
      onLog:           (msg) => this.log(msg),
      onProgress:      (p) => { this.progress = p; },
      onPhase:         (phase, step) => { this.updatePhase = phase; this.updateStep = step; },
      onTrackerStatus: (tid, s) => { this.trackerStatuses[tid] = s; },
      onBatchInfo:     (b) => { this.batchInfo = b; },
    });
    this.log(`✓ Connected: ${this.deviceLabel(device)}`);
    this.scan();
    this.queryReceiverInfo();
  },

  async disconnect() {
    if (this.updating) return;
    const device = this.selectedDevice;
    this._stopMonitoring();
    this._session?.destroy();
    this._session = null;
    this.selectedDevice = null;
    this.connected = false;
    if (device?.opened) {
      try { await device.close(); } catch {}
    }
    this.log('Disconnected.');
  },

  // ── Real-time Monitoring ─────────────────────────────────────

  _startMonitoring() {
    if (this._monitorHandler || !this.selectedDevice) return;

    // TPS calculation: count packets per tracker each second
    this._packetCounts = {};
    this._lastSeen = {};

    this._monitorHandler = (event) => {
      const { buffer, byteOffset, byteLength } = event.data;
      const buf = new Uint8Array(buffer, byteOffset, Math.min(byteLength, 64));
      const now = Date.now();

      for (let off = 0; off < Math.min(buf.length, 64); off += 16) {
        const sub = buf.subarray(off, off + 16);
        if (sub.length < 2) continue;
        const pktType = sub[0];
        const tid = sub[1];
        if (tid >= 64) continue;

        if (pktType === 0xff && sub.length >= 8) {
          const addr = Array.from(sub.subarray(2, 8)).reverse()
            .map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
          const tracker = this.trackers[tid];
          if (!tracker || (tracker.addr && tracker.addr !== addr)) {
            this.trackers[tid] = { addr, online: false, info: null };
            delete this.selectedTrackers[tid];
            delete this.queryingTrackers[tid];
          } else if (!tracker.addr) {
            tracker.addr = addr;
          }
        } else if (pktType > 0 && pktType < 0xf0) {
          // Active data packet — tracker is online
          this._packetCounts[tid] = (this._packetCounts[tid] || 0) + 1;
          this._lastSeen[tid] = now;

          if (!this.trackers[tid]) {
            this.trackers[tid] = { addr: '', online: true, info: null };
          } else if (!this.trackers[tid].online) {
            this.trackers[tid].online = true;
            this.log(`Tracker ${tid} came online`);
            if (!this.scanning && !this.trackers[tid].info) {
              this._queryTrackerInfo(tid, { autoSelect: true });
            }
          }
        }
      }
    };

    this.selectedDevice.addEventListener('inputreport', this._monitorHandler);

    // Every second: compute TPS and detect offline trackers
    this._tpsInterval = setInterval(() => {
      const now = Date.now();
      const OFFLINE_TIMEOUT = 3000; // 3 seconds without packets → offline
      const newTps = { ...this.trackerTps };

      for (const tidStr of Object.keys(this.trackers)) {
        const tid = Number(tidStr);
        // Update TPS
        newTps[tid] = this._packetCounts[tid] || 0;
        this._packetCounts[tid] = 0;

        // Check offline timeout
        if (this.trackers[tid]?.online && this._lastSeen[tid] &&
            now - this._lastSeen[tid] > OFFLINE_TIMEOUT) {
          this.trackers[tid].online = false;
          newTps[tid] = 0;
          this.log(`Tracker ${tid} went offline`);
        }
      }
      this.trackerTps = newTps;
    }, 1000);

    // Periodic info query for online trackers that haven't been queried yet
    this._infoInterval = setInterval(() => {
      if (this.scanning || this.updating) return;
      for (const tidStr of Object.keys(this.trackers)) {
        const tid = Number(tidStr);
        if (this.trackers[tid]?.online && !this.trackers[tid]?.info && !this.trackers[tid]?.infoQueried) {
          this._queryTrackerInfo(tid, { autoSelect: true });
        }
      }
    }, 5000);
  },

  _stopMonitoring() {
    if (this._tpsInterval) { clearInterval(this._tpsInterval); this._tpsInterval = null; }
    if (this._infoInterval) { clearInterval(this._infoInterval); this._infoInterval = null; }
    if (this._autoRescanTimer) { clearTimeout(this._autoRescanTimer); this._autoRescanTimer = null; }
    if (this._monitorHandler && this.selectedDevice) {
      this.selectedDevice.removeEventListener('inputreport', this._monitorHandler);
    }
    this._monitorHandler = null;
    this.updateConfirmation = null;
    this.scanning = false;
    this.queryingTrackers = {};
    this.queryingReceiver = false;
    this.trackers = {};
    this.selectedTrackers = {};
    this.trackerTps = {};
    this.receiverInfo = null;
    this.receiverInfoQueried = false;
  },

  async _queryTrackerInfo(tid, { autoSelect = false } = {}) {
    const session = this._session;
    const tracker = this.trackers[tid];
    if (!session || !tracker || this.updating || this.queryingTrackers[tid]) return;
    const query = Symbol();
    this.queryingTrackers[tid] = query;
    const isCurrent = () => this._session === session && !this.updating &&
      this.trackers[tid] === tracker && this.queryingTrackers[tid] === query;
    try {
      const info = await session.queryInfo(tid, { isCurrent });
      if (!isCurrent()) return;
      if (!info || (tracker.info && tracker.info.boardTarget !== info.boardTarget)) {
        delete this.selectedTrackers[tid];
      } else if (autoSelect && tracker.online) {
        this.selectedTrackers[tid] = true;
      }
      tracker.info = info;
      tracker.infoQueried = true;
      this.log(info
        ? `Tracker ${tid}: v${info.version}, ${info.boardTarget}` +
          (info.bootloaderVersion ? ` (BL v${info.bootloaderVersion})` : '')
        : `Tracker ${tid}: no firmware info response`);
    } catch (e) {
      if (isCurrent()) this.log(`✗ Tracker ${tid} info query failed: ${e.message}`);
    } finally {
      if (isCurrent()) delete this.queryingTrackers[tid];
    }
  },

  /** TPS-based glow class for tracker cards (shadow-only, compatible with selection ring) */
  tpsGlowClass(tid) {
    const tps = this.trackerTps[tid] || 0;
    if (tps >= 120) return 'shadow-[0_0_14px_rgba(0,200,80,0.45),0_0_4px_rgba(0,200,80,0.2)]';
    if (tps >= 75)  return 'shadow-[0_0_10px_rgba(0,150,255,0.35),0_0_3px_rgba(0,150,255,0.15)]';
    if (tps >= 25)  return 'shadow-[0_0_6px_rgba(0,150,255,0.2)]';
    return '';
  },

  // ── Scan Trackers ───────────────────────────────────────────

  async scan() {
    const session = this._session;
    if (!session || this.scanning || this.updating) return;
    this.scanning = true;
    this.queryingTrackers = {};
    const queries = this.queryingTrackers;
    const isCurrent = () => this._session === session && this.queryingTrackers === queries && !this.updating;
    this.selectedTrackers = {};
    this.log('Scanning for trackers…');

    try {
      const found = await session.discoverTrackers(1500);
      if (!isCurrent()) return;
      const tids = Object.keys(found).map(Number).sort((a, b) => a - b);

      // Force-refresh: clear all cached info on rescan
      const merged = {};
      for (const tid of tids) {
        merged[tid] = {
          ...found[tid],
          info: null,
          infoQueried: false,
        };
      }
      this.trackers = merged;

      const onlineIds = tids.filter((t) => found[t].online);
      this.log(`Found ${onlineIds.length} online, ${tids.length - onlineIds.length} offline tracker(s).`);

      const targets = onlineIds.map(tid => [tid, this.trackers[tid]]);
      for (const [tid, tracker] of targets) {
        if (!isCurrent()) return;
        if (this.trackers[tid] === tracker) await this._queryTrackerInfo(tid, { autoSelect: true });
      }
    } catch (e) {
      if (isCurrent()) this.log(`✗ Scan failed: ${e.message}`);
    } finally {
      if (isCurrent()) {
        this.scanning = false;
        this._autoMapFirmware();
        this._cacheReceiverInfo();
      }
    }
  },

  // ── Tracker Selection ───────────────────────────────────────

  toggleTracker(tid) {
    this.selectedTrackers[tid] = !this.selectedTrackers[tid];
  },

  /** Refresh firmware info for a single tracker. */
  refreshTracker(tid) {
    if (this.scanning) return;
    return this._queryTrackerInfo(tid);
  },

  /** Whether a tracker is online and has not failed the firmware info query. */
  canSelectTracker(tid) {
    const t = this.trackers[tid];
    if (!t?.online) return false;
    if (t.infoQueried && !t.info) return false;
    return true;
  },

  selectAllOnline() {
    for (const tid of this.onlineTrackerIds) {
      if (this.canSelectTracker(tid)) {
        this.selectedTrackers[tid] = true;
      }
    }
  },

  deselectAll() {
    this.selectedTrackers = {};
  },

  // ── Firmware Selection ──────────────────────────────────────

  async selectFirmware(event) {
    const files = event.target?.files;
    if (!files?.length) return;
    for (const file of files) {
      if (file.name.endsWith('.zip')) {
        await this._addFirmwareFromZip(file);
      } else {
        await this._addFirmware(file);
      }
    }
    event.target.value = ''; // allow re-selecting same file
  },

  async handleDrop(event) {
    event.preventDefault();
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    for (const file of files) {
      if (file.name.endsWith('.uf2') || file.name.endsWith('.hex')) {
        await this._addFirmware(file);
      } else if (file.name.endsWith('.zip')) {
        await this._addFirmwareFromZip(file);
      } else {
        this.log(`✗ Skipped ${file.name}: not a .uf2, .hex, or .zip file`);
      }
    }
  },
  async _addFirmware(file) {
    try {
      const raw = await file.arrayBuffer();
      let parsed = this._parseFirmware(raw, file.name);
      const id = this._nextFwId++;
      const isBl = Boolean(parsed.isBootloader);
      const identity = isBl
        ? { role: 'bootloader', boardTarget: parsed.bootloaderBoardId, ambiguous: false, candidates: [] }
        : detectFirmwareIdentity(file.name);
      const detectedBoard = isBl ? parsed.bootloaderBoardId : identity.boardTarget;

      // If matched to receiver and receiver flashBase is known, check compatibility
      const isReceiverFw = !isBl && identity.role === 'receiver';
      let sdPlusApp = false;
      if (!isBl && isReceiverFw && this.receiverInfo && parsed.baseAddress !== this.receiverInfo.flashBase) {
        if (parsed.baseAddress > this.receiverInfo.flashBase) {
          this.log(`⚠ ${file.name}: base 0x${parsed.baseAddress.toString(16)} > receiver 0x${this.receiverInfo.flashBase.toString(16)} — requires SoftDevice not present`);
        } else if (looksLikeSdPlusApp(parsed.data, parsed.baseAddress, this.receiverInfo.flashBase)) {
          sdPlusApp = true;
          parsed = this._parseFirmware(raw, file.name, this.receiverInfo.flashBase);
        }
      } else if (!isBl && !isReceiverFw && parsed.baseAddress < 0x27000) {
        sdPlusApp = looksLikeSdPlusApp(parsed.data, parsed.baseAddress, 0x27000);
      }

      this.firmwareFiles = [...this.firmwareFiles, { id, file, raw, parsed, identity, detectedBoard, sdPlusApp }];
      this.log(
        isBl
          ? `✓ Bootloader loaded: ${file.name} — ${(parsed.data.length / 1024).toFixed(1)} KB, ` +
            `${parsed.bootloaderChip}, Board-ID: ${parsed.bootloaderBoardId}` +
            (parsed.bootloaderVersion ? `, v${parsed.bootloaderVersion}` : '')
          : `✓ Firmware loaded: ${file.name} — ` +
            `${(parsed.data.length / 1024).toFixed(1)} KB, ` +
            `CRC: 0x${parsed.crc32.toString(16).toUpperCase().padStart(8, '0')}` +
            (sdPlusApp ? ' [SD+App]' : '') +
            (identity.role ? ` → ${identity.role}:${detectedBoard}` : ' [target unknown]'),
      );
      this._autoMapFirmware();
      this._syncFirmwareStore();
    } catch (e) {
      this.log(`✗ Firmware parse error (${file.name}): ${e.message}`);
    }
  },

  /** Extract .uf2 files from a dropped .zip archive. */
  async _addFirmwareFromZip(file) {
    try {
      const raw = await file.arrayBuffer();
      const uf2Files = extractUF2FromZip(raw);
      for (const uf2 of uf2Files) {
        await this._addFirmwareFromBuffer(uf2.data, uf2.name);
      }
      this.log(`✓ Extracted ${uf2Files.length} firmware(s) from ${file.name}`);
    } catch (e) {
      this.log(`✗ Zip extraction error (${file.name}): ${e.message}`);
    }
  },

  /**
   * Auto-detect firmware format and parse.
   * @param {ArrayBuffer} buffer  Raw file contents
   * @param {string} name  Filename for format detection
   * @param {number} flashOffset  Flash offset (default 0x1000)
   */
  _parseFirmware(buffer, name, flashOffset = 0x1000) {
    if (name.endsWith('.hex') || name.endsWith('.ihex')) {
      const text = new TextDecoder().decode(buffer);
      return parseHex(text, flashOffset);
    }
    // Default: try UF2
    return parseUF2(buffer, flashOffset);
  },

  /** Save a loaded firmware file to local disk. */
  saveFirmware(fw) {
    const blob = new Blob([fw.raw], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fw.file.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  },

  removeFirmware(id) {
    const removed = this.firmwareFiles.find((f) => f.id === id);
    this.firmwareFiles = this.firmwareFiles.filter((f) => f.id !== id);
    // Clean up mappings pointing to removed firmware
    const newMapping = {};
    for (const [bt, fwId] of Object.entries(this.firmwareMapping)) {
      if (fwId !== id) newMapping[bt] = fwId;
    }
    this.firmwareMapping = newMapping;
    this._autoMapFirmware();
    this._syncFirmwareStore();
    // Clear GitHub download state so user can re-download
    if (removed?.file?.name) {
      const stem = removed.file.name.replace(/\.[^.]+$/, '');
      const newDl = { ...this.ghDownloading };
      for (const key of Object.keys(newDl)) {
        // Match by exact name suffix or stem (handles both release assets and CI artifacts)
        if (key.endsWith(`:${removed.file.name}`) || key.endsWith(`:${stem}`)) {
          delete newDl[key];
        }
      }
      this.ghDownloading = newDl;
    }
  },
  setUpdateMode(mode) {
    if (this.updating || (mode !== 'application' && mode !== 'bootloader')) return;
    if (this.updateMode === mode) return;
    this.updateMode = mode;
    this.updateConfirmation = null;
    this.selectedTrackers = {};
    this.updateSuccess = null;
    this.receiverUpdateResult = null;
    this.trackerStatuses = {};
    this.batchInfo = { current: 0, total: 0, trackerIds: [] };
    clearTimeout(this._updateDismissTimer);
    clearTimeout(this._autoRescanTimer);
    this._autoRescanTimer = null;
    this._autoMapFirmware();
  },

  setFirmwareMapping(target, fwId) {
    const next = { ...this.firmwareMapping };
    if (fwId) next[target.key] = fwId;
    else delete next[target.key];
    this.firmwareMapping = next;
  },

  _deviceInfosForTarget(target) {
    if (target.role === 'receiver') {
      return this.receiverInfo ? [this.receiverInfo] : [];
    }
    return Object.values(this.trackers)
      .filter((t) => t?.online && t?.info?.boardTarget === target.boardTarget)
      .map((t) => t.info);
  },

  mappingGuard(target, fwId = this.firmwareMapping[target.key]) {
    const firmware = fwId ? this._getFirmware(Number(fwId)) : null;
    if (!firmware) return { firmware: null, level: 'error', code: 'unmapped' };
    const isBlMode = this.updateMode === 'bootloader';
    const isBlFw = Boolean(firmware.parsed?.isBootloader);
    if (isBlMode !== isBlFw) {
      return { firmware, level: 'error', code: 'purpose-mismatch' };
    }
    if (isBlMode) {
      const res = compareBootloaderTarget(
        target.role,
        target.boardTarget,
        this._deviceInfosForTarget(target),
        firmware.parsed,
      );
      if (res.hard) return { firmware, ...res };
      if (this.developerMode) return { firmware, level: 'warning', code: 'developer-bypass' };
      return { firmware, ...res };
    }
    if (this.developerMode) return { firmware, level: 'warning', code: 'developer-bypass' };
    return { firmware, ...compareFirmwareTarget(target.role, target.boardTarget, firmware.identity) };
  },

  mappingMessage(target, fwId = this.firmwareMapping[target.key]) {
    const guard = this.mappingGuard(target, fwId);
    const identity = guard.firmware?.identity;
    switch (guard.code) {
      case 'developer-bypass': return this.$t('fw.developerBypass');
      case 'exact': return this.$t('fw.targetExact');
      case 'unknown': return this.$t('fw.targetUnknown');
      case 'mode-change': return this.$t('fw.modeChange', { target: identity.boardTarget });
      case 'role-mismatch': return this.$t('fw.roleMismatch', { role: identity.role });
      case 'target-mismatch': return this.$t('fw.targetMismatch', { target: identity.boardTarget });
      case 'ambiguous': return this.$t('fw.targetAmbiguous');
      case 'purpose-mismatch': return this.$t('fw.purposeMismatch');
      case 'bootloader-unsupported': return this.$t('fw.bootloaderUnsupported');
      case 'chip-unknown': return this.$t('fw.chipUnknown');
      case 'chip-mismatch': return this.$t('fw.chipMismatch', { chip: guard.chip || '' });
      case 'bl-exact': return this.$t('fw.blTargetExact', { boardId: guard.firmware?.parsed?.bootloaderBoardId || '' });
      case 'bl-board-mismatch': return this.$t('fw.blBoardMismatch', { expected: guard.expected || '', actual: guard.actual || '' });
      case 'bl-board-unknown': return this.$t('fw.blBoardUnknown', { boardId: guard.firmware?.parsed?.bootloaderBoardId || '' });
      case 'bl-low-flash-warning': return this.$t('fw.blLowFlashWarning');
      default: return '';
    }
  },

  /** Auto-map only exact mode-consistent matches. Never fan one file out to other targets. */
  _autoMapFirmware() {
    const next = {};
    const isBlMode = this.updateMode === 'bootloader';
    for (const target of this.updateTargets) {
      const existing = this.firmwareMapping[target.key];
      if (existing) {
        const guard = this.mappingGuard(target, existing);
        if (guard.firmware && guard.level !== 'error') next[target.key] = existing;
      }
      if (next[target.key]) continue;
      if (isBlMode) {
        const spec = bootloaderSpecForTarget(target.boardTarget);
        if (!spec) continue;
        const candidates = this.modeFirmwareFiles.filter((fw) => {
          const g = this.mappingGuard(target, fw.id);
          return g.exactBoardMatch === true && g.level !== 'error';
        });
        const primary = candidates.find((fw) => fw.parsed.bootloaderBoardId === spec.boardIds[0]) || candidates[0];
        if (primary) next[target.key] = primary.id;
      } else {
        const exact = this.modeFirmwareFiles.find((fw) => (
          fw.identity?.role === target.role && fw.identity?.boardTarget === target.boardTarget
        ));
        if (exact) next[target.key] = exact.id;
      }
    }
    this.firmwareMapping = next;
  },

  /** Sync loaded application firmware list to the shared Alpine store for Serial DFU bridge. */
  _syncFirmwareStore() {
    Alpine.store('firmware').files = this.firmwareFiles
      .filter((fw) => !fw.parsed?.isBootloader)
      .map(fw => ({
        id: fw.id,
        name: fw.file?.name ?? `firmware-${fw.id}`,
        size: fw.raw.byteLength,
        data: fw.raw,
        format: fw.file?.name?.split('.').pop()?.toLowerCase() || 'uf2',
        role: fw.identity?.role || null,
        boardTarget: fw.identity?.boardTarget || null,
        targetAmbiguous: Boolean(fw.identity?.ambiguous),
      }));
  },

  /** Get firmware entry by id. */
  _getFirmware(id) {
    return this.firmwareFiles.find((f) => f.id === id);
  },

  /** Re-parse already-loaded receiver firmware files with the correct flash base. */
  _reparseReceiverFirmware() {
    if (!this.receiverInfo) return;
    const base = this.receiverInfo.flashBase;
    for (const fw of this.firmwareFiles) {
      if (fw.parsed?.isBootloader) continue;
      const isRcv = fw.identity?.role === 'receiver';
      if (isRcv && fw.parsed.baseAddress !== base) {
        if (fw.parsed.baseAddress > base) {
          fw.sdPlusApp = false;
          this.log(`⚠ ${fw.file.name}: base 0x${fw.parsed.baseAddress.toString(16)} > receiver 0x${base.toString(16)} — requires SoftDevice not present`);
        } else if (looksLikeSdPlusApp(fw.parsed.data, fw.parsed.baseAddress, base)) {
          fw.sdPlusApp = true;
          try {
            fw.parsed = this._parseFirmware(fw.raw, fw.file.name, base);
            this.log(`Re-parsed ${fw.file.name}: extracted app at 0x${base.toString(16).padStart(5, '0')} [SD+App]`);
          } catch (e) {
            this.log(`⚠ Cannot extract app from ${fw.file.name}: ${e.message}`);
          }
        } else {
          fw.sdPlusApp = false;
          this.log(`${fw.file.name}: cross-base update (fw:0x${fw.parsed.baseAddress.toString(16)} → rcv:0x${base.toString(16)})`);
        }
      } else if (isRcv) {
        fw.sdPlusApp = false;
      }
    }
    this.firmwareFiles = [...this.firmwareFiles];
  },

  _targetFor(role, boardTarget) {
    return { key: firmwareTargetKey(role, boardTarget), role, boardTarget };
  },

  _confirmationItems(targets) {
    return targets.map((target) => {
      const guard = this.mappingGuard(target);
      return {
        ...target,
        firmware: guard.firmware,
        level: guard.level,
        code: guard.code,
        message: this.mappingMessage(target),
      };
    });
  },

  requestUpdate() {
    if (!this.canUpdate) return;
    const mode = this.updateMode;
    const targets = this.selectedUpdateTargets;
    const items = this._confirmationItems(targets);
    if (items.length === 0 || items.some((item) => item.level === 'error')) return;
    const firmwareByTarget = Object.fromEntries(items.map((item) => [item.key, item.firmware]));
    const trackerIds = [...this.selectedIds];
    const trackerRefs = new Map(trackerIds.map((tid) => [tid, this.trackers[tid]]));
    this.updateConfirmation = {
      mode,
      items,
      session: this._session,
      device: this.selectedDevice,
      trackerIds,
      trackerRefs,
      receiverBoard: this._hasReceiverUpdate() ? this.receiverInfo.boardTarget : null,
      firmwareByTarget,
    };
  },

  cancelUpdateConfirmation() {
    this.updateConfirmation = null;
  },

  confirmUpdate() {
    if (!this.updateConfirmation) return;
    const frozenPlan = this.updateConfirmation;
    this.updateConfirmation = null;
    if (frozenPlan.session !== this._session || frozenPlan.device !== this.selectedDevice) {
      this.log('✗ Confirmed device session changed; please review and confirm again.');
      return;
    }
    if (frozenPlan.trackerRefs) {
      for (const [tid, ref] of frozenPlan.trackerRefs) {
        if (this.trackers[tid] !== ref) {
          this.log(`✗ Tracker ${tid} pairing changed before confirmation; please confirm again.`);
          return;
        }
      }
    }
    this.startUpdate(frozenPlan);
  },

  // ── Update Flow ─────────────────────────────────────────────

  async startUpdate(frozenPlan = null) {
    const session = this._session;
    if (!session || (!frozenPlan && !this.canUpdate) || this.updating) return;
    if (frozenPlan && (frozenPlan.session !== session || frozenPlan.device !== this.selectedDevice)) {
      this.log('✗ Device session changed after confirmation; update cancelled.');
      return;
    }

    const mode = frozenPlan ? frozenPlan.mode : this.updateMode;
    const isBlMode = mode === 'bootloader';
    const ids = frozenPlan ? [...frozenPlan.trackerIds] : this.selectedIds;
    const requestedTrackers = frozenPlan?.trackerRefs
      ? new Map(frozenPlan.trackerRefs)
      : new Map(ids.map(tid => [tid, this.trackers[tid]]));
    const receiverBoard = frozenPlan
      ? frozenPlan.receiverBoard
      : (this._hasReceiverUpdate() ? this.receiverInfo.boardTarget : null);
    const resolveTargetFirmware = (target) => {
      if (frozenPlan) {
        const fwEntry = frozenPlan.firmwareByTarget?.[target.key] || null;
        return fwEntry ? { firmware: fwEntry, level: 'ok' } : { firmware: null, level: 'error' };
      }
      return this.mappingGuard(target);
    };

    this.updating = true;
    this.scanning = false;
    this.queryingTrackers = {};
    this.queryingReceiver = false;
    session.beginUpdate();
    clearTimeout(this._updateDismissTimer);
    clearTimeout(this._autoRescanTimer);
    this._autoRescanTimer = null;
    this.updateSuccess = null;
    this.receiverUpdateResult = null;
    this.updatePhase = '';
    this.updateStep = 0;
    this.trackerStatuses = {};
    this.batchInfo = { current: 0, total: 0, trackerIds: [] };
    this.progress = { consumed: 0, total: 1, speed: 0, inFlight: 0 };

    try {
      const failPreflight = (message) => {
        this.log(`✗ Update not started: ${message}`);
        this.updateSuccess = false;
      };
      const isSessionCurrent = () => this._session === session;
      const receiverInfo = receiverBoard && await session.queryReceiverInfo({
        preflight: true,
        isCurrent: isSessionCurrent,
      });
      session._ensureActive();
      if (!isSessionCurrent()) throw new Error('Aborted');
      if (receiverBoard) {
        this.receiverInfo = receiverInfo;
        this.receiverInfoQueried = true;
        if (!receiverInfo) return failPreflight('No firmware info response from the receiver.');
        if (receiverInfo.boardTarget !== receiverBoard) {
          return failPreflight('Receiver firmware target changed. Confirm the new target before updating.');
        }
        if (receiverInfo.protocolVersion === 0 || receiverInfo.bootloader === 'nrf5_opendfu') {
          return failPreflight('Receiver is no longer eligible for self-OTA.');
        }
        if (isBlMode && receiverInfo.bootloader !== 'adafruit_uf2') {
          return failPreflight('Receiver bootloader OTA requires Adafruit UF2 bootloader.');
        }
      }
      const receiverFwEntry = receiverInfo
        ? resolveTargetFirmware(this._targetFor('receiver', receiverInfo.boardTarget))
        : null;
      const receiverPlan = receiverInfo
        ? this._planReceiverOTA(receiverInfo, mode, receiverFwEntry)
        : null;
      if (receiverBoard && !receiverPlan) return failPreflight('Cannot prepare the mapped receiver firmware.');

      const boardGroups = new Map();
      for (const [tid, tracker] of requestedTrackers) {
        session._ensureActive();
        const confirmedBoard = tracker?.info?.boardTarget;
        const isCurrent = () => isSessionCurrent() && this.trackers[tid] === tracker;
        if (!isCurrent()) return failPreflight(`Tracker ${tid} pairing changed. Scan again before updating.`);
        if (!confirmedBoard) return failPreflight(`Tracker ${tid} has no confirmed firmware target. Refresh its info first.`);

        const info = await session.queryInfo(tid, { preflight: true, isCurrent });
        session._ensureActive();
        if (!isSessionCurrent()) throw new Error('Aborted');
        if (!isCurrent()) return failPreflight(`Tracker ${tid} pairing changed. Scan again before updating.`);

        tracker.info = info;
        tracker.infoQueried = true;
        if (info?.boardTarget !== confirmedBoard) {
          delete this.selectedTrackers[tid];
          return failPreflight(`Tracker ${tid}: ${info ? 'firmware target changed' : 'no firmware info response'}.`);
        }

        // Block OTA for nRF5 OpenDFU bootloader trackers (ACL flash protection)
        if (info.bootloader === 'nrf5_opendfu') {
          return failPreflight(`Tracker ${tid} uses nRF5 OpenDFU with ACL flash protection. Use SWD/DFU.`);
        }
        if (isBlMode && info.bootloader !== 'adafruit_uf2') {
          return failPreflight(`Tracker ${tid} does not use Adafruit UF2 bootloader.`);
        }

        const key = isBlMode ? `${info.boardTarget}:bl` : `${info.boardTarget}:${info.flashBase}`;
        if (!boardGroups.has(key)) boardGroups.set(key, { tids: [], info });
        boardGroups.get(key).tids.push(tid);
      }

      // Build batch plan with per-target firmware
      const plan = [];
      for (const group of boardGroups.values()) {
        const bt = group.info.boardTarget;
        const target = this._targetFor('tracker', bt);
        const guard = resolveTargetFirmware(target);
        const fwEntry = guard.firmware;
        if (!fwEntry || guard.level === 'error') {
          return failPreflight(`Invalid firmware mapping for tracker target: ${bt}.`);
        }

        let fw = fwEntry.parsed;
        if (isBlMode !== Boolean(fw?.isBootloader)) {
          return failPreflight(`Image purpose mismatch for tracker target: ${bt}.`);
        }
        if (isBlMode) {
          const blCheck = compareBootloaderTarget('tracker', bt, [group.info], fw);
          if (blCheck.hard || (!this.developerMode && blCheck.level === 'error')) {
            return failPreflight(`Bootloader image rejected for tracker target: ${bt} (${blCheck.code}).`);
          }
        } else {
          let deviceBase = group.info.flashBase;
          if (deviceBase === 0 && fwEntry.sdPlusApp) deviceBase = 0x27000;

          if (deviceBase !== 0 && fw.baseAddress !== deviceBase) {
            if (fw.baseAddress > deviceBase) {
              return failPreflight(`Firmware for ${bt} requires SoftDevice not present on the tracker.`);
            }
            if (looksLikeSdPlusApp(fw.data, fw.baseAddress, deviceBase)) {
              this.log(`Detected SD+App image, extracting app at 0x${deviceBase.toString(16).padStart(5, '0')}…`);
              try {
                fw = this._parseFirmware(fwEntry.raw, fwEntry.file.name, deviceBase);
                this.log(`Extracted: ${(fw.data.length / 1024).toFixed(1)} KB at 0x${fw.baseAddress.toString(16).padStart(5, '0')}`);
              } catch (e) {
                return failPreflight(`Cannot extract app for ${bt}: ${e.message}`);
              }
            } else {
              this.log(`Cross-base update: firmware at 0x${fw.baseAddress.toString(16).padStart(5, '0')}, tracker at 0x${deviceBase.toString(16).padStart(5, '0')} — proceeding`);
            }
          }
        }

        const mp = isBlMode ? 1 : (bt.includes('nrf52840') ? 2 : 1);
        for (let i = 0; i < group.tids.length; i += mp) {
          plan.push({ boardTarget: bt, ids: group.tids.slice(i, i + mp), firmware: fw });
        }
      }

      if (plan.length === 0 && !receiverPlan) return failPreflight('No valid targets found.');
      for (const [tid, tracker] of requestedTrackers) {
        if (this.trackers[tid] !== tracker) {
          return failPreflight(`Tracker ${tid} pairing changed. Scan again before updating.`);
        }
      }

      if (plan.length > 0) {
        this.log(`Update plan: ${plan.length} tracker batch(es)` + (receiverPlan ? ' + receiver' : ''));
      }

      // Execute tracker batches
      let allOk = true;
      for (let b = 0; b < plan.length; b++) {
        session._ensureActive();
        const { boardTarget, ids: batchIds, firmware: fw } = plan[b];
        if (batchIds.some((tid) => this.trackers[tid] !== requestedTrackers.get(tid))) {
          throw new Error('Tracker pairing changed after preflight; scan again before updating.');
        }
        this.batchInfo = { current: b + 1, total: plan.length, trackerIds: batchIds };
        this.progress = { consumed: 0, total: 1, speed: 0, inFlight: 0 };
        this._activeFirmware = fw;

        if (!await session.performUpdate(batchIds, fw, boardTarget)) allOk = false;

        // Brief pause between batches
        if (b + 1 < plan.length) {
          await new Promise((r) => setTimeout(r, 2000));
          session._ensureActive();
        }
      }

      session._ensureActive();
      if (allOk && receiverPlan) {
        if (plan.length > 0) {
          this.log('Tracker updates complete. Updating receiver…');
          await new Promise((r) => setTimeout(r, 2000));
        }
        session._ensureActive();
        this.receiverUpdateResult = await this._performReceiverOTA(session, receiverPlan);
        this._activeFirmware = null;
        this.log(Alpine.store('i18n').t(`receiver.updateResult.${this.receiverUpdateResult}`));
        return;
      }

      this._activeFirmware = null;
      this.updatePhase = 'complete';
      this.updateStep = 5;
      this.updateSuccess = allOk;
      this.log(allOk ? '✓ OTA update completed successfully!' : '⚠ OTA update completed with errors.');

      // Auto-dismiss success after 8 seconds
      if (allOk) {
        clearTimeout(this._updateDismissTimer);
        this._updateDismissTimer = setTimeout(() => { this.updateSuccess = null; }, 8000);
      }

      // Auto-rescan after 5 seconds
      if (allOk && plan.length > 0) {
        this.log('Auto-rescan in 5 seconds…');
        clearTimeout(this._autoRescanTimer);
        this._autoRescanTimer = setTimeout(() => {
          this._autoRescanTimer = null;
          if (this._session === session && this.updateMode === mode) this.scan();
        }, 5000);
      }

    } catch (e) {
      if (e.message === 'Aborted') {
        this.log('Update aborted.');
      } else {
        this.log(`✗ Update error: ${e.message}`);
      }
      this.updateSuccess = false;
      this._activeFirmware = null;
      await session.abort();
    } finally {
      session.endUpdate();
      this.updating = false;
      this.receiverUpdating = false;
      if (this._session && this._session !== session) {
        this.scan();
        this.queryReceiverInfo();
      }
    }
  },
  async abortUpdate() {
    if (!this.updating || !this._session?._updating) return;
    this.log('Aborting…');
    await this._session.abort();
  },

  // ── Receiver OTA ──────────────────────────────────────────────

  async queryReceiverInfo() {
    const session = this._session;
    if (!session || this.updating || this.queryingReceiver) return;
    const query = Symbol();
    this.queryingReceiver = query;
    const isCurrent = () => this._session === session && !this.updating && this.queryingReceiver === query;
    try {
      const info = await session.queryReceiverInfo({ isCurrent });
      if (!isCurrent()) return;
      if (info) {
        this.receiverInfo = info;
        this.receiverInfoQueried = true;
        this.log(
          `Receiver: v${info.version}  ${info.buildDate}  ${info.boardTarget}  ` +
          `flash:0x${info.flashBase.toString(16).padStart(5, '0')}  ` +
          `${(info.firmwareSize / 1024).toFixed(0)}KB  ${info.bootloader}` +
          (info.bootloaderVersion ? ` (v${info.bootloaderVersion})` : ''),
        );
        this._reparseReceiverFirmware();
        if (!this.scanning) this._autoMapFirmware();
        if (info.bootloader === 'nrf5_opendfu') {
          this.log('⚠ nRF5 OpenDFU bootloader detected — enter DFU mode (double-tap reset), then use Serial DFU below to flash.');
        }
      } else {
        this.receiverInfo = null;
        this.receiverInfoQueried = true;
        this.log('⚠ Receiver did not respond — tap Refresh to retry');
      }
    } catch (e) {
      if (!isCurrent()) return;
      this.receiverInfoQueried = true;
      this.log(`✗ Receiver info query error: ${e.message}`);
    } finally {
      if (isCurrent()) this.queryingReceiver = false;
    }
  },

  /** Request DFU through a ready console, then observe entry or USB disconnect. */
  async enterReceiverDfu() {
    if (this.enteringDfu) return;
    if (!('serial' in navigator)) {
      this.log('✗ Web Serial API not available');
      return;
    }
    this.enteringDfu = true;
    const t = (key, params) => Alpine.store('i18n').t(key, params);
    let selected = false;
    try {
      const port = await navigator.serial.requestPort({
        filters: [
          { usbVendorId: 0x1209 }, // pid.codes (SlimeVR/Styria)
          { usbVendorId: 0x239A }, // Adafruit
          { usbVendorId: 0x1915 }, // Nordic
          { usbVendorId: 0x2FE3 },
          { usbVendorId: 0x2886 }, // SeeedStudio
          { usbVendorId: 0x1B4F }, // SparkFun
        ],
      });
      selected = true;
      this.log(t('receiver.dfuWaiting'));
      const outcome = await requestConsoleDfu(port, navigator.serial, t, () => {
        this.log(t('receiver.dfuReady'));
      });
      this.log(t(outcome === 'entered' ? 'receiver.dfuEntered' : 'receiver.dfuDisconnected'));
      this.log(t('receiver.dfuNextStep'));

      // Scroll to Serial DFU section
      setTimeout(() => {
        document.getElementById('serial-dfu-section')?.scrollIntoView({ behavior: 'smooth' });
      }, 300);
    } catch (e) {
      if (!selected && e.name === 'NotFoundError') {
        // User cancelled the port picker
      } else {
        this.log(t('receiver.dfuError', { message: e.message }));
      }
    } finally {
      this.enteringDfu = false;
    }
  },

  /** Check if receiver firmware is mapped and supports self-OTA. */
  _hasReceiverUpdate() {
    if (!this.receiverInfo) return false;
    if (this.receiverInfo.protocolVersion === 0) return false;
    if (this.receiverInfo.bootloader === 'nrf5_opendfu') return false;
    const target = this._targetFor('receiver', this.receiverInfo.boardTarget);
    const guard = this.mappingGuard(target);
    return guard.firmware && guard.level !== 'error';
  },

  /** Resolve the receiver image before any target begins OTA. */
  _planReceiverOTA(receiverInfo, mode = this.updateMode, explicitGuard = null) {
    const bt = receiverInfo.boardTarget;
    const target = this._targetFor('receiver', bt);
    const guard = explicitGuard || this.mappingGuard(target);
    const fwEntry = guard.firmware;
    if (!fwEntry || guard.level === 'error') return null;

    let fw = fwEntry.parsed;
    const isBlMode = mode === 'bootloader';
    if (isBlMode !== Boolean(fw?.isBootloader)) return null;
    if (isBlMode) {
      const blCheck = compareBootloaderTarget('receiver', bt, [receiverInfo], fw);
      if (blCheck.hard || (!this.developerMode && blCheck.level === 'error')) return null;
      return { boardTarget: bt, firmware: fw };
    }

    let deviceBase = receiverInfo.flashBase;
    if (deviceBase === 0 && fwEntry.sdPlusApp) deviceBase = 0x27000;

    if (deviceBase !== 0 && fw.baseAddress !== deviceBase) {
      if (fw.baseAddress > deviceBase) {
        this.log(`✗ Firmware base 0x${fw.baseAddress.toString(16).padStart(5, '0')} > receiver base 0x${deviceBase.toString(16).padStart(5, '0')} — firmware requires SoftDevice not present.`);
        return null;
      }
      if (looksLikeSdPlusApp(fw.data, fw.baseAddress, deviceBase)) {
        this.log(`Detected SD+App image, extracting app at 0x${deviceBase.toString(16).padStart(5, '0')}…`);
        try {
          fw = this._parseFirmware(fwEntry.raw, fwEntry.file.name, deviceBase);
          this.log(`Extracted: ${(fw.data.length / 1024).toFixed(1)} KB at 0x${fw.baseAddress.toString(16).padStart(5, '0')}`);
        } catch (e) {
          this.log(`✗ Cannot extract app from SD+App image: ${e.message}`);
          return null;
        }
      } else {
        this.log(`Cross-base update: firmware at 0x${fw.baseAddress.toString(16).padStart(5, '0')}, receiver at 0x${deviceBase.toString(16).padStart(5, '0')} — proceeding`);
      }
    }
    return { boardTarget: bt, firmware: fw };
  },

  async _performReceiverOTA(session, { boardTarget: bt, firmware: fw }) {
    this.receiverUpdating = true;
    this._activeFirmware = fw;
    this.progress = { consumed: 0, total: 1, speed: 0, inFlight: 0 };
    this.log(`Updating receiver (${bt}, ${(fw.data.length / 1024).toFixed(1)} KB)…`);

    try {
      return await session.performReceiverUpdate(fw, bt);
    } catch (e) {
      this.log(`✗ Receiver OTA error: ${e.message}`);
      return 'failed';
    } finally {
      this.receiverUpdating = false;
    }
  },

  /** Standalone receiver update (kept for callers outside the unified card). */
  async startReceiverUpdate() {
    if (!this._session || !this.receiverInfo || !this._hasReceiverUpdate()) return;
    const target = this._targetFor('receiver', this.receiverInfo.boardTarget);
    const items = this._confirmationItems([target]);
    if (items.some((item) => item.level === 'error')) return;
    this.updateConfirmation = {
      mode: this.updateMode,
      items,
      trackerIds: [],
      receiverBoard: this.receiverInfo.boardTarget,
      firmwareByTarget: { [target.key]: items[0].firmware },
    };
  },

  // ── GitHub Downloads ──────────────────────────────────────────

  async ghLoadReleases() {
    if (this.ghReleases.length > 0) return;
    this.ghLoading = true;
    try {
      this.ghReleases = await fetchReleases();
      if (this.ghReleases.length > 0) this.ghSelectedRelease = this.ghReleases[0].tag;
      this.log(`Loaded ${this.ghReleases.length} release(s) from GitHub`);
    } catch (e) {
      this.log(`✗ Failed to load releases: ${e.message}`);
    } finally {
      this.ghLoading = false;
    }
  },

  async ghLoadBootloaderReleases() {
    if (this.ghBootloaderReleases.length > 0) return;
    this.ghLoading = true;
    try {
      this.ghBootloaderReleases = await fetchBootloaderReleases();
      if (this.ghBootloaderReleases.length > 0) {
        this.ghSelectedBootloaderRelease = this.ghBootloaderReleases[0].tag;
      }
      this.log(`Loaded ${this.ghBootloaderReleases.length} bootloader release(s) from GitHub`);
    } catch (e) {
      this.log(`✗ Failed to load bootloader releases: ${e.message}`);
    } finally {
      this.ghLoading = false;
    }
  },

  async ghLoadCIRuns() {
    if (this.ghCIRuns.length > 0) return; // already loaded
    this.ghLoading = true;
    try {
      this.ghCIRuns = await fetchCIRuns();
      this.log(`Loaded ${this.ghCIRuns.length} tracker CI run(s) from GitHub`);
    } catch (e) {
      this.log(`✗ Failed to load tracker CI runs: ${e.message}`);
    } finally {
      this.ghLoading = false;
    }
  },

  async ghLoadReceiverCIRuns() {
    if (this.ghReceiverCIRuns.length > 0) return; // already loaded
    this.ghLoading = true;
    try {
      this.ghReceiverCIRuns = await fetchReceiverCIRuns();
      this.log(`Loaded ${this.ghReceiverCIRuns.length} receiver CI run(s) from GitHub`);
    } catch (e) {
      this.log(`✗ Failed to load receiver CI runs: ${e.message}`);
    } finally {
      this.ghLoading = false;
    }
  },

  async ghSelectRun(runId) {
    this.ghSelectedRun = runId;
    this.ghRunArtifacts = [];
    this.ghArtifactsLoading = true;
    try {
      this.ghRunArtifacts = await fetchRunArtifacts(runId);
    } catch (e) {
      this.log(`✗ Failed to load artifacts: ${e.message}`);
    } finally {
      this.ghArtifactsLoading = false;
    }
  },

  async ghSelectReceiverRun(runId) {
    this.ghSelectedReceiverRun = runId;
    this.ghReceiverRunArtifacts = [];
    this.ghArtifactsLoading = true;
    try {
      this.ghReceiverRunArtifacts = await fetchReceiverRunArtifacts(runId);
    } catch (e) {
      this.log(`✗ Failed to load receiver artifacts: ${e.message}`);
    } finally {
      this.ghArtifactsLoading = false;
    }
  },

  get ghCurrentRelease() {
    return this.ghReleases.find((r) => r.tag === this.ghSelectedRelease);
  },

  get ghCurrentBootloaderRelease() {
    return this.ghBootloaderReleases.find((r) => r.tag === this.ghSelectedBootloaderRelease);
  },

  get ghFilteredBootloaderAssets() {
    const release = this.ghCurrentBootloaderRelease;
    if (!release) return [];
    const connectedBoards = new Set();
    for (const bt of this.ghDetectedTargets) {
      const spec = bootloaderSpecForTarget(bt);
      if (spec) connectedBoards.add(spec.board);
    }
    if (this.receiverInfo?.boardTarget) {
      const spec = bootloaderSpecForTarget(this.receiverInfo.boardTarget);
      if (spec) connectedBoards.add(spec.board);
    }
    const annotated = release.assets.map((asset) => {
      const blBoard = matchBootloaderAssetBoard(asset.name);
      const matched = Boolean(blBoard && connectedBoards.has(blBoard));
      return { ...asset, _matchedTarget: blBoard, _matched: matched };
    });
    annotated.sort((a, b) => {
      if (a._matched && !b._matched) return -1;
      if (!a._matched && b._matched) return 1;
      return a.name.localeCompare(b.name);
    });
    if (this.ghFilterByTarget && connectedBoards.size > 0) {
      return annotated.filter((item) => item._matched);
    }
    return annotated;
  },

  get ghCurrentRun() {
    return this.ghCIRuns.find((r) => r.id === this.ghSelectedRun);
  },

  /** Unique board targets detected from connected trackers. */
  get ghDetectedTargets() {
    return this.uniqueBoardTargets; // reuse existing computed
  },

  /** Annotate and filter/sort release assets by detected tracker board targets. */
  get ghFilteredReleaseAssets() {
    const release = this.ghCurrentRelease;
    if (!release) return [];
    // Filter by type (tracker/receiver/all)
    let assets = release.assets;
    if (this.ghReleaseFilter !== 'all') {
      assets = assets.filter((a) => a.type === this.ghReleaseFilter);
    }
    const isReceiver = this.ghReleaseFilter === 'receiver';
    const isAll = this.ghReleaseFilter === 'all';
    return this._ghFilterAssets(assets, isReceiver, isAll);
  },

  /** Annotate and filter/sort CI artifacts by detected tracker board targets. */
  get ghFilteredArtifacts() {
    return this._ghFilterAssets(this.ghRunArtifacts, false);
  },

  /** Annotate and filter/sort receiver CI artifacts by receiver board target. */
  get ghFilteredReceiverArtifacts() {
    return this._ghFilterAssets(this.ghReceiverRunArtifacts, true);
  },

  /** Filter and sort asset/artifact list: matched items first, optionally hide unmatched. */
  _ghFilterAssets(items, isReceiver = false, isAll = false) {
    const trkTargets = this.ghDetectedTargets;
    const rcvTargets = this.receiverInfo?.boardTarget ? [this.receiverInfo.boardTarget] : [];

    const annotated = items.map((item) => {
      let board, matched;
      if (isAll) {
        // Try both matchers: receiver first (more specific), then tracker
        const rcvBoard = matchReceiverBoardTarget(item.name);
        const trkBoard = matchBoardTarget(item.name);
        if (rcvBoard && rcvTargets.includes(rcvBoard)) {
          board = rcvBoard;
          matched = true;
        } else if (trkBoard && trkTargets.includes(trkBoard)) {
          board = trkBoard;
          matched = true;
        } else {
          board = rcvBoard || trkBoard;
          matched = false;
        }
      } else {
        const targets = isReceiver ? rcvTargets : trkTargets;
        const matchFn = isReceiver ? matchReceiverBoardTarget : matchBoardTarget;
        board = matchFn(item.name);
        matched = board && targets.includes(board);
      }
      return { ...item, _matchedTarget: board, _matched: matched };
    });

    // Sort: matched items first, then alphabetically
    annotated.sort((a, b) => {
      if (a._matched && !b._matched) return -1;
      if (!a._matched && b._matched) return 1;
      return a.name.localeCompare(b.name);
    });

    if (this.ghFilterByTarget && (trkTargets.length > 0 || rcvTargets.length > 0)) {
      return annotated.filter((item) => item._matched);
    }
    return annotated;
  },

  /** Switch GitHub tab and lazy-load data. */
  ghSwitchTab(tab) {
    this.ghTab = tab;
    if (tab === 'releases') this.ghLoadReleases();
    else if (tab === 'bootloaders') this.ghLoadBootloaderReleases();
    else if (tab === 'ci') this.ghLoadCIRuns();
    else if (tab === 'receiver-ci') this.ghLoadReceiverCIRuns();
  },

  /** Toggle the GitHub downloads section. */
  ghToggle() {
    this.ghExpanded = !this.ghExpanded;
    if (this.ghExpanded) {
      if (this.ghTab === 'releases') this.ghLoadReleases();
      else if (this.ghTab === 'bootloaders') this.ghLoadBootloaderReleases();
      else if (this.ghTab === 'ci') this.ghLoadCIRuns();
      else if (this.ghTab === 'receiver-ci') this.ghLoadReceiverCIRuns();
    }
  },

  /** Download key for tracking per-item download state. */
  _ghDlKey(name) {
    return `${this.ghTab}:${name}`;
  },

  /** Download a release asset — tries direct fetch, falls back to new tab. */
  async ghDownloadRelease(asset) {
    const key = this._ghDlKey(asset.name);
    this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 0, error: null } };

    try {
      // Try direct download (unlikely to work due to CORS)
      const result = await downloadReleaseAsset(asset.downloadUrl, (p) => {
        this.ghDownloading = { ...this.ghDownloading, [key]: { progress: p, error: null } };
      });

      if (result) {
        // Success — parse and add as firmware
        const loaded = await this._addFirmwareFromBuffer(result.data, asset.name);
        if (!loaded.ok) {
          this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 0, error: loaded.error, done: false } };
          return;
        }
        this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 1, error: null, done: true } };
        this.log(`✓ Downloaded and loaded: ${asset.name}`);
      } else {
        // CORS blocked — open in new tab
        openDownloadUrl(asset.downloadUrl);
        this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 0, error: null, fallback: true } };
        this.log(`Opening download link for ${asset.name} (CORS restricted, use drag-and-drop to load)`);
      }
    } catch (e) {
      this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 0, error: e.message } };
      this.log(`✗ Download error (${asset.name}): ${e.message}`);
    }
  },

  /** Download a CI artifact via nightly.link, extract zip, load .uf2. */
  async ghDownloadArtifact(artifact) {
    const key = this._ghDlKey(artifact.name);
    this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 0, error: null } };

    try {
      const uf2Files = await downloadArtifact(artifact.downloadUrl, (p) => {
        this.ghDownloading = { ...this.ghDownloading, [key]: { progress: p, error: null } };
      });

      if (uf2Files) {
        let loadedCount = 0;
        let firstError = null;
        for (const uf2 of uf2Files) {
          const loaded = await this._addFirmwareFromBuffer(uf2.data, uf2.name);
          if (loaded.ok) loadedCount++;
          else if (!firstError) firstError = loaded.error;
        }
        if (loadedCount === 0 || firstError) {
          this.ghDownloading = {
            ...this.ghDownloading,
            [key]: { progress: 0, error: firstError || 'No valid firmware files found', done: false },
          };
          return;
        }
        this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 1, error: null, done: true } };
        this.log(`✓ Downloaded and extracted: ${artifact.name} (${loadedCount} file(s))`);
      } else {
        openDownloadUrl(artifact.downloadUrl.replace(/\.zip$/, ''));
        this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 0, error: null, fallback: true } };
        this.log(`Opening download link for ${artifact.name} (CORS restricted, drop .zip file to load)`);
      }
    } catch (e) {
      this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 0, error: e.message } };
      this.log(`✗ Artifact download error (${artifact.name}): ${e.message}`);
    }
  },

  /** Add firmware from an ArrayBuffer (from GitHub download). */
  async _addFirmwareFromBuffer(buffer, name) {
    try {
      let parsed = this._parseFirmware(buffer, name);
      const id = this._nextFwId++;
      const isBl = Boolean(parsed.isBootloader);
      const identity = isBl
        ? { role: 'bootloader', boardTarget: parsed.bootloaderBoardId, ambiguous: false, candidates: [] }
        : detectFirmwareIdentity(name);
      const detectedBoard = isBl ? parsed.bootloaderBoardId : identity.boardTarget;
      const isReceiverFw = !isBl && identity.role === 'receiver';
      let sdPlusApp = false;
      if (!isBl && isReceiverFw && this.receiverInfo && parsed.baseAddress !== this.receiverInfo.flashBase) {
        if (parsed.baseAddress > this.receiverInfo.flashBase) {
          this.log(`⚠ ${name}: base 0x${parsed.baseAddress.toString(16)} > receiver 0x${this.receiverInfo.flashBase.toString(16)} — requires SoftDevice not present`);
        } else if (looksLikeSdPlusApp(parsed.data, parsed.baseAddress, this.receiverInfo.flashBase)) {
          sdPlusApp = true;
          parsed = this._parseFirmware(buffer, name, this.receiverInfo.flashBase);
        }
      } else if (!isBl && !isReceiverFw && parsed.baseAddress < 0x27000) {
        sdPlusApp = looksLikeSdPlusApp(parsed.data, parsed.baseAddress, 0x27000);
      }

      const file = { name, size: buffer.byteLength };
      this.firmwareFiles = [...this.firmwareFiles, { id, file, raw: buffer, parsed, identity, detectedBoard, sdPlusApp }];
      this.log(
        isBl
          ? `✓ Bootloader loaded: ${name} — ${(parsed.data.length / 1024).toFixed(1)} KB, ` +
            `${parsed.bootloaderChip}, Board-ID: ${parsed.bootloaderBoardId}` +
            (parsed.bootloaderVersion ? `, v${parsed.bootloaderVersion}` : '')
          : `✓ Firmware loaded: ${name} — ` +
            `${(parsed.data.length / 1024).toFixed(1)} KB, ` +
            `CRC: 0x${parsed.crc32.toString(16).toUpperCase().padStart(8, '0')}` +
            (sdPlusApp ? ' [SD+App]' : '') +
            (identity.role ? ` → ${identity.role}:${detectedBoard}` : ' [target unknown]'),
      );
      this._autoMapFirmware();
      this._syncFirmwareStore();
      return { ok: true };
    } catch (e) {
      this.log(`✗ Firmware parse error (${name}): ${e.message}`);
      return { ok: false, error: e.message };
    }
  },

  /** Get download state for a specific item. */
  ghDlState(name) {
    const key = this._ghDlKey(name);
    return this.ghDownloading[key] || null;
  },

  /** Check if a download is in progress for a specific item. */
  ghIsDownloading(name) {
    const state = this.ghDlState(name);
    return state && !state.done && !state.error && !state.fallback;
  },

  /** Save a release asset directly to disk (opens browser download). */
  ghSaveReleaseToDisk(asset) {
    openDownloadUrl(asset.downloadUrl);
  },

  /** Download a CI artifact and save the extracted .uf2 to disk. */
  async ghSaveArtifactToDisk(artifact) {
    const key = this._ghDlKey(artifact.name) + ':save';
    this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 0, error: null } };

    try {
      const uf2Files = await downloadArtifact(artifact.downloadUrl, (p) => {
        this.ghDownloading = { ...this.ghDownloading, [key]: { progress: p, error: null } };
      });

      if (uf2Files && uf2Files.length > 0) {
        for (const uf2 of uf2Files) {
          const blob = new Blob([uf2.data], { type: 'application/octet-stream' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = uf2.name;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
        }
        this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 1, error: null, done: true } };
        this.log(`✓ Saved to disk: ${uf2Files.map(f => f.name).join(', ')}`);
      } else {
        openDownloadUrl(artifact.downloadUrl.replace(/\.zip$/, ''));
        this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 0, error: null, fallback: true } };
      }
    } catch (e) {
      this.ghDownloading = { ...this.ghDownloading, [key]: { progress: 0, error: e.message } };
      this.log(`✗ Save error (${artifact.name}): ${e.message}`);
    }
  },
}));

// ── Register Serial DFU component ─────────────────────────────────
import './serial-dfu-ui.js';
import './i18n.js';

// ── Shared Firmware Store ───────────────────────────────────────────
// Bridges the main OTA app's firmware list to the Serial DFU component
Alpine.store('firmware', {
  files: [], // [{ id, name, size, data: ArrayBuffer, format, boardTarget }]
});

// ── Start Alpine ──────────────────────────────────────────────────

Alpine.start();
