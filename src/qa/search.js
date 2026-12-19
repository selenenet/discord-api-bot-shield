'use strict';

const { addAbortListener } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { createReplyLimiter } = require('./reply-limiter');

const LIMIT = 25;
const BULES_WAIT_MS = 5 * 60_000;
const BULES_RATE_ATTEMPTS = 12;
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
  REPLY_BUSY: '网关持续繁忙，已保存进度，请稍后点「断点续采」',
  REPLY_RATE: '引用原文仍受限流，已保存进度，请稍后点「断点续采」',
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

function replyIdFor(message, guildId) {
  const ref = message?.message_reference;
  if (!ref || (message.type !== undefined && message.type !== 19) ||
      (ref.type !== undefined && ref.type !== 0) ||
      (ref.guild_id !== undefined && ref.guild_id !== guildId) ||
      (ref.channel_id !== undefined && ref.channel_id !== message.channel_id) ||
      !id(ref.message_id) || ref.message_id === message.id) return null;
  return ref.message_id;
}

function compactMessage(body) {
  const message = { id: body.id, channel_id: body.channel_id, author: { id: body.author.id }, content: body.content };
  const reference = body.message_reference;
  if ((body.type === undefined || body.type === 19) &&
      object(reference) && (reference.type === undefined || reference.type === 0) && id(reference.message_id) &&
      (reference.channel_id === undefined || id(reference.channel_id)) &&
      (reference.guild_id === undefined || id(reference.guild_id))) {
    message.message_reference = { message_id: reference.message_id };
    if (reference.channel_id !== undefined) message.message_reference.channel_id = reference.channel_id;
    if (reference.guild_id !== undefined) message.message_reference.guild_id = reference.guild_id;
    if (Number.isSafeInteger(reference.type) && reference.type >= 0) message.message_reference.type = reference.type;
  }
  return message;
}

// Extract a candidate only. The traversal checks access before using it.
function embeddedReply(message, guildId) {
  if (!object(message) || !id(guildId) || !id(message.id) || !id(message.channel_id) ||
      (message.guild_id !== undefined && message.guild_id !== guildId) ||
      !object(message.message_reference) || Object.hasOwn(message, 'message_snapshots')) return null;
  const replyId = replyIdFor(message, guildId);
  if (!replyId) return null;
  const reply = message.referenced_message;
  if (!object(reply) || reply.id !== replyId || reply.channel_id !== message.channel_id ||
      (reply.guild_id !== undefined && reply.guild_id !== guildId) ||
      !object(reply.author) || !id(reply.author.id) ||
      typeof reply.content !== 'string' || !reply.content.trim() ||
      (reply.type === 19 && !replyIdFor(reply,guildId)) ||
      reply.message_reference?.type === 1 || Object.hasOwn(reply, 'message_snapshots')) return null;

  const compact = compactMessage(reply);
  if (!replyIdFor(compact, guildId)) delete compact.message_reference;
  return compact;
}

