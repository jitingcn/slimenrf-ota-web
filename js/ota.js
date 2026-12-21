// SlimeNRF ESB OTA Session Manager — WebHID + OTA protocol flow
// Translates the Python esb_ota.py OTAClient + update flow for WebHID.

import {
  REPORT_SIZE, HID_OTA_FW_INFO, HID_OTA_STATUS,
  OTA_STATUS_READY, OTA_STATUS_RECEIVING, OTA_STATUS_VERIFY_OK,
  OTA_STATUS_ACTIVATING, OTA_STATUS_COMPLETE, TERMINAL_STATUSES,
  OTA_BEGIN_DETAIL_BUSY, OTA_BEGIN_DETAIL_DIRECT_REQUIRED,
  OTA_DATA_MAX_PAYLOAD, MAX_IN_FLIGHT, BURST_SIZE,
  RECEIVER_OTA_ID,
  buildQueryInfo, buildBegin, buildData, buildVerify,
  buildActivate, buildAbort,
  parseStatus, parseFwInfo,
} from './protocol.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── OTA Session ─────────────────────────────────────────────────────

/**
 * Manages an OTA firmware update session over a WebHID device.
 *
 * Callbacks object:
 *   onLog(message: string)
 *   onProgress({ consumed, total, speed, inFlight })
 *   onPhase(phase: string, step: number)
 *   onTrackerStatus(trackerId: number, statusName: string)
 *   onBatchInfo({ current, total, trackerIds })
 */
export class OTASession {
  constructor(device, callbacks = {}) {
    this.device = device;
    this.cb = callbacks;
    this._reportHandlers = [];
    this._inputHandler = this._onInputReport.bind(this);
    this._aborted = false;
    this._infoTail = Promise.resolve();
    this._infoGeneration = 0;
    this._cancelInfoWait = null;
    this._updating = false;
    this._destroyed = false;
    this._abortPromise = null;
    this._abortTarget = null;
    this._trackerAbortIds = new Set();
    device.addEventListener('inputreport', this._inputHandler);
  }

  beginUpdate() {
    this._updating = true;
    this._cancelInfoQueries();
    this._aborted = false;
    this._abortPromise = null;
    this._abortTarget = null;
    this._trackerAbortIds.clear();
    this._reportHandlers = [];
  }

  endUpdate() {
    this._updating = false;
    this._aborted = false;
    this._cancelInfoQueries();
  }

  destroy() {
    this._destroyed = true;
    this._cancelInfoQueries();
    this.device.removeEventListener('inputreport', this._inputHandler);
    this._reportHandlers = [];
  }

  abort() {
    this._aborted = true;
    this._cancelInfoQueries();
    return this._abortPromise ??= (
      this._abortTarget === null
        ? this._abortOwnedTrackers()
        : this._send(buildAbort(this._abortTarget))
    ).catch(() => {});
  }

  _abortOwnedTrackers() {
    const ids = [...this._trackerAbortIds];
    this._trackerAbortIds.clear();
    return Promise.all(ids.map((id) => this._send(buildAbort(id))));
  }

  _ensureActive() {
    if (this._aborted) throw new Error('Aborted');
  }

  // ── Internal helpers ────────────────────────────────────────────

  _log(msg) { this.cb.onLog?.(msg); }

  _onInputReport(event) {
    if (this._reportHandlers.length === 0) return;
    const { buffer, byteOffset, byteLength } = event.data;
    const frame = new Uint8Array(buffer, byteOffset, Math.min(byteLength, REPORT_SIZE));
    for (let offset = 0; offset < frame.length; offset += 16) {
      if (frame[offset] >= 0xf0 && frame[offset] <= 0xf7) {
        const sub = frame.subarray(offset, offset + 16);
        for (const handler of this._reportHandlers) handler(sub);
      }
    }
  }

  _addHandler(fn) {
    this._reportHandlers.push(fn);
    return () => { this._reportHandlers = this._reportHandlers.filter((h) => h !== fn); };
  }

