'use strict';

const { ChannelType, GuildPremiumTier } = require('discord.js');
const { createHash } = require('node:crypto');
const { renderReport } = require('./report');
const { parseApplication } = require('./application');

const noMentions = { parse: [], repliedUser: false };
const read = ['ViewChannel', 'ReadMessageHistory'];
const destinations = [ChannelType.GuildText, ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread];
class Notice extends Error {}
function requireAccess(channel, member, permissions) {
  if (!channel?.permissionsFor(member)?.has(permissions)) {
    throw new Notice('缺少频道访问、历史读取或投递权限，请核对设置。');
  }
}
// discord.js permissionsFor() on a private thread returns the parent's
// permissions. Actual visibility also depends on membership or ManageThreads.
async function privateAccess(thread, member) {
  const permissions = thread.permissionsFor(member);
  if (!permissions) throw new Notice('无法核实私密子区权限。');
  if (!permissions.has('ViewChannel')) return false;
  if (permissions.has('ManageThreads')) return true;
  const id = member?.id ?? member?.user?.id;
  if (!id) throw new Notice('无法核实私密子区成员。');
  try {
    const result = await thread.members.fetch({member:id, force:true, cache:false});
    if (result?.id !== id) throw new Notice('无法核实私密子区成员。');
    return true;
  } catch (error) {
    if (error.status === 404 && error.code === 10007) return false;
    throw new Notice('无法核实私密子区成员，请检查 Bot 的访问权限。');
  }
}

async function fetchChannel(guild, id) {
  try {
    const channel = await guild.channels.fetch(id, {force:true});
    if (channel?.guildId === guild.id) return channel;
  } catch (error) {
    if (error.code !== 'GuildChannelUnowned' && ![403,404].includes(error.status)) throw error;
  }
  throw new Notice('本服找不到频道 ' + id + ' 或 Bot 无权访问，请在系统设置选择本服频道。');
}

async function loadChannel(guild, id, actor) {
  const channel = await fetchChannel(guild, id);
  if (channel.isThread?.()) {
    await fetchChannel(guild, channel.parentId);
  }
  for (const member of actor ? [guild.members.me, actor] : [guild.members.me]) {
    requireAccess(channel, member, read);
    if (channel.type === ChannelType.PrivateThread && !await privateAccess(channel, member)) {
      throw new Notice('Bot 和操作者需要有权访问指定私密子区。');
    }
  }
  return channel;
}

async function loadDestination(guild, id, actor, review = false) {
  const target = await loadChannel(guild, id, actor);
  if (!destinations.includes(target.type)) throw new Notice('请选择文字频道或具体子区，论坛请填写帖子 ID。');
  if (!review) {
    if (target.type === ChannelType.PrivateThread && !target.archived && !target.joined && target.join) {
      await target.join().catch(() => {});
    }
    return target;
  }
  if (target.type !== ChannelType.PrivateThread && target.permissionsFor(guild.roles.everyone)?.has('ViewChannel') !== false) {
    throw new Notice('审核区不能对全员开放，公开子区的父频道也须限制访问。');
  }
  if (target.isThread?.() && target.locked) {
    throw new Notice('审核子区已锁定，请先解锁子区。');
  }
  requireAccess(target, guild.members.me, ['AttachFiles', target.isThread?.() ? 'SendMessagesInThreads' : 'SendMessages']);
  return target;
}

async function loadAnswerChannel(guild, id, actor) {
  const channel = await loadChannel(guild, id, actor);
  if (![ChannelType.GuildText, ChannelType.GuildForum, ChannelType.GuildAnnouncement].includes(channel.type)) {
    throw new Notice('答疑区仅支持文字、公告或论坛父频道。');
  }
  return channel;
}

