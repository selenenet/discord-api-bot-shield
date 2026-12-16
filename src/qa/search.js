'use strict';

const { addAbortListener } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');

const LIMIT = 25;
const MAX_ID = (1n << 64n) - 1n;
const LABELS = { bot: '主 Bot', bules: 'Bules', gateway: '网关' };
const REASONS = {
  ABORTED: '搜索已取消',
  INPUT: '搜索 ID 或游标无效',
  CONFIG: '无可用搜索渠道',
  AUTH: '鉴权失败或搜索权限不足',
  PROTOCOL: '搜索响应协议不匹配',
  SCOPE: '搜索命中超出授权范围或游标未推进',
  PARTIAL: '搜索结果不完整',
  INDEX: '消息索引尚未就绪',
  RATE: '搜索触发限流',
  NETWORK: '搜索连接失败或超时',
  SERVER: '搜索服务暂不可用',
  COOLDOWN: '搜索渠道仍在冷却，请稍后重试',
};

function failure(code, source) {
  const message = source ? `${LABELS[source]}：${REASONS[code]}` : REASONS[code];
  return Object.assign(new Error(message), { code: `QA_SEARCH_${code}` });
}

function id(value, allowZero = false) {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value) &&
    (allowZero || value !== '0') && BigInt(value) <= MAX_ID;
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function remote(name, value, key) {
  if (!key) return { name, config: '未配置' };
  try {
    const url = new URL(value);
    const loopback = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(url.hostname);
    if ((url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) &&
        !url.username && !url.password && !url.search && !url.hash &&
        ['/', '/api/v10', '/api/v10/'].includes(url.pathname) &&
        typeof key === 'string' && /^[\x21-\x7e]+$/.test(key)) {
      return { name, origin: url.origin, key, config: '已配置' };
    }
  } catch {
    // Report configuration errors without embedding the URL or credential.
  }
  return { name, config: '配置无效' };
}

function seconds(value) {
  if (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value.trim())) return undefined;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const ms = Number(value) * 1_000;
  return Number.isFinite(ms) && ms >= 0 ? Math.ceil(ms) : undefined;
}

function headerDelay(headers) {
  const retry = headers?.get('retry-after');
  const date = typeof retry === 'string' && /[a-z]{3}/i.test(retry) ? Date.parse(retry) : NaN;
  const reset = headers?.get('x-ratelimit-remaining') === '0'
    ? seconds(headers.get('x-ratelimit-reset-after')) ?? 1_000
    : 0;
  return Math.max(seconds(retry) ?? 0, Number.isFinite(date) ? date - Date.now() : 0, reset);
}

function responseCode(status, body) {
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 429) return 'RATE';
  if (status >= 500 && status <= 599) return 'SERVER';
  if (status === 202) return 'INDEX';
  if (status !== 200 && status !== undefined) return 'PROTOCOL';
  if (body?.code === 110000 || body?.doing_deep_historical_index === true) return 'INDEX';
  return null;
}

function requestCode(error, signal) {
  if (signal.aborted) return 'NETWORK';
  if (error?.name === 'RateLimitError') return 'RATE';
  if (typeof error?.status === 'number') return responseCode(error.status) ?? 'PROTOCOL';
  if (error instanceof SyntaxError) return 'PROTOCOL';
  return 'NETWORK';
}

async function abortable(promise, signal) {
  let listener;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      listener = addAbortListener(signal, () => reject(failure('ABORTED')));
    })]);
  } finally {
    listener[Symbol.dispose]();
  }
}

function queryFor({ userId, channelId, before, after, threadIds }) {
  const query = new URLSearchParams({
    limit: String(LIMIT),
    author_id: userId,
    channel_id: channelId,
    sort_by: 'timestamp',
    sort_order: 'desc',
    include_nsfw: 'true',
  });
  if (before !== undefined) query.set('max_id', before);
  if (after !== undefined) query.set('min_id', after);
  if (threadIds) {
    query.delete('channel_id');
    for (const id of threadIds) query.append('channel_id', id);
  }
  return query;
}

