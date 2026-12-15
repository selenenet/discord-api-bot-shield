'use strict';

const { ChannelType } = require('discord.js');
const { createHash } = require('node:crypto');
const { renderReport } = require('./report');
const { parseApplication } = require('./application');

const noMentions = { parse: [], repliedUser: false };
const read = ['ViewChannel', 'ReadMessageHistory'];
class Notice extends Error {}
function requireAccess(channel, member, permissions) {
  if (!channel?.permissionsFor(member)?.has(permissions)) {
    throw new Notice('缺少频道访问、历史读取或投递权限，请核对设置。');
  }
}
async function resolveChannels(guild, job, actor) {
  const load = async id => {
    const channel = await guild.channels.fetch(id, {force:true});
    if (!channel || channel.guildId !== guild.id) throw new Notice('找不到本服务器内配置的频道。');
    requireAccess(channel, guild.members.me, read);
    if (actor) requireAccess(channel, actor, read);
    return channel;
  };
  const target = await load(job.review);
  if (target.type !== ChannelType.GuildText || target.permissionsFor(guild.roles.everyone)?.has('ViewChannel') !== false) {
    throw new Notice('审核区须为不对全员开放的文字频道。');
  }
  const applicant = await guild.members.fetch({user:job.userId, force:true});
  if (applicant.user.bot || target.permissionsFor(applicant)?.has('ViewChannel') !== false) {
    throw new Notice('请选择普通成员，并确保申请人不可查看审核区。');
  }
  const thread = job.messageId && job.review === job.source;
  requireAccess(target, guild.members.me, ['AttachFiles', 'SendMessages',
    ...(thread ? ['CreatePublicThreads', 'SendMessagesInThreads'] : [])]);
  for (const { channelId } of job.scopes) {
    const channel = await load(channelId);
    if (![ChannelType.GuildText, ChannelType.GuildForum, ChannelType.GuildAnnouncement].includes(channel.type)) {
      throw new Notice('答疑区仅支持文字、公告或论坛父频道。');
    }
  }
  return target;
}

function splitReports(data, limit = 8 * 1024 * 1024) {
  // Avoid constructing one enormous DOM string on the Bot's event loop.
  if (data.messages.length > 2500) {
    const parts = [];
    for (let i = 0; i < data.messages.length; i += 2500) {
      parts.push(...splitReports({ ...data, messages:data.messages.slice(i, i + 2500) }, limit));
    }
    return parts;
  }
  const html = Buffer.from(renderReport(data));
  if (html.length <= limit) return [html];
  if (data.messages.length < 2) throw new Notice('一条记录已超出附件限制。');
  const mid = Math.floor(data.messages.length / 2);
  return [data.messages.slice(0, mid), data.messages.slice(mid)]
    .flatMap(messages => splitReports({ ...data, messages }, limit));
}

const labels = { queued:'等待采集', running:'采集中', done:'采集完成', failed:'采集未完成', cancelled:'已停止' };
function summary(guild, job) {
  const link = job.messageId ? ' · [原申请](https://discord.com/channels/' + guild.id + '/' + job.source + '/' + job.messageId + ')' : '';
  return '**答疑记录 · ' + job.applicationId + '**' + link + '\n申请人 <@' + job.userId + '> · ' +
    job.decision + '\n' + labels[job.state] + ' · ' + job.count + ' 条' +
    (job.state === 'done' ? ' · 供人工审核' : ' · 暂非完整结果') +
    (job.notice ? '\n' + job.notice : '');
}

function createDelivery(guild, store) {
  async function destination(job, actor, collecting = false) {
    const target = await resolveChannels(guild, job, actor);
    if (!job.messageId) return target;
    const source = job.source === job.review ? target : await guild.channels.fetch(job.source);
    const message = await source.messages.fetch({message: job.messageId, force: true, cache: false});
    if (collecting) {
      const app = parseApplication(message, store.config, guild);
      if (!app || app.userId !== job.userId || app.roleId !== job.roleId || app.applicationId !== job.applicationId) {
        throw new Notice('原申请无法核对，请检查原消息。');
      }
      if (app.decision !== '待审核') {
        job.decision = app.decision;
        throw new Notice('原申请已结束，停止自动采集。');
      }
    }
    if (job.review !== job.source) return target;
    const thread = message.hasThread
      ? await guild.channels.fetch(job.messageId, {force:true})
      : await message.startThread({ name: '答疑盾构 · ' + job.applicationId });
    if (!thread.isThread() || thread.parentId !== target.id || thread.id !== job.messageId || thread.locked) {
      throw new Notice('申请讨论串不可用或已锁定。');
    }
    return thread;
  }

  async function write(job, target, index, content, files) {
    const payload = { content, allowedMentions: noMentions, ...(files ? { files, attachments: [] } : {}) };
    if (job.posts[index]) {
      await target.messages.edit(job.posts[index], payload);
    } else {
      const nonce = createHash('sha256').update(job.id + ':' + index).digest('hex').slice(0, 24);
      const post = await target.send({ ...payload, nonce, enforceNonce: true });
      job.posts[index] = post.id;
      store.save(job);
    }
  }
  async function update(job) {
    if (!job.posts[0]) return;
    await write(job, await destination(job), 0, summary(guild, job));
  }
  async function publish(job, signal, actor) {
    const target = await destination(job, actor, true);
    signal.throwIfAborted();
    const reports = splitReports({ guildId: guild.id, userId: job.userId,
      applicationId: job.applicationId, messages: store.records(job) });
    // One bounded file per upload. Only mark the first post complete after
    // all continuations succeeded, and reuse their IDs on retry.
    for (let step = 1; step <= reports.length; step++) {
      const i = step % reports.length;
      signal.throwIfAborted();
      const files = [{ name:'qa-' + job.applicationId + '-' + (i + 1) + '.html', attachment:reports[i] }];
      const content = i ? '答疑记录 · ' + job.applicationId : summary(guild, { ...job, state: 'done' });
      const part = reports.length > 1 ? ' · 第 ' + (i + 1) + '/' + reports.length + ' 份' : '';
      await write(job, target, i, content + part, files);
    }
  }
  async function begin(job, actor, signal) {
    const target = await destination(job, actor, true);
    signal.throwIfAborted();
    await write(job, target, 0, summary(guild, job));
  }
  return { begin, publish, update };
}

module.exports = { Notice, createDelivery, labels, resolveChannels, splitReports, summary };
