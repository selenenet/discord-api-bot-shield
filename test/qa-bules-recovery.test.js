'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { setImmediate: turn } = require('node:timers/promises');

const scope = { guildId: '100', channelId: '200', source: 'bules' };
const longDelay = 35_000;

function original(id) {
  return { id, channel_id: scope.channelId, author: { id: '555' }, content: 'reply ' + id };
}

function rateLimit(retryAfter, busy = false) {
  const headers = { 'Retry-After': retryAfter };
  if (busy) headers['X-Proxy-Error-Code'] = 'gateway_busy';
  return Response.json(busy ? { error: 'gateway_busy' } : {}, { status: 429, headers });
}

test('Bules reply recovery', { timeout: 3000 }, async t => {
  const timers = t.mock.timers;
  timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const epoch = Date.now();
  t.mock.method(performance, 'now', () => Date.now() - epoch);

  // The search module binds the promise timer when it loads.
  const { createSearch } = require('../src/qa/search');
  const { collectReplies } = require('../src/qa/replies');

  async function advance(ms) {
    timers.tick(ms);
    await turn();
  }

  function fixture(transport, { otherSources = false } = {}) {
    const env = { QA_BULES_URL: 'https://bules.invalid', QA_BULES_KEY: 'fake' };
    const calls = [];
    let client;
    function record(source, id) {
      calls.push({ source, id, at: Date.now() });
    }
    if (otherSources) {
      env.QA_GATEWAY_URL = 'https://gateway.invalid';
      env.QA_GATEWAY_KEY = 'fake-gateway';
      client = { rest: { async get(route) {
        const id = route.split('/').at(-1);
        record('bot', id);
        return original(id);
      } } };
    }
    const search = createSearch({
      env,
      client,
      retryBaseMs: 1,
      async fetchImpl(url) {
        const id = url.pathname.split('/').at(-1);
        if (otherSources && url.hostname === 'gateway.invalid') {
          record('gateway', id);
          return Response.json(original(id));
        }
        assert.equal(url.hostname, 'bules.invalid');
        record('bules', id);
        return transport(id, calls.filter(call => call.source === 'bules').length);
      },
    });
    return { search, calls };
  }

  function collect(search, ids = ['400']) {
    const job = { userId: '300', scopes: [{ channelId: scope.channelId }] };
    const messages = ids.map((replyId, index) => ({
      id: String(1000 + index), replyId, replyChecked: true,
      channelId: scope.channelId, parentId: scope.channelId,
    }));
    const task = collectReplies({
      job, messages, search, guildId: scope.guildId,
      signal: new AbortController().signal,
      store: { replies: () => [], saveReplies() {} },
      canRead: async () => true,
      onProgress() {},
    });
    return { task, job, messages };
  }

  await t.test('collects the original on attempt five after four Retry-After waits', async () => {
    const { search, calls } = fixture((id, attempt) =>
      attempt <= 4 ? rateLimit('0.02') : Response.json(original(id)));
    const start = Date.now();
    const { task, job, messages } = collect(search);
    const done = assert.doesNotReject(task);
    void done.catch(() => {});
    await turn();
    for (let attempt = 1; attempt <= 4; attempt++) {
      await advance(19);
      assert.equal(calls.length, attempt);
      await advance(1);
    }
    await done;
    assert.deepEqual(calls.map(call => call.at - start), [0, 20, 40, 60, 80]);
    assert.deepEqual(job.replies.lookups, { bules: 1 });
    assert.equal(messages[0].context[0].content, 'reply 400');
  });

  for (const busy of [false, true]) {
    const action = busy ? 'cancels a gateway_busy wait' : 'resumes an upstream 429 wait';
    await t.test(action + ' with a 35-second Retry-After', async () => {
      const { search, calls } = fixture((id, attempt) =>
        attempt === 1 ? rateLimit('35', busy) : Response.json(original(id)));
      const abort = new AbortController();
      const waits = [];
      const start = Date.now();
      const pending = search.message({
        ...scope, messageId: '400', signal: abort.signal,
        onRateWait(wait) { waits.push(wait); },
      });
      const done = busy
        ? assert.rejects(pending, { code: 'QA_SEARCH_ABORTED' })
        : assert.doesNotReject(pending);
      // Observe rejection even if an assertion fails before reaching the await.
      void done.catch(() => {});
      await turn();
      assert.deepEqual(waits[0], { until: start + longDelay, busy });
      assert.equal(calls.length, 1);
      if (busy) {
        abort.abort();
        await done;
        assert.equal(Date.now(), start);
        assert.equal(calls.length, 1);
      } else {
        await advance(longDelay - 1);
        assert.equal(calls.length, 1);
        await advance(1);
        await done;
        assert.equal((await pending).content, 'reply 400');
        assert.deepEqual(calls.map(call => call.at - start), [0, longDelay]);
      }
    });
  }

  await t.test('Bot and gateway drain unclaimed work while Bules retains its assigned original', async () => {
    const { search, calls } = fixture((id, attempt) =>
      attempt === 1 ? rateLimit('35') : Response.json(original(id)), { otherSources: true });
    const ids = ['400', '401', '402', '403', '404', '405'];
    const { task, job, messages } = collect(search, ids);
    const done = assert.doesNotReject(task);
    void done.catch(() => {});
    await turn();
    assert.equal(job.replies.resolved, ids.length - 1);
    assert.deepEqual(calls.filter(call => call.source === 'bules').map(call => call.id), ['401']);
    const otherCalls = calls.filter(call => call.source !== 'bules');
    assert.deepEqual(otherCalls.map(call => call.id).sort(), ids.filter(id => id !== '401'));
    assert.deepEqual(new Set(otherCalls.map(call => call.source)), new Set(['bot', 'gateway']));

    await advance(longDelay);
    await done;
    assert.deepEqual(calls.filter(call => call.id === '401').map(call => call.source), ['bules', 'bules']);
    assert.equal(calls.length, ids.length + 1);
    assert.ok(messages.every(message => message.context[0].content === 'reply ' + message.replyId));
  });

  for (const { delay, step, attempts } of [
    { delay: '0.02', step: 3000, attempts: 12 },
    { delay: '35', step: longDelay, attempts: 9 },
  ]) {
    await t.test('exits persistent 429s with Retry-After ' + delay, async () => {
      const { search, calls } = fixture(() => rateLimit(delay));
      const { task } = collect(search);
      const done = assert.rejects(task, { code: 'QA_SEARCH_REPLY_RATE' });
      void done.catch(() => {});
      await turn();
      for (let i = 1; i < attempts; i++) await advance(step);
      await done;
      assert.equal(calls.length, attempts);
    });
  }

  await t.test('leaves 401, 403 and 404 single-message handling unchanged', async () => {
    for (const status of [401, 403, 404]) {
      const { search, calls } = fixture(() => Response.json({}, { status }));
      const pending = search.message({
        ...scope, messageId: '400',
        onRateWait() { assert.fail('Unexpected rate wait for HTTP ' + status); },
      });
      if (status === 404) assert.equal(await pending, null);
      else await assert.rejects(pending, { code: 'QA_SEARCH_AUTH' });
      assert.equal(calls.length, 1);
    }
  });
});
