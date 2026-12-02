/**
 * Storage — local SQLite trip log and send queue.
 *
 * Trips are local records (`trips`). Recording a trip, starting and stopping
 * it never needs the network; Sync uploads the trips oldest first, one
 * SeaPeople session at a time, and deletes a trip once SeaPeople has saved or
 * discarded it. So several trips made with no internet are all kept and sent,
 * in order, when the connection returns.
 *
 * Every recorded point is written to `points` first, tagged with its trip, and
 * deleted only once SeaPeople has answered 200 for the batch containing it —
 * a restart or an outage loses nothing. Points are sent oldest first by
 * timestamp, not insert order, because points backfilled from the Track API
 * (trackfill.js) are older than live points queued before them. There is no
 * watermark: the server skips timestamps it already has, so re-sending a batch
 * after an ambiguous failure is harmless.
 *
 * Points with no trip (trip_id NULL) only exist in a database written by
 * 0.2.0 or earlier; Sync assigns or holds them once, on first contact.
 *
 * Held points: when a trip ends outside the plugin (in the SeaPeople app, or
 * another device takes the session) its unsent points are moved to
 * held_points instead of being dropped, and a review record is kept in meta
 * until the user saves them as a trip or discards them.
 *
 * A `totals` table holds lifetime totals for the webapp's stats.
 */
const { DatabaseSync: Database } = require('node:sqlite'); // built-in Node 22.5+ — no deps
const path = require('path');

const POINT_COLUMNS = 'id, t, lat, lon, sog, cog';

/** A points/held_points row in API wire shape (sog/cog omitted when unknown) + id. */
function toWire(r) {
  const p = { id: r.id, t: r.t, lat: r.lat, lon: r.lon };
  if (r.sog !== null) p.sog = r.sog;
  if (r.cog !== null) p.cog = r.cog;
  return p;
}

/** A trips row as a plain object. */
function toTrip(r) {
  if (!r) return null;
  return {
    id: r.id,
    since: r.since,
    endedAt: r.ended_at,
    source: r.source,
    save: r.save === null ? null : !!r.save,
    visibility: r.visibility,
    manual: !!r.manual,
    sync: r.sync,                 // 'pending' (no SeaPeople session yet) | 'active'
    distanceM: r.distance_m,
    pointsSent: r.points_sent,
    backfilled: r.backfilled,
    lastPointAt: r.last_point_at  // ms of the newest point recorded into it
  };
}

const TRIP_FIELDS = {
  endedAt: 'ended_at',
  save: 'save',
  visibility: 'visibility',
  manual: 'manual',
  sync: 'sync',
  distanceM: 'distance_m',
  pointsSent: 'points_sent',
  backfilled: 'backfilled',
  lastPointAt: 'last_point_at'
};

class Storage {
  constructor(app) {
    this.app = app;
    this.dbPath = path.join(app.getDataDirPath(), 'seapeople.db');
    this.db = null;
  }

