import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as history from '../src/lib/scheduleHistory.ts';

const fetchedAt = '2026-12-01T20:00:00.000Z';
const upstream = { lastModified: 'Tue, 01 Dec 2026 19:59:00 GMT', date: 'Tue, 01 Dec 2026 20:00:00 GMT', age: '60' };
const movies = [{
  filmId: 'film-a', filmTitle: 'A & B </div>',
  showingGroups: [{ date: '2026-12-02', sessions: [
    { sessionId: 's1', startTime: '2026-12-02T18:00:00+01:00', endTime: '2026-12-02T20:00:00+01:00', screenName: 'Sala 1', attributes: [], isSoldOut: false, isBookingAvailable: true, bookingUrl: 'https://example.com/booking' },
    { sessionId: 's2', startTime: '2026-12-02T21:00:00+01:00', screenName: 'Sala 1', attributes: [] },
  ] }],
}, { filmId: 'film-b', filmTitle: 'B', showingGroups: [] }];

test('captures upstream dates independently of our fetch timestamp, with no invented modification time', () => {
  const observation = history.createScheduleObservation({ result: movies }, 'direct', upstream, fetchedAt);
  assert.equal(observation.fetchedAt, fetchedAt);
  assert.equal(observation.upstreamLastModified, '2026-12-01T19:59:00.000Z');
  assert.equal(observation.upstreamAgeSeconds, 60);
  assert.equal(observation.movieCount, 2);
  assert.equal(observation.sessionCount, 2);
  assert.equal(observation.latestShowingDate, '2026-12-02');
  const missing = history.createScheduleObservation(movies, 'zenrows', { lastModified: 'invalid', age: '-1' }, fetchedAt);
  assert.equal(missing.upstreamLastModified, null);
  assert.equal(missing.upstreamDate, null);
  assert.equal(missing.upstreamAgeSeconds, null);
  assert.equal(missing.dataHash, observation.dataHash);
});

test('hashes ignore movie, session, and property ordering and upstream header changes', () => {
  const reordered = structuredClone(movies).reverse();
  reordered[1].showingGroups[0].sessions.reverse();
  const original = history.createScheduleObservation(movies, 'direct', upstream);
  const changedOrder = history.createScheduleObservation({ result: reordered, responseCode: 0 }, 'zenrows', {});
  assert.equal(original.dataHash, changedOrder.dataHash);
  assert.equal(original.programmeHash, changedOrder.programmeHash);
});

test('availability and booking URL changes affect data but not the programme fingerprint', () => {
  const changed = structuredClone(movies);
  const session = changed[0].showingGroups[0].sessions[0];
  session.isSoldOut = true;
  session.isBookingAvailable = false;
  session.bookingUrl = 'https://example.com/changed-booking';
  const before = history.createScheduleObservation(movies, 'direct', {});
  const after = history.createScheduleObservation(changed, 'direct', {});
  assert.notEqual(before.dataHash, after.dataHash);
  assert.equal(before.programmeHash, after.programmeHash);
});

test('new, removed, and rescheduled sessions change the programme fingerprint', () => {
  const original = history.createScheduleObservation(movies, 'direct', {}).programmeHash;
  for (const change of [
    sessionList => { sessionList.pop(); },
    sessionList => { sessionList[0].startTime = '2026-12-02T19:00:00+01:00'; },
    sessionList => { sessionList.push({ ...sessionList[0], sessionId: 's3' }); },
  ]) {
    const changed = structuredClone(movies);
    change(changed[0].showingGroups[0].sessions);
    assert.notEqual(history.createScheduleObservation(changed, 'direct', {}).programmeHash, original);
  }
});

