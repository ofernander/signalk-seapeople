/**
 * Sync — trip state machine, sampling and upload.
 *
 * SeaPeople tracks in trips: POST /tracking/start opens one, POST
 * /tracking/stop saves it to the logbook or discards it, and positions can only
 * be uploaded while one is open. So the plugin only holds a session while a
 * trip is running.
 *
 * Phases:
 *   unknown      — startup; GET /tracking not answered yet
 *   idle         — no trip; nothing recorded
 *   starting     — trip wanted; points are recorded and queued while
 *                  POST /tracking/start is retried (e.g. offline)
 *   in_trip      — this key holds the session; record + upload
 *   ending       — trip stop wanted; queue is flushed, then POST /tracking/stop
 *                  is retried until SeaPeople answers
 *   other_device — another device (e.g. the phone app) holds the session; the
 *                  plugin stands down and re-checks every RETRY_MS
 *
 * Trips start and end from the webapp buttons (startTrip/stopTrip) or, with
 * Auto on, by themselves:
 *   - start after `tripStartDelay` min continuously at or above `minSpeed`.
 *     Speed only: navigation.state sources such as signalk-autostate check
 *     every ~10 min, which would delay departures.
 *   - end after `tripEndDelay` min continuously stopped, where "stopped" comes
 *     from a fresh, clear navigation.state when there is one (anchor alarm set,
 *     engine off at the dock, or under way while drifting on watch), otherwise
 *     from speed (see endMotion()). A
 * manual stop disarms Auto until the boat has been stationary for
 * `tripStartDelay`, so stopping a trip while still under way does not
 * immediately open a new one.
 *
 * Review instead of guessing: when a trip ends outside the plugin (ended in
 * the SeaPeople app -> not_tracking, or another device takes the session),
 * its unsent points are held (storage held_points) with a review record,
 * rather than dropped. The user saves them as a trip (saveHeld) or discards
 * them (discardHeld). Auto keeps working meanwhile.
 *
 * A restart mid-trip resumes the same trip: GET /tracking reports
 * heldByThisKey, so the plugin keeps no trip state of its own on disk.
 * Until SeaPeople answers (phase 'unknown', e.g. restarted while offline),
 * positions are recorded provisionally: kept if this key turns out to hold
 * the trip, deleted otherwise — so a restart without signal loses nothing.
 * Points queued before the restart for a trip that has since ended elsewhere
 * go to review rather than being cleared by the next trip.
 *
 * Optional gap fill (trackfill.js): when a Signal K Track API provider such as
 * @signalk/tracks-plugin is installed, positions the plugin did not record are
 * read from it and queued — the departure before an Auto start confirmed, and
 * the time the plugin was down before a resume. Without a provider nothing
 * changes. stop()
 * never ends the SeaPeople session — SignalK calls it on shutdown and on every
 * plugin config save.
 *
 * All network work runs through one promise chain (exclusive()), so a webapp
 * button press and the 5s tick can never interleave requests or queue edits.
 * User settings are read from Settings on every tick, so changes in the webapp
 * apply without a restart.
 */
const { angularDiffDegrees, haversineMeters, METERS_PER_NM } = require('./distance');
const { classifyNavState } = require('./collector');

const TICK_MS = 5000;                     // sampling check; local reads only
const RETRY_MS = 60 * 1000;               // after network / server / session failures
const AUTH_RETRY_MS = 5 * 60 * 1000;      // after 401/403 — needs user action
const STATUS_REFRESH_MS = 10 * 60 * 1000; // re-read visibility/pointCount this often
const NO_FIX_WARN_MS = 5 * 60 * 1000;     // raise an error if no GPS this long
const STATE_MAX_AGE_MS = 15 * 60 * 1000;  // older navigation.state is stale
const POSITIONS_PER_MIN = 1200;           // API upload budget per key
const MAX_BATCH = 1000;                   // API: positions per request

const TOO_SHORT_MESSAGE = 'SeaPeople has fewer than two points on this trip, so it cannot be saved yet. Slow fixes at the dock are not added to the line. Keep going, or stop and Discard it.';

const AUTH_ERRORS = {
  invalid_api_key: 'SeaPeople rejected the API key — check it in the plugin config',
  feature_unavailable: 'SeaPeople plan does not include API tracking',
  account_suspended: 'SeaPeople account is suspended'
};

