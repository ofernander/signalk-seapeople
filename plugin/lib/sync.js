/**
 * Sync — local trip log, sampling, and upload to SeaPeople.
 *
 * SeaPeople tracks in trips: POST /tracking/start opens a session,
 * /positions adds to it, POST /tracking/stop saves it to the logbook or
 * discards it. One session per account at a time.
 *
 * The plugin separates RECORDING a trip from SYNCING it:
 *
 *   Recording (local, needs no network). A trip is a row in storage's
 *   `trips` table: opened by Start / Auto, points recorded into it, closed by
 *   Stop / Auto with its own save choice (save or discard, visibility). Several
 *   trips can be made with no internet; each is kept with its points.
 *
 *   Syncing (needs SeaPeople). syncStep() takes the OLDEST trip, starts a
 *   session for it, uploads its points, and once it is closed and fully
 *   uploaded, stops the session with that trip's save choice and deletes the
 *   local record — then moves on to the next trip. While online this is
 *   indistinguishable from live tracking: the open trip is the oldest one.
 *   SeaPeople keeps old timestamps and dates a trip by its points (verified
 *   with MISC_no_git/check-old-timestamps.js), so a trip uploaded days later shows on
 *   the day it was sailed.
 *
 * Phases (derived, see `phase`):
 *   unknown      — startup, SeaPeople not answered yet, no trip open
 *   idle         — no trip open (stopped trips may still be waiting to upload)
 *   in_trip      — a trip is open and being recorded
 *   other_device — another device (e.g. the phone app) holds the session: no
 *                  new trips; stopped trips wait; re-checked every RETRY_MS
 *
 * Auto:
 *   - starts a trip after `tripStartDelay` min continuously at or above
 *     `minSpeed`. Speed only: navigation.state sources such as
 *     signalk-autostate check every ~10 min, which would delay departures.
 *   - ends it after `tripEndDelay` min continuously stopped, where "stopped"
 *     comes from a fresh, clear navigation.state when there is one (anchor
 *     alarm set, engine off at the dock, or under way while drifting on
 *     watch), otherwise from speed (see endMotion()).
 *   A manual stop disarms Auto until the boat has been stationary for
 *   `tripStartDelay`, so stopping while still under way does not open a new
 *   trip straight away.
 *
 * Review instead of guessing: when a trip's SeaPeople session ends outside the
 * plugin (ended in the app -> not_tracking, or another device takes it over),
 * that trip's unsent points are held (storage held_points) with a review
 * record. The user saves them as a trip (saveHeld) or discards them
 * (discardHeld). Stopped trips that never had a session simply wait.
 *
 * Restarts: the open trip and waiting trips are on disk, so recording carries
 * on into the open trip straight away, online or not, and positions the
 * plugin missed while down are filled from the Track API if available.
 *
 * Optional gap fill (trackfill.js): with a Signal K Track API provider such
 * as @signalk/tracks-plugin, the departure before an Auto start and the time
 * the plugin was down are read from it into the trip.
 *
 * stop() never ends a SeaPeople session — SignalK calls it on shutdown and on
 * every plugin config save. All network work runs through one promise chain
 * (exclusive()), so a webapp button and the 5s tick never interleave. Settings
 * are read every tick, so webapp changes apply without a restart.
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
    this.restored = false;   // open trip picked up from disk on the first step

    // Trips
    this.resolved = false;   // SeaPeople status read at least once
    this.otherDevice = false;
    this.lastTrip = null;    // { outcome, visibility, endedAt, pointsSent, distanceNm }
    this.pendingFill = null; // { tripId, from, to } ms window to read from the Track API
    this.review = typeof this.storage.getReview === 'function' ? this.storage.getReview() : null;
    this.tracksAvailable = null; // Track API provider there? null until probed (probeTracks)
    this.tracksProbedAt = null;
    this.tracksProbe = null;     // the probe in flight, if any
    this.notice = null;      // { code, message } for the webapp, e.g. trip too short to save
    this.autoArmed = true;
    this.stopInFlight = null; // { tripId, wasArmed } while a manual Stop is being processed

    // Motion / sampling
    this.lastReading = null;
    this.moving = false;         // speed-based: turns, distance, status
    this.underwaySince = null;   // Auto start clock (speed)
    this.stoppedSince = null;    // Auto end clock (state or speed)
    this.navState = null;        // last { value, timestamp } read, or null
    this.detection = { source: null, motion: null }; // end-of-trip motion and its source
    this.lastRecordAt = null;
    this.lastCourse = null;
    this.lastLat = null;         // last recorded point of the open trip, for distance
    this.lastLon = null;
    this.hadFix = false;
    this.noFixSince = null;
    this.noFixWarned = false;

    // SeaPeople / connection
    this.visibility = null;  // live | hidden | pinned
    this.spPointCount = null; // points SeaPeople has on the open trip's line
    this.statusCheckedAt = null;
    this.online = null;      // null until the first request answers
    this.authError = null;
    this.lastError = null;   // last non-auth failure, for the webapp
    this.rateLimited = false; // the last answer was rate_limited (429, or the client's own wait)
    this.nextNetAt = 0;      // network work waits until this (pacing / back-off)
    this.lastSentAt = null;
  }

  /** unknown | idle | in_trip | other_device — derived, never stored. */
  get phase() {
    if (this.otherDevice) return 'other_device';
    if (this.storage.getOpenTrip()) return 'in_trip';
    return this.resolved ? 'idle' : 'unknown';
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
   * Start a trip now (skips tripStartDelay). Recorded on board straight away;
   * sent to SeaPeople as soon as it can be.
   * @returns {Promise<{ ok: boolean, phase: string, error?: string }>}
   */
  startTrip() {
    return this.exclusive(async () => {
      if (this.storage.getOpenTrip()) return { ok: true, phase: this.phase };
      if (this.otherDevice) return { ok: false, phase: this.phase, error: 'tracking_on_other_device' };

      this.beginTrip('manual');
      await this.syncStep();
      this.updateStatus();
      if (this.otherDevice) return { ok: false, phase: this.phase, error: 'tracking_on_other_device' };
      return { ok: true, phase: this.phase };
    });
  }

  /**
   * Stop the open trip with this save choice. Disarms Auto until the boat has
   * been stationary. Works with no internet: the trip then waits on board
   * (`queued: true`) and is uploaded and saved when SeaPeople is reachable.
   *
   * If SeaPeople is reached now and refuses the save as too short
   * (not_enough_points), the trip is reopened and keeps recording — the API
   * leaves the session running — and the call resolves with that error so the
   * user can keep going or choose Discard. Only Auto discards on its own.
   * @param {{ save: boolean, visibility?: string }} opts
   * @returns {Promise<{ ok: boolean, phase: string, queued?: boolean, error?: string }>}
   */
  stopTrip({ save, visibility }) {
    return this.exclusive(async () => {
      const open = this.storage.getOpenTrip();
      if (!open) return { ok: true, phase: this.phase };
      this.notice = null;
      this.stopInFlight = { tripId: open.id, wasArmed: this.autoArmed };
      this.autoArmed = false;
      this.endTrip(open, { save: !!save, visibility: visibility || 'private', manual: true });
      try {
        await this.syncStep();
      } finally {
        this.stopInFlight = null;
      }
      this.updateStatus();
      if (this.notice && this.notice.code === 'not_enough_points') {
        return { ok: false, phase: this.phase, error: 'not_enough_points' };
      }
      return { ok: true, phase: this.phase, queued: !!this.storage.getTrip(open.id) };
    });
  }

  /**
   * Send held points as a new trip and save it. Only while no trip is open.
   * Becomes a stopped local trip, uploaded and saved in turn like any other.
   * @returns {Promise<{ ok: boolean, phase: string, error?: string }>}
   */
  saveHeld({ visibility }) {
    return this.exclusive(async () => {
      if (!this.review || this.storage.countHeld() === 0) return { ok: false, phase: this.phase, error: 'nothing_held' };
      if (this.storage.getOpenTrip()) return { ok: false, phase: this.phase, error: 'trip_active' };

      const now = this.now();
      const id = this.storage.createTrip({ since: now, source: 'review' });
      this.storage.updateTrip(id, { endedAt: now, save: true, visibility: visibility || 'private', manual: false });
      this.storage.unholdAll(id);
      this.closeReview();
      this.nextNetAt = 0;
      await this.syncStep();
      this.updateStatus();
      return { ok: true, phase: this.phase, queued: !!this.storage.getTrip(id) };
    });
  }

  /**
   * Store an imported track (gpximport.prepareImport output) as a stopped
   * trip to save, dated by its own points. It is uploaded and saved in turn
   * like any other (`queued: true` while it waits for SeaPeople or another
   * device).
   *
   * Refused while a trip is being recorded (`trip_in_progress`, nothing
   * stored): uploading an import moves the SeaPeople map pin and speed to its
   * old positions, which would mix with the live trip. Checked inside the lock,
   * so a trip started after the webapp last rendered is still caught. A trip
   * started while an import uploads is not blocked: it records on board and
   * goes live once the import is saved.
   * @param {{ points: Array, distanceM: number, firstMs: number, lastMs: number, visibility?: string }} opts
   * @returns {Promise<{ ok: true, phase: string, queued: boolean, tripId: number, points: number }
   *                  | { ok: false, phase: string, error: 'trip_in_progress' }>}
   */
  importTrip({ points, distanceM, firstMs, lastMs, visibility }) {
    return this.exclusive(async () => {
      if (this.storage.getOpenTrip()) return { ok: false, phase: this.phase, error: 'trip_in_progress' };
      const id = this.storage.tx(() => {
        const tripId = this.storage.createTrip({ since: firstMs, source: 'import' });
        for (const p of points) this.storage.addPoint(p, tripId);
        this.storage.updateTrip(tripId, {
          endedAt: lastMs, save: true, visibility: visibility || 'private', manual: true, distanceM, lastPointAt: lastMs
        });
        return tripId;
      });
      this.app.debug(`[Sync] imported trip ${id}: ${points.length} point(s)`);
      this.nextNetAt = 0;
      await this.syncStep();
      this.updateStatus();
      return { ok: true, phase: this.phase, queued: !!this.storage.getTrip(id), tripId: id, points: points.length };
    });
  }

  /**
   * Own-vessel positions the Track API has for a user-chosen window, both ends
   * included, for import. Not run through exclusive(): it only reads, TrackFill
   * keeps no state, and a read can take up to 20 s, which would hold up the
   * 5 s tick and the recording in it. Storing the import goes through
   * importTrip(), which is exclusive.
   * @returns {Promise<{ ok: true, points: object[] } | { ok: false, reason: string }>}
   */
  async readTracks(fromMs, toMs) {
    const r = this.trackfill
      ? await this.trackfill.fetch(fromMs, toMs, { inclusive: true })
      : { ok: false, reason: 'no_track_api' };
    this.noteTracks(r);
    return r;
  }

  /**
   * Keep tracksAvailable current: probe for a Track API provider on the first
   * tick (start() ticks at once) and every STATUS_REFRESH_MS after. Started
   * from tick() but outside exclusive() and not awaited, since the lookup can
   * take up to 20 s and must not hold up recording. One probe at a time.
   * @returns {Promise|null} the probe started now, for tests
   */
  probeTracks(now) {
    if (!this.trackfill || this.tracksProbe) return null;
    if (this.tracksProbedAt !== null && now - this.tracksProbedAt < STATUS_REFRESH_MS) return null;
    this.tracksProbedAt = now;
    this.tracksProbe = this.trackfill.available()
      .then((available) => { if (!this.stopped) this.tracksAvailable = available; })
      .catch((error) => this.app.debug(`[Sync] Track API probe failed: ${error.message}`))
      .finally(() => { this.tracksProbe = null; });
    return this.tracksProbe;
  }

  /**
   * Fold a Track API read into tracksAvailable. No API or no provider means
   * none; a failed read is taken as passing and changes nothing.
   */
  noteTracks(r) {
    if (r.ok) this.tracksAvailable = true;
    else if (r.reason === 'no_track_api' || r.reason === 'no_track_provider') this.tracksAvailable = false;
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
    this.probeTracks(this.now());
    this.tickQueued = true;
    return this.exclusive(() => this.step())
      .catch((error) => this.app.error(`[Sync] tick error: ${error.message}`))
      .finally(() => { this.tickQueued = false; });
  }

  async step() {
    const now = this.now();
    const s = this.settings.get();
    if (!this.restored) this.restoreOpenTrip(now);

    const reading = this.collector.collect();
    this.lastReading = reading;
    this.trackFix(reading, now);
    if (reading) this.moving = isMoving(reading, s);
    this.navState = this.collector.readNavState ? this.collector.readNavState() : null;
    this.detection = endMotion(reading, this.navState, s, now);
    this.updateTripMotion(reading ? (this.moving ? 'underway' : 'stopped') : null, this.detection.motion, now);

    // Ask SeaPeople first (startup / other device), so an adopted session or a
    // trip ended elsewhere is known before recording and Auto decide anything.
    if ((!this.resolved || this.otherDevice) && now >= this.nextNetAt) {
      await this.resolve();
      if (this.stopped) return;
    }

    this.runAuto(s, now);
    if (this.pendingFill) {
      await this.runFill();
      if (this.stopped) return;
    }

    const open = this.storage.getOpenTrip();
    if (reading && open && shouldRecord(this, reading, s, now)) this.record(open, reading, now);

    await this.syncStep();
    if (!this.stopped) this.updateStatus();
  }

  /**
   * First step after a (re)start: a trip that was open when the plugin went
   * down is still open — keep recording into it, and fill the time the plugin
   * was down from the Track API.
   */
  restoreOpenTrip(now) {
    this.restored = true;
    const open = this.storage.getOpenTrip();
    if (!open) return;
    const from = Math.max(open.lastPointAt || open.since, this.storage.newestPendingMs(open.id) || 0);
    if (from < now) this.pendingFill = { tripId: open.id, from, to: now };
    this.app.debug(`[Sync] carrying on with open trip ${open.id}`);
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

  /** Auto start/end decisions. Local only; syncing follows in step(). */
  runAuto(s, now) {
    const startMs = s.tripStartDelay * 60 * 1000;
    if (!this.autoArmed && this.stoppedSince !== null && now - this.stoppedSince >= startMs) {
      this.autoArmed = true;
      this.app.debug('[Sync] auto re-armed after stationary period');
    }
    if (!s.auto) return;

    const open = this.storage.getOpenTrip();
    if (!open && !this.otherDevice && this.autoArmed &&
        this.underwaySince !== null && now - this.underwaySince >= startMs) {
      this.app.debug('[Sync] auto: moving long enough — starting trip');
      this.beginTrip('auto', this.underwaySince);
      return;
    }

    if (open && this.stoppedSince !== null && now - this.stoppedSince >= s.tripEndDelay * 60 * 1000) {
      this.app.debug(`[Sync] auto: stopped long enough (${this.detection.source}) — ending trip`);
      this.endTrip(open, { save: s.saveTrip, visibility: s.tripVisibility, manual: false });
    }
  }

  record(trip, reading, now) {
    const id = this.storage.addPoint(reading, trip.id);
    const fields = { lastPointAt: now };
    if (this.moving && this.lastLat !== null) {
      fields.distanceM = trip.distanceM + haversineMeters(this.lastLat, this.lastLon, reading.lat, reading.lon);
    }
    this.storage.updateTrip(trip.id, fields);
    this.lastLat = reading.lat;
    this.lastLon = reading.lon;
    this.lastRecordAt = now;
    if (reading.cog !== null) this.lastCourse = reading.cog;
    this.app.debug(`[Sync] recorded point ${id} in trip ${trip.id} (${this.moving ? 'moving' : 'stationary'})`);
    return id;
  }

  // --- Local trip transitions --------------------------------------------------

  /**
   * Open a local trip. No network needed.
   * @param {string} source       'manual' | 'auto'
   * @param {number} [departedAt] ms the boat got under way; the time before
   *                              now is filled from the Track API, if any.
   */
  beginTrip(source, departedAt) {
    const now = this.now();
    const id = this.storage.createTrip({ since: now, source });
    this.pendingFill = departedAt && departedAt < now ? { tripId: id, from: departedAt, to: now } : null;
    this.notice = null;
    this.lastRecordAt = null;
    this.lastCourse = null;
    this.lastLat = null;
    this.lastLon = null;
    this.nextNetAt = 0;
    this.app.debug(`[Sync] trip ${id} started (${source})`);
  }

  /** Close a local trip with its save choice. Uploading/saving happens in syncStep(). */
  endTrip(trip, { save, visibility, manual }) {
    this.storage.updateTrip(trip.id, { endedAt: this.now(), save: !!save, visibility: visibility || 'private', manual: !!manual });
    this.lastLat = null;
    this.lastLon = null;
    this.nextNetAt = 0;
    this.app.debug(`[Sync] trip ${trip.id} stopped (${save ? 'save' : 'discard'}${manual ? ', manual' : ''})`);
  }

  /** SeaPeople is done with a trip: remember the outcome, drop the local record. */
  finishTrip(trip, outcome) {
    this.lastTrip = {
      outcome,
      visibility: outcome === 'saved' ? trip.visibility : null,
      endedAt: new Date(trip.endedAt || this.now()).toISOString(),
      pointsSent: trip.pointsSent,
      distanceNm: round(trip.distanceM / METERS_PER_NM, 1)
    };
    this.storage.deleteTrip(trip.id);
    this.spPointCount = null;
    this.statusCheckedAt = null;
    this.nextNetAt = 0;
    this.app.debug(`[Sync] trip ${trip.id} ${outcome}`);
  }

  /**
   * A trip's session was ended or taken over outside the plugin: hold its
   * unsent points for review and drop the local record. Nothing unsent ->
   * nothing to review.
   */
  holdTrip(trip, reason) {
    const n = this.storage.holdPoints(trip.id);
    if (n > 0) {
      this.review = {
        reason,                                       // 'ended_elsewhere' | 'other_device'
        at: new Date(this.now()).toISOString(),
        tripSince: new Date(trip.since).toISOString()
      };
      this.storage.setReview(this.review);
      this.app.error(`[Sync] ${n} unsent point(s) held for review (${reason})`);
    }
    if (!trip.endedAt) {
      // It was the open trip: stop recording, and don't let Auto reopen one
      // while still under way.
      this.autoArmed = false;
      this.lastLat = null;
      this.lastLon = null;
    }
    this.storage.deleteTrip(trip.id);
    this.spPointCount = null;
  }

  closeReview() {
    this.review = null;
    this.storage.setReview(null);
  }

  // --- Sync worker -------------------------------------------------------------

  /**
   * One round of syncing: oldest trip first, one SeaPeople session at a time.
   * Open trip: start its session, upload one paced batch. Stopped trip: start
   * if needed, upload everything, then stop with its save choice.
   */
  async syncStep() {
    if (this.stopped || this.now() < this.nextNetAt) return;
    if (!this.resolved || this.otherDevice) {
      await this.resolve();
      if (this.stopped || !this.resolved || this.otherDevice) return;
    }

    const trip = this.storage.getOldestTrip();
    if (!trip) return;

    if (trip.sync !== 'active') {
      const r = await this.client.start();
      if (this.stopped) return;
      this.noteResult(r);
      if (r.ok) {
        this.storage.updateTrip(trip.id, { sync: 'active' });
        trip.sync = 'active';
        this.spPointCount = null;
        this.statusCheckedAt = null;
        this.app.debug(`[Sync] SeaPeople session started for trip ${trip.id}`);
      } else if (r.error === 'tracking_on_other_device') {
        this.otherDevice = true;
        this.nextNetAt = this.now() + RETRY_MS;
        // The open trip would duplicate what the other device is recording:
        // hold it for review. A stopped trip just waits its turn.
        if (!trip.endedAt) this.holdTrip(trip, 'other_device');
        this.app.debug('[Sync] another device is tracking — standing down');
        return;
      } else {
        this.nextNetAt = this.now() + this.failureDelay();
        this.maybeDropOnFailure(trip);
        return;
      }
    }

    if (!trip.endedAt) {
      await this.refreshStatus();
      if (!this.stopped && this.storage.countPending(trip.id) > 0) await this.uploadBatch(trip, true);
      return;
    }

    while (this.storage.countPending(trip.id) > 0) {
      const result = await this.uploadBatch(trip, false);
      if (this.stopped || (result !== 'sent' && result !== 'dropped')) return;
    }
    await this.finishRemote(trip);
  }

  /** What does SeaPeople say right now? Sets resolved / otherDevice. */
  async resolve() {
    const r = await this.client.status();
    if (this.stopped) return;
    if (!this.noteResult(r)) {
      this.nextNetAt = this.now() + this.failureDelay();
      return;
    }
    this.applyStatus(r.data);
    this.resolved = true;
    const d = r.data;
    const oldest = this.storage.getOldestTrip();
    const ours = oldest && oldest.sync === 'active';

    if (d.status === 'tracking' && !d.heldByThisKey) {
      if (!this.otherDevice) this.app.debug('[Sync] another device is tracking — standing down');
      this.otherDevice = true;
      this.nextNetAt = this.now() + RETRY_MS;
      if (ours) this.holdTrip(oldest, 'other_device');      // our session was taken over
      // An open trip recorded offline would duplicate what that device is
      // recording: hold it for review. Stopped trips just wait their turn.
      const open = this.storage.getOpenTrip();
      if (open) this.holdTrip(open, 'other_device');
      if (this.storage.countOrphans() > 0) this.holdOrphans('other_device');
      return;
    }
    this.otherDevice = false;

    if (d.status === 'tracking') {
      // This key holds a session.
      if (oldest && !ours) {
        // Started before a restart but not recorded as such: it is this trip's.
        this.storage.updateTrip(oldest.id, { sync: 'active' });
      } else if (!oldest) {
        this.adoptRemoteTrip(d);
      }
      if (this.storage.countOrphans() > 0) this.storage.assignOrphans(this.storage.getOldestTrip().id);
    } else {
      // Idle: a session we had was ended while we couldn't see it.
      if (ours) {
        this.holdTrip(oldest, 'ended_elsewhere');
        this.lastTrip = { outcome: 'ended_elsewhere', visibility: null, endedAt: new Date(this.now()).toISOString(), pointsSent: oldest.pointsSent, distanceNm: round(oldest.distanceM / METERS_PER_NM, 1) };
      }
      if (this.storage.countOrphans() > 0) this.holdOrphans('ended_elsewhere');
    }
  }

  /**
   * This key holds a session but there is no local trip (database from 0.2.0,
   * or lost): treat it as an open trip and carry on, filling from SeaPeople's
   * last position.
   */
  adoptRemoteTrip(d) {
    const now = this.now();
    const since = Date.parse(d.trackingSince);
    const id = this.storage.createTrip({ since: Number.isFinite(since) ? since : now, source: 'resumed' });
    this.storage.updateTrip(id, { sync: 'active' });
    const lastAt = Date.parse(d.lastPositionAt);
    const from = Math.max(Number.isFinite(lastAt) ? lastAt : now, this.storage.newestPendingMs(null) || 0);
    if (from < now) this.pendingFill = { tripId: id, from, to: now };
    this.app.debug(`[Sync] resuming SeaPeople session as trip ${id}`);
  }

  /** 0.2.0-era points with no trip and no session to send them in: to review. */
  holdOrphans(reason) {
    const n = this.storage.holdPoints(null);
    if (n === 0) return;
    this.review = { reason, at: new Date(this.now()).toISOString(), tripSince: null };
    this.storage.setReview(this.review);
    this.app.error(`[Sync] ${n} unsent point(s) from before the upgrade held for review (${reason})`);
  }

  /** Queue positions the Track API has for the pending window. Local, no network. */
  async runFill() {
    const { tripId, from, to } = this.pendingFill;
    this.pendingFill = null;
    if (!this.trackfill) return;
    const r = await this.trackfill.fetch(from, to);
    if (this.stopped) return;
    this.noteTracks(r);
    if (!r.ok) {
      this.app.debug(`[Sync] no gap fill (${r.reason})`);
      return;
    }
    const trip = this.storage.getTrip(tripId);
    if (!trip) return; // trip gone meanwhile
    for (const p of r.points) this.storage.addPoint(p, tripId);
    this.storage.updateTrip(tripId, { backfilled: trip.backfilled + r.points.length });
    this.app.debug(`[Sync] filled ${r.points.length} point(s) into trip ${tripId} from the Track API (${Math.round((to - from) / 1000)}s gap)`);
  }

  /** Re-read visibility and point count every STATUS_REFRESH_MS during a live trip. */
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

  /**
   * Send one batch of a trip's points.
   * @returns {Promise<'sent'|'dropped'|'failed'|'ended'>}
   */
  async uploadBatch(trip, paced) {
    const batch = this.storage.getPending(this.batchLimit(), trip.id);
    if (batch.length === 0) return 'sent';
    const ids = batch.map((p) => p.id);

    const r = await this.client.uploadPositions(batch.map(({ id, ...p }) => p));
    if (this.stopped) return 'failed';

    if (r.ok) {
      this.noteResult(r);
      this.storage.deleteIds(ids);
      this.storage.addTotal('pointsSent', batch.length);
      trip.pointsSent += batch.length;
      this.storage.updateTrip(trip.id, { pointsSent: trip.pointsSent });
      this.addAccepted(r.data.accepted);
      this.lastSentAt = new Date(this.now());
      if (paced) this.nextNetAt = this.now() + Math.ceil(batch.length * 60000 / POSITIONS_PER_MIN);
      this.app.debug(`[Sync] uploaded ${batch.length} point(s) of trip ${trip.id}, ${r.data.accepted} added to the line`);
      return 'sent';
    }
    if (r.error === 'not_tracking') {
      // The session was ended elsewhere (e.g. in the SeaPeople app).
      this.noteResult(r);
      this.app.debug(`[Sync] trip ${trip.id} ended outside the plugin`);
      this.holdTrip(trip, 'ended_elsewhere');
      this.lastTrip = { outcome: 'ended_elsewhere', visibility: null, endedAt: new Date(this.now()).toISOString(), pointsSent: trip.pointsSent, distanceNm: round(trip.distanceM / METERS_PER_NM, 1) };
      return 'ended';
    }
    if (r.error === 'tracking_on_other_device') {
      this.noteResult(r);
      this.otherDevice = true;
      this.nextNetAt = this.now() + RETRY_MS;
      this.holdTrip(trip, 'other_device');
      return 'ended';
    }
    if (r.error === 'invalid_body') {
      // A batch the server will never accept would block the queue forever.
      this.app.error(`[Sync] SeaPeople rejected ${batch.length} point(s) (${r.message}) — dropping them`);
      this.storage.deleteIds(ids);
      this.online = true;
      return 'dropped';
    }
    this.noteResult(r);
    this.nextNetAt = this.now() + this.failureDelay();
    this.maybeDropOnFailure(trip);
    return 'failed';
  }

  /** A stopped, fully uploaded trip: save or discard it on SeaPeople. */
  async finishRemote(trip) {
    let r = await this.client.stop({ save: trip.save, visibility: trip.visibility });
    if (this.stopped) return;

    if (!r.ok && r.error === 'not_enough_points') {
      const manualNow = this.stopInFlight && this.stopInFlight.tripId === trip.id;
      if (manualNow) {
        // The user just pressed Stop and SeaPeople left the trip running:
        // reopen it and let them decide (keep going, or Discard).
        this.noteResult(r);
        this.storage.updateTrip(trip.id, { endedAt: null, save: null, visibility: null, manual: false });
        this.autoArmed = this.stopInFlight.wasArmed;
        this.notice = { code: 'not_enough_points', message: TOO_SHORT_MESSAGE };
        this.app.debug(`[Sync] save refused: not enough points — trip ${trip.id} kept running`);
        return;
      }
      // Auto-ended, or stopped earlier while offline: nobody to ask. Discard to
      // free the session — there is nothing worth keeping.
      r = await this.client.stop({ save: false });
      if (this.stopped) return;
      if (this.noteResult(r)) {
        this.storage.addTotal('tripsDiscarded');
        this.finishTrip(trip, 'too_short');
        return;
      }
    } else if (!r.ok && r.error === 'tracking_on_other_device') {
      this.noteResult(r);
      this.otherDevice = true;
      this.nextNetAt = this.now() + RETRY_MS;
      this.holdTrip(trip, 'other_device');
      return;
    } else if (this.noteResult(r)) {
      this.storage.addTotal(trip.save ? 'tripsSaved' : 'tripsDiscarded');
      this.finishTrip(trip, trip.save ? 'saved' : 'discarded');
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

  /**
   * With offline storage disabled, a trip's points that could not be sent are
   * dropped. Never an imported trip: that is a file the user chose to upload.
   */
  maybeDropOnFailure(trip) {
    if (trip.source === 'import') return;
    if (this.settings.get().offlineBuffer !== false || this.online !== false) return;
    if (this.storage.countPending(trip.id) === 0) return;
    this.app.debug('[Sync] offline storage disabled — dropping unsent points');
    this.storage.clear(trip.id);
  }

  /**
   * Fold an API result into connection/auth state. Returns r.ok.
   * Network and 5xx mean offline; any HTTP answer below 500 means reachable.
   */
  noteResult(r) {
    this.rateLimited = r.error === 'rate_limited';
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
    const open = this.storage.getOpenTrip();
    const retryInS = this.nextNetAt > now ? Math.ceil((this.nextNetAt - now) / 1000) : 0;
    return {
      phase: this.phase,
      auto: s.auto,
      autoArmed: this.autoArmed,
      trip: open && {
        since: new Date(open.since).toISOString(),
        source: open.source,
        durationS: Math.max(0, Math.round((now - open.since) / 1000)),
        pointsSent: open.pointsSent,
        backfilled: open.backfilled,
        distanceNm: round(open.distanceM / METERS_PER_NM, 1),
        onSeaPeople: open.sync === 'active'
      },
      waiting: { trips: this.storage.countWaitingTrips() },
      uploading: this.uploadProgress(retryInS),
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
        pointCount: open && open.sync === 'active' ? this.spPointCount : null,
        authError: this.authError,
        lastError: this.lastError
      },
      upload: {
        pending: this.storage.countPending(),
        lastSentAt: this.lastSentAt ? this.lastSentAt.toISOString() : null,
        retryInS
      },
      totals: this.storage.getTotals()
    };
  }

  /**
   * Progress of the stopped trip being uploaded, for the webapp's progress
   * bar: the oldest trip, once it has ended (syncStep works oldest first).
   * null while the oldest trip is still being recorded (a live trip grows, so
   * it has no total), while another device holds the session (nothing is
   * being sent), or with no trip waiting. Trips behind it: waiting.trips - 1.
   *   sent        points SeaPeople accepted (persisted, survives restarts)
   *   total       sent + still queued
   *   waitingS    seconds until the next attempt (back-off), 0 while sending
   *   rateLimited that wait is SeaPeople's rate limit: expected pacing
   *   savingNext  everything is sent; saving (or discarding) is next
   */
  uploadProgress(waitingS) {
    if (this.otherDevice) return null;
    const trip = this.storage.getOldestTrip();
    if (!trip || !trip.endedAt) return null;
    const pending = this.storage.countPending(trip.id);
    return {
      tripId: trip.id,
      source: trip.source,
      sent: trip.pointsSent,
      total: trip.pointsSent + pending,
      waitingS,
      rateLimited: waitingS > 0 && this.rateLimited,
      savingNext: pending === 0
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
    const waiting = this.storage.countWaitingTrips();
    const waitingText = waiting ? `${waiting} trip(s) waiting to upload` : null;
    const sent = this.lastSentAt ? `last sent ${fmtTime(this.lastSentAt)}` : null;
    const offline = this.online === false ? 'Offline' : null;
    const auto = this.settings.get().auto ? 'Auto on' : 'Auto off';
    const open = this.storage.getOpenTrip();
    let parts;

    switch (this.phase) {
      case 'unknown':
        parts = [offline ? 'Offline · cannot reach SeaPeople' : 'Checking SeaPeople…', waitingText, pendingText];
        break;
      case 'idle':
        parts = [this.hadFix ? 'Idle' : 'Waiting for GPS position…', auto, waitingText, this.lastTrip ? `last trip ${this.lastTrip.outcome.replace('_', ' ')}` : null];
        break;
      case 'in_trip':
        parts = [
          this.moving ? 'In trip' : 'In trip · stopped',
          offline || (open.sync === 'active' ? (this.visibility ? capitalize(this.visibility) : null) : 'on board only'),
          sent, waitingText, pendingText
        ];
        break;
      case 'other_device':
        parts = ['Another device is tracking', auto, waitingText];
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
