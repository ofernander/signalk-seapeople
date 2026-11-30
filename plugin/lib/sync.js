/**
 * Sync — session control, sampling and upload.
 *
 * Tracking mode comes from the saved config. SignalK restarts the plugin on
 * every config save, so start() simply acts on the mode:
 *
 *   On  — claim the SeaPeople session, then every TICK_MS:
 *           read position/SOG/COG -> maybe record a point -> maybe upload.
 *   Off — upload anything still queued, then end the session with save or
 *         discard (retrying until SeaPeople answers), then idle.
 *
 * stop() never ends the SeaPeople session: SignalK calls it on shutdown and on
 * every config save, and an ended session would split or lose the track.
 *
 * One timer, not web-tracker's three. Moving and stationary need different
 * intervals and a turn can trigger a point at any moment, so a single cheap
 * tick (local SignalK reads only; network only when something is due) decides
 * all three. That also removes the overlapping-timer problem.
 *
 * Recording and uploading are separate: a point is always queued in SQLite
 * first. Uploads are paced to the API's 1200 positions/minute and back off
 * after failures; the queue keeps everything until SeaPeople returns 200.
 */
const { angularDiffDegrees } = require('./distance');

const TICK_MS = 5000;                 // sampling check; local reads only
const RETRY_MS = 60 * 1000;           // after network / server / session failures
const AUTH_RETRY_MS = 5 * 60 * 1000;  // after 401/403 — needs user action
const STATUS_REFRESH_MS = 10 * 60 * 1000; // re-read Live/Hidden this often
const NO_FIX_WARN_MS = 5 * 60 * 1000; // raise an error if no GPS this long
const POSITIONS_PER_MIN = 1200;       // API upload budget per key

const AUTH_ERRORS = {
  invalid_api_key: 'SeaPeople rejected the API key — check it in the plugin config',
  feature_unavailable: 'SeaPeople plan does not include API tracking',
  account_suspended: 'SeaPeople account is suspended'
};

class Sync {
  /**
   * @param {object} app      SignalK app
   * @param {object} deps     { storage, collector, client, now? }
   * @param {object} options  plugin config
   */
  constructor(app, deps, options) {
    this.app = app;
    this.storage = deps.storage;
    this.collector = deps.collector;
    this.client = deps.client;
    this.now = deps.now || Date.now;
    this.options = options;

    this.timer = null;
    this.stopped = false;
    this.inFlight = false;

    // Sampling state
    this.lastRecordAt = null;  // ms of the last recorded point
    this.lastCourse = null;    // COG (deg) at the last recorded point
    this.moving = false;
    this.noFixSince = null;    // ms when we first saw no position
    this.noFixWarned = false;

    // Connection / session state
    this.session = 'unknown';  // unknown | held | other_device
    this.visibility = null;    // live | hidden | pinned (from GET /tracking)
    this.statusCheckedAt = null;
    this.online = null;        // null until the first request answers
    this.authError = null;     // message while SeaPeople rejects the key/plan
    this.nextUploadAt = 0;     // ms; uploads wait until this
    this.lastSentAt = null;    // Date of the last accepted upload
    this.offDone = false;      // Off mode: session ended (or nothing to end)
    this.offMessage = null;
    this.lastShown = null;     // last status/error pushed to SignalK
  }

  /** Push a status line to SignalK, only when it changed (ticks run every 5s). */
  setStatus(message) {
    if (this.lastShown === message) return;
    this.lastShown = message;
    this.app.setPluginStatus(message);
  }

  setError(message) {
    const key = `error:${message}`;
    if (this.lastShown === key) return;
    this.lastShown = key;
    this.app.setPluginError(message);
  }

  start() {
    if (this.options.trackingMode === 'off') {
      this.app.debug('[Sync] tracking mode Off — ending session');
      this.setStatus('Off · ending SeaPeople session…');
      this.timer = setInterval(() => this.runOff(), RETRY_MS);
      this.runOff();
      return;
    }

    this.app.debug('[Sync] tracking mode On');
    this.setStatus('Starting…');
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.app.debug('[Sync] stopped');
  }

  // --- On mode ---------------------------------------------------------------

  async tick() {
    if (this.inFlight || this.stopped) return;
    this.inFlight = true;
    try {
      const now = this.now();
      const reading = this.collector.collect();
      this.trackFix(reading, now);

      if (reading) {
        this.moving = isMoving(reading, this.options);
        if (shouldRecord(this, reading, this.options, now)) this.record(reading, now);
      }

      if (now >= this.nextUploadAt && this.storage.countPending() > 0) {
        await this.upload();
      }
      if (!this.stopped) this.updateStatus();
    } catch (error) {
      this.app.error(`[Sync] tick error: ${error.message}`);
    } finally {
      this.inFlight = false;
    }
  }