function configureRedis(t) {
  const keys = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

test('missing Redis configuration does not trigger a network request', async t => {
  configureRedis(t);
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected request'); });
  assert.equal(await history.recordScheduleObservation(history.createScheduleObservation(movies, 'direct', {})), null);
  assert.deepEqual(await history.getScheduleHistory(), { configured: false, observations: [] });
});

test('records atomically, rejects storage errors, and does not attach a newer observation to an older fetch', async t => {
  configureRedis(t);
  process.env.KV_REST_API_URL = 'https://redis.example.invalid/';
  process.env.KV_REST_API_TOKEN = 'test-token';
  const observation = history.createScheduleObservation(movies, 'direct', upstream, fetchedAt);
  const recorded = { ...observation, firstObservedAt: fetchedAt, previousFetchedAt: null, dataChanged: null, programmeChanged: null, lastDataChangeDetectedAt: null, lastProgrammeChangeDetectedAt: null };
  // Upstash's Lua encoder omits null properties on its returned/stored objects.
  let result = JSON.stringify(Object.fromEntries(Object.entries(recorded).filter(([, value]) => value !== null)));
  const mockFetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://redis.example.invalid');
    const command = JSON.parse(options.body);
    assert.equal(command[0], 'EVAL');
    assert.equal(command[2], 2);
    assert.equal(command[6], 2000);
    assert.ok(options.signal);
    return Response.json({ result });
  });
  assert.deepEqual(await history.recordScheduleObservation(observation), recorded);
  result = JSON.stringify({ ...recorded, fetchedAt: '2026-12-01T21:00:00.000Z' });
  assert.equal(await history.recordScheduleObservation(observation), null);
  result = JSON.stringify({ ...recorded, dataHash: 'another-fetch-in-the-same-millisecond' });
  assert.equal(await history.recordScheduleObservation(observation), null);
  mockFetch.mock.mockImplementation(async () => Response.json({ error: 'Storage error' }));
  await assert.rejects(history.recordScheduleObservation(observation), /storage request failed/);
});

test('history reads restore missing null fields while preserving false and zero', async t => {
  configureRedis(t);
  process.env.KV_REST_API_URL = 'https://redis.example.invalid';
  process.env.KV_REST_API_TOKEN = 'test-token';
  const value = { ...history.createScheduleObservation([], 'direct', {}, fetchedAt), dataChanged: false, programmeChanged: false, upstreamAgeSeconds: 0 };
  const stored = JSON.stringify(Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null)));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ result: [stored] }));
  const response = await history.getScheduleHistory();
  assert.equal(response.configured, true);
  assert.equal(response.observations[0].upstreamLastModified, null);
  assert.equal(response.observations[0].previousFetchedAt, null);
  assert.equal(response.observations[0].lastProgrammeChangeDetectedAt, null);
  assert.equal(response.observations[0].dataChanged, false);
  assert.equal(response.observations[0].upstreamAgeSeconds, 0);
});

// Transpile just the route so its transport can be replaced without hitting the live API.
function loadRoute(overrides) {
  const filename = new URL('../src/app/api/schedule/route.ts', import.meta.url);
  const source = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const require = createRequire(filename);
  vm.runInThisContext(`(function(require, exports) { ${source}\n})`)(name => overrides[name] ?? require(name), exports);
  return exports;
}

function transport(responses) {
  let calls = 0;
  return {
    get count() { return calls; },
    get(url, options, callback) {
      const request = new EventEmitter();
      const answer = responses[calls++];
      queueMicrotask(() => {
        if (!answer) return request.emit('error', new Error('Unexpected request'));
        const response = new EventEmitter();
        Object.assign(response, { statusCode: answer.status ?? 200, headers: answer.headers ?? {} });
        callback(response);
        response.emit('data', answer.body ?? '');
        response.emit('end');
      });
      return request;
    },
  };
}

test('concurrent and cached requests preserve the original fetch timestamp and create only one observation', async t => {
  const oldMode = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (oldMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldMode; });
  const https = transport([
    { headers: { 'set-cookie': ['session=test; Path=/'] } },
    { headers: { 'last-modified': upstream.lastModified, date: upstream.date, age: upstream.age }, body: JSON.stringify({ result: movies }) },
  ]);
  let recordedCount = 0;
  const { GET } = loadRoute({ https, '../../../lib/scheduleHistory': { ...history, recordScheduleObservation: async () => { recordedCount++; return null; } } });
  const responses = await Promise.all([GET(), GET()]);
  const cached = await GET();
  assert.equal(https.count, 2);
  assert.equal(recordedCount, 1);
  assert.equal(cached.headers.get('X-Schedule-Fetched-At'), responses[0].headers.get('X-Schedule-Fetched-At'));
  assert.equal(cached.headers.get('X-Schedule-Upstream-Last-Modified'), '2026-12-01T19:59:00.000Z');
  assert.deepEqual(await cached.json(), { result: movies });
});

