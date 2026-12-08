/**
 * Routes — the REST API the webapp calls, mounted by SignalK at
 * /plugins/signalk-seapeople.
 *
 *   GET  /api/state       readonly   trip, position, upload stats, settings
 *   POST /api/trip/start  readwrite  start a trip now
 *   POST /api/trip/stop   readwrite  { save: boolean, visibility? }
 *   POST /api/trip/import readwrite  { points: [{ t, lat, lon, sog?, cog? }], visibility? }
 *   POST /api/tracks/preview      readonly   { from, to } what the Track API has, nothing stored
 *   POST /api/trip/import-tracks  readwrite  { from, to, visibility? } import that window as a trip
 *   PUT  /api/auto        readwrite  { auto: boolean }
 *   POST /api/review/save    readwrite  { visibility? } held points -> new trip
 *   POST /api/review/discard readwrite  drop held points
 *   PUT  /api/settings    admin      partial settings object
 *
 * SignalK makes plugin routes admin-only unless they are registered through
 * router.access(level) (signalk-server docs/develop/plugins/README.md). Older
 * servers without router.access get every route admin-only — safe, just less
 * convenient for crew.
 *
 * The router is registered once, but the plugin can be stopped and restarted
 * (every config save does that), so handlers look up the live Sync/Settings at
 * request time via getContext() and answer 503 while the plugin is not running.
 */
const { VISIBILITIES } = require('./settings');
const { prepareImport, thinPoints, checkWindow, MAX_POINTS } = require('./gpximport');
const { METERS_PER_NM } = require('./distance');

const MAX_BODY_BYTES = 16 * 1024;
// A GPX import carries up to MAX_POINTS points of roughly 100–200 bytes of JSON each.
const IMPORT_MAX_BODY_BYTES = MAX_POINTS * 200;

/**
 * @param {object} router      SignalK plugin router (Express)
 * @param {Function} getContext  () => { sync, settings } | null
 */