function validateMessage(body, scope, source) {
  if (!object(body) || !id(body.id) || !id(body.channel_id) || !id(body.author?.id) ||
      (body.guild_id !== undefined && !id(body.guild_id)) || typeof body.content !== 'string') {
    throw failure('PROTOCOL', source);
  }
  if (body.id !== scope.messageId || body.channel_id !== scope.channelId ||
      (body.guild_id !== undefined && body.guild_id !== scope.guildId)) {
    throw failure('SCOPE', source);
  }
  const message = compactMessage(body);
  const reply = embeddedReply(body, scope.guildId);
  if (reply) message.referenced_message = reply;
  return message;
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

function readQuota(response) {
  const h = response.headers;
  const number = key => /^\d+$/.test(h.get(key) ?? '') ? Number(h.get(key)) : undefined;
  const remaining = number('x-ratelimit-remaining');
  const resetAt = seconds(h.get('x-ratelimit-reset'));
  const resetMs = seconds(h.get('x-ratelimit-reset-after')) ||
    (resetAt > Date.now() ? resetAt-Date.now() : 0);
  const limited = response.status === 429;
  const delay = Math.max(headerDelay(h), remaining === 0 ? resetMs : 0);
  return {
    limit:number('x-ratelimit-limit'), remaining, resetMs, limited,
    global:h.get('x-ratelimit-global') === 'true' || h.get('x-ratelimit-scope') === 'global',
    delay,
  };
}

// Install via the public discord.js makeRequest option. Only the exact GET
// route used by reply lookups needs a shared reservation. The SDK itself
// handles its global reservation, errors, retries and response consumption.
function createReplyTransport(send) {
  let pool;
  return {
    bind(limiter) { pool = limiter; },
    async makeRequest(url,options) {
      const match = pool && options.method?.toUpperCase() === 'GET' &&
        /^https:\/\/discord\.com\/api\/v10\/channels\/(\d+)\/messages\/\d+(?:\?|$)/.exec(String(url));
      if (!match) return send(url,options);
      const slot = await pool.acquire(match[1],options.signal,true);
      let quota = {};
      try {
        options.signal.throwIfAborted();
        const response = await send(url,options);
        quota = readQuota(response);
        return response;
      } finally {
        slot.release(quota);
      }
    },
  };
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

function queryFor({ userId, channelId, before, after, threadIds, order = 'desc', offset }) {
  const query = new URLSearchParams({
    limit: String(LIMIT),
    author_id: userId,
    channel_id: channelId,
    sort_by: 'timestamp',
    sort_order: order,
    include_nsfw: 'true',
  });
  if (before !== undefined) query.set('max_id', before);
  if (after !== undefined) query.set('min_id', after);
  if (offset > 0) query.set('offset', String(offset));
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
  if (!messages.size && body.total_results > 0 && !(scope.offset > 0)) throw failure('PARTIAL', source);
  const ids = [...messages.keys()].sort((a, b) => Math.sign(Number(b - a)));
  return {
    messages: ids.filter(mid => !excluded.has(mid)).map(mid => messages.get(mid)),
    ...(excluded.size ? { scanned:ids.length, cursor:String(ids.at(-1)) } : {}),
  };
}

// Only single-message reads may overlap. A queued page or probe is a FIFO
// barrier: drain the active reads first, then give it exclusive access.
function createBulesQueue(setting) {
  const raw = String(setting ?? '').trim() || '5';
  const cap = /^[1-5]$/.test(raw) ? Number(raw) : 1;
  const waiting = [];
  let active = 0, exclusive = false, limit = 1, generation = 0;
  let recoveryLimit = cap, successes = 0;

  function pump() {
    while (waiting.length && !exclusive && active < limit) {
      if (!waiting[0].single && active) return;
      const item = waiting.shift();
      item.listener[Symbol.dispose]();
      if (item.signal.aborted) {
        item.reject(failure('ABORTED'));
        continue;
      }
      exclusive = !item.single;
      active++;
      const admitted = generation;
      Promise.resolve().then(() => item.task(admitted)).then(item.resolve, item.reject).finally(() => {
        active--;
        exclusive = false;
        pump();
      });
    }
  }

  function enqueue(signal, task, single = false) {
    if (signal.aborted) return Promise.reject(failure('ABORTED'));
    return new Promise((resolve,reject) => {
      const item = {signal,task,single,resolve,reject};
      item.listener = addAbortListener(signal, () => {
        const index = waiting.indexOf(item);
        if (index >= 0) waiting.splice(index,1);
        reject(failure('ABORTED'));
        pump();
      });
      waiting.push(item);
      pump();
    });
  }

  function throttle() {
    generation++;
    successes = 0;
    recoveryLimit = limit = 1;
  }

  function observe(header, started, single) {
    const advertised = /^[1-5]$/.test(header ?? '') ? Math.min(Number(header),cap) : 1;
    // Late successes from before a downgrade or a 429 cannot reopen the gate.
    if (advertised > limit && started !== generation) return;
    if (advertised < limit || !header) generation++;
    if (single && started === generation && advertised > recoveryLimit) {
      if (++successes >= 20) {
        recoveryLimit++;
        successes = 0;
      }
    }
    limit = Math.min(advertised,recoveryLimit);
  }

  return {enqueue,observe,throttle,get limit(){return limit;},get generation(){return generation;}};
}

/**
 * The caller authorizes the guild, applicant and whitelist channel before page().
 * Reuse one instance so every task shares the search queue, source and cooldown.
 */
function createSearch({
  client,
  replyTransport,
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
  // Only the logged-in client's token is eligible, never a gateway key.
  const configured = String(env.QA_BOT_REPLY_CONCURRENCY ?? '').trim() || '5';
  const replyConcurrency = hasBot && client.token && /^[1-5]$/.test(configured) ? Number(configured) : 1;
  const limiter = replyConcurrency > 1 && createReplyLimiter({
    rest, concurrency:replyConcurrency, maxCooldownMs, cooldownError:()=>failure('COOLDOWN','bot'),
  });
  replyTransport?.bind(limiter);
  const sources = [
    { name: 'bot', config: hasBot ? '已配置' : '未配置', queue: Promise.resolve(), cooldownUntil: 0 },
    { ...remote('bules', env.QA_BULES_URL, env.QA_BULES_KEY), queue: Promise.resolve(), cooldownUntil: 0 },
    { ...remote('gateway', env.QA_GATEWAY_URL, env.QA_GATEWAY_KEY), queue: Promise.resolve(), cooldownUntil: 0 },
  ];
  for (const source of sources.slice(1)) {
    if (source.key && (source.key === env.DISCORD_TOKEN || source.key === client?.token ||
        (source.name === 'gateway' && source.key === env.QA_BULES_KEY))) {
      source.config = '配置无效';
      delete source.key;
    }
  }
  const enabled = sources.filter(source => source.config === '已配置');
  const bules = createBulesQueue(env.QA_BULES_REPLY_CONCURRENCY);
  let next = 0;
  let rotationQueue = Promise.resolve();
  let rotationCooldownUntil = 0;

  function coolDown(source, ms, shared = false) {
    const until = performance.now() + ms;
    source.cooldownUntil = Math.max(source.cooldownUntil, until);
    if (shared) rotationCooldownUntil = Math.max(rotationCooldownUntil, until);
  }

  function noteBulesLimit(source, ms, busy) {
    const until = performance.now() + ms;
    // A short, late gateway_busy reply must not relabel a longer rate limit.
    if (until >= (source.rateUntil ?? 0)) {
      source.rateUntil = until;
      source.busy = busy;
    }
    source.cooldownUntil = Math.max(source.cooldownUntil,until);
  }

  function enqueue(source, signal, task) {
    if (source === sources[1]) return bules.enqueue(signal,task);
    const pending = source.queue.then(() => {
      if (signal.aborted) throw failure('ABORTED');
      return task();
    });
    source.queue = pending.catch(() => {});
    return abortable(pending, signal);
  }

  async function botRequest(route, query, signal, shared = false) {
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([signal, controller.signal]);
    let status;
    function observe(request, response) {
      if (request.data?.signal !== requestSignal) return;
      status = response.status;
      const delay = headerDelay(response.headers);
      coolDown(sources[0], delay, shared);
      if (status === 429) {
        // Stop REST's internal 429 loop. The search queue owns the next attempt.
        coolDown(sources[0], delay || retryBaseMs, shared);
        controller.abort();
      }
    }
    const observes = typeof rest.on === 'function' && typeof rest.off === 'function';
    if (observes) rest.on('response', observe);
    try {
      const body = await abortable(rest.get(route, { query, signal: requestSignal }), requestSignal);
      return { body, code: responseCode(status, body), status };
    } catch (error) {
      return { code: responseCode(status) ?? requestCode(error, signal),
        status: status ?? error?.status,
        delay: error?.name === 'RateLimitError' && Number.isFinite(error.retryAfter)
          ? error.retryAfter : 0 };
    } finally {
      if (observes) rest.off('response', observe);
    }
  }

  async function remoteRequest(source, route, query, signal, shared = false, onQuota) {
    // A native lookup uses only the logged-in client and Discord's fixed
    // origin. The two configurable origins only ever see their own keys.
    const native = source === sources[0];
    const generation = bules.generation;
    const url = new URL(`/api/v10${route}`, native ? 'https://discord.com' : source.origin);
    if (query) url.search = query.toString();
    let response;
    try {
      response = await abortable(fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bot ${native ? client.token : source.key}`, Accept: 'application/json',
          ...(native ? {'User-Agent':'DiscordBot (https://github.com/xizikangx-ui/discord-api-bot, 1.0)'} : {}),
        },
        redirect: 'manual',
        signal,
      }), signal);
    } catch {
      return { code: 'NETWORK' };
    }
    if (native) {
      onQuota(readQuota(response));
    } else {
      const delay = headerDelay(response.headers);
      coolDown(source, delay, shared);
      if (source === sources[1] && response.status === 429) {
        bules.throttle();
        noteBulesLimit(source, delay, response.headers.get('x-proxy-error-code') === 'gateway_busy');
      }
    }
    if (response.headers.get('x-proxy-partial')?.toLowerCase() === 'true') {
      void response.body?.cancel?.().catch(() => {});
      return { code: 'PARTIAL', status: response.redirected ? undefined : response.status };
    }
    const code = response.redirected ? 'PROTOCOL' : responseCode(response.status);
    if (code && code !== 'RATE' && code !== 'INDEX') {
      void response.body?.cancel?.().catch(() => {});
      return { code, status: response.redirected ? undefined : response.status };
    }
    let body;
    try {
      body = await abortable(response.json(), signal);
    } catch {
      return { code: code ?? (signal.aborted ? 'NETWORK' : 'PROTOCOL'),
        busy:response.headers.get('x-proxy-error-code') === 'gateway_busy' };
    }
    const result = { body, code: code ?? responseCode(response.status, body) };
    if (source === sources[1] && code === 'RATE') {
      result.busy = response.headers.get('x-proxy-error-code') === 'gateway_busy' || body?.error === 'gateway_busy';
    }
    if (source === sources[1] && !result.code) {
      const header = response.headers.get('x-qa-reply-concurrency');
      result.confirm = () => bules.observe(header,generation,!query);
    }
    return result;
  }

  async function lookupThread(channelId, signal, source, shared = false) {
    if (!hasBot) throw failure('SCOPE', source.name);
    const run = () => withRetries(sources[0], signal, requestSignal =>
      botRequest(`/channels/${channelId}`, undefined, requestSignal, shared), shared);
    return source === sources[0] ? run() : enqueue(sources[0], signal, run);
  }

  async function withRetries(source, signal, request, shared = false, single = false, onRateWait) {
    const pooled = single && source === sources[1];
    // The collector opts into extended waits. Probes and page requests
    // retain their existing short retry budget.
    const recover = pooled && typeof onRateWait === 'function';
    const deadline = performance.now() + BULES_WAIT_MS;
    let attempt = 0, rateAttempts = 0;
    const limited = () => failure(source.busy ? 'REPLY_BUSY' : 'REPLY_RATE',source.name);
    const once = async admitted => {
      // Recheck after every await. A sibling can receive a 429 between
      // admission and dispatch, invalidating a previously granted slot.
      for (;;) {
        const until = shared ? Math.max(source.cooldownUntil, rotationCooldownUntil) : source.cooldownUntil;
        const remaining = Math.ceil(until - performance.now());
        if (remaining <= 0) break;
        if (recover && source.rateUntil > performance.now()) {
          if (until > deadline) throw limited();
          onRateWait({until:Date.now()+remaining, busy:source.busy});
        } else if (remaining > maxCooldownMs) throw failure('COOLDOWN', source.name);
        await sleep(remaining, undefined, {signal});
      }
      if (signal.aborted) throw failure('ABORTED');
      if (pooled && admitted !== bules.generation) return null;
      if (recover && rateAttempts && performance.now() >= deadline) throw limited();
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
      const result = await request(requestSignal);
      if (signal.aborted) throw failure('ABORTED');
      if (!result.code) return result;
      if (!['INDEX', 'RATE', 'NETWORK', 'SERVER'].includes(result.code)) throw failure(result.code, source.name);
      if (recover && result.code === 'RATE') {
        // A short busy/429 burst must not consume the network error budget.
        // Respect the full server delay, capping only our own backoff.
        const backoff = Math.min(30_000, retryBaseMs * 2 ** rateAttempts);
        noteBulesLimit(source, Math.max(seconds(result.body?.retry_after) ?? 0, backoff), result.busy);
        if (++rateAttempts >= BULES_RATE_ATTEMPTS || source.rateUntil > deadline) throw limited();
        return null;
      }
      coolDown(source, Math.max(seconds(result.body?.retry_after) ?? 0, result.delay ?? 0, retryBaseMs * 2 ** attempt), shared);
      if (++attempt === maxAttempts) throw failure(result.code, source.name);
      return null;
    };
    for (;;) {
      const result = pooled ? await bules.enqueue(signal,once,true) : await once();
      if (result) return result.body;
    }
  }

  async function searchPage(scope, signal, source, shared = false) {
    if (!source) throw failure('CONFIG');
    const route = `/guilds/${scope.guildId}/messages/search`;
    const query = queryFor(scope);
    if (scope.probe) query.set('limit', '1');
    try {
      let confirm;
      const body = await withRetries(source, signal, async requestSignal => {
        if (source.name === 'bot') return botRequest(route,query,requestSignal,shared);
        const result = await remoteRequest(source,route,query,requestSignal,shared);
        confirm = result.confirm;
        return result;
      }, shared);
      const page = await validatePage(body, scope, source.name,
        channelId => lookupThread(channelId, signal, source, shared));
      const { messages } = page;
      if (signal.aborted) throw failure('ABORTED');
      confirm?.();
      source.last = (scope.probe ? '自测' : '') + (messages.length ? `成功（${messages.length} 条）` : '成功（空页）');
      if (shared && messages.length && !scope.threadIds && !scope.probe) {
        next = (enabled.indexOf(source) + 1) % enabled.length;
      }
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
      verify = false, primary = false, threadIds, source: explicitSource } = input;
    if (![guildId, userId, channelId].every(value => id(value)) ||
        (before !== undefined && !id(before, true)) || (after !== undefined && !id(after, true)) ||
        (before !== undefined && after !== undefined && BigInt(after) >= BigInt(before)) ||
        ((primary || verify) && !hasBot) ||
        (explicitSource !== undefined && (!LABELS[explicitSource] || (primary && explicitSource !== 'bot'))) ||
        (threadIds && ((!primary && explicitSource !== 'bot') || !Array.isArray(threadIds) || !threadIds.length || threadIds.length > 50 ||
          !threadIds.every(value => id(value)))) || !(signal instanceof AbortSignal)) {
      throw failure('INPUT');
    }
    if (signal.aborted) throw failure('ABORTED');
    if (explicitSource !== undefined) {
      const target = enabled.find(s => s.name === explicitSource);
      if (!target) throw failure('CONFIG', explicitSource);
      const result = await enqueue(target, signal, () =>
        searchPage({ guildId, userId, channelId, before, after, verify, threadIds }, signal, target, false));
      if (verify && !result.messages.length && !result.cursor && target.name !== 'bot') {
        return enqueue(sources[0], signal, () =>
          searchPage({ guildId, userId, channelId, before, after, verify, primary: true }, signal, sources[0], false));
      }
      return result;
    }
    const pending = rotationQueue.then(async () => {
      if (signal.aborted) throw failure('ABORTED');
      const target = primary ? sources[0] : enabled[next];
      if (!target) throw failure('CONFIG');
      const result = await enqueue(target, signal, () =>
        searchPage({ guildId, userId, channelId, before, after, verify, primary, threadIds }, signal, target, true));
      if (verify && !result.messages.length && !result.cursor && target.name !== 'bot') {
        return enqueue(sources[0], signal, () =>
          searchPage({ guildId, userId, channelId, before, after, verify, primary: true }, signal, sources[0], true));
      }
      return result;
    });
    rotationQueue = pending.catch(() => {});
    return abortable(pending, signal);
  }

  // Queue and retry waits do not consume the per-attempt HTTP timeout.
  async function nativeMessage(route, scope, signal) {
    for (let attempt=0; attempt<maxAttempts; attempt++) {
      const slot = await limiter.acquire(scope.channelId,signal);
      let quota = {delay:0};
      try {
        signal.throwIfAborted();
        const requestSignal = AbortSignal.any([signal,AbortSignal.timeout(requestTimeoutMs)]);
        const result = await remoteRequest(sources[0],route,undefined,requestSignal,false,headers=>{
          quota = headers;
          slot.observe(quota);
          if (quota.global && quota.limited) coolDown(sources[0],quota.delay);
        });
        signal.throwIfAborted();
        if (result.status === 404) return null;
        if (!result.code) return validateMessage(result.body,scope,'bot');
        if (!['RATE','NETWORK','SERVER','INDEX'].includes(result.code)) throw failure(result.code,'bot');
        quota.delay = Math.max(quota.delay,seconds(result.body?.retry_after) ?? 0,retryBaseMs * 2 ** attempt);
        if (quota.limited && !quota.delay) quota.delay = 1000;
        if (quota.limited && (quota.global || result.body?.global === true)) {
          quota.global = true;
          coolDown(sources[0],quota.delay);
        }
        if (attempt+1 === maxAttempts) throw failure(result.code,'bot');
      } finally {
        slot.release(quota);
      }
    }
  }

  // The caller authorizes the channel or thread before looking up its message.
  async function message(input) {
    if (!object(input)) throw failure('INPUT');
    const { guildId, channelId, messageId, source, signal = new AbortController().signal } = input;
    if (![guildId, channelId, messageId].every(value => id(value)) ||
        typeof source !== 'string' || !Object.hasOwn(LABELS, source) || !(signal instanceof AbortSignal)) {
      throw failure('INPUT');
    }
    if (signal.aborted) throw failure('ABORTED');
    const target = enabled.find(candidate => candidate.name === source);
    if (!target) throw failure('CONFIG', source);
    const route = `/channels/${channelId}/messages/${messageId}`;
    try {
      if (source === 'bot' && limiter) {
        return await nativeMessage(route,{guildId,channelId,messageId},signal);
      }
      const read = () => withRetries(target, signal, async requestSignal => {
        const result = source === 'bot'
          ? await botRequest(route, undefined, requestSignal)
          : await remoteRequest(target, route, undefined, requestSignal);
        if (result.status === 404) return { body: null };
        if (result.status === 401 || result.status === 403) return { code: 'AUTH' };
        if (result.code) return result;
        const body = validateMessage(result.body, { guildId, channelId, messageId }, source);
        result.confirm?.();
        return { body };
      }, false, true, input.onRateWait);
      return await (source === 'bules' ? read() : enqueue(target,signal,read));
    } catch (error) {
      const reason = signal.aborted ? 'ABORTED' : Object.keys(REASONS).find(
        code => error?.code === `QA_SEARCH_${code}`,
      ) ?? 'PROTOCOL';
      throw failure(reason, source);
    }
  }

  // Probe a single public boundary snowflake on the primary Bot route without
  // mutating rotation state or returning private-thread message IDs.
  async function boundary(input) {
    if (!object(input)) throw failure('INPUT');
    const { guildId, userId, channelId, before, after, offset = 0, order = 'desc',
      signal = new AbortController().signal } = input;
    if (!hasBot || ![guildId, userId, channelId].every(value => id(value)) ||
        (before !== undefined && !id(before, true)) || (after !== undefined && !id(after, true)) ||
        (before !== undefined && after !== undefined && BigInt(after) >= BigInt(before)) ||
        !Number.isInteger(offset) || offset < 0 || offset > 9975 ||
        !['asc', 'desc'].includes(order) || !(signal instanceof AbortSignal)) {
      throw failure('INPUT');
    }
    if (signal.aborted) throw failure('ABORTED');
    return enqueue(sources[0], signal, async () => {
      const scope = { guildId, userId, channelId, before, after, verify: true, probe: true, offset, order };
      const route = `/guilds/${guildId}/messages/search`;
      const query = queryFor(scope);
      query.set('limit', '1');
      try {
        const body = await withRetries(sources[0], signal, requestSignal =>
          botRequest(route, query, requestSignal, false), false);
        const validated = await validatePage(body, scope, 'bot',
          cid => lookupThread(cid, signal, sources[0], false));
        if (signal.aborted) throw failure('ABORTED');
        return {
          id: validated.messages[0]?.id ?? null,
          excluded: !!validated.cursor,
          total: body.total_results,
        };
      } catch (error) {
        const reason = signal.aborted ? 'ABORTED' : Object.keys(REASONS).find(
          code => error?.code === `QA_SEARCH_${code}`,
        ) ?? 'PROTOCOL';
        throw failure(reason, 'bot');
      }
    });
  }

  // Check each configured route independently, sharing the collection queue
  // and cooldown. Never advance pagination or expose the returned message.
  async function probe({ guildId, userId, channelId }) {
    if (![guildId, userId, channelId].every(value => id(value))) throw failure('INPUT');
    const signal = AbortSignal.timeout(90_000);
    const pending = rotationQueue.then(async () => {
      for (const source of enabled) {
        signal.throwIfAborted();
        try {
          await enqueue(source, signal, () =>
            searchPage({ guildId, userId, channelId, probe:true }, signal, source, true));
        } catch (error) {
          if (signal.aborted || !error.code?.startsWith('QA_SEARCH_')) throw error;
          // searchPage recorded the sanitized reason for this source.
        }
      }
      return status();
    });
    rotationQueue = pending.catch(() => {});
    return abortable(pending, signal);
  }

  function status() {
    return sources.map(source => `${LABELS[source.name]}：${source.config}，上次${source.last ?? '未调用'}`)
      .join('\n');
  }

  return { page, message, boundary, probe, status, replyConcurrency,
    get bulesReplyConcurrency() { return bules.limit; },
    sources: () => enabled.map(source => source.name) };
}

module.exports = { createSearch, createReplyTransport, abortable, embeddedReply, replyIdFor };