async function resolveChannels(guild, job, actor) {
  const target = await loadDestination(guild, job.review, actor, true);
  const applicant = await guild.members.fetch({user:job.userId, force:true});
  if (applicant.user.bot) throw new Notice('请选择本服的普通成员，不能采集 Bot。');
  if (!target.isThread?.() && job.messageId && job.review === job.source) {
    requireAccess(target, guild.members.me, ['CreatePublicThreads', 'SendMessagesInThreads']);
  }
  for (const { channelId } of job.scopes) {
    await loadAnswerChannel(guild, channelId, actor);
  }
  return target;
}

const MiB = 1024 * 1024;
const REPORT_LIMIT = 20 * MiB;
const CREATE_LIMIT = 24 * MiB; // Leave room for the multipart body in the 25 MiB request.
const FALLBACK_LIMIT = 8 * MiB;
function splitReports(data, limit = REPORT_LIMIT) {
  const parts = [];
  limit = Math.min(limit, CREATE_LIMIT);
  function append(messages) {
    const html = Buffer.from(renderReport({...data, messages}));
    if (html.length <= limit) {
      parts.push(html);
      return;
    }
    if (messages.length < 2) throw new Notice('一条记录已超出附件限制。');
    const mid = Math.floor(messages.length / 2);
    append(messages.slice(0, mid));
    append(messages.slice(mid));
  }
  // Bound intermediate strings for very large histories. Only the rendered
  // UTF-8 size is authoritative, including escaping, CSS and signed URLs.
  let start = 0, budget = 0;
  for (const [i, message] of data.messages.entries()) {
    const bytes = 1024 + Buffer.byteLength(JSON.stringify(message) || '');
    if (i > start && budget + bytes > Math.max(REPORT_LIMIT,limit)) {
      append(data.messages.slice(start, i));
      start = i;
      budget = 0;
    }
    budget += bytes;
  }
  append(data.messages.slice(start));
  return parts;
}

const labels = { queued:'等待采集', running:'采集中', done:'采集完成', failed:'采集未完成', cancelled:'已停止' };
function replyProgress(job) {
  const r = job.replies;
  if (!r) return '';
  const running = job.state === 'running';
  const wait = running && r.bulesWait?.until > Date.now() ? r.bulesWait : null;
  const notice = wait ? '\nBules ' + (wait.busy ? '网关繁忙' : '触发限流') +
    '，<t:' + Math.ceil(wait.until/1000) + ':R>自动重试' : '';
  if (!r.level) return running ? '\n正在核对旧版引用关系' + notice : '';
  const heading = running ? '第 ' + r.level + ' 层：' + (r.level > 1 ? '累计 ' : '') : '引用原文：';
  let text = '\n' + heading + r.resolved + '/' + r.total + (r.missing ? '（' + r.missing + ' 条获取失败）' : '');
  if (running && r.lookups) {
    text += '\n复用 ' + (r.cached+r.embedded) + '，单查 ' + Object.values(r.lookups).reduce((a,b)=>a+b,0);
    if (!wait && r.rate > 0 && r.total > r.resolved) {
      const seconds = Math.ceil((r.total-r.resolved)/r.rate);
      text += '，约 ' + r.rate.toFixed(1) + ' 条/秒，还剩约 ' +
        (seconds >= 60 ? Math.ceil(seconds/60) + ' 分钟' : seconds + ' 秒');
    }
  }
  return text + notice;
}
function duration(ms) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 1) return '不到 1 秒';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const rest = seconds % 60;
  return [hours && hours + ' 小时', minutes && minutes + (rest ? ' 分' : ' 分钟'), rest && rest + ' 秒']
    .filter(Boolean).join(' ');
}
function summary(guild, job) {
  const link = job.messageId ? '（[原申请](https://discord.com/channels/' + guild.id + '/' + job.source + '/' + job.messageId + ')）' : '';
  const applicant = '<@' + job.userId + '>' + (job.roleId ? ' 申请 <@&' + job.roleId + '>' : '');
  const header = '答疑记录 ' + job.applicationId + link + ' ' + applicant + '（' + job.decision + '）';
  let status;
  if (job.state === 'running') {
    if (job.replies) status = '聊天记录已拉完（' + job.count + ' 条），正在补全引用原文';
    else if (job.count || job.index) status = '正在拉取聊天记录，已获取 ' + job.count + ' 条';
    else status = '正在启动采集…';
  } else if (job.state === 'done') {
    status = '采集完成，共 ' + job.count + ' 条记录';
    if (!job.messageId || job.decision === '待审核') status += '，可以开始审核了';
  } else {
    status = labels[job.state] + '，已获取 ' + job.count + ' 条';
  }
  const updated = job.state === 'running'
    ? '\n更新于 <t:' + Math.floor(Date.now()/1000) + ':T>，跑完会另发一条结果' : '';
  const time = job.state === 'done' && Number.isFinite(job.elapsedMs) ? '\n用时 ' + duration(job.elapsedMs) : '';
  return header + '\n\n' + status + replyProgress(job) + time + (job.notice ? '\n' + job.notice : '') + updated;
}

