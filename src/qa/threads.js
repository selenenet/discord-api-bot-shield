'use strict';
const { ChannelType } = require('discord.js');
const { Notice } = require('./delivery');

// A parent index may include only some public threads. Check the remaining
// children explicitly, even when a different thread matched the parent.
async function supplement({ job, scope, guild, store, search, signal }) {
  const parent = guild.channels?.cache?.get(scope.channelId);
  if (!parent?.threads) return;
  const matched = new Set(scope.parentHits);
  const ids = new Set();
  function include(result) {
    for (const thread of result.threads.values()) {
      if (!matched.has(thread.id) && thread.parentId === parent.id && thread.guildId === guild.id &&
        [ChannelType.PublicThread, ChannelType.AnnouncementThread].includes(thread.type)) ids.add(thread.id);
    }
  }
  include(await guild.channels.fetchActiveThreads(false));
  const cutoff = scope.after ? Number(BigInt(scope.after) >> 22n) + 1420070400000 : 0;
  let before;
  for (;;) {
    signal.throwIfAborted();
    const result = await parent.threads.fetchArchived({type:'public', before, limit:100}, false);
    include(result);
    if (!result.hasMore) break;
    const next = Math.min(...Array.from(result.threads.values(), t => t.archiveTimestamp ?? NaN));
    if (!Number.isFinite(next) || (before && next >= before.getTime())) throw new Notice('归档帖子分页异常，请稍后续采。');
    if (next < cutoff) break;
    before = new Date(next);
  }

  const list = [...ids];
  for (let i = 0; i < list.length; i += 50) {
    const threadIds = list.slice(i, i + 50);
    let cursor;
    for (;;) {
      signal.throwIfAborted();
      const page = await search.page({guildId:guild.id, userId:job.userId, channelId:scope.channelId,
        threadIds, before:cursor, after:scope.after, primary:true, signal});
      signal.throwIfAborted();
      if (!page.messages.length) break;
      store.savePage(job, page.messages, scope.channelId, {supplement:true});
      cursor = page.messages.at(-1).id;
    }
  }
}
module.exports = { supplement };