  async _send(pkt) {
    await this.device.sendReport(0x00, pkt);
  }

  /** Send multiple packets concurrently. */
  async _sendBatch(pkts) {
    await Promise.all(pkts.map(p => this.device.sendReport(0x00, p)));
  }

  _cancelInfoQueries() {
    this._infoGeneration++;
    this._cancelInfoWait?.();
  }

  _collectReports(trackerId, { timeoutMs, retryMs, isCurrent }) {
    const request = buildQueryInfo(trackerId);
    return new Promise((resolve, reject) => {
      const chunks = new Array(6);
      let receivedBase = 0;
      let active = true;
      let deadline;
      let retry;
      let chunk5Grace;
      const finish = (error) => {
        if (!active) return;
        active = false;
        clearTimeout(deadline);
        clearTimeout(retry);
        clearTimeout(chunk5Grace);
        remove();
        this._cancelInfoWait = null;
        if (error) reject(error);
        else resolve(isCurrent() && receivedBase === 5 ? parseFwInfo(chunks) : null);
      };
      const remove = this._addHandler((report) => {
        if (!isCurrent()) { finish(); return; }
        if (report.length !== 16 || report[0] !== HID_OTA_FW_INFO || report[1] !== trackerId) return;
        const idx = report[2];
        if (idx > 5 || chunks[idx]) return;
        if (idx === 5) {
          // Ignore a stray chunk 5 arriving before base chunks 0..4.
          if (receivedBase === 0) return;
          chunks[5] = report;
          if (receivedBase === 5) finish();
          return;
        }
        chunks[idx] = report;
        if (++receivedBase === 1) {
          clearTimeout(retry);
          clearTimeout(deadline);
          deadline = setTimeout(finish, 500);
        }
        if (receivedBase === 5) {
          if (chunks[5]) finish();
          else if (!chunk5Grace) chunk5Grace = setTimeout(finish, 50);
        }
      });
      const send = async () => {
        if (!isCurrent()) { finish(); return; }
        try {
          await this._send(request);
          if (active && receivedBase === 0 && retryMs) retry = setTimeout(send, retryMs);
        } catch (error) {
          finish(error);
        }
      };
      this._cancelInfoWait = finish;
      deadline = setTimeout(finish, timeoutMs);
      send();
    });
  }

  // ── Discover Trackers ───────────────────────────────────────────

  /**
   * Listen for HID reports to discover connected trackers.
   * Returns { [trackerId]: { addr: string, online: boolean } }
   */
  async discoverTrackers(durationMs = 1500) {
    const trackers = {};

    const handler = (event) => {
      const dv = event.data;
      const data = new Uint8Array(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength));
      for (let off = 0; off < Math.min(data.length, 64); off += 16) {
        const sub = data.subarray(off, off + 16);
        if (sub.length < 8) continue;
        const pktType = sub[0];
        const tid = sub[1];

        if (pktType === 0xff && tid < 64) {
          // Address registration — tracker is registered but may be offline
          const addr = Array.from(sub.slice(2, 8)).reverse()
            .map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
          if (!(tid in trackers)) trackers[tid] = { addr, online: false };
          else trackers[tid].addr = addr;
        } else if (pktType !== 0 && pktType < 0xf0 && tid < 64) {
          // Active data packet — tracker is online
          if (!(tid in trackers)) trackers[tid] = { addr: '', online: true };
          else trackers[tid].online = true;
        }
      }
    };