function registerRoutes(router, getContext) {
  const at = (level) => (typeof router.access === 'function' ? router.access(level) : router);

  at('readonly').get('/api/state', handler(getContext, async ({ sync, settings }) => {
    return [200, { ...sync.getState(), settings: settings.get() }];
  }));

  at('readwrite').post('/api/trip/start', handler(getContext, async ({ sync, settings }) => {
    const r = await sync.startTrip();
    if (!r.ok) {
      const message = r.error === 'tracking_on_other_device'
        ? 'Another device is tracking on SeaPeople. End the trip there first.'
        : `The trip could not be started (${r.error}).`;
      return [409, { error: r.error, message, state: snapshot(sync, settings) }];
    }
    return [200, { ok: true, phase: r.phase, state: snapshot(sync, settings) }];
  }));

  at('readwrite').post('/api/trip/stop', handler(getContext, async ({ sync, settings }, body) => {
    if (typeof body.save !== 'boolean') {
      return [400, { error: 'invalid_body', message: 'save must be true or false' }];
    }
    if (body.visibility !== undefined && !VISIBILITIES.includes(body.visibility)) {
      return [400, { error: 'invalid_body', message: `visibility must be one of ${VISIBILITIES.join(', ')}` }];
    }
    const visibility = body.visibility || settings.get().tripVisibility;
    const r = await sync.stopTrip({ save: body.save, visibility });
    const state = snapshot(sync, settings);
    if (!r.ok) {
      // not_enough_points: SeaPeople kept the trip running; the user decides.
      const message = state.notice ? state.notice.message : 'The trip could not be saved.';
      return [409, { error: r.error, message, phase: r.phase, state }];
    }
    // queued: no SeaPeople right now — the trip waits on board and is saved later.
    return [200, { ok: true, phase: r.phase, queued: !!r.queued, state }];
  }, { body: true }));

  at('readwrite').post('/api/trip/import', handler(getContext, async ({ sync, settings }, body) => {
    if (!Array.isArray(body.points)) {
      return [400, { error: 'invalid_body', message: 'points must be an array' }];
    }
    if (body.visibility !== undefined && !VISIBILITIES.includes(body.visibility)) {
      return [400, { error: 'invalid_body', message: `visibility must be one of ${VISIBILITIES.join(', ')}` }];
    }
    const prepared = prepareImport(body.points, Date.now());
    if (!prepared.ok) return [400, { error: prepared.error, message: prepared.message }];
    const { points, distanceM, firstMs, lastMs } = prepared;
    // Private unless chosen: an old trip must not be published by accident.
    const visibility = body.visibility || 'private';
    const r = await sync.importTrip({ points, distanceM, firstMs, lastMs, visibility });
    if (!r.ok) return importRefused(r, sync, settings);
    // queued: waiting for another device to finish, or for SeaPeople.
    return [200, { ok: true, phase: r.phase, queued: !!r.queued, tripId: r.tripId, points: r.points, state: snapshot(sync, settings) }];
  }, { body: true, maxBytes: IMPORT_MAX_BODY_BYTES }));

  // Signal K tracks import: a window of the Track API, thinned and checked
  // like a GPX file. Preview reads only; import stores it as a trip.
  at('readonly').post('/api/tracks/preview', handler(getContext, async ({ sync }, body) => {
    const r = await loadTracks(sync, body);
    if (r.fail) return r.fail;
    const { prepared, originalPoints } = r;
    return [200, {
      available: true,
      points: prepared.points.length,
      originalPoints,
      first: new Date(prepared.firstMs).toISOString(),
      last: new Date(prepared.lastMs).toISOString(),
      distanceNm: Math.round(prepared.distanceM / METERS_PER_NM * 10) / 10
    }];
  }, { body: true }));

  at('readwrite').post('/api/trip/import-tracks', handler(getContext, async ({ sync, settings }, body) => {
    if (body.visibility !== undefined && !VISIBILITIES.includes(body.visibility)) {
      return [400, { error: 'invalid_body', message: `visibility must be one of ${VISIBILITIES.join(', ')}` }];
    }
    const r = await loadTracks(sync, body);
    if (r.fail) return r.fail;
    const { points, distanceM, firstMs, lastMs } = r.prepared;
    const result = await sync.importTrip({ points, distanceM, firstMs, lastMs, visibility: body.visibility || 'private' });
    if (!result.ok) return importRefused(result, sync, settings);
    return [200, {
      ok: true, phase: result.phase, queued: !!result.queued, tripId: result.tripId, points: result.points,
      originalPoints: r.originalPoints, state: snapshot(sync, settings)
    }];
  }, { body: true }));

  at('readwrite').put('/api/auto', handler(getContext, async ({ sync, settings }, body) => {
    if (typeof body.auto !== 'boolean') {
      return [400, { error: 'invalid_body', message: 'auto must be true or false' }];
    }
    const r = settings.update({ auto: body.auto });
    if (!r.ok) return [500, { error: 'save_failed', message: r.errors.join('; ') }];
    return [200, { ok: true, state: snapshot(sync, settings) }];
  }, { body: true }));

  const REVIEW_ERRORS = {
    nothing_held: 'There are no held positions to save.',
    trip_active: 'Stop the current trip first, then save the held positions.',
    tracking_on_other_device: 'Another device is tracking on SeaPeople. End the trip there first.'
  };

  at('readwrite').post('/api/review/save', handler(getContext, async ({ sync, settings }, body) => {
    if (body.visibility !== undefined && !VISIBILITIES.includes(body.visibility)) {
      return [400, { error: 'invalid_body', message: `visibility must be one of ${VISIBILITIES.join(', ')}` }];
    }
    const r = await sync.saveHeld({ visibility: body.visibility || settings.get().tripVisibility });
    const state = snapshot(sync, settings);
    if (!r.ok) {
      const message = REVIEW_ERRORS[r.error] || `SeaPeople could not start a trip (${r.error}). Try again later.`;
      return [409, { error: r.error, message, phase: r.phase, state }];
    }
    return [200, { ok: true, phase: r.phase, queued: !!r.queued, state }];
  }, { body: true }));

  at('readwrite').post('/api/review/discard', handler(getContext, async ({ sync, settings }) => {
    const r = await sync.discardHeld();
    return [200, { ok: true, phase: r.phase, state: snapshot(sync, settings) }];
  }));

  // Admin only: registered directly, without access().
  router.put('/api/settings', handler(getContext, async ({ sync, settings }, body) => {
    const r = settings.update(body);
    if (!r.ok) return [400, { error: 'invalid_settings', errors: r.errors }];
    return [200, { ok: true, settings: r.settings, state: snapshot(sync, settings) }];
  }, { body: true }));
}