class Sync {
  /**
   * @param {object} app      SignalK app
   * @param {object} deps     { storage, collector, client, settings, trackfill?, now? }
   * @param {object} options  plugin config (positionPath, batchLimit)
   */
  constructor(app, deps, options) {
    this.app = app;
    this.storage = deps.storage;
    this.collector = deps.collector;
    this.client = deps.client;
    this.settings = deps.settings;
    this.trackfill = deps.trackfill || null;
    this.now = deps.now || Date.now;
    this.options = options || {};

    this.timer = null;
    this.stopped = false;
    this.lock = Promise.resolve();
    this.tickQueued = false;
    this.lastShown = null;

    // Trip
    this.phase = 'unknown';
    this.trip = null;        // { since, source, pointsSent, distanceM, lastLat, lastLon }
    this.ending = null;      // { save, visibility } while phase is 'ending'
    this.lastTrip = null;    // { outcome, visibility, endedAt, pointsSent, distanceNm }
    this.pendingFill = null; // { from, to } ms window to read from the Track API
    this.provisional = null; // while 'unknown': { ids, from, queuedBefore } of points recorded before SeaPeople answered
    this.review = typeof this.storage.getReview === 'function' ? this.storage.getReview() : null;
    this.tracksAvailable = null; // null until a fill is tried
    this.notice = null;      // { code, message } for the webapp, e.g. trip too short to save
    this.autoArmed = true;

    // Motion / sampling
    this.lastReading = null;
    this.moving = false;         // speed-based: turns, distance, status
    this.underwaySince = null;   // trip motion (Auto): state or speed
    this.stoppedSince = null;
    this.navState = null;        // last { value, timestamp } read, or null
    this.detection = { source: null, motion: null }; // end-of-trip motion and its source
    this.lastRecordAt = null;
    this.lastCourse = null;
    this.hadFix = false;
    this.noFixSince = null;
    this.noFixWarned = false;

    // SeaPeople / connection
    this.visibility = null;  // live | hidden | pinned
    this.spPointCount = null; // points SeaPeople has on the trip line (GET /tracking + accepted)
    this.statusCheckedAt = null;
    this.online = null;      // null until the first request answers
    this.authError = null;
    this.lastError = null;   // last non-auth failure, for the webapp
    this.nextNetAt = 0;      // network work waits until this (pacing / back-off)
    this.lastSentAt = null;
  }

