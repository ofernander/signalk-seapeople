/**
 * Client — thin wrapper over the SeaPeople Tracking API.
 *
 * Contract source: https://dashboard.seapeopleapp.com/api/v1/openapi.json
 * (copy kept in MISC_no_git/openapi.json).
 *
 * Every call resolves to a Result and never throws for HTTP or network
 * failures, so the sync loop can branch on `error` codes instead of wrapping
 * each call in try/catch:
 *
 *   { ok: true,  status, data }
 *   { ok: false, status, error, message }
 *
 * `error` is the API's own code (invalid_api_key, feature_unavailable,
 * account_suspended, tracking_on_other_device, not_tracking, not_enough_points,
 * invalid_body, rate_limited, ...) or one of the local codes below:
 *   network      — request failed or timed out (status 0)
 *   rate_limited — also returned locally, without a request, while a previous
 *                  429's Retry-After window is still open
 *   bad_response — non-JSON body or HTTP error without an error code
 */

const BASE_URL = 'https://dashboard.seapeopleapp.com';
const REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_RETRY_AFTER_S = 60; // used when a 429 arrives without a usable Retry-After

class Client {
  /**
   * @param {string} apiKey  personal key, `spk_...`
   * @param {object} [opts]
   * @param {Function} [opts.fetch]  injectable for tests; defaults to global fetch
   * @param {Function} [opts.now]    injectable clock (ms); defaults to Date.now
   * @param {string}   [opts.userAgent]
   */
  constructor(apiKey, opts = {}) {
    this.apiKey = apiKey;
    this.fetch = opts.fetch || globalThis.fetch;
    this.now = opts.now || Date.now;
    this.userAgent = opts.userAgent || 'signalk-seapeople';
    this.blockedUntil = 0; // ms epoch; set from a 429's Retry-After
  }

  /** GET /api/v1/me — who the key belongs to. */
  me() {
    return this.request('GET', '/api/v1/me');
  }

  /** GET /api/v1/tracking — session status and map visibility. */
  status() {
    return this.request('GET', '/api/v1/tracking');
  }

  /** POST /api/v1/tracking/start — claim the live track. Idempotent per key. */
  start() {
    return this.request('POST', '/api/v1/tracking/start');
  }

  /**
   * POST /api/v1/tracking/stop — end the session.
   *
   * The body is built here and nowhere else, with exactly the documented
   * fields: the API DISCARDS the track if the body carries any unknown field,
   * and rejects `visibility` unless `action` is save.
   *
   * @param {object} opts
   * @param {boolean} opts.save
   * @param {'private'|'following'|'everyone'} [opts.visibility]
   */
  stop({ save, visibility }) {
    const body = save
      ? { action: 'save', visibility: visibility || 'private' }
      : { action: 'discard' };
    return this.request('POST', '/api/v1/tracking/stop', body);
  }

  /**
   * POST /api/v1/positions — append fixes to the live track.
   * @param {Array<{t:string, lat:number, lon:number, sog?:number, cog?:number}>} positions
   *   at most 1000 (API limit); the caller batches.
   */
  uploadPositions(positions) {
    return this.request('POST', '/api/v1/positions', { positions });
  }

  /** Seconds left in a 429 back-off window, or 0. */
  retryAfterSeconds() {
    const ms = this.blockedUntil - this.now();
    return ms > 0 ? Math.ceil(ms / 1000) : 0;
  }

  async request(method, path, body) {
    const wait = this.retryAfterSeconds();
    if (wait > 0) {
      return fail(429, 'rate_limited', `Rate limited by SeaPeople — waiting ${wait}s`);
    }

    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
      'User-Agent': this.userAgent
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let res;
    try {
      res = await this.fetch(BASE_URL + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
    } catch (error) {
      const why = error.name === 'AbortError'
        ? `timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
        : error.message;
      return fail(0, 'network', why);
    } finally {
      clearTimeout(timer);
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      // Leave data null; handled below.
    }

    if (res.status === 429) {
      const header = Number(res.headers.get('retry-after'));
      const seconds = Number.isFinite(header) && header > 0 ? header : DEFAULT_RETRY_AFTER_S;
      this.blockedUntil = this.now() + seconds * 1000;
    }

    if (res.ok) {
      if (data === null || typeof data !== 'object') {
        return fail(res.status, 'bad_response', 'Unreadable response body');
      }
      return { ok: true, status: res.status, data };
    }

    const error = data && typeof data.error === 'string' ? data.error : 'bad_response';
    const message = data && typeof data.message === 'string' ? data.message : `HTTP ${res.status}`;
    return fail(res.status, error, message);
  }
}

function fail(status, error, message) {
  return { ok: false, status, error, message };
}

module.exports = Client;
module.exports.BASE_URL = BASE_URL;
