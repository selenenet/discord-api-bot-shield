'use strict';
const { abortable } = require('./search');

const DEPTH = 3;
const validId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) &&
  BigInt(value) <= 18446744073709551615n;

// A forward, thread starter or cross-channel reference is not a reply chain.
function replyIdFor(message, guildId) {
  const ref = message.message_reference;
  if (!ref || (message.type !== undefined && message.type !== 19) ||
      (ref.type !== undefined && ref.type !== 0) ||
      (ref.guild_id !== undefined && ref.guild_id !== guildId) ||
      (ref.channel_id !== undefined && ref.channel_id !== message.channel_id) ||
      !validId(ref.message_id) || ref.message_id === message.id) return null;
  return ref.message_id;
}

const key = (channel, id) => channel + '/' + id;

// Each layer is deduplicated before dispatch. Keep each source serial and
// drain all workers before returning control to the job's cancellation path.
async function collectReplies({ job, messages, store, search, guildId, signal, canRead, onProgress }) {
  const roots = messages.filter(m => validId(m.replyId));
  if (!roots.length) return;
  const parents = new Set(job.scopes.map(s=>s.channelId));
  const permissions = new Map();
  const sources = search.sources();
  const controller = new AbortController();
  const requestSignal = AbortSignal.any([signal,controller.signal]);
  const progress = job.replies = { level:0, total:0, resolved:0, missing:0 };
  async function allowed({channelId,parentId}) {
    const channel = key(parentId,channelId);
    if (!permissions.has(channel)) {
      permissions.set(channel,parents.has(parentId) && validId(channelId) &&
        abortable(Promise.resolve(canRead(channelId,parentId)),requestSignal));
    }
    const ok = await permissions.get(channel);
    requestSignal.throwIfAborted();
    return ok;
  }
  async function distribute(work, processItem) {
    let firstError;
    const run = async (source, index) => {
      try {
        for (let i=index; i<work.length; i+=sources.length) {
          requestSignal.throwIfAborted();
          await processItem(work[i],source);
          onProgress();
        }
      } catch (error) {
        firstError ??= error;
        controller.abort();
      }
    };
    await Promise.all(sources.map(run));
    signal.throwIfAborted();
    if (firstError) throw firstError;
  }
  async function fetchOriginal({channelId,id},source) {
    const result = await search.message({guildId,channelId,messageId:id,source,signal:requestSignal});
    requestSignal.throwIfAborted();
    return result;
  }

  // Older cache entries have no reference type. Verify the root before
  // following it, so a forward cannot be expanded as a reply after upgrade.
  await distribute(roots.filter(m=>!m.replyChecked),async (root,source)=>{
    if (!await allowed(root)) {
      root.replyId = null;
      return;
    }
    const original = await fetchOriginal(root,source);
    root.replyId = original?.author.id === job.userId ? replyIdFor(original,guildId) : null;
    store.checkReference(job,root);
  });
  const cache = new Map();
  for (const m of store.replies(job)) cache.set(key(m.channelId,m.id), m);
  for (const m of messages) cache.set(key(m.channelId,m.id), {
    id:m.id, content:m.content, applicant:true, replyId:m.replyId,
  });
  const used = new Set();
  let frontier = roots.filter(m=>m.replyId).map(root=>({root, id:root.replyId, seen:new Set([root.id])}));
  for (let level=1; level<=DEPTH && frontier.length; level++) {
    signal.throwIfAborted();
    progress.level = level;
    const targets = new Map();
    for (const {root,id} of frontier) {
      const k = key(root.channelId,id);
      if (!used.has(k)) targets.set(k, {channelId:root.channelId,parentId:root.parentId,id});
      used.add(k);
    }
    progress.total += targets.size;
    onProgress();
    await distribute([...targets],async ([k,target],source)=>{
      if (!await allowed(target)) cache.set(k,null);
      if (!cache.has(k)) {
        const m = await fetchOriginal(target,source);
        const reply = m && { id:target.id, channelId:target.channelId, content:m.content,
          applicant:m.author.id===job.userId, replyId:replyIdFor(m,guildId) };
        if (reply) store.saveReply(job,reply);
        cache.set(k,reply);
      }
      if (!cache.get(k)) progress.missing++;
      progress.resolved++;
    });
    const next = [];
    for (const entry of frontier) {
      const {root,id,seen} = entry;
      const reply = cache.get(key(root.channelId,id));
      (root.context ??= []).push(reply ? {id,applicant:reply.applicant,content:reply.content} : {id,unavailable:true});
      seen.add(id);
      if (validId(reply?.replyId) && !seen.has(reply.replyId)) {
        entry.id = reply.replyId;
        next.push(entry);
      }
    }
    frontier = next;
  }
}

module.exports = { collectReplies, replyIdFor };
