/*
 * SignalK-SeaPeople webapp. Plain JS, no build step.
 *
 * Talks only to the plugin's own REST API (plugin/lib/routes.js), mounted by
 * SignalK at /plugins/signalk-seapeople. Polls GET /api/state every 5s.
 * Requests use the browser's SignalK login cookie (same origin).
 *
 * All server-provided text is written with textContent, never innerHTML.
 */
(function () {
  'use strict';

  const API = '/plugins/signalk-seapeople/api';
  const POLL_MS = 5000;

  // Short labels for the header status pill; the detail line below explains.
  const PHASES = {
    unknown: 'Connecting…',
    idle: 'Idle',
    starting: 'Starting…',
    in_trip: 'In trip',
    ending: 'Ending…',
    other_device: 'Other device'
  };

  const OUTCOMES = {
    saved: 'saved',
    discarded: 'discarded',
    too_short: 'too short — discarded',
    cancelled: 'cancelled',
    ended_elsewhere: 'ended in the SeaPeople app'
  };

  // Settings form layout. Ranges mirror plugin/lib/settings.js for input hints;
  // the server validates and its error messages are shown as-is.
  const FIELDS = [
    { key: 'interval', label: 'Report interval', unit: 's', type: 'number', min: 10, max: 3600, hint: 'How often a position is sent during a trip.' },
    { key: 'minSpeed', label: 'Moving speed', unit: 'kn', type: 'number', min: 0, max: 20, step: 0.1, hint: 'At or above this speed the boat counts as moving. Auto starts trips by speed; to end them it uses navigation state instead when your boat publishes a clear one (e.g. from Signal K Autostate).' },
    { key: 'tripStartDelay', label: 'Auto start after moving for', unit: 'min', type: 'number', min: 0, max: 60, hint: 'Auto starts a trip once the boat has been moving this long.' },
    { key: 'tripEndDelay', label: 'Auto end after stopped for', unit: 'min', type: 'number', min: 1, max: 1440, hint: 'Auto ends the trip once the boat has been stopped this long.' },
    { key: 'turnBoost', label: 'Extra points in turns', type: 'checkbox', hint: 'Send an extra point when course changes sharply while moving.' },
    { key: 'turnThreshold', label: 'Turn sensitivity', unit: '°', type: 'number', min: 1, max: 180, hint: 'Course change that counts as a turn.' },
    { key: 'offlineBuffer', label: 'Store positions while offline', type: 'checkbox', hint: 'Keep positions while SeaPeople is unreachable and send them later.' },
    { key: 'saveTrip', label: 'Auto: save ended trips', type: 'checkbox', hint: 'When Auto ends a trip, save it to the logbook (unchecked discards it).' },
    { key: 'tripVisibility', label: 'Default trip visibility', type: 'select', options: [['private', 'Private'], ['following', 'Following'], ['everyone', 'Everyone']], hint: 'Who sees trips saved by Auto. Also highlighted when you press Stop.' }
  ];

  const $ = (id) => document.getElementById(id);
  let state = null;
  let busy = false;          // a button request is in flight
  let formDirty = false;     // user is editing settings; don't overwrite
  let pollTimer = null;
  let commandMessage = null; // { text, kind, until } — survives the refresh after a button press

  /** Show a message from a button or form action for a few seconds. */
  function flash(text, kind, ms = 8000) {
    commandMessage = { text, kind, until: Date.now() + ms };
    showMessage(text, kind);
  }

  // --- API -------------------------------------------------------------------

  async function api(method, path, body) {
    let res;
    try {
      res = await fetch(API + path, {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin'
      });
    } catch {
      return { ok: false, status: 0, data: { message: 'Cannot reach the SignalK server.' } };
    }
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON (e.g. login page) */ }
    return { ok: res.ok, status: res.status, data: data || {} };
  }

  /** Human message for a failed request. */
  function failureText(r) {
    if (r.status === 401 || r.status === 403) {
      return 'Not allowed — log in to SignalK (Login in the SignalK admin UI) with a user that has the needed access.';
    }
    if (r.data && r.data.errors) return r.data.errors.map(labelError).join('; ');
    if (r.data && r.data.message) return r.data.message;
    return `Request failed (HTTP ${r.status}).`;
  }

  /** Server errors start with the setting key ("tripEndDelay must be …"); show its label. */
  function labelError(text) {
    const f = FIELDS.find((x) => text.startsWith(`${x.key} `));
    return f ? `${f.label}${f.unit ? ` (${f.unit})` : ''}${text.slice(f.key.length)}` : text;
  }

  // --- Polling ---------------------------------------------------------------

  async function refresh() {
    const r = await api('GET', '/state');
    if (r.ok) {
      state = r.data;
      render();
      if (!formDirty) fillForm(state.settings);
    } else {
      state = null;
      renderUnavailable(failureText(r));
    }
  }

  function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(refresh, POLL_MS);
  }

  // --- Rendering ---------------------------------------------------------------

  function setText(id, text) {
    $(id).textContent = text === null || text === undefined || text === '' ? '—' : String(text);
  }

  /** A stat tile: big value plus a small muted unit, or a dash. */
  function setStat(id, value, unit) {
    const el = $(id);
    el.textContent = '';
    if (value === null || value === undefined) { el.textContent = '—'; return; }
    el.append(String(value));
    if (unit) {
      const u = document.createElement('span');
      u.className = 'unit';
      u.textContent = unit;
      el.appendChild(u);
    }
  }

  /** Trip time as tile parts, e.g. ["2", "h", "31", "m"] -> "2 h 31 m". */
  function setDurationStat(id, totalS) {
    const el = $(id);
    el.textContent = '';
    if (totalS === null || totalS === undefined) { el.textContent = '—'; return; }
    const h = Math.floor(totalS / 3600);
    const m = Math.floor((totalS % 3600) / 60);
    const parts = h ? [[h, 'h'], [m, 'm']] : [[m, 'm']];
    for (const [n, u] of parts) {
      el.append(String(n));
      const span = document.createElement('span');
      span.className = 'unit';
      span.textContent = u;
      el.appendChild(span);
      el.append(' ');
    }
  }

  function showMessage(text, kind) {
    const el = $('message');
    if (!text) { el.hidden = true; return; }
    el.textContent = text;
    el.className = `message${kind === 'info' ? ' info' : ''}`;
    el.hidden = false;
  }

  function renderUnavailable(text) {
    $('phase').dataset.phase = 'error';
    $('phase-text').textContent = 'Unavailable';
    $('phase-detail').textContent = '';
    showMessage(text);
    $('btn-start').disabled = true;
    $('btn-stop').disabled = true;
    $('auto').disabled = true;
    setStat('tile-sog', null);
    setStat('tile-distance', null);
    setDurationStat('tile-duration', null);
  }

  function render() {
    const s = state;
    const sp = s.seapeople;

    // Header
    $('phase').dataset.phase = s.phase;
    const offlineAtStart = s.phase === 'unknown' && s.seapeople.online === false;
    $('phase-text').textContent = offlineAtStart ? 'Offline' : (PHASES[s.phase] || s.phase);
    $('phase-detail').textContent = phaseDetail(s);

    // Problems that need the user
    const cm = commandMessage && Date.now() < commandMessage.until ? commandMessage : null;
    if (sp.authError) showMessage(sp.authError);
    else if (cm) showMessage(cm.text, cm.kind);
    else if (s.notice) showMessage(s.notice.message, 'info');
    else if (!s.position.hasFix) showMessage('Waiting for a GPS position from SignalK.', 'info');
    else showMessage(null);

    renderReview(s);

    // Controls
    // Trips start and stop on board; no internet needed.
    const inTrip = s.phase === 'in_trip';
    $('btn-start').disabled = busy || inTrip || s.phase === 'other_device';
    $('btn-stop').disabled = busy || !inTrip;
    if (!inTrip) $('stop-panel').hidden = true;
    $('auto').disabled = busy;
    $('auto').checked = s.auto;
    $('auto-detail').textContent = autoDetail(s);

    // Tiles
    const p = s.position;
    const t = s.trip;
    setStat('tile-sog', p.hasFix && p.sogKnots !== null ? p.sogKnots.toFixed(1) : null, 'kn');
    setStat('tile-distance', t ? t.distanceNm.toFixed(1) : null, 'nm');
    setDurationStat('tile-duration', t ? t.durationS : null);

    // Now
    setText('now-cog', p.hasFix && p.cog !== null ? `${p.cog}°` : null);
    setText('now-motion', p.hasFix ? (p.moving ? 'Moving' : 'Stopped') : 'No GPS fix');
    setText('now-pos', p.hasFix ? formatLatLon(p.lat, p.lon) : null);
    setText('now-state', s.detection.navState);

    // This trip
    setText('trip-since', t ? `${formatTime(t.since)}${t.source === 'auto' ? ' (Auto)' : t.source === 'resumed' ? ' (resumed)' : ''}` : null);
    setText('trip-points', t ? t.pointsSent : null);
    // Positions read from the Signal K Track API (e.g. tracks plugin) to fill gaps.
    setText('trip-filled', t ? (s.tracksAvailable === false ? 'no tracks plugin' : t.backfilled) : null);
    // SeaPeople drops slow (< 0.5 kn) and spiky fixes from the line; a trip
    // needs 2 stored points to be saved.
    setText('trip-stored', t && sp.pointCount !== null ? `${sp.pointCount}${sp.pointCount < 2 ? ' (need 2 to save)' : ''}` : null);

    // SeaPeople / upload
    setText('sp-online', sp.online === null ? 'Not checked yet' : sp.online ? 'Online' : `Offline${sp.lastError ? ` (${sp.lastError})` : ''}`);
    setText('sp-visibility', sp.visibility ? capitalize(sp.visibility) : null);
    setText('up-last', s.upload.lastSentAt ? formatTime(s.upload.lastSentAt) : null);
    setText('up-waiting', s.waiting.trips);
    setText('up-pending', s.upload.pending + (s.upload.retryInS > 0 && s.upload.pending ? ` (retry in ${s.upload.retryInS}s)` : ''));

    // History
    const lt = s.lastTrip;
    setText('last-trip', lt ? `${OUTCOMES[lt.outcome] || lt.outcome}${lt.visibility ? ` (${lt.visibility})` : ''} · ${lt.distanceNm.toFixed(1)} nm · ${formatTime(lt.endedAt)}` : null);
    setText('tot-saved', s.totals.tripsSaved);
    setText('tot-discarded', s.totals.tripsDiscarded);
    setText('tot-points', s.totals.pointsSent);
  }

  /** Held positions from a trip that ended outside the plugin. */
  function renderReview(s) {
    const panel = $('review-panel');
    const rv = s.review;
    if (!rv) { panel.hidden = true; return; }
    const what = rv.reason === 'other_device'
      ? 'Another device took over SeaPeople tracking'
      : 'This trip was ended in the SeaPeople app';
    const idle = s.phase !== 'in_trip';
    $('review-text').textContent = `${what} before ${rv.held} position(s) were sent (${formatTime(rv.at)}). ` +
      (idle ? 'Save them as a trip, or discard them.' : 'Saving is available once the current trip has ended.');
    for (const btn of panel.querySelectorAll('[data-review-save]')) {
      btn.disabled = busy || !idle;
      btn.classList.toggle('selected', btn.dataset.visibility === s.settings.tripVisibility);
    }
    $('review-discard').disabled = busy;
    panel.hidden = false;
  }

  function phaseDetail(s) {
    switch (s.phase) {
      case 'in_trip': {
        const parts = [];
        if (s.position.hasFix && !s.position.moving) parts.push('Stopped — trip still running.');
        if (s.trip && !s.trip.onSeaPeople) {
          parts.push(s.waiting.trips
            ? `Recorded on board; uploads after ${s.waiting.trips} earlier trip(s).`
            : 'Recorded on board; uploads when SeaPeople is reachable.');
        }
        return parts.join(' ');
      }
      case 'idle':
        return s.waiting.trips ? `${s.waiting.trips} trip(s) recorded on board, waiting to upload.` : '';
      case 'other_device':
        return 'Another device is tracking on SeaPeople. No new trips start until that trip ends.';
      case 'unknown':
        if (s.seapeople.online === false) {
          return s.waiting.trips
            ? `SeaPeople can't be reached. ${s.waiting.trips} trip(s) recorded on board, waiting to upload.`
            : "SeaPeople can't be reached. Trips still start and stop on board.";
        }
        return 'Connecting to SeaPeople…';
      default:
        return '';
    }
  }

  function autoDetail(s) {
    if (!s.auto) return 'Auto is off — start and stop trips with the buttons.';
    if (!s.autoArmed) return 'Auto is on, waiting for the boat to stop before it can start the next trip.';
    const st = s.settings;
    const endBy = s.detection.source === 'state' ? ' (by navigation state)' : '';
    return `Auto starts a trip after ${st.tripStartDelay} min moving and ends it after ${st.tripEndDelay} min stopped${endBy}.`;
  }

  // --- Buttons -----------------------------------------------------------------

  async function command(method, path, body) {
    busy = true;
    if (state) render();
    const r = await api(method, path, body);
    busy = false;
    if (r.ok) commandMessage = null;
    else flash(failureText(r), r.data.error === 'not_enough_points' ? 'info' : undefined);
    if (r.data.state) { state = r.data.state; render(); }
    refresh();
    return r;
  }

  function openStopPanel() {
    const preferred = state && state.settings ? state.settings.tripVisibility : 'private';
    for (const btn of $('stop-panel').querySelectorAll('[data-save]')) {
      btn.classList.toggle('selected', btn.dataset.save === 'true' && btn.dataset.visibility === preferred);
    }
    $('stop-panel').hidden = false;
  }

  function bindControls() {
    $('btn-start').addEventListener('click', () => command('POST', '/trip/start'));
    $('btn-stop').addEventListener('click', openStopPanel);
    $('stop-cancel').addEventListener('click', () => { $('stop-panel').hidden = true; });

    $('stop-panel').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-save]');
      if (!btn) return;
      const save = btn.dataset.save === 'true';
      if (!save && !window.confirm('Discard this trip? It will not be saved to your logbook.')) return;
      $('stop-panel').hidden = true;
      const body = save ? { save: true, visibility: btn.dataset.visibility } : { save: false };
      const r = await command('POST', '/trip/stop', body);
      if (r.ok && r.data.queued) {
        flash('Trip stopped and kept on board. It will be uploaded and saved when SeaPeople is reachable.', 'info');
      }
    });

    $('review-panel').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-review-save]');
      if (btn) command('POST', '/review/save', { visibility: btn.dataset.visibility });
    });
    $('review-discard').addEventListener('click', () => {
      if (window.confirm('Discard the held positions? They will not be sent to SeaPeople.')) {
        command('POST', '/review/discard');
      }
    });

    $('auto').addEventListener('change', (e) => command('PUT', '/auto', { auto: e.target.checked }));
  }

  // --- Settings form -------------------------------------------------------------

  function buildForm() {
    const wrap = $('settings-fields');
    for (const f of FIELDS) {
      const row = document.createElement('div');
      row.className = 'field';

      const label = document.createElement('label');
      label.htmlFor = `set-${f.key}`;
      label.textContent = f.label;

      let input;
      if (f.type === 'select') {
        input = document.createElement('select');
        for (const [value, text] of f.options) {
          const opt = document.createElement('option');
          opt.value = value;
          opt.textContent = text;
          input.appendChild(opt);
        }
      } else {
        input = document.createElement('input');
        input.type = f.type;
        if (f.type === 'number') {
          input.min = f.min;
          input.max = f.max;
          input.step = f.step || 1;
          input.inputMode = 'decimal';
        }
      }
      input.id = `set-${f.key}`;
      input.name = f.key;
      input.addEventListener('input', () => { formDirty = true; });

      const control = document.createElement('div');
      control.appendChild(input);
      if (f.unit) {
        const unit = document.createElement('span');
        unit.className = 'unit';
        unit.textContent = f.unit;
        control.appendChild(unit);
      }

      const hint = document.createElement('div');
      hint.className = 'hint';
      hint.textContent = f.hint;

      row.append(label, control, hint);
      wrap.appendChild(row);
    }
  }

  function fillForm(settings) {
    if (!settings) return;
    for (const f of FIELDS) {
      const input = $(`set-${f.key}`);
      if (f.type === 'checkbox') input.checked = !!settings[f.key];
      else input.value = settings[f.key];
    }
    formDirty = false;
    $('settings-errors').hidden = true;
  }

  function readForm() {
    const out = {};
    for (const f of FIELDS) {
      const input = $(`set-${f.key}`);
      if (f.type === 'checkbox') out[f.key] = input.checked;
      else if (f.type === 'number') out[f.key] = input.value === '' ? NaN : Number(input.value);
      else out[f.key] = input.value;
    }
    return out;
  }

  function bindForm() {
    $('settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const r = await api('PUT', '/settings', readForm());
      const errEl = $('settings-errors');
      if (r.ok) {
        errEl.hidden = true;
        fillForm(r.data.settings);
        flash('Settings saved.', 'info', 3000);
        refresh();
      } else {
        errEl.textContent = failureText(r);
        errEl.hidden = false;
      }
    });
    $('settings-reset').addEventListener('click', () => {
      if (state) fillForm(state.settings);
    });
  }

  // --- GPX import ------------------------------------------------------------------

  let importPoints = null;         // track points read from the chosen file

  /**
   * Every <trkpt> of every <trk>/<trkseg> as one trip (waypoints and routes are
   * ignored), as { t, lat, lon, sog?, cog? }. Speed (m/s) and course (degrees
   * true) come from any element named speed/course inside the point: GPX 1.0
   * has them as children, GPX 1.1 files carry them in extensions such as
   * gpxtpx:speed. The plugin checks everything again and derives what's missing.
   */
  function parseGpx(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('This file is not valid XML.');
    if (doc.documentElement.localName !== 'gpx') throw new Error('This is not a GPX file.');
    const points = [];
    for (const pt of doc.getElementsByTagNameNS('*', 'trkpt')) {
      const time = Array.from(pt.children).find((c) => c.localName === 'time');
      const p = { t: time ? time.textContent.trim() : null, lat: parseFloat(pt.getAttribute('lat')), lon: parseFloat(pt.getAttribute('lon')) };
      const sog = numberIn(pt, 'speed');
      const cog = numberIn(pt, 'course');
      if (sog !== null) p.sog = sog;
      if (cog !== null) p.cog = cog;
      points.push(p);
    }
    return points;
  }

  /** Number in the first descendant element with this local name, or null. */
  function numberIn(el, name) {
    const found = el.getElementsByTagNameNS('*', name)[0];
    if (!found) return null;
    const n = parseFloat(found.textContent);
    return Number.isFinite(n) ? n : null;
  }

  /** GPX time -> ms. GPX times are UTC, so one with no zone is read as UTC (as the plugin does). */
  function gpxTimeMs(t) {
    if (!t) return NaN;
    return Date.parse(/(Z|[+-]\d{2}:\d{2})$/i.test(t) ? t : `${t}Z`);
  }

  function showImport(id, text, isError) {
    const el = $(id);
    el.hidden = !text;
    el.textContent = text || '';
    el.classList.toggle('errors', !!isError);
  }

  async function onImportFile() {
    importPoints = null;
    $('import-btn').disabled = true;
    showImport('import-result', null);
    const file = $('import-file').files[0];
    if (!file) { showImport('import-summary', null); return; }
    let points;
    try {
      points = parseGpx(await file.text());
    } catch (e) {
      showImport('import-summary', e.message, true);
      return;
    }
    if (points.length === 0) { showImport('import-summary', 'This file has no track points.', true); return; }
    const times = points.map((p) => gpxTimeMs(p.t)).filter(Number.isFinite);
    const untimed = points.length - times.length;
    if (untimed > 0) {
      showImport('import-summary', `${untimed} of ${points.length} track points have no time, so this file can't be imported.`, true);
      return;
    }
    const first = new Date(times.reduce((a, b) => Math.min(a, b))).toISOString();
    const last = new Date(times.reduce((a, b) => Math.max(a, b))).toISOString();
    showImport('import-summary', `${points.length} track points · ${formatDateTime(first)} – ${formatDateTime(last)}`);
    importPoints = points;
    $('import-btn').disabled = false;
  }

  async function onImport() {
    if (!importPoints) return;
    const visibility = $('import-visibility').value;
    $('import-btn').disabled = true;
    showImport('import-result', 'Importing…');
    const r = await api('POST', '/trip/import', { points: importPoints, visibility });
    if (!r.ok) {
      showImport('import-result', failureText(r), true);
      $('import-btn').disabled = false;
      return;
    }
    importPoints = null;
    $('import-file').value = '';
    showImport('import-summary', null);
    showImport('import-result', importResultText(r.data, visibility));
    if (r.data.state) { state = r.data.state; render(); }
    refresh();
  }

  function importResultText(d, visibility) {
    const what = `Imported ${d.points} points.`;
    const s = d.state;
    if (!d.queued) {
      const lt = s && s.lastTrip;
      return lt && lt.outcome !== 'saved'
        ? `${what} Last trip: ${OUTCOMES[lt.outcome] || lt.outcome}.`
        : `${what} Saved to your SeaPeople logbook (${capitalize(visibility)}).`;
    }
    if (d.phase === 'in_trip') return `${what} It uploads and is saved after the trip in progress has ended.`;
    if (d.phase === 'other_device') return `${what} It uploads and is saved once the other device stops tracking.`;
    if (s && s.seapeople.online) return `${what} Uploading — it is saved once every point has been sent.`;
    return `${what} It is kept on board and saved when SeaPeople is reachable.`;
  }

  function bindImport() {
    $('import-file').addEventListener('change', onImportFile);
    $('import-btn').addEventListener('click', onImport);
  }

  // --- Formatting ---------------------------------------------------------------

  function formatDateTime(iso) {
    return new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function formatTime(iso) {
    const d = new Date(iso);
    const sameDay = d.toDateString() === new Date().toDateString();
    const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    return sameDay ? time : `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${time}`;
  }

  function formatLatLon(lat, lon) {
    const part = (v, pos, neg) => {
      const a = Math.abs(v);
      const deg = Math.floor(a);
      const min = (a - deg) * 60;
      return `${deg}°${min.toFixed(3)}′${v >= 0 ? pos : neg}`;
    };
    return `${part(lat, 'N', 'S')} ${part(lon, 'E', 'W')}`;
  }

  function capitalize(s) {
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  // --- Start -----------------------------------------------------------------------

  buildForm();
  bindControls();
  bindForm();
  bindImport();
  refresh();
  startPolling();
})();
