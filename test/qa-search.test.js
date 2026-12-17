'use strict';

const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { REST } = require('discord.js');
const { createSearch, embeddedReply, replyIdFor } = require('../src/qa/search');

const scope = { guildId: '100', userId: '200', channelId: '300', before: '900', after: '400' };
const message = (id, fields) => ({ id, author: { id: scope.userId }, channel_id: scope.channelId, ...fields });
const result = (messages, fields) => ({
  messages: messages.map(hit => [hit]), total_results: messages.length, doing_deep_historical_index: false,
  ...fields,
});
const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers });
const proxies = {
  QA_BULES_URL: 'http://127.0.0.1:8000',
  QA_BULES_KEY: 'offline-bules-key',
  QA_GATEWAY_URL: 'https://gateway.example.org',
  QA_GATEWAY_KEY: 'offline-gateway-key',
};

function bot(get) {
  return { rest: { get } };
}

function create(options) {
  return createSearch({ env: {}, retryBaseMs: 0, ...options });
}

test('uses standard single-page filters and rotates only after successful nonempty pages', async () => {
  const calls = [];
  const expected = {
    limit: '25', author_id: '200', channel_id: '300', sort_by: 'timestamp', sort_order: 'desc',
    include_nsfw: 'true', max_id: '900', min_id: '400',
  };
  const first = message('803');
  const second = message('802');
  const fetchImpl = async (url, options) => {
    calls.push(url.origin);
    assert.equal(url.pathname, '/api/v10/guilds/100/messages/search');
    assert.deepEqual(Object.fromEntries(url.searchParams), expected);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, url.protocol === 'http:'
      ? 'Bot offline-bules-key' : 'Bot offline-gateway-key');
    return json(result(url.protocol === 'http:' ? [second] : []));
  };
  const search = create({
    env: proxies, fetchImpl,
    client: bot(async (route, { query, signal }) => {
      calls.push('bot');
      assert.equal(route, '/guilds/100/messages/search');
      assert.deepEqual(Object.fromEntries(query), expected);
      assert.ok(signal instanceof AbortSignal);
      return result([second, first, first], { total_results: 2 });
    }),
  });
  const initial = await search.page(scope);
  assert.deepEqual(initial, { source: 'bot', messages: [first, second] });
  assert.strictEqual(initial.messages[0], first);
  assert.equal((await search.page(scope)).source, 'bules');
  assert.deepEqual(await search.page(scope), { source: 'gateway', messages: [] });
  assert.deepEqual(await search.page(scope), { source: 'gateway', messages: [] });
  assert.deepEqual(calls, ['bot', 'http://127.0.0.1:8000', 'https://gateway.example.org', 'https://gateway.example.org']);
  assert.match(search.status(), /主 Bot：已配置，\S+2 条/);
  assert.match(search.status(), /网关：已配置，\S+空页/);
  assert.doesNotMatch(search.status(), /offline|https?:/);
});

test('one-hit self-check validates each route, hides response data and preserves the next collection source', async () => {
  const calls = [];
  const check = (label, query) => {
    calls.push([label, query.get('limit')]);
    assert.equal(query.get('author_id'), scope.userId);
    assert.equal(query.get('channel_id'), scope.channelId);
    if (query.get('limit') === '1') assert.equal(query.has('max_id'), false);
  };
  const search = create({ env:proxies, client:bot(async (_, {query}) => {
    check('bot', query);
    return result([message('800', { content:'sensitive' })]);
  }), fetchImpl:async url => {
    const bules = url.protocol === 'http:';
    check(bules ? 'bules' : 'gateway', url.searchParams);
    if (bules && url.searchParams.get('limit') === '1') return json({error:'sensitive'}, 403);
    return json(result([]));
  } });
  await search.page(scope);
  const report = await search.probe(scope);
  assert.match(report, /主 Bot：已配置，上次自测成功（1 条）/);
  assert.match(report, /Bules：已配置，上次自测鉴权失败/);
  assert.match(report, /网关：已配置，上次自测成功（空页）/);
  assert.doesNotMatch(report, /sensitive|offline|https?:/);
  assert.equal((await search.page(scope)).source, 'bules');
  await assert.rejects(search.probe({...scope,userId:''}), {code:'QA_SEARCH_INPUT'});
  assert.deepEqual(calls, [['bot','25'], ['bot','1'], ['bules','1'], ['gateway','1'], ['bules','25']]);
});

