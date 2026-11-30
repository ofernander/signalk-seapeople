/**
 * Client tests — the SeaPeople API wrapper, against a fake fetch.
 *
 * Never touches the network. What these pin down is the part of the contract
 * that would silently hurt the user if it drifted: the exact stop body (unknown
 * fields DISCARD the track), the auth header, Retry-After handling, and that
 * failures come back as results instead of throwing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Client = require('../plugin/lib/client');

/**
 * Fake fetch that records each call and answers with the queued responses in
 * order. A response is { status, body, headers } or an Error to throw.
 */
function fakeFetch(responses) {
  const calls = [];
  const queue = [...responses];
  const fn = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    const next = queue.shift();
    if (next instanceof Error) throw next;
    const headers = new Map(Object.entries(next.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
      json: async () => {
        if (next.body === undefined) throw new SyntaxError('no body');
        return next.body;
      }
    };
  };
  fn.calls = calls;
  return fn;
}

function clientWith(responses, now = () => 1_000_000) {
  const fetch = fakeFetch(responses);
  return { client: new Client('spk_test', { fetch, now }), fetch };
}

test('requests go to the SeaPeople dashboard host with a bearer key', async () => {
  const { client, fetch } = clientWith([{ status: 200, body: { user: {}, key: {} } }]);
  const r = await client.me();

  assert.equal(r.ok, true);
  assert.equal(fetch.calls[0].url, 'https://dashboard.seapeopleapp.com/api/v1/me');
  assert.equal(fetch.calls[0].init.method, 'GET');
  assert.equal(fetch.calls[0].init.headers.Authorization, 'Bearer spk_test');
  assert.equal(fetch.calls[0].init.body, undefined);
});

test('stop with save sends exactly action + visibility', async () => {
  const { client, fetch } = clientWith([{ status: 200, body: { status: 'idle' } }]);
  await client.stop({ save: true, visibility: 'following' });

  assert.equal(fetch.calls[0].url, 'https://dashboard.seapeopleapp.com/api/v1/tracking/stop');
  assert.equal(fetch.calls[0].init.method, 'POST');
  assert.deepEqual(fetch.calls[0].body, { action: 'save', visibility: 'following' });
});

test('stop with save defaults visibility to private', async () => {
  const { client, fetch } = clientWith([{ status: 200, body: { status: 'idle' } }]);
  await client.stop({ save: true });
  assert.deepEqual(fetch.calls[0].body, { action: 'save', visibility: 'private' });
});

test('stop with discard never sends visibility (API returns 400 if it does)', async () => {
  const { client, fetch } = clientWith([{ status: 200, body: { status: 'idle' } }]);
  await client.stop({ save: false, visibility: 'everyone' });
  assert.deepEqual(fetch.calls[0].body, { action: 'discard' });
});

test('uploadPositions wraps the array as { positions }', async () => {
  const { client, fetch } = clientWith([{ status: 200, body: { accepted: 1 } }]);
  const positions = [{ t: '2026-11-30T12:00:00.000Z', lat: 1, lon: 2, sog: 3, cog: 4 }];
  const r = await client.uploadPositions(positions);

  assert.equal(r.ok, true);
  assert.deepEqual(r.data, { accepted: 1 });
  assert.equal(fetch.calls[0].url, 'https://dashboard.seapeopleapp.com/api/v1/positions');
  assert.deepEqual(fetch.calls[0].body, { positions });
  assert.equal(fetch.calls[0].init.headers['Content-Type'], 'application/json');
});

test('API error codes come back as results, not exceptions', async () => {
  const { client } = clientWith([{ status: 409, body: { error: 'tracking_on_other_device' } }]);
  const r = await client.start();
  assert.deepEqual(r, { ok: false, status: 409, error: 'tracking_on_other_device', message: 'HTTP 409' });
});

test('API message is passed through when present', async () => {
  const { client } = clientWith([{ status: 400, body: { error: 'invalid_body', message: 'Expected { positions: [...] }' } }]);
  const r = await client.uploadPositions([]);
  assert.equal(r.error, 'invalid_body');
  assert.equal(r.message, 'Expected { positions: [...] }');
});

test('a thrown fetch becomes a network result', async () => {
  const { client } = clientWith([new Error('getaddrinfo ENOTFOUND')]);
  const r = await client.status();
  assert.equal(r.ok, false);
  assert.equal(r.status, 0);
  assert.equal(r.error, 'network');
  assert.match(r.message, /ENOTFOUND/);
});

test('non-JSON error body becomes bad_response with the HTTP status', async () => {
  const { client } = clientWith([{ status: 502 }]);
  const r = await client.status();
  assert.deepEqual(r, { ok: false, status: 502, error: 'bad_response', message: 'HTTP 502' });
});

test('non-JSON success body is not treated as success', async () => {
  const { client } = clientWith([{ status: 200 }]);
  const r = await client.status();
  assert.equal(r.ok, false);
  assert.equal(r.error, 'bad_response');
});

test('429 blocks further requests until Retry-After has passed', async () => {
  let now = 1_000_000;
  const fetch = fakeFetch([
    { status: 429, body: { error: 'rate_limited' }, headers: { 'Retry-After': 30 } },
    { status: 200, body: { status: 'idle' } }
  ]);
  const client = new Client('spk_test', { fetch, now: () => now });

  const first = await client.status();
  assert.equal(first.error, 'rate_limited');
  assert.equal(client.retryAfterSeconds(), 30);

  now += 29_000;
  const blocked = await client.status();
  assert.equal(blocked.error, 'rate_limited');
  assert.equal(fetch.calls.length, 1, 'no request while the window is open');

  now += 1_000;
  const after = await client.status();
  assert.equal(after.ok, true);
  assert.equal(fetch.calls.length, 2);
});

test('429 without a usable Retry-After falls back to 60s', async () => {
  const { client } = clientWith([{ status: 429, body: { error: 'rate_limited' } }]);
  await client.status();
  assert.equal(client.retryAfterSeconds(), 60);
});