function threadScopes(threads, source) {
  if (!Array.isArray(threads)) throw failure('PROTOCOL', source);
  const scopes = new Map();
  for (const thread of threads) {
    if (!object(thread) || !id(thread.id) || !id(thread.parent_id) ||
        !Number.isInteger(thread.type) || (thread.guild_id !== undefined && !id(thread.guild_id))) {
      throw failure('PROTOCOL', source);
    }
    const previous = scopes.get(thread.id);
    if (previous && (previous.type !== thread.type || previous.parent_id !== thread.parent_id ||
        previous.guild_id !== thread.guild_id)) {
      throw failure('PROTOCOL', source);
    }
    scopes.set(thread.id, thread);
  }
  return scopes;
}

async function validatePage(body, scope, source, lookup) {
  if (!object(body) || body.code !== undefined || !Array.isArray(body.messages) ||
      !Number.isSafeInteger(body.total_results) || body.total_results < 0 ||
      (body.doing_deep_historical_index !== undefined && body.doing_deep_historical_index !== false)) {
    throw failure('PROTOCOL', source);
  }
  if (body.partial || body.incomplete || body.incomplete_results || body.messages.length > (scope.probe ? 1 : LIMIT)) {
    throw failure('PARTIAL', source);
  }
  const threads = threadScopes(body.threads === undefined ? [] : body.threads, source);
  const messages = new Map();
  const excluded = new Set();
  const before = scope.before === undefined ? MAX_ID + 1n : BigInt(scope.before);
  const after = scope.after === undefined ? 0n : BigInt(scope.after);
  for (const group of body.messages) {
    if (!Array.isArray(group) || !group.length || !group.every(object)) {
      throw failure('PROTOCOL', source);
    }
    const hits = group.filter(message => message.hit === true);
    const hit = hits.length === 1 ? hits[0] : undefined;
    const message = hit ?? (group.length === 1 && group[0].hit === undefined ? group[0] : undefined);
    if (!message || !id(message.id) || !id(message.channel_id) || !id(message.author?.id)) {
      throw failure('PROTOCOL', source);
    }
    const mid = BigInt(message.id);
    if (message.author.id !== scope.userId || mid <= after || mid >= before ||
        (message.guild_id !== undefined && message.guild_id !== scope.guildId)) {
      throw failure('SCOPE', source);
    }
    if (scope.threadIds && !scope.threadIds.includes(message.channel_id)) throw failure('SCOPE', source);
    if (message.channel_id !== scope.channelId) {
      if (!threads.has(message.channel_id)) {
        threads.set(message.channel_id, await lookup(message.channel_id));
      }
      const thread = threads.get(message.channel_id);
      if (thread?.id !== message.channel_id || thread.parent_id !== scope.channelId ||
          (thread.guild_id !== undefined && thread.guild_id !== scope.guildId)) {
        throw failure('SCOPE', source);
      }
      // Only a verified direct parent query can advance past a private hit.
      // Proxies, explicit thread queries and unverified searches stay strict.
      if (thread.type === 12 && source === 'bot' && scope.verify && !scope.threadIds) excluded.add(mid);
      else if (![10, 11].includes(thread.type)) throw failure('SCOPE', source);
    }
    const previous = messages.get(mid);
    if (previous && previous.channel_id !== message.channel_id) throw failure('PROTOCOL', source);
    if (!previous) messages.set(mid, message);
  }
  // Discord may return short pages for older messages, and total_results is
  // approximate. Only an empty, uncontradicted page marks the end of a scope.
  if (!messages.size && body.total_results > 0) throw failure('PARTIAL', source);
  const ids = [...messages.keys()].sort((a, b) => Math.sign(Number(b - a)));
  return {
    messages: ids.filter(mid => !excluded.has(mid)).map(mid => messages.get(mid)),
    ...(excluded.size ? { scanned:ids.length, cursor:String(ids.at(-1)) } : {}),
  };
}

/**
 * The caller authorizes the guild, applicant and whitelist channel before page().
 * Reuse one instance so every task shares the search queue, source and cooldown.
 */