function createDelivery(guild, store) {
  async function canReadReplies(channelId, parentId, actor, parents = new Map()) {
    // Share in-flight checks only within this job and actor. Keep thread
    // verification independent, and always re-check on final delivery.
    function parentAccess() {
      const cached = parents.get(parentId);
      if (cached && Date.now() - cached.at < 30000) return cached.result;
      const result = loadAnswerChannel(guild,parentId,actor).catch(error=>{
        if (parents.get(parentId)?.result === result) parents.delete(parentId);
        throw error;
      });
      parents.set(parentId,{at:Date.now(),result});
      return result;
    }
    try {
      if (channelId === parentId) {
        const parent = await parentAccess();
        return parent.id === channelId && parent.type !== ChannelType.GuildForum;
      }
      const thread = await fetchChannel(guild,channelId);
      if (thread.id !== channelId || thread.parentId !== parentId ||
          ![ChannelType.PublicThread,ChannelType.AnnouncementThread].includes(thread.type)) return false;
      await parentAccess();
      requireAccess(thread,guild.members.me,read);
      if (actor) requireAccess(thread,actor,read);
      return true;
    } catch (error) {
      if (error instanceof Notice) return false;
      throw error;
    }
  }
  async function destination(job, actor, collecting = false) {
    const target = await resolveChannels(guild, job, actor);
    if (!job.messageId) return target;
    const source = job.source === job.review ? target : await loadDestination(guild, job.source, actor);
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
    if (job.review !== job.source || target.isThread?.()) return target;
    const thread = message.hasThread
      ? await guild.channels.fetch(job.messageId, {force:true})
      : await message.startThread({ name: '答疑盾构 · ' + job.applicationId });
    if (!thread.isThread() || thread.parentId !== target.id || thread.id !== job.messageId || thread.locked) {
      throw new Notice('申请讨论串不可用或已锁定。');
    }
    return thread;
  }

  async function write(job, target, index, content, files, recoverSignal) {
    const payload = { content, allowedMentions: noMentions, ...(files ? { files, attachments: [] } : {}) };
    // Slot 0 stays the progress post. The completed first volume has its
    // own ID so a retry can reuse it without replacing the progress post.
    const previous = index === 'report' ? job.reportId : job.posts[index];
    if (previous) {
      if (target.isThread?.() && target.archived && target.setArchived) await target.setArchived(false);
      try {
        await target.messages.edit(previous, payload);
        return;
      } catch (error) {
        // Recreate only on explicit operator recovery, never a status update
        // or an ambiguous error such as a timeout or a permissions failure.
        if (!recoverSignal || error.status !== 404 || error.code !== 10008) throw error;
        recoverSignal.throwIfAborted();
      }
    }
    const key = job.id + ':' + index + (job.previousReportId ? ':after:' + job.previousReportId : '') +
      (previous ? ':' + previous : '');
    const nonce = createHash('sha256').update(key).digest('hex').slice(0, 24);
    const post = await target.send({ ...payload, nonce, enforceNonce: true });
    job.postChannelId = target.id;
    if (index === 'report') job.reportId = post.id;
    else job.posts[index] = post.id;
    store.save(job);
  }
  async function update(job) {
    const report = job.state === 'done' && job.reportId;
    if (!report && !job.posts[0]) return;
    await write(job, await destination(job), report ? 'report' : 0, summary(guild, job));
  }
  async function finishProgress(job, target) {
    const progressId = job.posts[0];
    if (!progressId || !job.reportId || job.reportId === progressId || job.postChannelId !== target.id) return;
    const link = 'https://discord.com/channels/' + guild.id + '/' + target.id + '/' + job.reportId;
    const content = '已完成采集，共 ' + job.count + ' 条，耗时 ' + duration(job.elapsedMs) + '。[查看报告](' + link + ')';
    await target.messages.edit(progressId, {content, allowedMentions:noMentions});
  }
  async function upload(job, signal, actor, limit, messages) {
    const target = await destination(job, actor, true);
    signal.throwIfAborted();
    const reports = splitReports({ guildId: guild.id, userId: job.userId,
      applicationId: job.applicationId, messages }, limit);
    // Send the completion message last, after all other volumes succeeded.
    for (let step = 1; step <= reports.length; step++) {
      const i = step % reports.length;
      signal.throwIfAborted();
      const files = [{ name:'qa-' + job.applicationId + '-' + (i + 1) + '.html', attachment:reports[i] }];
      const content = i ? '答疑记录 ' + job.applicationId : summary(guild, { ...job, state: 'done' });
      const part = reports.length > 1 ? ' · 第 ' + (i + 1) + '/' + reports.length + ' 份' : '';
      await write(job, target, i || 'report', content + part, files, actor ? signal : undefined);
      if (job.retired?.includes(i)) {
        job.retired = job.retired.filter(index => index !== i);
        store.save(job);
      }
    }
    // Keep old parts intact until the replacement is accepted. A failed
    // cleanup can be retried on the next update without reposting the files.
    for (let j = reports.length; j < job.posts.length; j++) {
      if (!job.posts[j] || job.retired?.includes(j)) continue;
      signal.throwIfAborted();
      try {
        await write(job, target, j, '答疑记录已合并，请查看最新报告。', []);
      } catch (error) {
        if (error.status !== 404 || error.code !== 10008) {
          job.notice = '新版已投递，部分旧分卷未能标记为合并，请以新版为准。';
          continue;
        }
        job.posts[j] = null;
      }
      (job.retired ??= []).push(j);
      store.save(job);
    }
    return target;
  }
  async function publish(job, signal, actor, messages = store.records(job)) {
    const limits = [guild.premiumTier === GuildPremiumTier.Tier3 ? CREATE_LIMIT : REPORT_LIMIT, FALLBACK_LIMIT];
    for (const [index,limit] of limits.entries()) {
      if (job.reportLimit && limit > job.reportLimit) continue;
      try {
        return await upload(job, signal, actor, limit, messages);
      } catch (error) {
        if (!limits[index+1] || (error.status !== 413 && error.code !== 40005)) throw error;
        signal.throwIfAborted();
        job.reportLimit = limits[index+1];
        store.save(job);
      }
    }
  }
  async function begin(job, actor, signal) {
    const target = await destination(job, actor, true);
    signal.throwIfAborted();
    await write(job, target, 0, summary(guild, job), undefined, actor ? signal : undefined);
  }
  return { begin, publish, update, finishProgress, canReadReplies };
}

module.exports = { Notice, createDelivery, destinations, labels, loadAnswerChannel, loadDestination, resolveChannels, splitReports, summary, replyProgress };
