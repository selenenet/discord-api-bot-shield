'use strict';

const { randomBytes } = require('node:crypto');
const { Notice } = require('./delivery');
const { access, ID } = require('./application');
const { supplement } = require('./threads');

const busy = j => j.state === 'queued' || j.state === 'running';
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
  async function run(job) {
    const controller = new AbortController();
    current = { job, controller };
    const { signal } = controller;
    job.state = 'running';
    save(job);
    try {
      if (!matchesScope(job)) throw new Notice('频道配置已变化，请重新采集。');
      const actor = await getActor(job);
      signal.throwIfAborted();
      await delivery.begin(job, actor, signal);
      let last = Date.now();
      while (job.index < job.scopes.length) {
        signal.throwIfAborted();
        const scope = job.scopes[job.index];
        const { channelId, before, after } = scope;
        const page = await search.page({ guildId: guild.id, userId: job.userId, channelId, before, after, signal,
          verify:true, primary:!before || !!scope.primaryOnly || !!scope.directCursor });
        signal.throwIfAborted();
        if (!page.messages.length && !page.cursor) {
          if (scope.received < scope.expected && !scope.primaryOnly) {
            // Reconcile discrepant indexes from the original lower bound.
            Object.assign(scope, {before:undefined, expected:undefined, received:0, primaryOnly:true});
            save(job);
            continue;
          }
          if (scope.received < scope.expected) job.notice = '索引总数有变化，仅展示本次可检索的记录。';
          await supplement({ job, scope, guild, store, search, signal });
          signal.throwIfAborted();
        }
        store.savePage(job, page.messages, channelId, page);
        if (Date.now() - last > 30000) {
          await delivery.update(job);
          last = Date.now();
        }
      }
      signal.throwIfAborted();
      await delivery.publish(job, signal, await getActor(job));
      signal.throwIfAborted();
      job.state = 'done';
    } catch (error) {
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
    if (job.state === 'done') job.index = 0;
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
