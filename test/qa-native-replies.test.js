'use strict';

const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { setImmediate: nextTurn, setTimeout: sleep } = require('node:timers/promises');
const { after, mock, test } = require('node:test');
const { inspect } = require('node:util');
const { createSearch } = require('../src/qa/search');

const token = 'offline-test-token';
const gatewayKey = 'offline-gateway-key';
const gatewayOrigin = 'https://gateway.example.test';
const lookup = { guildId: '100', channelId: '300', messageId: '800', source: 'bot' };
const route = '/channels/300/messages/800';
const nativeUrl = `https://discord.com/api/v10${route}`;
const message = { id: '800', channel_id: '300', author: { id: '200' }, content: 'original reply' };
const privateDetail = 'offline-private-upstream-detail';

mock.method(globalThis, 'fetch', async () => { throw new Error('Use the injected fetch stub'); });
after(() => mock.restoreAll());

function stubSearch(respond, options = {}) {
  const { clientToken = token, restGet, ...settings } = options;
  const requests = [];
  const restCalls = [];
  const search = createSearch({
    client: {
      token: clientToken,
      rest: {
        async get(path, request) {
          restCalls.push({ path, request });
          if (restGet) return restGet(path, request);
          throw new Error('Unexpected REST call');
        },
      },
    },
    env: {},
    maxAttempts: 1,
    retryBaseMs: 0,
    requestTimeoutMs: 500,
    maxCooldownMs: 1_000,
    ...settings,
    async fetchImpl(url, request) {
      requests.push({ url: String(url), request, time: performance.now() });
      return respond(requests.length, request);
    },
  });
  return { search, requests, restCalls };
}

function assertNativeRequests(stub, count) {
  assert.equal(stub.requests.length, count);
  assert.deepEqual(stub.restCalls, []);
  for (const { url, request } of stub.requests) {
    assert.equal(url, nativeUrl);
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'manual');
    assert.equal(new Headers(request.headers).get('authorization'), `Bot ${token}`);
    assert.ok(request.signal instanceof AbortSignal);
  }
}

async function rejectsSafely(pending, code, ...secrets) {
  await assert.rejects(pending, error => {
    assert.equal(error.code, `QA_SEARCH_${code}`);
    const diagnostic = inspect(error, { depth: null, showHidden: true });
    for (const secret of [token, privateDetail, ...secrets]) {
      assert.equal(diagnostic.includes(secret), false);
    }
    return true;
  });
}

test('a Bot token selects native GET for a single message and leaves search pages on REST', async () => {
  const stub = stubSearch(() => Response.json({ ...message, guild_id: lookup.guildId }), {
    restGet: path => path === route ? message : { messages: [], total_results: 0 },
  });
  assert.deepEqual(await stub.search.message(lookup), message);
  assertNativeRequests(stub, 1);

  const { guildId, channelId, source } = lookup;
  assert.deepEqual(await stub.search.page({ guildId, channelId, source, userId: '200' }), {
    messages: [],
    source,
  });
  assert.deepEqual(stub.restCalls.map(call => call.path), ['/guilds/100/messages/search']);
  assert.equal(stub.requests.length, 1);
});

test('a Bot without a token keeps single-message lookup on REST', async () => {
  const stub = stubSearch(() => { throw new Error('Unexpected native request'); }, {
    clientToken: null,
    restGet: () => message,
  });
  assert.deepEqual(await stub.search.message(lookup), message);
  assert.deepEqual(stub.requests, []);
  assert.deepEqual(stub.restCalls.map(call => call.path), [route]);
  assert.equal(stub.restCalls[0].request.query, undefined);
});

for (const status of [401, 403, 404]) {
  test(`native single-message lookup handles HTTP ${status} without retrying`, async () => {
    const stub = stubSearch(() => Response.json({ message: `${privateDetail} ${token}` }, { status }), {
      maxAttempts: 2,
    });
    if (status === 404) assert.equal(await stub.search.message(lookup), null);
    else await rejectsSafely(stub.search.message(lookup), 'AUTH');
    assertNativeRequests(stub, 1);
  });
}