function createSearch({
  client,
  env = process.env,
  fetchImpl = fetch,
  maxAttempts = 4,
  retryBaseMs = 1_000,
  requestTimeoutMs = 15_000,
  maxCooldownMs = 30_000,
} = {}) {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10 ||
      ![retryBaseMs, requestTimeoutMs, maxCooldownMs].every(ms =>
        Number.isInteger(ms) && ms >= 0 && ms <= 120_000) || requestTimeoutMs === 0) {
    throw failure('CONFIG');
  }
  const rest = client?.rest;
  const hasBot = typeof rest?.get === 'function';
  const sources = [
    { name: 'bot', config: hasBot ? '已配置' : '未配置' },
    remote('bules', env.QA_BULES_URL, env.QA_BULES_KEY),
    remote('gateway', env.QA_GATEWAY_URL, env.QA_GATEWAY_KEY),
  ];
  for (const source of sources.slice(1)) {
    if (source.key && (source.key === env.DISCORD_TOKEN || source.key === client?.token ||
        (source.name === 'gateway' && source.key === env.QA_BULES_KEY))) {
      source.config = '配置无效';
      delete source.key;
    }
  }
  const enabled = sources.filter(source => source.config === '已配置');
  let next = 0;
  let queue = Promise.resolve();
  let cooldownUntil = 0;

  function coolDown(ms) {
    cooldownUntil = Math.max(cooldownUntil, performance.now() + ms);
  }

  async function waitForCooldown(signal, source) {
    let remaining = Math.ceil(cooldownUntil - performance.now());
    if (remaining > maxCooldownMs) throw failure('COOLDOWN', source);
    while (remaining > 0) {
      await sleep(remaining, undefined, { signal });
      remaining = Math.ceil(cooldownUntil - performance.now());
    }
  }

  async function botRequest(route, query, signal) {
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([signal, controller.signal]);
    let status;
    function observe(request, response) {
      if (request.data?.signal !== requestSignal) return;
      status = response.status;
      const delay = headerDelay(response.headers);
      coolDown(delay);
      if (status === 429) {
        // Stop REST's internal 429 loop. The search queue owns the next attempt.
        coolDown(delay || retryBaseMs);
        controller.abort();
      }
    }
    const observes = typeof rest.on === 'function' && typeof rest.off === 'function';
    if (observes) rest.on('response', observe);
    try {
      const body = await abortable(rest.get(route, { query, signal: requestSignal }), requestSignal);
      return { body, code: responseCode(status, body) };
    } catch (error) {
      return { code: responseCode(status) ?? requestCode(error, signal),
        delay: error?.name === 'RateLimitError' && Number.isFinite(error.retryAfter)
          ? error.retryAfter : 0 };
    } finally {
      if (observes) rest.off('response', observe);
    }
  }

  async function remoteRequest(source, route, query, signal) {
    const url = new URL(`/api/v10${route}`, source.origin);
    url.search = query.toString();
    let response;
    try {
      response = await abortable(fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bot ${source.key}`, Accept: 'application/json' },
        redirect: 'manual',
        signal,
      }), signal);
    } catch {
      return { code: 'NETWORK' };
    }
    coolDown(headerDelay(response.headers));
    if (response.headers.get('x-proxy-partial')?.toLowerCase() === 'true') {
      void response.body?.cancel?.().catch(() => {});
      return { code: 'PARTIAL' };
    }
    const code = response.redirected ? 'PROTOCOL' : responseCode(response.status);
    if (code && code !== 'RATE' && code !== 'INDEX') {
      void response.body?.cancel?.().catch(() => {});
      return { code };
    }
    let body;
    try {
      body = await abortable(response.json(), signal);
    } catch {
      return { code: code ?? (signal.aborted ? 'NETWORK' : 'PROTOCOL') };
    }
    return { body, code: code ?? responseCode(response.status, body) };
  }

  async function lookupThread(channelId, signal, source) {
    if (!hasBot) throw failure('SCOPE', source);
    return withRetries(source, signal, requestSignal =>
      botRequest(`/channels/${channelId}`, undefined, requestSignal));
  }

  async function withRetries(source, signal, request) {
    for (let attempt = 0; ; attempt++) {
      await waitForCooldown(signal, source);
      if (signal.aborted) throw failure('ABORTED');
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
      const { body, code, delay } = await request(requestSignal);
      if (signal.aborted) throw failure('ABORTED');
      if (!code) return body;
      if (!['INDEX', 'RATE', 'NETWORK', 'SERVER'].includes(code)) throw failure(code, source);
      coolDown(Math.max(seconds(body?.retry_after) ?? 0, delay ?? 0, retryBaseMs * 2 ** attempt));
      if (attempt + 1 === maxAttempts) throw failure(code, source);
    }
  }

  async function searchPage(scope, signal, source = scope.primary ? sources[0] : enabled[next]) {
    if (!source) throw failure('CONFIG');
    const route = `/guilds/${scope.guildId}/messages/search`;
    const query = queryFor(scope);
    if (scope.probe) query.set('limit', '1');
    try {
      const body = await withRetries(source.name, signal, requestSignal => source.name === 'bot'
        ? botRequest(route, query, requestSignal)
        : remoteRequest(source, route, query, requestSignal));
      const page = await validatePage(body, scope, source.name,
        channelId => lookupThread(channelId, signal, source.name));
      const { messages } = page;
      if (signal.aborted) throw failure('ABORTED');
      source.last = (scope.probe ? '自测' : '') + (messages.length ? `成功（${messages.length} 条）` : '成功（空页）');
      if (scope.verify && !messages.length && source.name !== 'bot') {
        return searchPage({ ...scope, primary:true }, signal);
      }
      if (messages.length && !scope.threadIds && !scope.probe) next = (enabled.indexOf(source) + 1) % enabled.length;
      return { ...page, source: source.name, ...(scope.verify ? {total:body.total_results} : {}) };
    } catch (error) {
      const reason = signal.aborted ? 'ABORTED' : Object.keys(REASONS).find(
        code => error?.code === `QA_SEARCH_${code}`,
      ) ?? 'PROTOCOL';
      source.last = (scope.probe ? '自测' : '') + REASONS[reason];
      throw failure(reason, source.name);
    }
  }

  async function page(input) {
    if (!object(input)) throw failure('INPUT');
    const { guildId, userId, channelId, before, after, signal = new AbortController().signal,
      verify = false, primary = false, threadIds } = input;
    if (![guildId, userId, channelId].every(value => id(value)) ||
        (before !== undefined && !id(before, true)) || (after !== undefined && !id(after, true)) ||
        (before !== undefined && after !== undefined && BigInt(after) >= BigInt(before)) ||
        ((primary || verify) && !hasBot) ||
        (threadIds && (!primary || !Array.isArray(threadIds) || !threadIds.length || threadIds.length > 50 ||
          !threadIds.every(value => id(value)))) || !(signal instanceof AbortSignal)) {
      throw failure('INPUT');
    }
    if (signal.aborted) throw failure('ABORTED');
    const pending = queue.then(() => {
      if (signal.aborted) throw failure('ABORTED');
      return searchPage({ guildId, userId, channelId, before, after, verify, primary, threadIds }, signal);
    });
    queue = pending.catch(() => {});
    return abortable(pending, signal);
  }

  // Check each configured route independently, sharing the collection queue
  // and cooldown. Never advance pagination or expose the returned message.
  async function probe({ guildId, userId, channelId }) {
    if (![guildId, userId, channelId].every(value => id(value))) throw failure('INPUT');
    const signal = AbortSignal.timeout(90_000);
    const pending = queue.then(async () => {
      for (const source of enabled) {
        signal.throwIfAborted();
        try {
          await searchPage({ guildId, userId, channelId, probe:true }, signal, source);
        } catch (error) {
          if (signal.aborted || !error.code?.startsWith('QA_SEARCH_')) throw error;
          // searchPage recorded the sanitized reason for this source.
        }
      }
      return status();
    });
    queue = pending.catch(() => {});
    return abortable(pending, signal);
  }

  function status() {
    return sources.map(source => `${LABELS[source.name]}：${source.config}，上次${source.last ?? '未调用'}`)
      .join('\n');
  }

  return { page, probe, status };
}

module.exports = { createSearch };
