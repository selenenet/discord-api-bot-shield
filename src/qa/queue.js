'use strict';

const { randomBytes } = require('node:crypto');
const { Notice } = require('./delivery');
const { access, ID } = require('./application');
const { supplement } = require('./threads');
const { collectReplies, captureReplies } = require('./replies');

const busy = j => j.state === 'queued' || j.state === 'running';
const SHARD_PAGE_SIZE = 25;
const MAX_OFFSET = 9975;

function alignCut(raw, lower, upper) {
  if ((upper >> 22n) - (lower >> 22n) >= 2n) {
    let aligned = (raw >> 22n) << 22n;
    if (aligned <= lower + 1n) aligned = ((lower >> 22n) + 1n) << 22n;
    if (aligned > lower + 1n && aligned < upper) return aligned;
    return null;
  }
  return raw > lower + 1n && raw < upper ? raw : null;
}

function buildShards(sources, lower, upper, rawCuts, after) {
  const unique = new Set();
  for (const raw of rawCuts) {
    const cut = alignCut(raw, lower, upper);
    if (cut !== null) unique.add(cut);
  }
  const cuts = [...unique].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)).slice(0, sources.length - 1);
  if (!cuts.length) return null;
  const bounds = [upper, ...cuts, lower];
  return Array.from({ length: cuts.length + 1 }, (_, i) => ({
    id: i,
    source: sources[i],
    before: String(bounds[i]),
    after: i < cuts.length ? String(bounds[i + 1] - 1n) : after,
    done: false,
    received: 0,
  }));
}