const TRACKS_UNAVAILABLE = 'Importing from Signal K tracks needs the Signal K tracks plugin (@signalk/tracks-plugin) installed and enabled.';

/**
 * Read a user-chosen window from the Track API, thin it to MAX_POINTS and check
 * it like a GPX import.
 * @returns {Promise<{ fail: [number, object] } | { prepared: object, originalPoints: number }>}
 */
async function loadTracks(sync, body) {
  const w = checkWindow(body.from, body.to, Date.now());
  if (!w.ok) return { fail: [400, { error: w.error, message: w.message }] };
  const r = await sync.readTracks(w.fromMs, w.toMs);
  if (!r.ok && r.reason === 'read_failed') {
    return { fail: [502, { error: 'tracks_read_failed', message: 'The Signal K tracks plugin could not be read: it failed or took longer than 20 seconds. Try again, or a shorter window.' }] };
  }
  if (!r.ok) return { fail: [409, { error: 'tracks_unavailable', available: false, message: TRACKS_UNAVAILABLE }] };
  if (r.points.length < 2) {
    return { fail: [400, { error: 'nothing_recorded', message: 'The tracks plugin has nothing recorded for this boat in that window.' }] };
  }
  const prepared = prepareImport(thinPoints(r.points, MAX_POINTS), Date.now());
  if (!prepared.ok) return { fail: [400, { error: prepared.error, message: prepared.message }] };
  return { prepared, originalPoints: r.points.length };
}

const IMPORT_ERRORS = {
  trip_in_progress: 'A trip is being recorded. Stop it before importing.'
};

/** A refused sync.importTrip() as a 409 response. */
function importRefused(r, sync, settings) {
  const message = IMPORT_ERRORS[r.error] || `The trip could not be imported (${r.error}).`;
  return [409, { error: r.error, message, phase: r.phase, state: snapshot(sync, settings) }];
}

function snapshot(sync, settings) {
  return { ...sync.getState(), settings: settings.get() };
}

/**
 * Wrap a route: resolve the running plugin, parse the JSON body when asked,
 * and turn [status, json] (or a thrown error) into a response.
 */
function handler(getContext, fn, { body: wantsBody = false, maxBytes = MAX_BODY_BYTES } = {}) {
  return async (req, res) => {
    try {
      const ctx = getContext();
      if (!ctx) {
        return send(res, 503, { error: 'not_running', message: 'The SeaPeople plugin is not running. Check that it is enabled and has an API key.' });
      }
      let body = {};
      if (wantsBody) {
        try {
          body = await readJson(req, maxBytes);
        } catch (error) {
          return send(res, 400, { error: 'invalid_body', message: error.message });
        }
      }
      const [status, json] = await fn(ctx, body);
      return send(res, status, json);
    } catch (error) {
      return send(res, 500, { error: 'internal_error', message: error.message });
    }
  };
}

function send(res, status, json) {
  res.status(status).json(json);
}

/**
 * The request's JSON body as an object. Uses req.body when the server already
 * parsed it; otherwise reads the stream, up to maxBytes. signalk-server runs
 * body-parser's json() (limit FILEUPLOADSIZELIMIT, default 10mb) on the whole
 * app before mounting plugin routers (src/index.ts, src/interfaces/plugins.ts),
 * so JSON requests normally arrive parsed and maxBytes applies only to bodies
 * it left unparsed.
 */
async function readJson(req, maxBytes = MAX_BODY_BYTES) {
  let value = req.body;
  if (value === undefined || (Buffer.isBuffer(value))) {
    const raw = Buffer.isBuffer(value) ? value : await readStream(req, maxBytes);
    const text = raw.toString('utf8').trim();
    if (text === '') return {};
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error('Body is not valid JSON');
    }
  } else if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error('Body is not valid JSON');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Body must be a JSON object');
  }
  return value;
}

function readStream(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

module.exports = { registerRoutes, readJson };