  /** Track how long we have gone without a GPS fix; warn once after 5 min. */
  trackFix(reading, now) {
    if (reading) {
      this.noFixSince = null;
      this.noFixWarned = false;
      return;
    }
    if (this.noFixSince === null) this.noFixSince = now;
    if (!this.noFixWarned && now - this.noFixSince >= NO_FIX_WARN_MS) {
      this.noFixWarned = true;
      this.app.error('[Sync] no GPS position for 5 minutes — check positionPath and GPS source');
    }
  }

  record(reading, now) {
    const id = this.storage.addPoint(reading);
    this.lastRecordAt = now;
    if (reading.cog !== null) this.lastCourse = reading.cog;
    this.app.debug(`[Sync] recorded point ${id} (${this.moving ? 'moving' : 'stationary'}) at ${reading.lat.toFixed(5)}, ${reading.lon.toFixed(5)}`);
  }

  /**
   * Make sure this key holds the SeaPeople session. Returns true if it does.
   * Also refreshes Live/Hidden visibility after claiming, and periodically.
   */
  async ensureSession() {
    if (this.session !== 'held') {
      const r = await this.client.start();
      if (!this.noteResult(r)) {
        if (r.error === 'tracking_on_other_device') this.session = 'other_device';
        return false;
      }
      this.session = 'held';
      this.statusCheckedAt = null; // re-read visibility for the new session
      this.app.debug('[Sync] SeaPeople session held');
    }

    const now = this.now();
    if (this.statusCheckedAt === null || now - this.statusCheckedAt >= STATUS_REFRESH_MS) {
      const s = await this.client.status();
      if (s.ok) {
        this.visibility = s.data.visibility || null;
        this.statusCheckedAt = now;
      }
    }
    return true;
  }

  /**
   * Send one batch of queued points. One batch per call keeps a large backlog
   * paced at POSITIONS_PER_MIN instead of tripping the API's rate limit.
   */
  async upload() {
    const now = this.now();
    if (!(await this.ensureSession())) {
      this.nextUploadAt = now + this.failureDelay();
      this.maybeDropOnFailure();
      return;
    }
    if (this.stopped) return;

    const limit = Math.min(this.options.batchLimit || 500, 1000);
    const batch = this.storage.getPending(limit);
    if (batch.length === 0) return;
    const lastId = batch[batch.length - 1].id;
    const positions = batch.map(({ id, ...p }) => p);

    let r = await this.client.uploadPositions(positions);
    if (!r.ok && r.error === 'not_tracking') {
      // Session ended elsewhere (stopped in the app, or expired). Reclaim once.
      this.app.debug('[Sync] not_tracking — reclaiming session and retrying');
      this.session = 'unknown';
      if (!(await this.ensureSession())) {
        this.nextUploadAt = this.now() + this.failureDelay();
        return;
      }
      r = await this.client.uploadPositions(positions);
    }
    if (this.stopped) return;

    if (r.ok) {
      this.noteResult(r);
      this.storage.deleteUpTo(lastId);
      this.lastSentAt = new Date(this.now());
      this.nextUploadAt = this.now() + Math.ceil(batch.length * 60000 / POSITIONS_PER_MIN);
      this.app.debug(`[Sync] uploaded ${batch.length} point(s), ${r.data.accepted} added to the line`);
      return;
    }

    if (r.error === 'invalid_body') {
      // A batch the server will never accept would block the queue forever.
      this.app.error(`[Sync] SeaPeople rejected ${batch.length} point(s) (${r.message}) — dropping them`);
      this.storage.deleteUpTo(lastId);
      this.online = true;
      return;
    }

    if (r.error === 'tracking_on_other_device') this.session = 'other_device';
    this.noteResult(r);
    this.nextUploadAt = this.now() + this.failureDelay();
    this.maybeDropOnFailure(lastId);
  }

  /** With offline storage disabled, a batch that could not be sent is dropped. */
  maybeDropOnFailure(lastId) {
    if (this.options.offlineBuffer !== false || this.online !== false) return;
    if (lastId === undefined) {
      const pending = this.storage.getPending(1000000);
      if (pending.length === 0) return;
      lastId = pending[pending.length - 1].id;
    }
    this.app.debug('[Sync] offline storage disabled — dropping unsent points');
    this.storage.deleteUpTo(lastId);
  }

  /**
   * Fold an API result into connection/auth state. Returns r.ok.
   * Network and 5xx mean offline; any HTTP answer below 500 means reachable.
   */
  noteResult(r) {
    if (r.ok) {
      this.online = true;
      this.authError = null;
      return true;
    }
    if (r.error === 'rate_limited') return false; // reachable; state unchanged
    this.online = !(r.status === 0 || r.status >= 500);
    if (AUTH_ERRORS[r.error]) {
      if (this.authError !== AUTH_ERRORS[r.error]) this.app.error(`[Sync] ${AUTH_ERRORS[r.error]}`);
      this.authError = AUTH_ERRORS[r.error];
    } else if (!this.online) {
      this.app.debug(`[Sync] SeaPeople unreachable (${r.error}: ${r.message})`);
    }
    return false;
  }