  start() {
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

  /** Run fn after any network work already in progress. */
  exclusive(fn) {
    const run = this.lock.then(() => (this.stopped ? null : fn()));
    this.lock = run.catch(() => {});
    return run;
  }

  // --- Commands (webapp) -----------------------------------------------------

  /**
   * Start a trip now (skips tripStartDelay).
   * @returns {Promise<{ ok: boolean, phase: string, error?: string }>}
   */
  startTrip() {
    return this.exclusive(async () => {
      if (this.phase === 'in_trip' || this.phase === 'starting') return { ok: true, phase: this.phase };
      if (this.phase === 'ending') return { ok: false, phase: this.phase, error: 'trip_ending' };

      this.beginTrip('manual');
      await this.attemptStart();
      this.updateStatus();
      if (this.phase === 'other_device') {
        return { ok: false, phase: this.phase, error: 'tracking_on_other_device' };
      }
      return { ok: true, phase: this.phase };
    });
  }

  /**
   * End the current trip now. Disarms Auto until the boat has been stationary.
   * Resolves once SeaPeople has answered or, if it could not be reached, with
   * phase 'ending' (the stop keeps retrying in the background).
   *
   * A save SeaPeople refuses as too short (not_enough_points) leaves the trip
   * running — the API does not stop it — and resolves with that error, so the
   * user can keep going or choose Discard. Only Auto discards on its own.
   * @param {{ save: boolean, visibility?: string }} opts
   * @returns {Promise<{ ok: boolean, phase: string, error?: string }>}
   */
  stopTrip({ save, visibility }) {
    return this.exclusive(async () => {
      if (!['starting', 'in_trip', 'ending'].includes(this.phase)) {
        return { ok: true, phase: this.phase };
      }
      this.notice = null;
      const wasArmed = this.autoArmed;
      this.autoArmed = false;
      this.beginEnd({ save: !!save, visibility: visibility || 'private', manual: true, wasArmed });
      if (this.phase === 'ending') await this.attemptEnd();
      this.updateStatus();
      if (this.notice && this.notice.code === 'not_enough_points') {
        return { ok: false, phase: this.phase, error: 'not_enough_points' };
      }
      return { ok: true, phase: this.phase };
    });
  }

  /**
   * Send held points as a new SeaPeople trip and save it. Only while idle.
   * Starts a session, moves the held points back into the queue and enters
   * the normal 'ending' phase, whose flush/stop/retry handling then applies
   * (offline retries, too-short trips discarded).
   * @returns {Promise<{ ok: boolean, phase: string, error?: string }>}
   */
  saveHeld({ visibility }) {
    return this.exclusive(async () => {
      if (!this.review || this.storage.countHeld() === 0) return { ok: false, phase: this.phase, error: 'nothing_held' };
      if (this.phase !== 'idle') return { ok: false, phase: this.phase, error: 'trip_active' };

      const r = await this.client.start();
      if (this.stopped) return { ok: false, phase: this.phase, error: 'stopped' };
      this.noteResult(r);
      if (!r.ok) {
        this.updateStatus();
        return { ok: false, phase: this.phase, error: r.error };
      }
      this.storage.unholdAll();
      this.closeReview();
      this.trip = { since: this.now(), source: 'review', pointsSent: 0, backfilled: 0, distanceM: 0, lastLat: null, lastLon: null };
      this.phase = 'ending';
      this.ending = { save: true, visibility: visibility || 'private', manual: false };
      this.nextNetAt = 0;
      await this.attemptEnd();
      this.updateStatus();
      return { ok: true, phase: this.phase };
    });
  }

  /** Drop held points and close the review. */
  discardHeld() {
    return this.exclusive(async () => {
      this.storage.clearHeld();
      this.closeReview();
      this.updateStatus();
      return { ok: true, phase: this.phase };
    });
  }

  // --- Tick ------------------------------------------------------------------

  tick() {
    if (this.tickQueued || this.stopped) return Promise.resolve();
    this.tickQueued = true;
    return this.exclusive(() => this.step())
      .catch((error) => this.app.error(`[Sync] tick error: ${error.message}`))
      .finally(() => { this.tickQueued = false; });
  }

  async step() {
    const now = this.now();
    const s = this.settings.get();

    const reading = this.collector.collect();
    this.lastReading = reading;
    this.trackFix(reading, now);
    if (reading) this.moving = isMoving(reading, s);
    this.navState = this.collector.readNavState ? this.collector.readNavState() : null;
    this.detection = endMotion(reading, this.navState, s, now);
    this.updateTripMotion(reading ? (this.moving ? 'underway' : 'stopped') : null, this.detection.motion, now);

    if ((this.phase === 'unknown' || this.phase === 'other_device') && now >= this.nextNetAt) {
      await this.resolvePhase();
      if (this.stopped) return;
    }

    this.runAuto(s, now);
    if (this.pendingFill) {
      await this.runFill();
      if (this.stopped) return;
    }

    const recording = this.phase === 'starting' || this.phase === 'in_trip' || this.phase === 'unknown';
    if (reading && recording && shouldRecord(this, reading, s, now)) {
      if (this.phase === 'unknown') {
        // Not yet known whether a trip is running (SeaPeople unreachable since
        // start): record provisionally; resolvePhase() keeps or drops these.
        if (!this.provisional) this.provisional = { ids: [], from: now, queuedBefore: this.storage.newestPendingMs() };
        this.provisional.ids.push(this.record(reading, now));
      } else {
        this.record(reading, now);
      }
    }

    if (this.now() >= this.nextNetAt) {
      if (this.phase === 'starting') {
        await this.attemptStart();
      } else if (this.phase === 'in_trip') {
        await this.refreshStatus();
        if (!this.stopped && this.storage.countPending() > 0) await this.upload(s);
      } else if (this.phase === 'ending') {
        await this.attemptEnd();
      }
    }

    if (!this.stopped) this.updateStatus();
  }

  trackFix(reading, now) {
    if (reading) {
      this.hadFix = true;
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

  /**
   * Auto's two clocks. underwaySince (starts trips) follows speed only;
   * stoppedSince (ends trips, re-arms Auto) follows endMotion(). null — no
   * information this tick — leaves a clock as it is.
   */
  updateTripMotion(startMotion, stopMotion, now) {
    if (startMotion === 'underway') {
      if (this.underwaySince === null) this.underwaySince = now;
    } else if (startMotion === 'stopped') {
      this.underwaySince = null;
    }
    if (stopMotion === 'stopped') {
      if (this.stoppedSince === null) this.stoppedSince = now;
    } else if (stopMotion === 'underway') {
      this.stoppedSince = null;
    }
  }

  /** Auto start/end decisions. Changes phase only; network work follows in step(). */
  runAuto(s, now) {
    const startMs = s.tripStartDelay * 60 * 1000;
    if (!this.autoArmed && this.stoppedSince !== null && now - this.stoppedSince >= startMs) {
      this.autoArmed = true;
      this.app.debug('[Sync] auto re-armed after stationary period');
    }
    if (!s.auto) return;

    if (this.phase === 'idle' && this.autoArmed &&
        this.underwaySince !== null && now - this.underwaySince >= startMs) {
      this.app.debug('[Sync] auto: moving long enough — starting trip');
      this.beginTrip('auto', this.underwaySince);
      return;
    }

    if ((this.phase === 'in_trip' || this.phase === 'starting') &&
        this.stoppedSince !== null && now - this.stoppedSince >= s.tripEndDelay * 60 * 1000) {
      this.app.debug(`[Sync] auto: stopped long enough (${this.detection.source}) — ending trip`);
      this.beginEnd({ save: s.saveTrip, visibility: s.tripVisibility });
    }
  }

  record(reading, now) {
    const id = this.storage.addPoint(reading);
    const trip = this.trip;
    if (trip) {
      if (this.moving && trip.lastLat !== null) {
        trip.distanceM += haversineMeters(trip.lastLat, trip.lastLon, reading.lat, reading.lon);
      }
      trip.lastLat = reading.lat;
      trip.lastLon = reading.lon;
    }
    this.lastRecordAt = now;
    if (reading.cog !== null) this.lastCourse = reading.cog;
    this.app.debug(`[Sync] recorded point ${id} (${this.moving ? 'moving' : 'stationary'}) at ${reading.lat.toFixed(5)}, ${reading.lon.toFixed(5)}`);
    return id;
  }

  // --- Trip transitions ------------------------------------------------------

  /**
   * @param {string} source       'manual' | 'auto'
   * @param {number} [departedAt] ms the boat got under way; the time before
   *                              now is filled from the Track API, if any.
   */
  beginTrip(source, departedAt) {
    // Anything still queued belongs to an earlier trip; never send it in this one.
    this.storage.clear();
    const now = this.now();
    this.trip = { since: now, source, pointsSent: 0, backfilled: 0, distanceM: 0, lastLat: null, lastLon: null };
    this.pendingFill = departedAt && departedAt < now ? { from: departedAt, to: now } : null;
    this.phase = 'starting';
    this.spPointCount = null;
    this.notice = null;
    this.lastRecordAt = null;
    this.lastCourse = null;
    this.nextNetAt = 0;
  }

  beginEnd(params) {
    if (this.phase === 'starting') {
      // SeaPeople never confirmed this trip — nothing to stop there.
      this.app.debug('[Sync] trip ended before SeaPeople confirmed it — dropping queued points');
      this.storage.clear();
      this.finishTrip('cancelled', params.visibility);
      return;
    }
    this.phase = 'ending';
    this.ending = params;
    this.nextNetAt = 0;
  }

  finishTrip(outcome, visibility) {
    const trip = this.trip;
    this.lastTrip = {
      outcome,
      visibility: outcome === 'saved' ? visibility : null,
      endedAt: new Date(this.now()).toISOString(),
      pointsSent: trip ? trip.pointsSent : 0,
      distanceNm: trip ? round(trip.distanceM / METERS_PER_NM, 1) : 0
    };
    this.trip = null;
    this.ending = null;
    this.phase = 'idle';
    this.spPointCount = null;
    this.notice = null;
    this.app.debug(`[Sync] trip ${outcome}`);
  }

  /**
   * The trip ended outside the plugin: hold its unsent points for review
   * instead of dropping them. Nothing unsent -> nothing to review.
   */
  holdQueue(reason) {
    const n = this.storage.holdAll();
    if (n === 0) return;
    this.review = {
      reason,                                       // 'ended_elsewhere' | 'other_device'
      at: new Date(this.now()).toISOString(),
      tripSince: this.trip ? new Date(this.trip.since).toISOString() : (this.review && this.review.tripSince) || null
    };
    this.storage.setReview(this.review);
    this.app.error(`[Sync] ${n} unsent point(s) held for review (${reason})`);
  }

  closeReview() {
    this.review = null;
    this.storage.setReview(null);
  }

  /** Another device holds the session: stand down; hold anything unsent. */
  yieldToOtherDevice() {
    this.holdQueue('other_device');
    this.trip = null;
    this.ending = null;
    this.phase = 'other_device';
    this.spPointCount = null;
    this.nextNetAt = this.now() + RETRY_MS;
  }

  // --- Network steps ---------------------------------------------------------

  /** Startup / other-device check: what does SeaPeople say right now? */
  async resolvePhase() {
    const r = await this.client.status();
    if (this.stopped) return;
    if (!this.noteResult(r)) {
      this.nextNetAt = this.now() + this.failureDelay();
      return;
    }
    this.applyStatus(r.data);
    const d = r.data;
    const provisional = this.provisional;
    this.provisional = null;
    const heldByUs = d.status === 'tracking' && d.heldByThisKey;
    if (!heldByUs && this.phase === 'unknown') this.settleUnknownQueue(provisional, d.status === 'tracking' ? 'other_device' : 'ended_elsewhere');

    if (heldByUs) {
      if (this.phase !== 'in_trip') {
        const since = Date.parse(d.trackingSince);
        const now = this.now();
        this.trip = { since: Number.isFinite(since) ? since : now, source: 'resumed', pointsSent: 0, backfilled: 0, distanceM: 0, lastLat: null, lastLon: null };
        this.phase = 'in_trip';
        // Provisional points belong to this trip and stay queued. Fill the time
        // the plugin was down: from SeaPeople's last position, or our newest
        // point queued before the restart if later, up to the first
        // provisional point (or now).
        const lastAt = Date.parse(d.lastPositionAt);
        const queuedBefore = provisional ? provisional.queuedBefore : this.storage.newestPendingMs();
        const from = Math.max(Number.isFinite(lastAt) ? lastAt : this.trip.since, queuedBefore || 0);
        const to = provisional ? provisional.from : now;
        if (from < to) this.pendingFill = { from, to };
        if (provisional) this.app.debug(`[Sync] kept ${provisional.ids.length} point(s) recorded while SeaPeople was unreachable`);
        this.app.debug('[Sync] resuming trip held by this key');
      }
    } else if (d.status === 'tracking') {
      if (this.phase !== 'other_device') this.app.debug('[Sync] another device is tracking — standing down');
      this.phase = 'other_device';
      this.nextNetAt = this.now() + RETRY_MS;
    } else {
      this.phase = 'idle';
    }
  }

  /**
   * SeaPeople answered for the first time and this key holds no trip: drop the
   * provisional points (no trip was running), and send anything queued from
   * before the restart — a trip that ended while the plugin was down — to
   * review instead of letting the next trip clear it.
   */
  settleUnknownQueue(provisional, reason) {
    if (provisional && provisional.ids.length) {
      this.storage.deleteIds(provisional.ids);
      this.app.debug(`[Sync] dropped ${provisional.ids.length} provisional point(s): no trip was running`);
    }
    if (this.storage.countPending() > 0) this.holdQueue(reason);
  }

  /** Queue positions the Track API has for the pending window. Local, no network. */
  async runFill() {
    const { from, to } = this.pendingFill;
    this.pendingFill = null;
    if (!this.trackfill) return;
    const r = await this.trackfill.fetch(from, to);
    if (this.stopped) return;
    this.tracksAvailable = r.ok;
    if (!r.ok) {
      this.app.debug(`[Sync] no gap fill (${r.reason})`);
      return;
    }
    if (!this.trip || !['starting', 'in_trip'].includes(this.phase)) return; // trip ended meanwhile
    for (const p of r.points) this.storage.addPoint(p);
    this.trip.backfilled += r.points.length;
    this.app.debug(`[Sync] filled ${r.points.length} point(s) from the Track API (${Math.round((to - from) / 1000)}s gap)`);
  }

  async attemptStart() {
    const r = await this.client.start();
    if (this.stopped) return;
    if (r.ok) {
      this.noteResult(r);
      this.phase = 'in_trip';
      this.statusCheckedAt = null;
      this.app.debug('[Sync] SeaPeople trip started');
      return;
    }
    if (r.error === 'tracking_on_other_device') {
      this.noteResult(r);
      this.app.debug('[Sync] start refused — another device is tracking');
      this.yieldToOtherDevice();
      return;
    }
    this.noteResult(r);
    this.nextNetAt = this.now() + this.failureDelay();
    this.maybeDropOnFailure();
  }

  /** Re-read visibility and point count every STATUS_REFRESH_MS during a trip. */
  async refreshStatus() {
    const now = this.now();
    if (this.statusCheckedAt !== null && now - this.statusCheckedAt < STATUS_REFRESH_MS) return;
    const r = await this.client.status();
    if (r.ok) this.applyStatus(r.data);
  }

  applyStatus(d) {
    this.visibility = d.visibility || null;
    this.spPointCount = typeof d.pointCount === 'number' ? d.pointCount : null;
    this.statusCheckedAt = this.now();
    this.clearTooShortNotice();
  }

  /** Send one batch. One per call keeps a backlog paced at POSITIONS_PER_MIN. */
  async upload(s) {
    const batch = this.storage.getPending(this.batchLimit());
    if (batch.length === 0) return;
    const ids = batch.map((p) => p.id);

    const r = await this.client.uploadPositions(batch.map(({ id, ...p }) => p));
    if (this.stopped) return;

    if (r.ok) {
      this.noteResult(r);
      this.storage.deleteIds(ids);
      this.storage.addTotal('pointsSent', batch.length);
      if (this.trip) this.trip.pointsSent += batch.length;
      this.addAccepted(r.data.accepted);
      this.lastSentAt = new Date(this.now());
      this.nextNetAt = this.now() + Math.ceil(batch.length * 60000 / POSITIONS_PER_MIN);
      this.app.debug(`[Sync] uploaded ${batch.length} point(s), ${r.data.accepted} added to the line`);
      return;
    }

    if (r.error === 'not_tracking') {
      // The trip was ended elsewhere (e.g. in the SeaPeople app). Treat it like
      // a manual stop: don't let Auto reopen one while still under way.
      this.noteResult(r);
      this.app.debug('[Sync] trip ended outside the plugin — going idle');
      this.holdQueue('ended_elsewhere');
      this.autoArmed = false;
      this.finishTrip('ended_elsewhere');
      return;
    }
    if (r.error === 'tracking_on_other_device') {
      this.noteResult(r);
      this.yieldToOtherDevice();
      return;
    }
    if (r.error === 'invalid_body') {
      // A batch the server will never accept would block the queue forever.
      this.app.error(`[Sync] SeaPeople rejected ${batch.length} point(s) (${r.message}) — dropping them`);
      this.storage.deleteIds(ids);
      this.online = true;
      return;
    }

    this.noteResult(r);
    this.nextNetAt = this.now() + this.failureDelay();
    this.maybeDropOnFailure();
  }

  /** Flush the queue, then stop with save/discard. Retries on failure. */
  async attemptEnd() {
    while (this.storage.countPending() > 0) {
      const batch = this.storage.getPending(this.batchLimit());
      const ids = batch.map((p) => p.id);
      const r = await this.client.uploadPositions(batch.map(({ id, ...p }) => p));
      if (this.stopped) return;
      if (r.ok) {
        this.noteResult(r);
        this.storage.deleteIds(ids);
        this.storage.addTotal('pointsSent', batch.length);
        if (this.trip) this.trip.pointsSent += batch.length;
        this.addAccepted(r.data.accepted);
        this.lastSentAt = new Date(this.now());
        continue;
      }
      if (r.error === 'invalid_body') {
        this.storage.deleteIds(ids);
        continue;
      }
      if (r.error === 'not_tracking') {
        this.holdQueue('ended_elsewhere');
        this.finishTrip('ended_elsewhere');
        return;
      }
      if (r.error === 'tracking_on_other_device') {
        this.yieldToOtherDevice();
        return;
      }
      this.noteResult(r);
      this.nextNetAt = this.now() + this.failureDelay();
      return;
    }

    const { save, visibility } = this.ending;
    let r = await this.client.stop({ save, visibility });
    if (this.stopped) return;

    if (!r.ok && r.error === 'not_enough_points' && this.ending.manual) {
      // SeaPeople leaves the trip running when a save is too short. Keep it
      // running and let the user decide (keep going, or Discard).
      this.noteResult(r);
      this.autoArmed = this.ending.wasArmed;
      this.ending = null;
      this.phase = 'in_trip';
      this.notice = { code: 'not_enough_points', message: TOO_SHORT_MESSAGE };
      this.app.debug('[Sync] save refused: not enough points — trip kept running');
      return;
    }
    if (!r.ok && r.error === 'not_enough_points') {
      // Auto ending, nobody to ask: discard to free the session — there is
      // nothing worth keeping.
      r = await this.client.stop({ save: false });
      if (this.stopped) return;
      if (this.noteResult(r)) {
        this.storage.addTotal('tripsDiscarded');
        this.finishTrip('too_short');
        return;
      }
    } else if (!r.ok && r.error === 'tracking_on_other_device') {
      this.noteResult(r);
      this.yieldToOtherDevice();
      return;
    } else if (this.noteResult(r)) {
      this.storage.addTotal(save ? 'tripsSaved' : 'tripsDiscarded');
      this.finishTrip(save ? 'saved' : 'discarded', visibility);
      return;
    }
    this.nextNetAt = this.now() + this.failureDelay();
  }

  /** Keep SeaPeople's stored-point count current between status refreshes. */
  addAccepted(accepted) {
    if (this.spPointCount !== null && typeof accepted === 'number') this.spPointCount += accepted;
    this.clearTooShortNotice();
  }

  /** The "too short to save" notice no longer applies once SeaPeople has 2 points. */
  clearTooShortNotice() {
    if (this.notice && this.notice.code === 'not_enough_points' && this.spPointCount >= 2) this.notice = null;
  }

  batchLimit() {
    return Math.min(this.options.batchLimit || 500, MAX_BATCH);
  }

  /** With offline storage disabled, points that could not be sent are dropped. */
  maybeDropOnFailure() {
    if (this.settings.get().offlineBuffer !== false || this.online !== false) return;
    if (this.storage.countPending() === 0) return;
    this.app.debug('[Sync] offline storage disabled — dropping unsent points');
    this.storage.clear();
  }

  /**
   * Fold an API result into connection/auth state. Returns r.ok.
   * Network and 5xx mean offline; any HTTP answer below 500 means reachable.
   */
  noteResult(r) {
    if (r.ok) {
      this.online = true;
      this.authError = null;
      this.lastError = null;
      return true;
    }
    if (r.error === 'rate_limited') {
      this.lastError = r.message;
      return false;
    }
    this.online = !(r.status === 0 || r.status >= 500);
    if (AUTH_ERRORS[r.error]) {
      if (this.authError !== AUTH_ERRORS[r.error]) this.app.error(`[Sync] ${AUTH_ERRORS[r.error]}`);
      this.authError = AUTH_ERRORS[r.error];
    } else {
      this.lastError = `${r.error}: ${r.message}`;
      if (!this.online) this.app.debug(`[Sync] SeaPeople unreachable (${r.error}: ${r.message})`);
    }
    return false;
  }

  failureDelay() {
    const wait = this.client.retryAfterSeconds();
    if (wait > 0) return wait * 1000;
    return this.authError ? AUTH_RETRY_MS : RETRY_MS;
  }

  // --- State for the webapp and the dashboard --------------------------------

  /** Snapshot of everything the webapp shows. Plain JSON. */
  getState() {
    const now = this.now();
    const s = this.settings.get();
    const r = this.lastReading;
    const trip = this.trip;
    return {
      phase: this.phase,
      auto: s.auto,
      autoArmed: this.autoArmed,
      trip: trip && {
        since: new Date(trip.since).toISOString(),
        source: trip.source,
        durationS: Math.max(0, Math.round((now - trip.since) / 1000)),
        pointsSent: trip.pointsSent,
        backfilled: trip.backfilled,
        distanceNm: round(trip.distanceM / METERS_PER_NM, 1)
      },
      tracksAvailable: this.tracksAvailable,
      lastTrip: this.lastTrip,
      notice: this.notice,
      review: this.review ? { ...this.review, held: this.storage.countHeld() } : null,
      position: r
        ? { hasFix: true, lat: r.lat, lon: r.lon, sogKnots: r.sogKnots === null ? null : round(r.sogKnots, 1), cog: r.cog === null ? null : Math.round(r.cog), moving: this.moving }
        : { hasFix: false },
      detection: {
        source: this.detection.source,
        motion: this.detection.motion,
        navState: this.navState ? this.navState.value : null
      },
      seapeople: {
        online: this.online,
        visibility: this.visibility,
        pointCount: this.spPointCount,
        authError: this.authError,
        lastError: this.lastError
      },
      upload: {
        pending: this.storage.countPending(),
        lastSentAt: this.lastSentAt ? this.lastSentAt.toISOString() : null,
        retryInS: this.nextNetAt > now ? Math.ceil((this.nextNetAt - now) / 1000) : 0
      },
      totals: this.storage.getTotals()
    };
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

  updateStatus() {
    if (this.authError) return this.setError(this.authError);
    if (this.noFixWarned) {
      return this.setError('No GPS position for 5 minutes — still waiting. Check the position path and GPS source.');
    }

    const pending = this.storage.countPending();
    const pendingText = pending ? `${pending} point(s) pending` : null;
    const sent = this.lastSentAt ? `last sent ${fmtTime(this.lastSentAt)}` : null;
    const offline = this.online === false ? 'Offline' : null;
    const auto = this.settings.get().auto ? 'Auto on' : 'Auto off';
    let parts;

    switch (this.phase) {
      case 'unknown':
        parts = [offline ? 'Offline · cannot reach SeaPeople' : 'Checking SeaPeople…', pendingText];
        break;
      case 'idle':
        parts = [this.hadFix ? 'Idle' : 'Waiting for GPS position…', auto, this.lastTrip ? `last trip ${this.lastTrip.outcome.replace('_', ' ')}` : null];
        break;
      case 'starting':
        parts = ['Starting trip…', offline, pendingText];
        break;
      case 'in_trip':
        parts = [this.moving ? 'In trip' : 'In trip · stopped', offline || (this.visibility ? capitalize(this.visibility) : null), sent, pendingText];
        break;
      case 'ending':
        parts = ['Ending trip…', offline, pendingText];
        break;
      case 'other_device':
        parts = ['Another device is tracking', auto];
        break;
      default:
        parts = [this.phase];
    }
    if (this.review) parts.push('needs review');
    this.setStatus(parts.filter(Boolean).join(' · '));
  }
}

/** Moving when SOG is at or above minSpeed. Unknown SOG counts as moving. */
function isMoving(reading, s) {
  if (reading.sogKnots === null) return true;
  return reading.sogKnots >= (s.minSpeed ?? 1);
}

/**
 * Whether the boat counts as under way or stopped for ENDING a trip (and
 * re-arming Auto), and where that came from. Chosen automatically:
 *   - a fresh navigation.state (e.g. from signalk-autostate) that clearly
 *     says under way or stopped decides (classifyNavState) — so an anchor
 *     alarm or engine-off "anchored"/"moored" ends a trip even with current,
 *     and "sailing" while drifting on watch keeps it open;
 *   - otherwise speed against minSpeed decides: no state published, a stale
 *     one (older than STATE_MAX_AGE_MS), or one that says neither (e.g.
 *     "not under command").
 * A state without a timestamp counts as fresh. Starting trips never uses
 * this — see updateTripMotion().
 * No usable state and no GPS reading -> null (no information).
 *
 * @returns {{ motion: 'underway'|'stopped'|null, source: 'state'|'speed'|null }}
 */
function endMotion(reading, navState, s, now) {
  if (navState) {
    const fresh = navState.timestamp === null || now - navState.timestamp <= STATE_MAX_AGE_MS;
    const motion = fresh ? classifyNavState(navState.value) : 'neutral';
    if (motion !== 'neutral') return { motion, source: 'state' };
  }
  if (!reading) return { motion: null, source: null };
  return { motion: isMoving(reading, s) ? 'underway' : 'stopped', source: 'speed' };
}

/**
 * Whether to record this reading during a trip:
 *   - the first reading of the trip
 *   - every `interval` seconds, moving or briefly stopped (SeaPeople keeps
 *     slow fixes off the line but still moves the map pin)
 *   - while moving, a course change of at least `turnThreshold` degrees
 */
function shouldRecord(state, reading, s, now) {
  if (state.lastRecordAt === null) return true;
  if (now - state.lastRecordAt >= (s.interval || 60) * 1000) return true;
  if (s.turnBoost !== false && isMoving(reading, s) && reading.cog !== null && state.lastCourse !== null) {
    return angularDiffDegrees(reading.cog, state.lastCourse) >= (s.turnThreshold ?? 20);
  }
  return false;
}

function round(n, places) {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

function fmtTime(date) {
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

module.exports = Sync;
module.exports.shouldRecord = shouldRecord;
module.exports.isMoving = isMoving;
module.exports.endMotion = endMotion;
module.exports.STATE_MAX_AGE_MS = STATE_MAX_AGE_MS;
module.exports.TICK_MS = TICK_MS;