test('selects only a marked hit in legacy context and verifies public thread parents', async () => {
  const hit = message('800', { channel_id: '301', hit: true, content: 'original message' });
  const context = message('801', { author: { id: '999' }, content: 'unrelated context' });
  const response = result([], { messages: [[context, hit]], total_results: 1 });
  const calls = [];
  const search = create({ client: bot(async (route) => {
    calls.push(route);
    if (route === '/channels/301') return { id: '301', guild_id: '100', type: 11, parent_id: '300' };
    return response;
  }) });
  assert.deepEqual(await search.page(scope), { messages: [hit], source: 'bot' });
  assert.deepEqual(calls, ['/guilds/100/messages/search', '/channels/301']);
  response.threads = [{ id: '301', guild_id: '100', type: 10, parent_id: '300' }];
  assert.equal((await search.page(scope)).messages.length, 1);
  assert.equal(calls.length, 3);
  response.threads[0].type = 12;
  await assert.rejects(search.page(scope), { code: 'QA_SEARCH_SCOPE' });
  response.threads[0].type = 11;
  response.threads[0].guild_id = '101';
  await assert.rejects(search.page(scope), { code: 'QA_SEARCH_SCOPE' });
});

test('rejects malformed, incomplete, out-of-scope and nonadvancing pages atomically', async () => {
  const valid = message('800', { content: 'sensitive-content' });
  const cases = [
    [{ messages: [] }, 'PROTOCOL'],
    [result([], { total_results: 1 }), 'PARTIAL'],
    [result([valid], { partial: true }), 'PARTIAL'],
    [result([], { messages: [valid], total_results: 1 }), 'PROTOCOL'],
    [result([], { messages: [[valid, valid]], total_results: 1 }), 'PROTOCOL'],
    [result([message('800', { hit: false })]), 'PROTOCOL'],
    [result([valid, message('799', { author: { id: '999' } })]), 'SCOPE'],
    [result([message('800', { channel_id: '999' })], {
      threads: [{ id: '999', parent_id: '998', type: 11 }],
    }), 'SCOPE'],
    [result([message('900')]), 'SCOPE'],
    [result([message('400')]), 'SCOPE'],
  ];
  for (const [body, code] of cases) {
    let calls = 0;
    const search = create({
      client: bot(async () => { calls++; return body; }), env: proxies,
      fetchImpl: () => assert.fail('must not switch sources after a failed page'),
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(search.page(scope), { code: `QA_SEARCH_${code}` });
    }
    assert.equal(calls, 2);
    assert.doesNotMatch(search.status(), /sensitive-content/);
  }
});

test('retries index, network, server and rate responses on the same source', async () => {
  const responses = [
    () => json({ code: 110000, retry_after: 0 }, 202),
    () => { throw new Error('offline-bules-key'); },
    () => json({ info: 'internal error' }, 503),
    () => json({ retry_after: 0.025 }, 429, { 'Retry-After': '0.015' }),
    () => json(result([message('800')])),
  ];
  let limitedAt;
  let nextAt;
  const search = create({
    env: proxies, maxAttempts: 5,
    fetchImpl: async url => {
      assert.equal(url.origin, 'http://127.0.0.1:8000');
      if (responses.length === 2) limitedAt = performance.now();
      if (responses.length === 1) nextAt = performance.now();
      return responses.shift()();
    },
  });
  assert.equal((await search.page(scope)).source, 'bules');
  assert.equal(responses.length, 0);
  assert.ok(nextAt - limitedAt >= 24);
});

test('keeps cooldown after a failed page and honors rate-limit reset on successful rotation', async () => {
  let calls = 0;
  const longCooldown = create({
    env: proxies, maxAttempts: 1, maxCooldownMs: 10,
    fetchImpl: async () => { calls++; return json({}, 429, { 'Retry-After': '120' }); },
  });
  await assert.rejects(longCooldown.page(scope), { code: 'QA_SEARCH_RATE' });
  await assert.rejects(longCooldown.page(scope), { code: 'QA_SEARCH_COOLDOWN' });
  assert.equal(calls, 1);

  let limitedAt;
  const shared = create({ env: proxies, fetchImpl: async url => {
    if (url.protocol === 'http:') {
      limitedAt = performance.now();
      return json(result([message('800')]), 200, {
        'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '0.025',
      });
    }
    assert.ok(performance.now() - limitedAt >= 24);
    return json(result([]));
  } });
  assert.deepEqual((await Promise.all([shared.page(scope), shared.page(scope)])).map(r => r.source),
    ['bules', 'gateway']);
});

test('rejects auth failures and redirects without retries or sensitive text', async () => {
  for (const status of [401, 403, 302]) {
    let calls = 0;
    const search = create({ env: proxies, fetchImpl: async () => {
      calls++;
      return json({ error: 'offline-bules-key' }, status, { Location: 'https://example.invalid/' });
    } });
    await assert.rejects(search.page(scope), error => {
      assert.equal(error.code, status === 302 ? 'QA_SEARCH_PROTOCOL' : 'QA_SEARCH_AUTH');
      assert.doesNotMatch(error.stack, /offline-bules-key|example.invalid/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('skips unsafe proxy configuration and rejects invalid IDs before making requests', async () => {
  const missingUrl = create({env:{QA_GATEWAY_KEY:'unassigned-key'},fetchImpl:()=>assert.fail('no implicit host')});
  await assert.rejects(missingUrl.page(scope), { code:'QA_SEARCH_CONFIG' });
  const reused = create({env:{...proxies, DISCORD_TOKEN:proxies.QA_BULES_KEY, QA_GATEWAY_KEY:proxies.QA_BULES_KEY}});
  await assert.rejects(reused.page(scope), { code:'QA_SEARCH_CONFIG' });
  for (const value of [
    'http://example.invalid', 'https://user:secret@example.invalid', 'https://example.invalid/?key=secret',
  ]) {
    const search = create({
      env: { ...proxies, QA_BULES_URL: value, QA_GATEWAY_KEY: '' },
      fetchImpl: () => assert.fail('no request expected'),
    });
    assert.match(search.status(), /Bules：配置无效/);
    assert.doesNotMatch(search.status(), /secret/);
    await assert.rejects(search.page(scope), { code: 'QA_SEARCH_CONFIG' });
  }
  const search = create({ client: bot(() => assert.fail('no request expected')) });
  for (const input of [
    null, { ...scope, guildId: '100/200' }, { ...scope, userId: ['200'] },
    { ...scope, channelId: '300\n' }, { ...scope, before: 900 },
    { ...scope, after: '900' }, { ...scope, before: '18446744073709551616' },
  ]) {
    await assert.rejects(search.page(input), { code: 'QA_SEARCH_INPUT' });
  }
});

test('serializes concurrent pages and skips an aborted queued page', async () => {
  const { promise: gate, resolve } = Promise.withResolvers();
  let calls = 0;
  const search = create({ client: bot(async () => {
    calls++;
    await gate;
    return result([message('800')]);
  }) });
  const first = search.page(scope);
  const controller = new AbortController();
  const queued = search.page({ ...scope, signal: controller.signal });
  const last = search.page(scope);
  await sleep(5);
  assert.equal(calls, 1);
  controller.abort(new Error('sensitive cancellation reason'));
  await assert.rejects(queued, { code: 'QA_SEARCH_ABORTED' });
  resolve();
  await Promise.all([first, last]);
  assert.equal(calls, 2);
});

test('bounds retries and preserves the current source after a failed request', async () => {
  let calls = 0;
  const search = create({ env: proxies, maxAttempts: 3, fetchImpl: async url => {
    assert.equal(url.origin, 'http://127.0.0.1:8000');
    calls++;
    if (calls <= 3) throw new Error('sensitive network error');
    return json(result([]));
  } });
  await assert.rejects(search.page(scope), { code: 'QA_SEARCH_NETWORK' });
  assert.equal(calls, 3);
  assert.match(search.status(), /Bules：已配置，\S+连接失败/);
  assert.deepEqual(await search.page(scope), { source: 'bules', messages: [] });
});

test('cancels an in-flight request without leaking the abort reason or rotating', async () => {
  const { promise: started, resolve } = Promise.withResolvers();
  const controller = new AbortController();
  let calls = 0;
  const search = create({ env: proxies, fetchImpl: async (url, { signal }) => {
    calls++;
    assert.equal(url.origin, 'http://127.0.0.1:8000');
    if (calls === 1) {
      resolve();
      await sleep(1_000, undefined, { signal });
    }
    return json(result([]));
  } });
  const page = search.page({ ...scope, signal: controller.signal });
  await started;
  controller.abort(new Error('sensitive abort reason'));
  await assert.rejects(page, error => {
    assert.equal(error.code, 'QA_SEARCH_ABORTED');
    assert.doesNotMatch(error.stack, /sensitive abort reason/);
    return true;
  });
  assert.equal((await search.page(scope)).source, 'bules');
  assert.equal(calls, 2);
});

test('handles actual Discord REST parsing and native 429 handling with an offline transport', async () => {
  const responses = [
    () => json({}, 202),
    () => json({ code: 110000, retry_after: 0 }),
    () => json({ retry_after: 0.015 }, 429, { 'Retry-After': '0.015' }),
    () => json(result([message('800')])),
  ];
  const rest = new REST({ offset: 0, makeRequest: async (url, options) => {
    options.signal.throwIfAborted();
    assert.equal(new URL(url).pathname, '/api/v10/guilds/100/messages/search');
    assert.equal(new URL(url).searchParams.get('author_id'), '200');
    return responses.shift()();
  } }).setToken('offline-test-token');
  try {
    const search = create({ client: { rest } });
    assert.equal((await search.page(scope)).messages.length, 1);
    assert.equal(responses.length, 0);
    assert.equal(rest.listenerCount('response'), 0);
  } finally {
    rest.clearHashSweeper();
    rest.clearHandlerSweeper();
  }
});

test('runs explicit independent sources concurrently while serializing and cooling down each source independently', async () => {
  const gates = {
    bot: Promise.withResolvers(),
    bules: Promise.withResolvers(),
    gateway: Promise.withResolvers(),
  };
  const started = [];
  let active = 0, maxActive = 0, bulesCalls = 0, bulesFirstDone = 0, bulesSecondStart = 0, gatewayDone = 0;
  const search = create({
    env: proxies,
    client: bot(async () => {
      started.push('bot');
      active++;
      maxActive = Math.max(maxActive, active);
      await gates.bot.promise;
      active--;
      return result([message('850')]);
    }),
    fetchImpl: async url => {
      const name = url.protocol === 'http:' ? 'bules' : 'gateway';
      if (name === 'bules') {
        bulesCalls++;
        if (bulesCalls === 1) {
          started.push('bules-1');
          active++;
          maxActive = Math.max(maxActive, active);
          await gates.bules.promise;
          active--;
          bulesFirstDone = performance.now();
          return json(result([message('750')]), 200, {
            'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '0.03',
          });
        }
        bulesSecondStart = performance.now();
        return json(result([message('740')]));
      }
      started.push('gateway');
      active++;
      maxActive = Math.max(maxActive, active);
      await gates.gateway.promise;
      active--;
      gatewayDone = performance.now();
      return json(result([message('650')]));
    },
  });
  assert.deepEqual(search.sources(), ['bot', 'bules', 'gateway']);
  const pBot = search.page({ ...scope, source: 'bot' });
  const pBules1 = search.page({ ...scope, source: 'bules' });
  const pBules2 = search.page({ ...scope, source: 'bules' });
  const pGateway = search.page({ ...scope, source: 'gateway' });
  await sleep(10);
  // All 3 distinct sources run concurrently, while bules-2 waits in bules's own queue.
  assert.equal(maxActive, 3);
  assert.equal(bulesCalls, 1);
  gates.bules.resolve();
  gates.gateway.resolve();
  gates.bot.resolve();
  const [rBot, rBules1, rBules2, rGateway] = await Promise.all([pBot, pBules1, pBules2, pGateway]);
  assert.deepEqual([rBot.source, rBules1.source, rBules2.source, rGateway.source], ['bot', 'bules', 'bules', 'gateway']);
  assert.ok(bulesSecondStart - bulesFirstDone >= 25);
  assert.ok(gatewayDone <= bulesSecondStart);
});

test('boundary probes quantile offsets and ascending floor without exposing private hits', async () => {
  const seen = [];
  const privateId = '399';
  const search = create({
    client: bot(async (_, { query }) => {
      const q = Object.fromEntries(query);
      seen.push(q);
      if (q.offset === '50') return result([message('700')]);
      if (q.offset === '999') return result([], { total_results: 500 });
      if (q.sort_order === 'asc') {
        return result([message('450', { channel_id: privateId })], {
          threads: [{ id: privateId, parent_id: scope.channelId, type: 12 }],
        });
      }
      return result([message('500')]);
    }),
  });
  assert.deepEqual(await search.boundary({ ...scope, offset: 50, order: 'desc' }), {
    id: '700', excluded: false, total: 1,
  });
  assert.deepEqual(await search.boundary({ ...scope, offset: 999, order: 'desc' }), {
    id: null, excluded: false, total: 500,
  });
  assert.deepEqual(await search.boundary({ ...scope, order: 'asc' }), {
    id: null, excluded: true, total: 1,
  });
  assert.equal(seen[0].limit, '1');
  assert.equal(seen[0].offset, '50');
  assert.equal(seen[2].sort_order, 'asc');
  await assert.rejects(search.boundary({ ...scope, offset: 9976 }), { code: 'QA_SEARCH_INPUT' });
});

const lookup = { guildId: scope.guildId, channelId: scope.channelId, messageId: '800', source: 'bot' };

function replyHit(overrides) {
  return message('800', {
    hit: true, type: 19, guild_id: scope.guildId, content: 'reply',
    message_reference: { type: 0, message_id: '799', channel_id: scope.channelId, guild_id: scope.guildId },
    referenced_message: message('799', { content: 'original', author: { id: '201' } }),
    ...overrides,
  });
}

test('reuses one sanitized embedded reply from a search hit or single-message response', async () => {
  const hit = replyHit();
  const original = hit.referenced_message;
  original.type = 19;
  original.message_reference = { message_id: '798', extra: 'ignored' };
  Object.defineProperty(original, 'referenced_message', {
    get() { assert.fail('must not read deeper replies'); },
  });
  Object.defineProperty(original.author, 'username', {
    get() { assert.fail('must only read the original author ID'); },
  });
  const expected = message('799', {
    author: { id: '201' }, content: 'original', message_reference: { message_id: '798' },
  });
  const search = create({
    client: bot(async route => route.endsWith('/search') ? result([hit]) : hit),
  });

  const page = await search.page(scope);
  assert.deepEqual(page.messages, [hit]);
  assert.deepEqual(embeddedReply(page.messages[0], scope.guildId), expected);
  assert.equal(replyIdFor(expected, scope.guildId), '798');
  const single = await search.message(lookup);
  assert.deepEqual(single.referenced_message, expected);
  assert.deepEqual(embeddedReply(single, scope.guildId), expected);
  assert.equal(embeddedReply(single.referenced_message, scope.guildId), null);
  assert.notEqual(single.referenced_message.author, original.author);
});

test('falls back for unusable embedded replies while preserving valid reference metadata', async () => {
  const hit = replyHit();
  const original = hit.referenced_message;
  let body;
  const search = create({ client: bot(async () => body) });
  const overrides = [
    { type: 21 },
    { message_reference: { ...hit.message_reference, type: 1 } },
    { message_reference: { ...hit.message_reference, message_id: '800' } },
    { message_reference: { ...hit.message_reference, message_id: 'bad' } },
    { message_reference: { ...hit.message_reference, channel_id: '301' } },
    { message_reference: { ...hit.message_reference, guild_id: '101' } },
    { referenced_message: undefined },
    { referenced_message: null },
    ...[
      { id: '798' }, { channel_id: '301' }, { guild_id: '101' }, { guild_id: null },
      { author: {} }, { author: { id: '0' } }, { content: undefined }, { content: '' }, { content: ' \n ' },
      { type: 19, message_reference: undefined },
      { message_reference: { type: 1, message_id: '798' } },
      { message_snapshots: [{ message: { content: 'forwarded' } }] },
    ].map(fields => ({ referenced_message: { ...original, ...fields } })),
  ];
  for (const fields of overrides) {
    body = replyHit(fields);
    assert.equal(embeddedReply(body, scope.guildId), null);
    const single = await search.message(lookup);
    assert.equal(Object.hasOwn(single, 'referenced_message'), false);
    if (!Object.hasOwn(fields, 'message_reference') && body.type === 19) {
      assert.deepEqual(single.message_reference, hit.message_reference);
    }
  }
  assert.equal(embeddedReply(hit, '101'), null);
  for (const nextReference of [
    { message_id: '799' }, { message_id: '798', channel_id: '301' },
    { message_id: '798', guild_id: '101' }, { message_id: 'invalid' },
  ]) {
    body = replyHit({ referenced_message: { ...original, message_reference: nextReference } });
    assert.deepEqual((await search.message(lookup)).referenced_message, original);
  }
});

test('gets one message from each explicit source without query parameters or search rotation', async () => {
  const body = message('800', {
    guild_id: scope.guildId, author: { id: scope.userId, username: 'example' }, content: '',
    attachments: [{ filename: 'ignored.png' }], referenced_message: { content: 'ignored' },
    message_snapshots: [{ message: { content: 'ignored' } }],
    message_reference: {
      type: 0, message_id: '799', channel_id: '301', guild_id: scope.guildId,
      referenced_message: { content: 'ignored' },
    },
  });
  const expected = {
    id: '800', channel_id: scope.channelId, author: { id: scope.userId }, content: '',
    message_reference: { type: 0, message_id: '799', channel_id: '301', guild_id: scope.guildId },
  };
  const route = '/channels/300/messages/800';
  const calls = [];
  const search = create({
    env: proxies,
    client: bot(async (path, { query, signal }) => {
      if (path.endsWith('/search')) return result([message('850')]);
      calls.push('bot');
      assert.equal(path, route);
      assert.equal(query, undefined);
      assert.ok(signal instanceof AbortSignal);
      return body;
    }),
    fetchImpl: async (url, { method }) => {
      const source = url.protocol === 'http:' ? 'bules' : 'gateway';
      calls.push(source);
      assert.equal(url.pathname, `/api/v10${route}`);
      assert.equal(url.search, '');
      assert.equal(method, 'GET');
      return json(body);
    },
  });
  for (const source of search.sources()) {
    assert.deepEqual(await search.message({ ...lookup, source }), expected);
  }
  assert.deepEqual(calls, ['bot', 'bules', 'gateway']);
  assert.equal((await search.page(scope)).source, 'bot');
});

test('validates single-message inputs, response shape and scope', async () => {
  let body;
  let calls = 0;
  const search = create({ client: bot(async () => { calls++; return body; }) });
  for (const input of [
    null, { ...lookup, guildId: '0' }, { ...lookup, channelId: '300/301' },
    { ...lookup, messageId: 800 }, { ...lookup, messageId: '18446744073709551616' },
    { ...lookup, source: undefined }, { ...lookup, source: 'constructor' }, { ...lookup, signal: {} },
  ]) {
    await assert.rejects(search.message(input), { code: 'QA_SEARCH_INPUT' });
  }
  await assert.rejects(search.message({ ...lookup, source: 'gateway' }), { code: 'QA_SEARCH_CONFIG' });
  await assert.rejects(search.message({ ...lookup, signal: AbortSignal.abort() }), { code: 'QA_SEARCH_ABORTED' });
  assert.equal(calls, 0);

  const valid = message('800', { content: 'text' });
  for (const [response, code] of [
    [null, 'PROTOCOL'], [{ ...valid, id: 'invalid' }, 'PROTOCOL'],
    [{ ...valid, author: { id: 200 } }, 'PROTOCOL'], [{ ...valid, content: {} }, 'PROTOCOL'],
    [{ ...valid, guild_id: null }, 'PROTOCOL'], [{ ...valid, id: '801' }, 'SCOPE'],
    [{ ...valid, channel_id: '301' }, 'SCOPE'], [{ ...valid, guild_id: '101' }, 'SCOPE'],
  ]) {
    body = response;
    await assert.rejects(search.message(lookup), { code: `QA_SEARCH_${code}` });
  }
  body = { ...valid, message_reference: { message_id: '799', channel_id: 'invalid' } };
  assert.deepEqual(await search.message(lookup), valid);
  body.message_reference = { message_id: '799' };
  assert.deepEqual(await search.message(lookup), { ...valid, message_reference: { message_id: '799' } });
  body.type = 21;
  assert.deepEqual(await search.message(lookup), valid);
  body.type = 19;
  body.message_reference.type = 1;
  assert.deepEqual(await search.message(lookup), valid);
});

test('returns null on 404 and sanitizes other single-message failures on bot and proxy', async () => {
  const privateText = 'upstream-private-error';
  const statuses = [404, 403, 502];
  const calls = [];
  let status;
  const search = create({ maxAttempts: 2, env: proxies,
    client: bot(async () => {
      calls.push('bot');
      throw Object.assign(new Error(privateText), { status });
    }),
    fetchImpl: async url => {
      assert.equal(url.origin, proxies.QA_GATEWAY_URL);
      calls.push('gateway');
      return json({ error: privateText }, status);
    },
  });
  for (const source of ['bot', 'gateway']) {
    const input = { ...lookup, source };
    for (status of statuses) {
      if (status === 404) {
        assert.equal(await search.message(input), null);
      } else {
        await assert.rejects(search.message(input), error => {
          assert.equal(error.code, status === 403 ? 'QA_SEARCH_AUTH' : 'QA_SEARCH_SERVER');
          assert.doesNotMatch(error.stack, /upstream-private-error|offline-gateway-key/);
          assert.equal(error.cause, undefined);
          return true;
        });
      }
    }
  }
  assert.deepEqual(calls, ['bot', 'bot', 'bot', 'bot', 'gateway', 'gateway', 'gateway', 'gateway']);
});

test('single-message requests cool down and retry only on the selected source', async () => {
  const calls = [];
  const valid = message('800', { content: 'reply' });
  const search = create({ env: proxies, fetchImpl: async url => {
    assert.equal(url.origin, proxies.QA_GATEWAY_URL);
    calls.push(performance.now());
    return calls.length === 1 ? json({ retry_after: 0.025 }, 429) : json(valid);
  } });
  assert.deepEqual(await search.message({ ...lookup, source: 'gateway' }), valid);
  assert.equal(calls.length, 2);
  assert.ok(calls[1] - calls[0] >= 24);
});

test('single-message requests share the page queue and support queued and in-flight cancellation', async () => {
  const started = Promise.withResolvers();
  const running = new AbortController();
  const queued = new AbortController();
  const calls = [];
  const search = create({ client: bot(async (route, { signal }) => {
    calls.push(route);
    if (route.endsWith('/search')) return result([message('850')]);
    started.resolve();
    await sleep(1_000, undefined, { signal });
  }) });
  const first = search.message({ ...lookup, signal: running.signal });
  await started.promise;
  const second = search.message({ ...lookup, signal: queued.signal });
  const page = search.page(scope);
  const reason = new Error('private abort reason');
  queued.abort(reason);
  await assert.rejects(second, { code: 'QA_SEARCH_ABORTED' });
  assert.deepEqual(calls, ['/channels/300/messages/800']);
  running.abort(reason);
  await assert.rejects(first, error => {
    assert.equal(error.code, 'QA_SEARCH_ABORTED');
    assert.doesNotMatch(error.stack, /private abort reason/);
    return true;
  });
  await page;
  assert.deepEqual(calls, ['/channels/300/messages/800', '/guilds/100/messages/search']);
});