function createQueue({ store, search, delivery, guild, owner }) {
  const { jobs, config, save } = store;
  let worker, current, stopping = false;
  for (const j of jobs) {
    if (j.state === 'running') j.state = 'queued';
  }

  function matchesScope(job) {
    return job.review === config.review && job.source === config.source &&
      job.scopes.map(s => s.channelId).join() === config.channels.join();
  }
  async function getActor(job) {
    if (!job.actorId) return;
    const member = await guild.members.fetch({ user: job.actorId, force: true });
    if (!access(config, owner, { user: member.user, member })) throw new Notice('操作者已无盾构权限。');
    return member;
  }
  async function planShards(job, scope, signal) {
    const sources = typeof search.sources === 'function' ? search.sources() : [];
    if (sources.length < 2 || typeof search.boundary !== 'function' ||
        scope.primaryOnly || scope.directCursor || !scope.before) return false;
    const remaining = Math.max(0, (scope.expected ?? 0) - (scope.received ?? 0));
    const shardCount = Math.min(sources.length, Math.ceil(remaining / SHARD_PAGE_SIZE));
    if (shardCount < 2) return false;
    const lower = scope.after ? BigInt(scope.after) : 0n;
    const upper = BigInt(scope.before);
    if (upper - lower < BigInt(shardCount * 2)) return false;

    const rawCuts = [];
    const maxProbeOffset = Math.floor((remaining * (shardCount - 1)) / shardCount);
    if (maxProbeOffset <= MAX_OFFSET) {
      for (let k = 1; k < shardCount; k++) {
        signal.throwIfAborted();
        const offset = Math.floor((remaining * k) / shardCount);
        if (offset < 1 || offset > MAX_OFFSET) continue;
        const probe = await search.boundary({
          guildId: guild.id, userId: job.userId, channelId: scope.channelId,
          before: scope.before, after: scope.after, offset, order: 'desc', signal,
        });
        signal.throwIfAborted();
        if (probe.id) rawCuts.push(BigInt(probe.id));
      }
    }
    if (!rawCuts.length) {
      signal.throwIfAborted();
      const oldest = await search.boundary({
        guildId: guild.id, userId: job.userId, channelId: scope.channelId,
        before: scope.before, after: scope.after, order: 'asc', signal,
      });
      signal.throwIfAborted();
      if (!oldest.id) return false;
      const floor = BigInt(oldest.id);
      if (floor < upper) {
        const span = upper - floor;
        for (let k = 1; k < shardCount; k++) {
          rawCuts.push(floor + (span * BigInt(k)) / BigInt(shardCount));
        }
      }
    }
    const shards = buildShards(sources, lower, upper, rawCuts, scope.after);
    if (!shards) return false;
    const next = structuredClone(job);
    next.scopes[next.index].shards = shards;
    save(next);
    Object.assign(job, next);
    return true;
  }

  async function runShards(job, signal, maybeUpdate, pages) {
    const scopeIndex = job.index;
    const channelId = job.scopes[scopeIndex].channelId;
    const shardIds = job.scopes[scopeIndex].shards.filter(s => !s.done).map(s => s.id);
    if (!shardIds.length) return;
    const shardController = new AbortController();
    const shardSignal = AbortSignal.any([signal, shardController.signal]);
    let firstError;
    const runOne = async shardId => {
      try {
        for (;;) {
          shardSignal.throwIfAborted();
          const shard = job.scopes[scopeIndex]?.shards?.find(s => s.id === shardId);
          if (!shard || shard.done) break;
          const page = await pages.page({
            guildId: guild.id,
            userId: job.userId,
            channelId,
            before: shard.before,
            after: shard.after,
            signal: shardSignal,
            verify: true,
            source: shard.directCursor ? 'bot' : shard.source,
          });
          shardSignal.throwIfAborted();
          store.saveShardPage(job, shardId, page.messages, channelId, page);
          maybeUpdate();
        }
      } catch (error) {
        if (!firstError || (firstError.code === 'QA_SEARCH_ABORTED' && error.code !== 'QA_SEARCH_ABORTED')) {
          firstError = error;
        }
        shardController.abort();
      }
    };
    await Promise.all(shardIds.map(runOne));
    signal.throwIfAborted();
    if (firstError) throw firstError;
  }

  async function run(job) {
    const controller = new AbortController();
    current = { job, controller };
    const { signal } = controller;
    // Count active collection time across attempts, excluding queue and pause time.
    const started = performance.now();
    const carried = job.elapsedMs ?? 0;
    const elapsed = () => carried + Math.floor(performance.now() - started);
    let reportTarget;
    let collected = false;
    job.state = 'running';
    delete job.replies;
    save(job);
    let updatePromise = Promise.resolve();
    try {
      if (!matchesScope(job)) throw new Notice('频道配置已变化，请重新采集。');
      const actor = await getActor(job);
      signal.throwIfAborted();
      await delivery.begin(job, actor, signal);
      const pages = captureReplies(search,guild.id,!job.refreshReplies);
      let last = Date.now();
      let lastWaitNotice = -Infinity;
      let updating = false;
      const maybeUpdate = () => {
        const now = Date.now();
        const showWait = job.replies?.bulesWait?.until - now >= 5000 && now - lastWaitNotice >= 30000;
        if (updating || (!showWait && now - last <= 30000)) return;
        updating = true;
        last = now;
        if (showWait) lastWaitNotice = now;
        job.elapsedMs = elapsed();
        save(job);
        updatePromise = delivery.update(job).catch(() => {}).finally(() => { updating = false; });
      };
      while (job.index < job.scopes.length) {
        signal.throwIfAborted();
        const scope = job.scopes[job.index];
        if (scope.shards?.length) {
          await runShards(job, signal, maybeUpdate, pages);
          await updatePromise;
          signal.throwIfAborted();
          const refreshed = job.scopes[job.index];
          if (refreshed.received < refreshed.expected && !refreshed.primaryOnly) {
            Object.assign(refreshed, { before: undefined, expected: undefined, received: 0, primaryOnly: true });
            delete refreshed.shards;
            save(job);
            continue;
          }
          if (refreshed.received < refreshed.expected) job.notice = '索引总数有变化，仅展示本次可检索的记录。';
          await supplement({ job, scope: refreshed, guild, store, search:pages, signal });
          signal.throwIfAborted();
          store.completeScope(job);
          continue;
        }
        const { channelId, before, after } = scope;
        const firstPage = !before;
        const page = await pages.page({ guildId: guild.id, userId: job.userId, channelId, before, after, signal,
          verify:true, primary:firstPage || !!scope.primaryOnly || !!scope.directCursor });
        signal.throwIfAborted();
        if (!page.messages.length && !page.cursor) {
          if (scope.received < scope.expected && !scope.primaryOnly) {
            // Reconcile discrepant indexes from the original lower bound.
            Object.assign(scope, {before:undefined, expected:undefined, received:0, primaryOnly:true});
            save(job);
            continue;
          }
          if (scope.received < scope.expected) job.notice = '索引总数有变化，仅展示本次可检索的记录。';
          await supplement({ job, scope, guild, store, search:pages, signal });
          signal.throwIfAborted();
        }
        store.savePage(job, page.messages, channelId, page);
        if (firstPage && (page.messages.length || page.cursor)) {
          await planShards(job, job.scopes[job.index], signal);
        }
        maybeUpdate();
      }
      await updatePromise;
      signal.throwIfAborted();
      const messages = store.records(job);
      const reader = await getActor(job);
      const parents = new Map();
      await collectReplies({
        job, messages, store, search, guildId:guild.id, signal, hints:pages.hints,
        canRead:(channelId,parentId)=>delivery.canReadReplies(channelId,parentId,reader,parents),
        onProgress:maybeUpdate,
      });
      await updatePromise;
      signal.throwIfAborted();
      job.elapsedMs = elapsed();
      collected = true;
      reportTarget = await delivery.publish(job, signal, job.replies ? await getActor(job) : reader, messages);
      signal.throwIfAborted();
      delete job.refreshReplies;
      job.state = 'done';
    } catch (error) {
      if (!collected) job.elapsedMs = elapsed();
      await updatePromise;
      if (!signal.aborted) {
        job.state = 'failed';
        job.notice = error instanceof Notice || String(error.code).startsWith('QA_SEARCH_') ?
          error.message : '请检查网关、频道权限及本地存储，修复后可续采。';
        console.warn('盾构任务失败', job.id, error.name, Number(error.code) || '');
      } else if (stopping && job.state === 'running') {
        job.state = 'queued';
      }
      if (!stopping) await delivery.update(job).catch(() => {});
    } finally {
      current = null;
      save(job);
    }
    // The report is already delivered and committed. A stale progress post
    // must never turn that success into a failed job or trigger a repost.
    if (job.state === 'done' && reportTarget) {
      await delivery.finishProgress(job, reportTarget).catch(() => {});
    }
  }
  function wake() {
    if (worker || stopping) return;
    worker = Promise.resolve().then(async () => {
      let job;
      while (!stopping && (job = jobs.find(j => j.state === 'queued'))) await run(job);
    }).catch(() => {
      stopping = true;
      console.error('盾构队列已暂停，请检查持久化存储。');
    }).finally(() => {
      worker = undefined;
      if (!stopping && jobs.some(j => j.state === 'queued')) wake();
    });
  }
  function add(app, actorId) {
    if (stopping) throw new Notice('队列暂停，请检查本地存储。');
    const job = {
      id: randomBytes(8).toString('hex'), ...app, actorId,
      review: config.review, source: config.source, posts: [],
      scopes: config.channels.map(channelId => ({ channelId })),
      index: 0, count: 0, state: 'queued', created: Date.now(),
    };
    save(job);
    jobs.push(job);
    wake();
    return job;
  }
  function manual(userId, actorId) {
    if (!ID.test(userId)) throw new Notice('申请人 ID 无效。');
    if (jobs.some(j => busy(j) && j.userId === userId)) throw new Notice('申请人已有进行中的任务。');
    return add({ userId, applicationId: 'manual-' + randomBytes(5).toString('hex'), decision: '手动采集' }, actorId);
  }
  function cancel(job) {
    if (!busy(job)) throw new Notice('该任务已停止。');
    job.state = 'cancelled';
    if (job === current?.job) current.controller.abort();
    save(job);
  }
  function resume(job, actorId) {
    if (stopping || busy(job) || current?.job === job) throw new Notice('当前无法更新，请刷新。');
    if (job.messageId && job.decision !== '待审核') throw new Notice('原申请已结束。');
    if (!matchesScope(job)) throw new Notice('频道已修改，请使用手动采集。');
    if (job.state === 'done') {
      // An explicit refresh must not republish a deleted third-party answer.
      // Failed/interrupted runs keep their checkpoints instead.
      store.clearReplies(job);
      job.refreshReplies = true;
      job.index = 0;
      delete job.elapsedMs;
      // Start a new report generation only on an explicit incremental run.
      // Older jobs used the progress post itself as the completed report.
      job.previousReportId = job.reportId || job.posts[0];
      job.posts = job.reportId ? job.posts.slice(0, 1) : [];
      delete job.reportId;
      delete job.retired;
    }
    job.state = 'queued';
    job.actorId = actorId;
    job.notice = '';
    save(job);
    wake();
  }
  async function accept(app) {
    const job = jobs.find(j => j.messageId && (j.messageId === app.messageId || j.applicationId === app.applicationId));
    if (!job) {
      if (config.auto && app.decision === '待审核') return add(app);
      return;
    }
    if (!matchesScope(job) || job.messageId !== app.messageId || job.userId !== app.userId || job.roleId !== app.roleId ||
        job.decision === app.decision || app.decision === '待审核') return;
    job.decision = app.decision;
    if (busy(job)) cancel(job);
    else save(job);
    if (current?.job !== job) await delivery.update(job);
  }
  async function stop() {
    stopping = true;
    current?.controller.abort();
    await worker;
  }
  return { wake, manual, cancel, resume, accept, stop, idle: () => worker };
}

module.exports = { createQueue, busy };
