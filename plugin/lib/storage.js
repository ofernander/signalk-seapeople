/**
 * Storage — local SQLite send queue.
 *
 * Every recorded point is written here first, then uploaded. A point is deleted
 * only once SeaPeople has answered 200 for the batch containing it, so a
 * restart or an outage loses nothing: whatever is left in the table is the
 * backlog, sent oldest first — by timestamp, not insert order, because points
 * backfilled from the Track API (trackfill.js) are older than live points
 * queued before them.
 *
 * Unlike signalk-web-tracker there is no watermark: there is one destination,
 * and the server skips timestamps it already has, so re-sending a batch after
 * an ambiguous failure is harmless. Deleting sent rows also keeps the file
 * small on a boat that tracks for months.
 *
 * A second table holds lifetime totals (points sent, trips saved/discarded)
 * for the webapp's stats.
 *
 * Held points: when a trip ends outside the plugin (in the SeaPeople app, or
 * another device takes the session) its unsent points are moved to
 * held_points instead of being dropped, and a review record is kept in meta
 * until the user saves them as a trip or discards them. Separate tables, so a
 * new trip clearing the live queue can never touch them.
 */
const { DatabaseSync: Database } = require('node:sqlite'); // built-in Node 22.5+ — no deps
const path = require('path');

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
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_points_t ON points(t)`);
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

  /** Queue a point. sog/cog may be null. Returns the new row id. */
  addPoint({ t, lat, lon, sog, cog }) {
    const result = this.db.prepare(
      `INSERT INTO points (t, lat, lon, sog, cog) VALUES (?, ?, ?, ?, ?)`
    ).run(t, lat, lon, sog ?? null, cog ?? null);
    return result.lastInsertRowid;
  }

  /**
   * Oldest queued points by timestamp, up to limit, in API wire shape. sog/cog
   * are omitted (not sent as null) when unknown — the API estimates a missing
   * sog. Each item also carries `id` so the caller can delete that batch.
   * `t` is always toISOString() output, so text order is time order.
   */
  getPending(limit) {
    const rows = this.db.prepare(
      `SELECT id, t, lat, lon, sog, cog FROM points ORDER BY t ASC, id ASC LIMIT ?`
    ).all(limit);
    return rows.map(r => {
      const p = { id: r.id, t: r.t, lat: r.lat, lon: r.lon };
      if (r.sog !== null) p.sog = r.sog;
      if (r.cog !== null) p.cog = r.cog;
      return p;
    });
  }

  /** Delete the given queued points (a sent or dropped batch). */
  deleteIds(ids) {
    if (!ids.length) return;
    this.db.prepare(`DELETE FROM points WHERE id IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(ids));
  }

  /** Newest queued timestamp in ms, or null when the queue is empty. */
  newestPendingMs() {
    const row = this.db.prepare(`SELECT MAX(t) AS t FROM points`).get();
    const ms = row && row.t ? Date.parse(row.t) : NaN;
    return Number.isFinite(ms) ? ms : null;
  }

  /** Number of points waiting to be sent. */
  countPending() {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM points`).get();
    return row ? row.n : 0;
  }

  /** Drop every queued point (a trip ended or was taken over elsewhere). */
  clear() {
    this.db.exec(`DELETE FROM points`);
  }

  // --- Held points + review ------------------------------------------------

  /** Move every queued point into held_points. Returns how many moved. */
  holdAll() {
    this.db.exec('BEGIN');
    try {
      const n = this.db.prepare(
        `INSERT INTO held_points (t, lat, lon, sog, cog) SELECT t, lat, lon, sog, cog FROM points`
      ).run().changes;
      this.db.exec(`DELETE FROM points`);
      this.db.exec('COMMIT');
      return n;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Move every held point back into the live queue (to send them as a trip). */
  unholdAll() {
    this.db.exec('BEGIN');
    try {
      this.db.prepare(
        `INSERT INTO points (t, lat, lon, sog, cog) SELECT t, lat, lon, sog, cog FROM held_points`
      ).run();
      this.db.exec(`DELETE FROM held_points`);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Oldest held points by timestamp, in the same shape as getPending(). */
  getHeld(limit) {
    const rows = this.db.prepare(
      `SELECT id, t, lat, lon, sog, cog FROM held_points ORDER BY t ASC, id ASC LIMIT ?`
    ).all(limit);
    return rows.map(r => {
      const p = { id: r.id, t: r.t, lat: r.lat, lon: r.lon };
      if (r.sog !== null) p.sog = r.sog;
      if (r.cog !== null) p.cog = r.cog;
      return p;
    });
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