    this.device.addEventListener('inputreport', handler);
    await sleep(durationMs);
    this.device.removeEventListener('inputreport', handler);
    return trackers;
  }

  // ── Query Firmware Info ─────────────────────────────────────────

  queryInfo(trackerId, { preflight = false, isCurrent } = {}) {
    const generation = this._infoGeneration;
    const canQuery = () => generation === this._infoGeneration && !this._destroyed &&
      !this._aborted && preflight === this._updating && (isCurrent?.() ?? true);
    if (!canQuery()) return Promise.resolve(null);

    const receiver = trackerId === RECEIVER_OTA_ID;
    const query = this._infoTail.then(() => canQuery() ? this._collectReports(trackerId, {
      timeoutMs: receiver ? 5000 : 26000,
      retryMs: receiver ? 0 : 1500,
      isCurrent: canQuery,
    }) : null);
    this._infoTail = query.catch(() => {});
    return query;
  }

  async _waitForMultiStatus(trackerIds, accepts, timeoutMs, send, resendIntervalMs = 3000) {
    const results = {};
    const pending = new Set(trackerIds);
    const sent = new Set();
    const owned = new Set(trackerIds.filter((id) => this._trackerAbortIds.has(id)));
    const deadline = performance.now() + timeoutMs;
    let nextSend = 0;
    let attempts = 0;

    const remove = this._addHandler((report) => {
      if (report[0] !== HID_OTA_STATUS) return;
      const tid = report[1];
      const wasSent = sent.has(tid);
      if (!wasSent && !owned.has(tid)) return;
      const st = parseStatus(report);
      if (!st) return;
      const terminal = st.beginDetail !== OTA_BEGIN_DETAIL_BUSY && TERMINAL_STATUSES.has(st.status);
      if (!wasSent && !terminal) return;
      if (!pending.has(tid) && (!terminal || TERMINAL_STATUSES.has(results[tid].status))) return;
      if (!accepts(st, terminal)) return;
      results[tid] = st;
      pending.delete(tid);
    });

    try {
      while (pending.size > 0 && performance.now() < deadline) {
        this._ensureActive();

        if (performance.now() >= nextSend) {
          if (attempts > 0) {
            this._log(`  (retry #${attempts} for tracker${pending.size > 1 ? 's' : ''} ${[...pending].sort().join(', ')})`);
          }
          attempts++;
          for (const tid of pending) {
            this._ensureActive();
            // A report can arrive before sendReport resolves.
            sent.add(tid);
            await send(tid);
            await sleep(50);
          }
          nextSend = performance.now() + resendIntervalMs;
        }

        if (pending.size > 0) await sleep(100);
      }
      this._ensureActive();
      return results;
    } finally {
      remove();
    }
  }

  // ── Stream Data ─────────────────────────────────────────────────

  async _streamData(activeIds, firmware, totalPackets, terminal) {
    const imageSize = firmware.data.length;
    let nextSeq = 0;
    const trkSeq = Object.fromEntries(activeIds.map((id) => [id, 0]));
    let warmup = true;
    const t0 = performance.now();

    const remove = this._addHandler((report) => {
      if (report[0] !== HID_OTA_STATUS) return;
      const tid = report[1];
      if (!(tid in trkSeq)) return;
      const st = parseStatus(report);
      if (!st || terminal.has(tid)) return;
      if (st.status !== OTA_STATUS_READY && st.status !== OTA_STATUS_RECEIVING) return;
      trkSeq[tid] = st.nextSeq;
      if (warmup && st.nextSeq > 0) warmup = false;
    });

    const alive = () => activeIds.filter((t) => !terminal.has(t));
    const minSeq = () => Math.min(...alive().map((t) => trkSeq[t] ?? 0));

    let lastProgressTime = 0;
    const reportProgress = (force = false) => {
      const now = performance.now();
      if (!force && now - lastProgressTime < 100) return; // throttle to 10 Hz
      lastProgressTime = now;
      const ids = alive();
      if (ids.length === 0) return;
      const consumed = minSeq();
      const elapsed = (performance.now() - t0) / 1000;
      const bytes = Math.min(consumed * OTA_DATA_MAX_PAYLOAD, imageSize);
      const speed = elapsed > 0 ? bytes / elapsed / 1024 : 0;
      this.cb.onProgress?.({ consumed, total: totalPackets, speed, inFlight: nextSeq - consumed });
    };

    try {
      const maxAttempts = 5;
      let attempt = 0;
      const overallDeadline = performance.now() + 120_000;

      outer:
      while (attempt < maxAttempts && performance.now() < overallDeadline) {
        if (this._aborted) throw new Error('Aborted');
        if (alive().length === 0) { this._log('All trackers failed.'); return []; }

        // ── Streaming phase ───────────────────────────────────
        while (nextSeq < totalPackets && performance.now() < overallDeadline) {
          if (this._aborted) throw new Error('Aborted');
          if (alive().length === 0) return [];

          const consumed = minSeq();
          const inFlight = nextSeq - consumed;

          if (inFlight >= MAX_IN_FLIGHT) {
            await sleep(5);
            reportProgress();
            continue;
          }

          const headroom = MAX_IN_FLIGHT - inFlight;
          const burst = warmup ? Math.min(8, headroom) : Math.min(BURST_SIZE, headroom);

          const pkts = [];
          for (let i = 0; i < burst && nextSeq < totalPackets; i++) {
            const off = nextSeq * OTA_DATA_MAX_PAYLOAD;
            const chunk = firmware.data.subarray(off, off + OTA_DATA_MAX_PAYLOAD);
            pkts.push(buildData(activeIds[0], nextSeq, chunk));
            nextSeq++;
          }
          await this._sendBatch(pkts);

          await sleep(1); // yield for input reports
          reportProgress();
        }

        // ── Gap-fill phase ────────────────────────────────────
        let stallCount = 0;
        let prevMin = -1;
        const gapDeadline = performance.now() + 15_000;

        while (performance.now() < gapDeadline) {
          if (this._aborted) throw new Error('Aborted');
          if (alive().length === 0) return [];

          const consumed = minSeq();
          if (consumed >= totalPackets) break outer;

          await sleep(200);

          const newMin = minSeq();
          if (newMin >= totalPackets) break outer;

          if (newMin === prevMin) {
            stallCount++;
            const currentInFlight = nextSeq - newMin;
            if (stallCount >= 5 && currentInFlight === 0) {
              const rem = totalPackets - newMin;
              this._log(`Gap-fill #${attempt + 1}: resending from seq ${newMin} (${rem} remaining)`);
              nextSeq = newMin;
              warmup = false;
              attempt++;
              continue outer;
            }
          } else {
            stallCount = 0;
          }
          prevMin = newMin;
          reportProgress();
        }

        // If gap timeout expired without resolving, break
        if (minSeq() < totalPackets) break;
      }

      const elapsed = (performance.now() - t0) / 1000;
      const perTracker = imageSize / elapsed / 1024;
      const streamedIds = alive();
      if (streamedIds.length === 0) return [];
      const nActive = streamedIds.length;
      this._log(
        `Transfer complete: ${(imageSize / 1024).toFixed(1)} KB in ${elapsed.toFixed(1)}s ` +
        `(${perTracker.toFixed(1)} KB/s per tracker, ${(perTracker * nActive).toFixed(1)} KB/s total)`
      );
      return streamedIds;

    } finally {
      remove();
    }
  }

  // ── Full Update Flow ────────────────────────────────────────────

  /**
   * Return true only if all requested trackers complete. Unconfirmed BEGIN
   * throws: these targets may still be admitted to the receiver's shared ring.
   */
  async performUpdate(trackerIds, firmware, boardTarget) {
    this._ensureActive();
    if (firmware?.isBootloader && trackerIds.length !== 1) {
      throw new Error('Bootloader OTA must run one tracker at a time (parallel=1)');
    }
    const terminal = new Map();
    const remove = this._addHandler((report) => {
      if (report[0] !== HID_OTA_STATUS || !this._trackerAbortIds.has(report[1])) return;
      const st = parseStatus(report);
      if (!st || st.beginDetail === OTA_BEGIN_DETAIL_BUSY || !TERMINAL_STATUSES.has(st.status)) return;
      this._trackerAbortIds.delete(st.trackerId);
      terminal.set(st.trackerId, st);
      this._log(`Tracker ${st.trackerId}: ${st.statusName}`);
      this.cb.onTrackerStatus?.(st.trackerId, st.statusName);
    });

    try {
      const ok = await this._performTrackerBatch(trackerIds, firmware, boardTarget, terminal);
      await this._abortOwnedTrackers();
      this._ensureActive();
      return ok;
    } catch (e) {
      await this._abortPromise;
      await this._abortOwnedTrackers().catch(() => {});
      throw e;
    } finally {
      remove();
    }
  }

  async _performTrackerBatch(trackerIds, firmware, boardTarget, terminal) {
    const totalPackets = Math.ceil(firmware.data.length / OTA_DATA_MAX_PAYLOAD);
    const imageSize = firmware.data.length;

    this._log(`\n${'═'.repeat(50)}`);
    if (firmware.isBootloader) {
      this._log(`ESB OTA Bootloader Update — ${trackerIds.length} tracker(s): ${trackerIds.join(', ')}`);
      this._log(`Bootloader ID: ${firmware.bootloaderBoardId} (${firmware.bootloaderChip})`);
    } else {
      this._log(`ESB OTA Update — ${trackerIds.length} tracker(s): ${trackerIds.join(', ')}`);
    }
    this._log(`Board: ${boardTarget}  Size: ${(imageSize / 1024).toFixed(1)} KB  CRC: 0x${firmware.crc32.toString(16).toUpperCase().padStart(8, '0')}`);
    this._log(`${'═'.repeat(50)}`);

    // ── Step 1: BEGIN ─────────────────────────────────────────
    this.cb.onPhase?.('begin', 1);
    this._log(`[1/4] Sending BEGIN to ${trackerIds.length} tracker(s)…`);
    const busy = new Set();
    const busyAttempt = new Set();
    const readyResults = await this._waitForMultiStatus(
      trackerIds, (st, isTerminal) => {
        const tid = st.trackerId;
        if (st.beginDetail === OTA_BEGIN_DETAIL_BUSY) {
          busyAttempt.add(tid);
          if (!busy.has(tid)) this._log(`  Tracker ${tid}: BEGIN busy (retrying)`);
          busy.add(tid);
          return false;
        }
        if (busyAttempt.has(tid)) return false;
        // COMPLETE without a preceding admission belongs to an earlier OTA.
        if (isTerminal) return st.status !== OTA_STATUS_COMPLETE || terminal.has(tid);
        if ((st.status !== OTA_STATUS_READY && st.status !== OTA_STATUS_RECEIVING) ||
            st.nextSeq !== 0 || st.bytesWritten !== 0) return false;
        this._trackerAbortIds.add(tid);
        return true;
      }, 15_000,
      (tid) => {
        busyAttempt.delete(tid);
        return this._send(buildBegin(tid, imageSize, firmware.crc32,
          totalPackets, boardTarget, firmware.baseAddress));
      },
    );

    const activeIds = [];
    const unresolved = [];
    for (const tid of trackerIds) {
      const st = readyResults[tid];
      if (!st) {
        const status = busy.has(tid) ? 'Busy' : 'No Response';
        this._log(`  Tracker ${tid}: ${status}`);
        this.cb.onTrackerStatus?.(tid, status);
        unresolved.push(tid);
      } else if (TERMINAL_STATUSES.has(st.status)) {
        const status = st.beginDetail === OTA_BEGIN_DETAIL_DIRECT_REQUIRED
          ? 'Direct Link Required' : st.statusName;
        this._log(`  Tracker ${tid}: Rejected (${status})`);
        this.cb.onTrackerStatus?.(tid, status);
      } else {
        this._log(`  Tracker ${tid}: Ready`);
        this.cb.onTrackerStatus?.(tid, 'Ready');
        activeIds.push(tid);
      }
    }

    if (unresolved.length > 0) {
      throw new Error(`Unconfirmed BEGIN for tracker(s) ${unresolved.join(', ')}; not sending firmware data.`);
    }

    if (activeIds.length === 0) {
      this._log('Error: No trackers ready for update.');
      return false;
    }

    // ── Step 2: Stream DATA ───────────────────────────────────
    this.cb.onPhase?.('stream', 2);
    this._log(`[2/4] Streaming firmware to ${activeIds.length} tracker(s)…`);

    for (const tid of activeIds) this.cb.onTrackerStatus?.(tid, 'Receiving');
    this._ensureActive();
    const streamedIds = await this._streamData(activeIds, firmware, totalPackets, terminal);
    if (streamedIds.length === 0) return false;

    // ── Step 3: Verify CRC32 ──────────────────────────────────
    this._ensureActive();
    this.cb.onPhase?.('verify', 3);
    this._log('[3/4] Requesting CRC32 verification…');
    await sleep(500);

    const verifyIds = streamedIds.filter((tid) => !terminal.has(tid));
    const verifyResults = await this._waitForMultiStatus(
      verifyIds, (st, terminal) => st.status === OTA_STATUS_VERIFY_OK || terminal, 30_000,
      (tid) => {
        this.cb.onTrackerStatus?.(tid, 'Verifying');
        this._ensureActive();
        return this._send(buildVerify(tid));
      },
    );

    this._ensureActive();
    const verifiedIds = [];
    for (const tid of verifyIds) {
      const st = terminal.get(tid) ?? verifyResults[tid];
      if (!st) {
        this._log(`  Tracker ${tid}: No verification response`);
        this.cb.onTrackerStatus?.(tid, 'Verify Timeout');
      } else if (st.status !== OTA_STATUS_VERIFY_OK) {
        this._log(`  Tracker ${tid}: Verification FAILED (${st.statusName})`);
        this.cb.onTrackerStatus?.(tid, st.statusName);
      } else {
        this._log(`  Tracker ${tid}: CRC32 verified ✓`);
        this.cb.onTrackerStatus?.(tid, 'Verified');
        verifiedIds.push(tid);
      }
    }

    if (verifiedIds.length === 0) {
      this._log('Error: No trackers passed verification.');
      return false;
    }

    // ── Step 4: Activate ──────────────────────────────────────
    this._ensureActive();
    this.cb.onPhase?.('activate', 4);
    this._log(`[4/4] Activating firmware on ${verifiedIds.length} tracker(s)…`);

    // Legacy RAM engines can finish and reboot before sendReport resolves.
    const actResults = await this._waitForMultiStatus(
      verifiedIds, (_st, terminal) => terminal, 15_000,
      (tid) => {
        this.cb.onTrackerStatus?.(tid, 'Activating');
        this._ensureActive();
        return this._send(buildActivate(tid));
      },
    );
    this._ensureActive();

    let ok = 0;
    for (const tid of verifiedIds) {
      const st = actResults[tid];
      if (!st) {
        this._log(`  Tracker ${tid}: Activation timed out`);
        this.cb.onTrackerStatus?.(tid, 'Timeout');
      } else if (st.status === OTA_STATUS_COMPLETE) {
        this._log(`  Tracker ${tid}: Firmware activated, rebooting!`);
        this.cb.onTrackerStatus?.(tid, 'Complete');
        ok++;
      } else {
        this._log(`  Tracker ${tid}: Activation failed (${st.statusName})`);
        this.cb.onTrackerStatus?.(tid, st.statusName || 'Error');
      }
    }

    return ok === trackerIds.length;
  }

  // ── Receiver Self-OTA ───────────────────────────────────────────

  /**
   * Query firmware info from the receiver itself.
   */
  queryReceiverInfo(options) {
    return this.queryInfo(RECEIVER_OTA_ID, options);
  }

  /**
   * Perform OTA update on the receiver itself.
   * Simpler than tracker OTA: direct HID, no ring buffer / ESB relay.
   *
   * Returns 'complete', 'accepted', 'noAck', or 'failed'. COMPLETE
   * confirms the device's OTA result, not a boot into the new image.
   */
  async performReceiverUpdate(firmware, boardTarget) {
    this._ensureActive();
    this._abortTarget = RECEIVER_OTA_ID;
    const tid = RECEIVER_OTA_ID;
    try {
      const imageSize = firmware.data.length;
      const totalPackets = Math.ceil(imageSize / OTA_DATA_MAX_PAYLOAD);

      this._log(`\n${'═'.repeat(50)}`);
      if (firmware.isBootloader) {
        this._log('Receiver Self-OTA Bootloader Update');
        this._log(`Bootloader ID: ${firmware.bootloaderBoardId} (${firmware.bootloaderChip})`);
      } else {
        this._log('Receiver Self-OTA Update');
      }
      this._log(`Board: ${boardTarget}  Size: ${(imageSize / 1024).toFixed(1)} KB  CRC: 0x${firmware.crc32.toString(16).toUpperCase().padStart(8, '0')}`);
      this._log(`${'═'.repeat(50)}`);

      this.cb.onPhase?.('begin', 1);
      this._log('[1/4] Sending BEGIN to receiver…');
      const begin = buildBegin(tid, imageSize, firmware.crc32,
        totalPackets, boardTarget, firmware.baseAddress);
      const readyResults = await this._waitForMultiStatus(
        [tid], (st) => st.status === OTA_STATUS_READY || st.status === OTA_STATUS_RECEIVING ||
          TERMINAL_STATUSES.has(st.status) || st.beginDetail === OTA_BEGIN_DETAIL_BUSY,
        10_000, () => this._send(begin),
      );

      const st = readyResults[tid];
      if (!st) {
        this._log('Error: No response from receiver');
        return 'failed';
      }
      if (st.beginDetail === OTA_BEGIN_DETAIL_BUSY) {
        this._log('Error: Receiver has an unfinished OTA session; clearing it — please confirm and retry.');
        this.cb.onTrackerStatus?.(tid, 'Busy (Cleared)');
        await this._send(buildAbort(tid)).catch(() => {});
        return 'failed';
      }
      if (st.status !== OTA_STATUS_READY && st.status !== OTA_STATUS_RECEIVING) {
        this._log(`Error: Receiver rejected OTA (${st.statusName})`);
        this.cb.onTrackerStatus?.(tid, st.statusName);
        return 'failed';
      }
      if (st.nextSeq !== 0 || st.bytesWritten !== 0) {
        this._log(
          `Error: Receiver returned an unfinished OTA session (seq=${st.nextSeq}, bytes=${st.bytesWritten}); ` +
          'clearing it — please confirm and retry.'
        );
        this.cb.onTrackerStatus?.(tid, 'Stale Session (Cleared)');
        await this._send(buildAbort(tid)).catch(() => {});
        return 'failed';
      }
      this._log('  Receiver ready');
      this.cb.onTrackerStatus?.(tid, 'Ready');

      this._ensureActive();
      this.cb.onPhase?.('stream', 2);
      this._log('[2/4] Streaming firmware to receiver…');
      this.cb.onTrackerStatus?.(tid, 'Receiving');

      const t0 = performance.now();
      let failed = false;
      const remove = this._addHandler((report) => {
        if (report[0] === HID_OTA_STATUS && report[1] === tid) {
          const rSt = parseStatus(report);
          if (rSt && TERMINAL_STATUSES.has(rSt.status)) {
            this._log(`Receiver error: ${rSt.statusName}`);
            this.cb.onTrackerStatus?.(tid, rSt.statusName);
            failed = true;
          }
        }
      });

      try {
        for (let seq = 0; seq < totalPackets; seq++) {
          this._ensureActive();
          if (failed) return 'failed';

          const off = seq * OTA_DATA_MAX_PAYLOAD;
          const chunk = firmware.data.subarray(off, off + OTA_DATA_MAX_PAYLOAD);
          await this._send(buildData(tid, seq, chunk));

          if ((seq + 1) % 20 === 0 || seq === totalPackets - 1) {
            const elapsed = (performance.now() - t0) / 1000;
            const bytesSent = Math.min((seq + 1) * OTA_DATA_MAX_PAYLOAD, imageSize);
            const speed = elapsed > 0 ? bytesSent / elapsed / 1024 : 0;
            this.cb.onProgress?.({
              consumed: seq + 1,
              total: totalPackets,
              speed,
              inFlight: 0,
            });
          }

          if ((seq + 1) % 5 === 0) await sleep(1);
        }
      } finally {
        remove();
      }
      if (failed) return 'failed';

      this._ensureActive();
      const elapsed = (performance.now() - t0) / 1000;
      this._log(
        `Transfer complete: ${(imageSize / 1024).toFixed(1)} KB in ${elapsed.toFixed(1)}s ` +
        `(${(imageSize / elapsed / 1024).toFixed(1)} KB/s)`,
      );
      this.cb.onPhase?.('verify', 3);
      this._log('[3/4] Requesting CRC32 verification…');
      this.cb.onTrackerStatus?.(tid, 'Verifying');
      const verify = buildVerify(tid);
      const verifyResults = await this._waitForMultiStatus(
        [tid], ({ status }) => status === OTA_STATUS_VERIFY_OK || TERMINAL_STATUSES.has(status),
        30_000, () => this._send(verify),
      );

      this._ensureActive();
      const vSt = verifyResults[tid];
      if (vSt?.status !== OTA_STATUS_VERIFY_OK) {
        if (vSt) {
          this._log(`Verification FAILED (${vSt.statusName})`);
          this.cb.onTrackerStatus?.(tid, vSt.statusName);
        } else {
          this._log('Error: No verification response from receiver');
        }
        await this._send(buildAbort(tid)).catch(() => {});
        return 'failed';
      }
      this._log('  CRC32 verified ✓');
      this.cb.onTrackerStatus?.(tid, 'Verified');

      this.cb.onPhase?.('activate', 4);
      this._log('[4/4] Activating new firmware…');
      return await this._activateReceiver(tid);
    } finally {
      this._abortTarget = null;
    }
  }

  async _activateReceiver(tid) {
    this._ensureActive();
    const hid = navigator.hid;
    const deadline = performance.now() + 10_000;
    let accepted = false;
    let terminal;
    let disconnected = false;

    const onDisconnect = (event) => {
      if (event.device === this.device) disconnected = true;
    };
    const remove = this._addHandler((report) => {
      if (report[0] !== HID_OTA_STATUS || report[1] !== tid) return;
      const st = parseStatus(report);
      if (st?.status === OTA_STATUS_ACTIVATING) {
        accepted = true;
        this.cb.onTrackerStatus?.(tid, st.statusName);
      } else if (st && TERMINAL_STATUSES.has(st.status)) {
        terminal ??= st;
      }
    });
    hid.addEventListener('disconnect', onDisconnect);

    try {
      // A reboot can interrupt sendReport after the command reached firmware.
      this._send(buildActivate(tid)).catch((e) => {
        this._log(`Receiver activation write error: ${e.message}`);
      });
      while (!terminal && !disconnected && performance.now() < deadline) {
        this._ensureActive();
        await sleep(100);
      }

      if (terminal) {
        this.cb.onTrackerStatus?.(tid, terminal.statusName);
        if (terminal.status === OTA_STATUS_COMPLETE) return 'complete';
        this._log(`Error: Receiver activation failed (${terminal.statusName})`);
        return 'failed';
      }
      this._ensureActive();
      return accepted ? 'accepted' : 'noAck';
    } finally {
      hid.removeEventListener('disconnect', onDisconnect);
      remove();
    }
  }
}
