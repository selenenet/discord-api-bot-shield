'use strict';

const ID = /^[1-9]\d{16,19}$/;
const MAX_APPLICATION_ROLES = 10;
const AI_ROLE = '类脑自研答疑AI';
const VOLUNTEER_ROLE = '答疑区志愿者';
const LEGACY_VOLUNTEER_ROLE = '答疑志愿者';
function initialConfig(env) {
  const source = env.QA_SOURCE_CHANNEL_ID?.trim();
  const review = env.QA_REVIEW_CHANNEL_ID?.trim() || source;
  const parliament = env.QA_APPLICATION_BOT_ID?.trim();
  const roles = env.QA_APPLICATION_ROLE_IDS?.trim();
  const defaultRoleIds = roles ? [...new Set(roles.split(',').map(s => s.trim()))] : [];
  if (defaultRoleIds.length > MAX_APPLICATION_ROLES ||
      defaultRoleIds.some(id => !ID.test(id) || id === env.QA_GUILD_ID?.trim())) {
    throw new Error('盾构申请身份组请填写 1 至 10 个有效的本服身份组 ID，不能为全员。');
  }
  const channels = [...new Set((env.QA_CHANNEL_IDS || '').split(',').map(s => s.trim()))];
  if (![source, review, parliament, ...channels].every(id => ID.test(id)) || channels.length > 10) {
    throw new Error('请配置盾构申请 Bot、申请区、审核区和 1 至 10 个答疑父频道 ID。');
  }
  return { source, review, parliament, channels, defaultRoleIds, role:'', roleName:AI_ROLE,
    trusted:[], reviewers:[], auto:env.QA_AUTO_COLLECT === undefined || env.QA_AUTO_COLLECT === '1' };
}

// A legacy single selection may already be the volunteer role. Keep the
// pinned ID and resolve the other default until a new list is saved.
function applicationRoles(config, guild) {
  const pinned = config.applicationRoleIds?.length ? config.applicationRoleIds : [...(config.defaultRoleIds || [])];
  const names = [];
  if (!pinned.length) {
    const ai = config.roleName || AI_ROLE;
    // Only fall back to the short name if the full name is absent.
    const roleNames = new Set([...guild.roles.cache.values()].map(role => role.name));
    const volunteer = !roleNames.has(VOLUNTEER_ROLE) && roleNames.has(LEGACY_VOLUNTEER_ROLE)
      ? LEGACY_VOLUNTEER_ROLE : VOLUNTEER_ROLE;
    if (!config.role) names.push(ai, volunteer);
    else {
      pinned.push(config.role);
      const pinnedName = guild.roles.cache.get(config.role)?.name;
      names.push([VOLUNTEER_ROLE, LEGACY_VOLUNTEER_ROLE].includes(pinnedName) ? ai : volunteer);
    }
  }
  const ids = new Set();
  const unresolved = [];
  for (const id of pinned) {
    if (id !== guild.id && guild.roles.cache.has(id)) ids.add(id);
    else unresolved.push(id);
  }
  for (const name of new Set(names)) {
    const matches = [];
    for (const [id,role] of guild.roles.cache) {
      if (id !== guild.id && role.name === name) matches.push(id);
    }
    if (matches.length === 1) ids.add(matches[0]);
    else unresolved.push(name);
  }
  return { ids:[...ids], unresolved };
}

// Parse only the structured fields. A free-form reason may mention arbitrary people.
function parseApplication(message, config, guild) {
  if (message.guildId !== guild.id || message.channelId !== config.source ||
      message.author?.id !== config.parliament || !message.author.bot ||
      (message.webhookId && (message.applicationId !== config.parliament || message.webhookId !== config.parliament)) ||
      !ID.test(message.id)) return;
  const cards = message.embeds.filter(e => /身份组申请\s*[:：]/u.test(e.title || ''));
  if (cards.length !== 1) return;
  const card = cards[0];
  const field = name => {
    const matches = card.fields.filter(f => f.name.replace(/[\s*]/gu, '') === name);
    return matches.length === 1 ? matches[0].value.replace(/[*_\x60]/g, '').trim() : '';
  };
  const userId = /^<@!?(\d+)>$/.exec(field('申请人'))?.[1];
  const roleId = /^<@&(\d+)>$/.exec(field('申请身份组'))?.[1];
  if (!ID.test(userId) || !ID.test(roleId)) return;
  if (!applicationRoles(config, guild).ids.includes(roleId)) return;
  const status = field('状态');
  let decision;
  if (/已拒绝|已驳回|未通过|已否决/.test(status)) decision = '已拒绝';
  else if (/已通过|已批准/.test(status)) decision = '已通过';
  else if (/已取消|已撤回|已结束|已过期|已关闭/.test(status)) decision = '已结束';
  else if (/^(?:待审核|待审|待投票|进行中|投票中|审核中|等待审核|等待投票)$/.test(status.replace(/^[^一-鿿]+/u, '').trim())) decision = '待审核';
  else return;
  const applicationId = /申请编号\s*[:：#]?\s*([a-z0-9-]{4,64})\b/i.exec(card.footer?.text || '')?.[1] || message.id;
  return { applicationId, userId, roleId, decision, messageId: message.id };
}

function access(config, owner, interaction) {
  const id = interaction.user.id;
  if (id === owner) return 3;
  if (config.trusted.includes(id)) return 2;
  const roles = interaction.member?.roles;
  return config.reviewers.some(r => Array.isArray(roles) ? roles.includes(r) : roles?.cache?.has(r)) ? 1 : 0;
}

module.exports = { ID, initialConfig, parseApplication, access, applicationRoles, MAX_APPLICATION_ROLES };
