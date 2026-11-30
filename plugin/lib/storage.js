/**
 * Storage — local SQLite send queue.
 *
 * Every recorded point is written here first, then uploaded. A point is deleted
 * only once SeaPeople has answered 200 for the batch containing it, so a
 * restart or an outage loses nothing: whatever is left in the table is the
 * backlog, sent oldest first.
 *
 * Unlike signalk-web-tracker there is no watermark: there is one destination,
 * and the server skips timestamps it already has, so re-sending a batch after
 * an ambiguous failure is harmless. Deleting sent rows also keeps the file
 * small on a boat that tracks for months.
 *
 * A second table holds lifetime totals (points sent, trips saved/discarded)
 * for the webapp's stats.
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
   * Oldest queued points, up to limit, in API wire shape. sog/cog are omitted
   * (not sent as null) when unknown — the API estimates a missing sog.
   * Each item also carries `id` so the caller can delete up to it.
   */
  getPending(limit) {
    const rows = this.db.prepare(
      `SELECT id, t, lat, lon, sog, cog FROM points ORDER BY id ASC LIMIT ?`
    ).all(limit);
    return rows.map(r => {
      const p = { id: r.id, t: r.t, lat: r.lat, lon: r.lon };
      if (r.sog !== null) p.sog = r.sog;
      if (r.cog !== null) p.cog = r.cog;
      return p;
    });
  }

  /** Delete every queued point with id <= lastId (a sent or dropped batch). */
  deleteUpTo(lastId) {
    this.db.prepare(`DELETE FROM points WHERE id <= ?`).run(lastId);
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
