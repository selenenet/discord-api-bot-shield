'use strict';
const { performance } = require('node:perf_hooks');
const { addAbortListener } = require('node:events');

// This pool serves exactly one route: GET /channels/:channel/messages/:id.
// The channel is Discord's major parameter. Never share its available
// credits with a different channel, even when their bucket hashes match.
function createReplyLimiter({ rest, concurrency, maxCooldownMs, cooldownError }) {
  const channels = new Map();
  const waiting = [];
  let active = 0, globalUntil = 0, timer, pruneAt = 0;

  function bucketFor(channelId, now) {
    if (now >= pruneAt) {
      for (const [id,b] of channels) {
        if (!b.active && now >= Math.max(b.reset,b.blocked,b.touched+60000)) channels.delete(id);
      }
      pruneAt = now + 60000;
    }
    if (!channels.has(channelId)) {
      channels.set(channelId,{active:0,limit:1,remaining:1,reset:0,blocked:0,known:false});
    }
    const b = channels.get(channelId);
    b.touched = now;
    // Drain the previous window before recycling reservations. In particular
    // never use a late response to grant fresh credits after a 429.
    if (!b.active && now >= b.reset && now >= b.blocked) {
      b.remaining = b.limit;
      b.reset = 0;
      b.blocked = 0;
      b.recover = false;
    }
    return b;
  }

  // Account for the rest of the bot using the same discord.js global budget.
  // Small test clients without a REST manager only use the local gates.
  function sdkDelay() {
    if (!(rest.options?.globalRequestsPerSecond > 0)) return 0;
    const now = Date.now();
    if (!rest.globalReset || rest.globalReset <= now) {
      rest.globalReset = now + 1000;
      rest.globalRemaining = rest.options.globalRequestsPerSecond;
    }
    return rest.globalRemaining <= 0 ? Math.max(1,rest.globalReset-now) : 0;
  }

  function block(b, {delay,global,limited,remaining,resetMs}) {
    const now = performance.now();
    if (limited) {
      // A sublimit may expire well before the channel bucket resets. On
      // recovery probe once; late responses cannot restore the stale budget.
      b.recover = true;
      b.known = false;
      b.limit = 1;
      b.remaining = 0;
      b.reset = remaining === 0 && resetMs > 0 ? now+resetMs : 0;
    }
    if (delay > 0) {
      b.blocked = Math.max(b.blocked, now + delay);
      if (global) {
        globalUntil = Math.max(globalUntil, now + delay);
        if (rest.options?.globalRequestsPerSecond > 0) {
          rest.globalRemaining = 0;
          rest.globalReset = Math.max(rest.globalReset || 0,Date.now()+delay);
        }
      }
    }
  }

  function settle(b, info, sdk) {
    const now = performance.now();
    b.active--;
    if (!sdk) active--;
    block(b,info);
    const { limit, remaining, resetMs } = info;
    if (b.recover || !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(remaining) ||
        remaining < 0 || remaining > limit || !(resetMs > 0)) {
      if (!b.recover && b.remaining > 0) b.reset = 0;
      b.known = false;
      b.limit = 1;
      b.remaining = 0;
    } else {
      b.limit = limit;
      // First request probes the bucket. Later requests have already spent
      // their local credit at dispatch, so out-of-order headers can only lower it.
      const available = Math.max(0,Math.min(remaining,b.limit-b.active));
      b.remaining = !b.known && !b.active && !b.blocked ? available : Math.min(b.remaining,available);
      b.known = true;
      b.reset = Math.max(b.reset,now+resetMs);
    }
    pump();
  }

  function pump() {
    clearTimeout(timer);
    let wake = Infinity;
    for (let i=0; i<waiting.length;) {
      const item = waiting[i];
      if (!item.sdk && active>=concurrency) break;
      const now = performance.now();
      const b = bucketFor(item.channelId,now);
      let delay = Math.max(0,b.blocked-now,globalUntil-now,item.sdk ? 0 : sdkDelay());
      if (!b.remaining) {
        if (b.active && !delay) { i++; continue; }
        delay = Math.max(delay,b.reset-now);
      }
      if (!item.sdk && delay > maxCooldownMs) {
        waiting.splice(i,1);
        item.reject(cooldownError());
        continue;
      }
      if (delay>0 || !b.remaining || b.active>=b.limit) {
        if (delay>0) wake = Math.min(wake,delay);
        i++;
        continue;
      }
      waiting.splice(i,1);
      if (!item.sdk) active++;
      b.active++;
      b.remaining--;
      if (!item.sdk && rest.options?.globalRequestsPerSecond > 0) rest.globalRemaining--;
      item.resolve({
        // Observe a limit before waiting for a potentially slow JSON body.
        observe:info=>block(b,info),
        release:info=>settle(b,info,item.sdk),
      });
    }
    if (Number.isFinite(wake) && waiting.length) timer=setTimeout(pump,Math.min(2147483647,Math.ceil(wake)));
  }

  async function acquire(channelId,signal,sdk=false) {
    signal.throwIfAborted();
    const item = {channelId,sdk,...Promise.withResolvers()};
    // SDK traffic (including moderation) has priority over bulk reads.
    if (sdk) waiting.unshift(item);
    else waiting.push(item);
    const listener=addAbortListener(signal,()=>{
      const i=waiting.indexOf(item);
      if (i<0) return;
      waiting.splice(i,1);
      item.reject(signal.reason);
      pump();
    });
    try {
      pump();
      return await item.promise;
    } finally {
      listener[Symbol.dispose]();
    }
  }
  return {acquire};
}

module.exports = { createReplyLimiter };