test('ZenRows fetches schedule JSON with forwarded upstream headers and survives a history outage', async t => {
  const oldKey = process.env.ZENROWS_API_KEY;
  process.env.ZENROWS_API_KEY = 'test-key';
  t.after(() => { if (oldKey === undefined) delete process.env.ZENROWS_API_KEY; else process.env.ZENROWS_API_KEY = oldKey; });
  const https = transport([
    { status: 403 },
    { headers: { 'last-modified': 'Wed, 02 Dec 2026 00:00:00 GMT', 'zr-last-modified': upstream.lastModified }, body: JSON.stringify(movies) },
  ]);
  const get = https.get;
  https.get = function (url, options, callback) {
    if (this.count === 1) {
      const request = new URL(url);
      assert.equal(request.origin, 'https://api.zenrows.com');
      assert.deepEqual([...request.searchParams.keys()].sort(), ['apikey', 'js_render', 'url']);
      assert.equal(request.searchParams.get('js_render'), 'true');
      assert.equal(new URL(request.searchParams.get('url')).pathname, '/api/microservice/showings/cinemas/1016/films');
    }
    return get.call(this, url, options, callback);
  };
  const { GET } = loadRoute({ https, '../../../lib/scheduleHistory': { ...history, recordScheduleObservation: async () => { throw new Error('Redis offline'); } } });
  const response = await GET();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Schedule-Upstream-Last-Modified'), '2026-12-01T19:59:00.000Z');
  assert.equal(response.headers.get('X-Schedule-Last-Change-Detected-At'), null);
  assert.deepEqual(await response.json(), movies);
});

test('ZenRows 402 logs its error code and request ID privately, and a later request can recover', async t => {
  const oldKey = process.env.ZENROWS_API_KEY;
  process.env.ZENROWS_API_KEY = 'private-test-key';
  t.after(() => { if (oldKey === undefined) delete process.env.ZENROWS_API_KEY; else process.env.ZENROWS_API_KEY = oldKey; });
  const errors = t.mock.method(console, 'error', () => {});
  const https = transport([
    { status: 403 },
    { status: 402, headers: { 'x-request-id': 'request-402' }, body: JSON.stringify({ code: 'AUTH004', detail: 'private-test-key must never be logged' }) },
    { status: 403 },
    { body: JSON.stringify(movies) },
  ]);
  const { GET } = loadRoute({ https, '../../../lib/scheduleHistory': { ...history, recordScheduleObservation: async () => null } });
  const failed = await GET();
  assert.equal(failed.status, 502);
  assert.equal(failed.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await failed.json(), { error: 'Failed to fetch cinema schedule' });
  const diagnostic = errors.mock.calls.find(call => call.arguments[0] === 'ZenRows schedule request failed').arguments[1];
  assert.equal(diagnostic.upstreamStatus, 402);
  assert.equal(diagnostic.zenRowsCode, 'AUTH004');
  assert.equal(diagnostic.zenRowsRequestId, 'request-402');
  assert.ok(!JSON.stringify(errors.mock.calls).includes('private-test-key'));
  assert.deepEqual(await (await GET()).json(), movies);
  assert.equal(https.count, 4);
});

test('ZenRows rejection diagnostics tolerate non-JSON bodies and omit unsafe or echoed identifiers', async t => {
  const oldKey = process.env.ZENROWS_API_KEY;
  process.env.ZENROWS_API_KEY = 'private-test-key';
  t.after(() => { if (oldKey === undefined) delete process.env.ZENROWS_API_KEY; else process.env.ZENROWS_API_KEY = oldKey; });
  const cases = [
    { body: '<html>private-test-key</html>', requestId: 'request-non-json', code: null, id: 'request-non-json' },
    { body: 'null', code: null, id: null },
    { body: JSON.stringify({ code: 'private-test-key' }), requestId: 'echo-private-test-key', code: null, id: null },
    { body: JSON.stringify({ code: 'AUTH004\nprivate-test-key' }), requestId: 'https://example.com/?apikey=private-test-key', code: null, id: null },
  ];
  const errors = t.mock.method(console, 'error', () => {});
  for (const fixture of cases) {
    const https = transport([
      { status: 403 },
      { status: 402, body: fixture.body, headers: { 'x-request-id': fixture.requestId } },
    ]);
    const { GET } = loadRoute({ https, '../../../lib/scheduleHistory': history });
    assert.equal((await GET()).status, 502);
    const diagnostic = errors.mock.calls.filter(call => call.arguments[0] === 'ZenRows schedule request failed').at(-1).arguments[1];
    assert.equal(diagnostic.upstreamStatus, 402);
    assert.equal(diagnostic.zenRowsCode, fixture.code);
    assert.equal(diagnostic.zenRowsRequestId, fixture.id);
  }
  assert.ok(!JSON.stringify(errors.mock.calls).includes('private-test-key'));
});
