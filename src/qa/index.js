'use strict';
const path = require('node:path');
const { ChannelType, DefaultRestOptions, GatewayIntentBits, MessageFlags } = require('discord.js');
const { createReplyTransport, createSearch } = require('./search');
const { ID, initialConfig, parseApplication } = require('./application');
const { command, createPanel } = require('./panel');

function setup(env) {
  if (env.QA_ENABLED !== '1') return null;
  const guildId = env.QA_GUILD_ID?.trim();
  const owner = env.QA_OWNER_ID?.trim();
  if (!ID.test(guildId) || !ID.test(owner)) throw new Error('盾构需要有效的 QA_GUILD_ID 和 QA_OWNER_ID。');
  return { guildId, owner, defaults:initialConfig(env), directory:env.QA_DATA_DIR || path.resolve('data/qa'),
    replyTransport:createReplyTransport(DefaultRestOptions.makeRequest),
    intents:[GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] };
}

function createShield({ client, options, decryptLegacy }) {
  const { guildId, owner, directory } = options;
  let store, queue, panel, timer;
  let pending = Promise.resolve();
  const warn = () => console.warn('盾构消息处理失败，请检查申请区、讨论串权限及配置。');
  function start() {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) throw new Error('盾构服务器不可用');
    const { openStore } = require('./store');
    const { createDelivery } = require('./delivery');
    const { createQueue } = require('./queue');
    store = openStore({ directory, guildId, defaults:options.defaults, decryptLegacy });
    store.prune();
    const search = createSearch({ client, replyTransport:options.replyTransport });
    const delivery = createDelivery(guild, store);
    queue = createQueue({ store, guild, owner, delivery, search });
    panel = createPanel({ store, guild, owner, search, queue });
    timer = setInterval(() => {
      try { store.prune(); } catch { console.warn('盾构缓存清理失败。'); }
    }, 3600000);
    timer.unref();
    guild.channels?.fetch?.(store.config.source).then(ch => {
      if (ch?.type === ChannelType.PrivateThread && !ch.archived && !ch.joined) return ch.join?.();
    }).catch(() => {});
    queue.wake();
  }

  function receive(event, message) {
    if (!panel || message.guildId !== guildId || message.channelId !== store.config.source ||
        (message.author && message.author.id !== store.config.parliament)) return;
    pending = pending.then(async () => {
      if (!panel) return;
      // Uncached updates can omit author and fields. Never infer them from mentions.
      const full = event === 'update' && (message.partial || !message.author || !message.embeds.length)
        ? await message.fetch(true) : message;
      const app = parseApplication(full, store.config, client.guilds.cache.get(guildId));
      if (app) await queue.accept(app);
    }).catch(warn);
  }
  async function handle(i) {
    if (!(i.isChatInputCommand() && i.commandName === '盾构') && !i.customId?.startsWith('qa:')) return false;
    try {
      if (!panel || i.guildId !== guildId) await i.reply({content:'当前服务器未启用盾构。', flags:MessageFlags.Ephemeral});
      else await panel.handle(i);
    } catch { warn(); }
    return true;
  }
  async function stop() {
    clearInterval(timer);
    panel = null;
    await pending;
    await queue?.stop();
    options.replyTransport?.bind(null);
    store?.close();
  }
  return { start, receive, handle, stop };
}

module.exports = { setup, createShield, command };