  /** How long to wait before the next upload attempt after a failure. */
  failureDelay() {
    const wait = this.client.retryAfterSeconds();
    if (wait > 0) return wait * 1000;
    return this.authError ? AUTH_RETRY_MS : RETRY_MS;
  }

  updateStatus() {
    if (this.authError) {
      this.setError(this.authError);
      return;
    }
    if (this.noFixWarned) {
      this.setError('No GPS position for 5 minutes — still waiting. Check the position path and GPS source.');
      return;
    }

    const pending = this.storage.countPending();
    const sent = this.lastSentAt ? `last sent ${fmtTime(this.lastSentAt)}` : null;
    let parts;

    if (this.noFixSince !== null && this.lastRecordAt === null) {
      parts = ['Waiting for GPS position…'];
    } else if (this.online === false) {
      parts = ['Offline', `${pending} point(s) pending`, sent];
    } else if (this.session === 'other_device') {
      parts = ['Session held by another device', 'retrying', pending ? `${pending} point(s) pending` : null];
    } else {
      parts = [
        this.moving ? 'Tracking' : 'Stationary',
        this.visibility ? capitalize(this.visibility) : null,
        sent,
        pending ? `${pending} point(s) pending` : null
      ];
    }
    this.setStatus(parts.filter(Boolean).join(' · '));
  }

  // --- Off mode --------------------------------------------------------------

  /**
   * End the session per config. Runs at start and then every RETRY_MS until it
   * gets a definite answer, so a boat that is offline when switched Off still
   * ends the session once it reconnects.
   */
  async runOff() {
    if (this.inFlight || this.stopped || this.offDone) return;
    this.inFlight = true;
    try {
      const message = await this.endSession();
      if (this.stopped) return;
      if (message) {
        this.offDone = true;
        this.offMessage = message;
        clearInterval(this.timer);
        this.timer = null;
        this.setStatus(`Off · ${message}`);
      } else if (this.authError) {
        this.setError(this.authError);
      } else {
        const pending = this.storage.countPending();
        this.setStatus(`Off · could not reach SeaPeople to end the session — retrying${pending ? ` · ${pending} point(s) pending` : ''}`);
      }
    } catch (error) {
      this.app.error(`[Sync] off-mode error: ${error.message}`);
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * Returns a status message once the session is dealt with, or null to retry.
   */
  async endSession() {
    const s = await this.client.status();
    if (!this.noteResult(s)) return null;

    if (s.data.status !== 'tracking') return 'no active session';
    if (!s.data.heldByThisKey) return 'another device is tracking — left untouched';

    // Send what is still queued so the saved trip is complete.
    while (this.storage.countPending() > 0) {
      const batch = this.storage.getPending(Math.min(this.options.batchLimit || 500, 1000));
      const lastId = batch[batch.length - 1].id;
      const r = await this.client.uploadPositions(batch.map(({ id, ...p }) => p));
      if (this.stopped) return null; // storage may already be closed
      if (r.ok || r.error === 'invalid_body') {
        this.storage.deleteUpTo(lastId);
        continue;
      }
      if (!this.noteResult(r)) return null; // try again next round
    }

    const save = this.options.saveTrip !== false;
    const visibility = this.options.tripVisibility || 'private';
    let r = await this.client.stop({ save, visibility });

    if (!r.ok && r.error === 'not_enough_points') {
      // Save needs two stored points and does not stop otherwise. Nothing worth
      // keeping — discard so the session is freed for other devices.
      r = await this.client.stop({ save: false });
      if (this.noteResult(r)) return 'trip too short to save — discarded';
      return null;
    }
    if (!this.noteResult(r)) return null;
    return save ? `trip saved (${visibility})` : 'track discarded';
  }
}

/** Moving when SOG is at or above the threshold. Unknown SOG counts as moving. */
function isMoving(reading, options) {
  if (reading.sogKnots === null) return true;
  return reading.sogKnots >= (options.minSpeed ?? 1);
}

/**
 * Whether this reading should be recorded.
 *   - first reading: yes (startup point), unless stationary with stationary
 *     reporting disabled
 *   - moving: when `interval` seconds have passed, or on a turn
 *   - stationary: when `stationaryInterval` minutes have passed (0 = never)
 */
function shouldRecord(state, reading, options, now) {
  const moving = isMoving(reading, options);
  const stationaryMs = (options.stationaryInterval ?? 60) * 60 * 1000;

  if (!moving && stationaryMs <= 0) return false;
  if (state.lastRecordAt === null) return true;

  const elapsed = now - state.lastRecordAt;
  if (!moving) return elapsed >= stationaryMs;

  if (elapsed >= (options.interval || 60) * 1000) return true;

  if (options.turnBoost !== false && reading.cog !== null && state.lastCourse !== null) {
    return angularDiffDegrees(reading.cog, state.lastCourse) >= (options.turnThreshold ?? 20);
  }
  return false;
}

/** Local wall-clock HH:MM. */
function fmtTime(date) {
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

module.exports = Sync;
module.exports.shouldRecord = shouldRecord;
module.exports.isMoving = isMoving;
module.exports.TICK_MS = TICK_MS;