for (const mismatch of [{ id: '801' }, { channel_id: '301' }, { guild_id: '101' }]) {
  test(`native single-message lookup rejects a mismatched ${Object.keys(mismatch)[0]}`, async () => {
    const stub = stubSearch(() => Response.json({ ...message, ...mismatch, content: privateDetail }));
    await rejectsSafely(stub.search.message(lookup), 'SCOPE');
    assertNativeRequests(stub, 1);
  });
}

test('native single-message lookup rejects a redirect without exposing the destination', async () => {
  const location = `${gatewayOrigin}/redirect-target?detail=${privateDetail}`;
  const stub = stubSearch(() => new Response(`redirect body ${token}`, {
    status: 302,
    headers: { Location: location },
  }), { maxAttempts: 2 });
  await rejectsSafely(stub.search.message(lookup), 'PROTOCOL', location, 'redirect-target');
  assertNativeRequests(stub, 1);
});

test('native single-message lookup redacts errors thrown by fetch', async () => {
  const stub = stubSearch(() => { throw new TypeError(`${privateDetail} ${token}`); });
  await rejectsSafely(stub.search.message(lookup), 'NETWORK');
  assertNativeRequests(stub, 1);
});

test('native single-message lookup honors Retry-After before retrying the same URL', async () => {
  const stub = stubSearch(attempt => attempt === 1
    ? Response.json({}, { status: 429, headers: { 'Retry-After': '0.05' } })
    : Response.json(message), { maxAttempts: 2 });
  assert.deepEqual(await stub.search.message(lookup), message);
  assertNativeRequests(stub, 2);
  assert.ok(stub.requests[1].time - stub.requests[0].time >= 48, 'retried before Retry-After');
});

test('aborting during Retry-After prevents a second native request', { timeout: 2_000 }, async () => {
  const firstRequest = Promise.withResolvers();
  const stub = stubSearch(() => {
    firstRequest.resolve();
    return Response.json({}, { status: 429, headers: { 'Retry-After': '0.1' } });
  }, { maxAttempts: 2 });
  const controller = new AbortController();
  const rejected = rejectsSafely(stub.search.message({ ...lookup, signal: controller.signal }), 'ABORTED');
  await Promise.race([firstRequest.promise, rejected]);
  await nextTurn();
  assertNativeRequests(stub, 1);
  controller.abort(new Error(privateDetail));
  await rejected;
  await sleep(110);
  assertNativeRequests(stub, 1);
});

test('native single-message timeout aborts fetch and yields a network error', { timeout: 2_000 }, async () => {
  const stub = stubSearch(() => new Promise(() => {}), { requestTimeoutMs: 25 });
  // Keep the event loop alive while the request's unref'ed timeout is pending.
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    await rejectsSafely(stub.search.message(lookup), 'NETWORK');
    assertNativeRequests(stub, 1);
    assert.equal(stub.requests[0].request.signal.aborted, true);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('gateway single-message lookup only receives its own configured key', async () => {
  const stub = stubSearch(() => Response.json(message), {
    env: { QA_GATEWAY_URL: gatewayOrigin, QA_GATEWAY_KEY: gatewayKey },
  });
  assert.deepEqual(await stub.search.message({ ...lookup, source: 'gateway' }), message);
  assert.deepEqual(stub.restCalls, []);
  assert.equal(stub.requests.length, 1);
  const [{ url, request }] = stub.requests;
  assert.equal(url, `${gatewayOrigin}/api/v10${route}`);
  const headers = new Headers(request.headers);
  assert.equal(headers.get('authorization'), `Bot ${gatewayKey}`);
  assert.equal([...headers.values()].some(value => value.includes(token)), false);
});

test('gateway cannot use the Bot token as its configured key', async () => {
  const stub = stubSearch(() => Response.json(message), {
    env: { QA_GATEWAY_URL: gatewayOrigin, QA_GATEWAY_KEY: token },
  });
  await rejectsSafely(stub.search.message({ ...lookup, source: 'gateway' }), 'CONFIG');
  assert.deepEqual(stub.requests, []);
  assert.deepEqual(stub.restCalls, []);
});