  init() {
    try {
      this.db = new Database(this.dbPath);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS points (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          t TEXT NOT NULL,
          lat REAL NOT NULL,
          lon REAL NOT NULL,
          sog REAL,
          cog REAL
        )
      `);
      // 0.2.0 databases have no trip_id column.
      const cols = this.db.prepare(`PRAGMA table_info(points)`).all().map((c) => c.name);
      if (!cols.includes('trip_id')) this.db.exec(`ALTER TABLE points ADD COLUMN trip_id INTEGER`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_points_t ON points(t)`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_points_trip ON points(trip_id, t)`);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS trips (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          since INTEGER NOT NULL,
          ended_at INTEGER,
          source TEXT NOT NULL,
          save INTEGER,
          visibility TEXT,
          manual INTEGER NOT NULL DEFAULT 0,
          sync TEXT NOT NULL DEFAULT 'pending',
          distance_m REAL NOT NULL DEFAULT 0,
          points_sent INTEGER NOT NULL DEFAULT 0,
          backfilled INTEGER NOT NULL DEFAULT 0,
          last_point_at INTEGER
        )
      `);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS held_points (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          t TEXT NOT NULL,
          lat REAL NOT NULL,
          lon REAL NOT NULL,
          sog REAL,
          cog REAL
        )
      `);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS totals (
          key TEXT PRIMARY KEY,
          value INTEGER NOT NULL DEFAULT 0
        )
      `);
      this.app.debug(`[Storage] database ready: ${this.dbPath}`);
      return true;
    } catch (error) {
      this.app.error(`[Storage] init error: ${error.message}`);
      return false;
    }
  }

  /** Run fn in one transaction. */
  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // --- Trips -----------------------------------------------------------------

  /** Open a new local trip. Returns its id. */
  createTrip({ since, source }) {
    return this.db.prepare(`INSERT INTO trips (since, source) VALUES (?, ?)`).run(since, source).lastInsertRowid;
  }

  getTrip(id) {
    return toTrip(this.db.prepare(`SELECT * FROM trips WHERE id = ?`).get(id));
  }

  /** The trip being recorded (not yet stopped), or null. */
  getOpenTrip() {
    return toTrip(this.db.prepare(`SELECT * FROM trips WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1`).get());
  }

  /** The trip to sync next: the oldest one not yet saved/discarded. */
  getOldestTrip() {
    return toTrip(this.db.prepare(`SELECT * FROM trips ORDER BY id ASC LIMIT 1`).get());
  }

  /** Stopped trips still waiting for SeaPeople. */
  countWaitingTrips() {
    return this.db.prepare(`SELECT COUNT(*) AS n FROM trips WHERE ended_at IS NOT NULL`).get().n;
  }

  /** Update some of a trip's fields (camelCase keys, see TRIP_FIELDS). */
  updateTrip(id, fields) {
    const sets = [];
    const values = [];
    for (const [key, value] of Object.entries(fields)) {
      const column = TRIP_FIELDS[key];
      if (!column) throw new Error(`unknown trip field ${key}`);
      sets.push(`${column} = ?`);
      values.push(typeof value === 'boolean' ? Number(value) : value);
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE trips SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }

  /** Remove a trip and any of its points still queued. */
  deleteTrip(id) {
    this.tx(() => {
      this.db.prepare(`DELETE FROM points WHERE trip_id = ?`).run(id);
      this.db.prepare(`DELETE FROM trips WHERE id = ?`).run(id);
    });
  }

  // --- Points ------------------------------------------------------------------

  /** Queue a point for a trip (tripId null only in tests/legacy). Returns the row id. */
  addPoint({ t, lat, lon, sog, cog }, tripId = null) {
    return this.db.prepare(
      `INSERT INTO points (t, lat, lon, sog, cog, trip_id) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(t, lat, lon, sog ?? null, cog ?? null, tripId).lastInsertRowid;
  }

  /**
   * Oldest queued points by timestamp, up to limit, in API wire shape, for one
   * trip (tripId given) or all. `t` is always toISOString() output, so text
   * order is time order.
   */
  getPending(limit, tripId) {
    const rows = tripId === undefined
      ? this.db.prepare(`SELECT ${POINT_COLUMNS} FROM points ORDER BY t ASC, id ASC LIMIT ?`).all(limit)
      : this.db.prepare(`SELECT ${POINT_COLUMNS} FROM points WHERE trip_id IS ? ORDER BY t ASC, id ASC LIMIT ?`).all(tripId, limit);
    return rows.map(toWire);
  }

  /** Delete the given queued points (a sent or dropped batch). */
  deleteIds(ids) {
    if (!ids.length) return;
    this.db.prepare(`DELETE FROM points WHERE id IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(ids));
  }

  /** Newest queued timestamp in ms (one trip or all), or null. */
  newestPendingMs(tripId) {
    const row = tripId === undefined
      ? this.db.prepare(`SELECT MAX(t) AS t FROM points`).get()
      : this.db.prepare(`SELECT MAX(t) AS t FROM points WHERE trip_id IS ?`).get(tripId);
    const ms = row && row.t ? Date.parse(row.t) : NaN;
    return Number.isFinite(ms) ? ms : null;
  }

  /** Number of points waiting to be sent (one trip or all). */
  countPending(tripId) {
    const row = tripId === undefined
      ? this.db.prepare(`SELECT COUNT(*) AS n FROM points`).get()
      : this.db.prepare(`SELECT COUNT(*) AS n FROM points WHERE trip_id IS ?`).get(tripId);
    return row ? row.n : 0;
  }

  /** Drop queued points: one trip's, or all. */
  clear(tripId) {
    if (tripId === undefined) this.db.exec(`DELETE FROM points`);
    else this.db.prepare(`DELETE FROM points WHERE trip_id IS ?`).run(tripId);
  }

  /** Points from a 0.2.0 database, which had no trips. */
  countOrphans() {
    return this.countPending(null);
  }

  /** Give 0.2.0-era points a trip. */
  assignOrphans(tripId) {
    this.db.prepare(`UPDATE points SET trip_id = ? WHERE trip_id IS NULL`).run(tripId);
  }

  // --- Held points + review ------------------------------------------------

  /** Move one trip's queued points (tripId given) or all into held_points. Returns how many moved. */
  holdPoints(tripId) {
    const where = tripId === undefined ? '' : 'WHERE trip_id IS ?';
    const args = tripId === undefined ? [] : [tripId];
    return this.tx(() => {
      const n = this.db.prepare(
        `INSERT INTO held_points (t, lat, lon, sog, cog) SELECT t, lat, lon, sog, cog FROM points ${where}`
      ).run(...args).changes;
      this.db.prepare(`DELETE FROM points ${where}`).run(...args);
      return n;
    });
  }

  /** Move every queued point into held_points. Returns how many moved. */
  holdAll() {
    return this.holdPoints();
  }

  /** Move every held point into a trip's queue (to send them as that trip). */
  unholdAll(tripId = null) {
    this.tx(() => {
      this.db.prepare(
        `INSERT INTO points (t, lat, lon, sog, cog, trip_id) SELECT t, lat, lon, sog, cog, ? FROM held_points`
      ).run(tripId);
      this.db.exec(`DELETE FROM held_points`);
    });
  }

  /** Oldest held points by timestamp, in the same shape as getPending(). */
  getHeld(limit) {
    return this.db.prepare(
      `SELECT ${POINT_COLUMNS} FROM held_points ORDER BY t ASC, id ASC LIMIT ?`
    ).all(limit).map(toWire);
  }

  deleteHeldIds(ids) {
    if (!ids.length) return;
    this.db.prepare(`DELETE FROM held_points WHERE id IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(ids));
  }

  countHeld() {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM held_points`).get();
    return row ? row.n : 0;
  }

  clearHeld() {
    this.db.exec(`DELETE FROM held_points`);
  }

  /** The open review record, or null. */
  getReview() {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = 'review'`).get();
    if (!row) return null;
    try {
      return JSON.parse(row.value);
    } catch {
      return null;
    }
  }

  /** Store (object) or clear (null) the review record. */
  setReview(review) {
    if (review === null) {
      this.db.exec(`DELETE FROM meta WHERE key = 'review'`);
      return;
    }
    this.db.prepare(`
      INSERT INTO meta (key, value) VALUES ('review', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(review));
  }

  // --- Totals ------------------------------------------------------------------

  /** Add n to a lifetime total. */
  addTotal(key, n = 1) {
    this.db.prepare(`
      INSERT INTO totals (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = value + excluded.value
    `).run(key, n);
  }

  /** Lifetime totals; missing keys read as 0. */
  getTotals() {
    const totals = { pointsSent: 0, tripsSaved: 0, tripsDiscarded: 0 };
    for (const row of this.db.prepare(`SELECT key, value FROM totals`).all()) {
      totals[row.key] = row.value;
    }
    return totals;
  }

  close() {
    try {
      if (this.db) {
        this.db.close();
        this.db = null;
      }
    } catch (error) {
      this.app.error(`[Storage] close error: ${error.message}`);
    }
  }
}

module.exports = Storage;
