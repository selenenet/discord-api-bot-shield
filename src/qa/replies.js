'use strict';
const { abortable, embeddedReply, replyIdFor } = require('./search');

const DEPTH = 3;
const HINT_TTL_MS = 5 * 60 * 1000;
const validId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) &&
  BigInt(value) <= 18446744073709551615n;

const key = (channel, id) => channel + '/' + id;

// Keep only this run's candidates in memory. A hit isn't a cache entry
// until the traversal reaches it and authorizes its channel.
function rememberReply(hints, message, guildId) {
  if (message.referenced_message === null) {
    const id = replyIdFor(message,guildId);
    if (id) hints.delete(key(message.channel_id,id));
    return;
  }
  const reply = embeddedReply(message,guildId);
  if (reply) hints.set(key(reply.channel_id,reply.id),{reply,at:performance.now()});
}

function captureReplies(search, guildId, enabled = true) {
  const hints = new Map();
  async function page(input) {
    const result = await search.page(input);
    if (enabled) for (const message of result.messages) rememberReply(hints,message,guildId);
    return result;
  }
  return { page, hints };
}

// Mix channels so a busy thread does not occupy every worker while another
// channel has credits. Keep the order within each channel intact.
function interleaveChannels(work, channelOf) {
  const counts = new Map(), rounds = [];
  for (const item of work) {
    const channel = channelOf(item);
    const n = counts.get(channel) || 0;
    counts.set(channel,n+1);
    (rounds[n] ??= []).push(item);
  }
  return rounds.flat();
}

// Each layer is deduplicated before dispatch. Drain all workers before
// returning control to the job's cancellation path.
async function collectReplies({ job, messages, store, search, guildId, signal, canRead, onProgress, hints=new Map() }) {
  const roots = messages.filter(m => validId(m.replyId));
  if (!roots.length) return;
  const parents = new Set(job.scopes.map(s=>s.channelId));
  const permissions = new Map();
  const sources = search.sources();
  const workers = [...sources];
  if (sources.includes('bot')) {
    for (let i=1; i<(search.replyConcurrency ?? 1); i++) workers.push('bot');
  }
  const controller = new AbortController();
  const requestSignal = AbortSignal.any([signal,controller.signal]);
  const progress = job.replies = {
    level:0, total:0, resolved:0, missing:0, cached:0, embedded:0,
    lookups:Object.fromEntries(sources.map(source=>[source,0])),
  };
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
  async function distribute(items, channelOf, processItem) {
    if (!items.length) return;
    const lanes = [...workers];
    let bulesCount = sources.includes('bules') ? search.bulesReplyConcurrency ?? 1 : 0;
    for (let i=1; i<bulesCount; i++) lanes.push('bules');
    const work = lanes.length > sources.length ? interleaveChannels(items,channelOf) : items;
    let firstError;
    // Claim only unstarted items. Once claimed, all waits and retries
    // belong to that same source. No duplicate work on slow responses.
    let cursor = 0;
    const pending = [];
    const run = async source => {
      try {
        while (cursor < work.length) {
          requestSignal.throwIfAborted();
          await processItem(work[cursor++],source);
          onProgress();
          // A resume can start without a search page. Let the first validated
          // Bules read open more lanes in this layer, even on a one-layer job.
          if (source === 'bules') {
            const limit = search.bulesReplyConcurrency ?? 1;
            if (bulesCount > limit) {
              bulesCount--;
              return;
            }
            while (bulesCount < limit && cursor < work.length && !requestSignal.aborted) {
              bulesCount++;
              pending.push(run(source));
            }
          }
        }
      } catch (error) {
        firstError ??= error;
        controller.abort();
      }
    };
    for (const source of lanes.slice(0,work.length)) pending.push(run(source));
    // Workers catch their own errors. Re-read length to drain later additions.
    for (let i=0; i<pending.length; i++) await pending[i];
    signal.throwIfAborted();
    if (firstError) throw firstError;
  }
  async function fetchOriginal({channelId,id},source) {
    const result = await search.message({
      guildId,channelId,messageId:id,source,signal:requestSignal,
      onRateWait(wait) {
        if (requestSignal.aborted || source !== 'bules') return;
        progress.bulesWait = wait;
        onProgress();
      },
    });
    requestSignal.throwIfAborted();
    progress.lookups[source]++;
    return result;
  }

  // Older cache entries have no reference type. Verify the root before
  // following it, so a forward cannot be expanded as a reply after upgrade.
  await distribute(roots.filter(m=>!m.replyChecked),m=>m.channelId,async (root,source)=>{
    if (!await allowed(root)) {
      root.replyId = null;
      return;
    }
    const original = await fetchOriginal(root,source);
    if (!job.refreshReplies && original?.author.id === job.userId) rememberReply(hints,original,guildId);
    root.replyId = original?.author.id === job.userId ? replyIdFor(original,guildId) : null;
    store.checkReference(job,root);
  });
  const cache = new Map();
  for (const m of store.replies(job)) cache.set(key(m.channelId,m.id), m);
  for (const m of messages) cache.set(key(m.channelId,m.id), {
    id:m.id, content:m.content, applicant:true, replyId:m.replyId,
  });
  const used = new Set();
  const pending = [];
  function flush() {
    if (!pending.length) return;
    store.saveReplies(job,pending);
    pending.length = 0;
  }
  let frontier = roots.filter(m=>m.replyId).map(root=>({root, id:root.replyId, seen:new Set([root.id])}));
  for (let level=1; level<=DEPTH && frontier.length; level++) {
    signal.throwIfAborted();
    progress.level = level;
    progress.rate = 0;
    const targets = new Map();
    for (const {root,id} of frontier) {
      const k = key(root.channelId,id);
      if (!used.has(k)) targets.set(k, {channelId:root.channelId,parentId:root.parentId,id});
      used.add(k);
    }
    progress.total += targets.size;
    onProgress();
    const started = performance.now();
    const previous = progress.resolved;
    try {
      await distribute([...targets],([,target])=>target.channelId,async ([k,target],source)=>{
        if (!await allowed(target)) cache.set(k,null);
        else if (cache.has(k)) progress.cached++;
        else {
          const candidate = hints.get(k);
          const hint = !job.refreshReplies && candidate && performance.now()-candidate.at < HINT_TTL_MS
            ? candidate.reply : null;
          const m = hint ?? await fetchOriginal(target,source);
          requestSignal.throwIfAborted();
          if (hint) progress.embedded++;
          else if (!job.refreshReplies && m && level < DEPTH) rememberReply(hints,m,guildId);
          const reply = m && { id:target.id, channelId:target.channelId, content:m.content,
            applicant:m.author.id===job.userId, replyId:replyIdFor(m,guildId) };
          if (reply) pending.push(reply);
          cache.set(k,reply);
          if (pending.length >= 25) flush();
        }
        hints.delete(k);
        if (!cache.get(k)) progress.missing++;
        progress.resolved++;
        const elapsed = performance.now() - started;
        progress.rate = elapsed >= 1000 ? (progress.resolved - previous)*1000/elapsed : 0;
      });
    } finally {
      // Workers have settled, including on cancellation. Keep completed
      // replies for resume, never hold a SQLite transaction across awaits.
      flush();
    }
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

module.exports = { collectReplies, replyIdFor, captureReplies };
