'use strict';
const { SlashCommandBuilder, MessageFlags, ComponentType: C } = require('discord.js');
const { ID, access, parseApplication, applicationRoles, MAX_APPLICATION_ROLES } = require('./application');
const { Notice, destinations, labels, loadAnswerChannel, loadDestination, replyProgress } = require('./delivery');
const { busy } = require('./queue');
const { randomBytes } = require('node:crypto');

const command = new SlashCommandBuilder().setName('盾构').setDescription('打开仅自己可见的答疑审核面板');
const channels = ids => ids.map(id => '<#' + id + '>').join('、');
const time = job => '<t:' + Math.floor(job.created / 1000) + ':R>';
const privateReply = content => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const admin = new Set(['settings', 'auto', 'source', 'review', 'channels', 'role', 'roles', 'rights', 'trust', 'untrust', 'reviewers', 'test', 'check', 'probe', 'address', 'saveaddress']);

function channelIdFrom(value, guildId) {
  const input = value.trim();
  if (ID.test(input)) return input;
  const link = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)(?:\/\d+)?\/?$/.exec(input);
  if (link && link[1] === guildId && ID.test(link[2])) return link[2];
  throw new Notice('请填写本服频道或子区的 ID、频道链接或消息链接。');
}

function createPanel({ guild, owner, store, queue, search }) {
  const { config, jobs } = store;
  let probing = false;
  const fallback = new Map();
  const getSession = uid => store.session ? store.session(uid) : fallback.get(uid);
  const setSession = (uid, token) => store.setSession ? store.setSession(uid, token) : fallback.set(uid, token);

  async function handle(i) {
    const slash = i.isChatInputCommand() && i.commandName === '盾构';
    if (!slash && !i.customId?.startsWith('qa:')) return false;
    const user = i.user.id;
    const match = !slash && /^qa:(\d+):([0-9a-f]{12}):([a-z]+)(?::([a-z0-9]+))?$/.exec(i.customId);
    const [, targetUser, token, parsedAction, arg] = match || [];
    const action = slash ? 'home' : parsedAction;
    const rank = i.guildId === guild.id ? access(config, owner, i) : 0;
    if (!rank || (!slash && (!match || targetUser !== user)) ||
        (admin.has(action) && rank < 3) || (['cancel', 'gateways'].includes(action) && rank < 2)) {
      await i.reply(privateReply('你无权使用此盾构面板或操作。'));
      return true;
    }
    const session = slash ? randomBytes(6).toString('hex') : getSession(user);
    if (!slash && session !== token) {
      await i.reply(privateReply('该盾构面板已失效，请重新使用 /盾构 打开。'));
      return true;
    }
    const prefix = 'qa:' + user + ':' + session + ':';
    const button = (name, label, style = 2) => ({ type: C.Button, custom_id:prefix + name, label, style });
    const row = (...components) => ({ type:C.ActionRow, components });
    const picker = (type, key, placeholder, extra = {}) => row({
      type, custom_id:prefix + key, placeholder, min_values:1, max_values:1, ...extra,
    });
    const back = button('home', '返回主页');
    const set = button('settings', '系统设置');
    let title = '答疑盾构', text = '', rows = [], notice = '';
    try {
      if (action === 'address') {
        await i.showModal({ custom_id:prefix + 'saveaddress', title:'填写频道或子区', components:[
          row({ type:C.TextInput, custom_id:'source', label:'申请区 ID 或链接（留空保持原值）', style:1, required:false, max_length:160 }),
          row({ type:C.TextInput, custom_id:'review', label:'审核区 ID 或链接（留空保持原值）', style:1, required:false, max_length:160 }),
        ] });
        return true;
      }
      if (action === 'test') {
        await i.showModal({ custom_id:prefix + 'check', title:'测试申请识别', components:[
          row({ type:C.TextInput, custom_id:'link', label:'申请消息链接', style:1, required:true, max_length:160 }),
        ] });
        return true;
      }
      if (!slash) await i.deferUpdate();
      if (!slash && (session !== getSession(user) || access(config, owner, i) !== rank)) {
        throw new Notice('面板或权限已变化，请重新打开。');
      }
      const values = i.values || [];
      const value = values[0];
      if (values.some(id => !ID.test(id) && action !== 'choose')) throw new Notice('选项已失效。');
      const resolveActor = () => guild.members?.fetch ? guild.members.fetch({ user, force: true }) : Promise.resolve(i.member);
      let view = action;
      let probeResult;
      if (action === 'probe') {
        if (probing || jobs.some(busy)) throw new Notice('请等当前采集或连接测试结束后再试。');
        probing = true;
        try {
          const channelId = config.channels[0];
          await loadAnswerChannel(guild, channelId, await resolveActor());
          if (session !== getSession(user) || channelId !== config.channels[0]) throw new Notice('面板或答疑区已变化，请重新打开。');
          probeResult = await search.probe({guildId:guild.id, userId:user, channelId});
          notice = '已测试 <#' + channelId + '>。空页表示接口已响应，但没有检索到你的记录。';
          view = 'gateways';
        } finally {
          probing = false;
        }
      }
      if (action === 'check') {
        const url = i.fields.getTextInputValue('link').trim();
        const parsed = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)\/?$/.exec(url);
        if (!parsed || parsed[1] !== guild.id || parsed[2] !== config.source || !ID.test(parsed[3])) {
          throw new Notice('请提供本服申请区的消息链接。');
        }
        const channel = await loadDestination(guild, config.source, await resolveActor());
        const app = parseApplication(await channel.messages.fetch({message:parsed[3], force:true}), config, guild);
        notice = app ? '识别成功 · ' + app.applicationId + ' · <@' + app.userId + '> · <@&' + app.roleId + '> · ' + app.decision + '。未启动采集。' :
          '未匹配，请核对消息来源、申请身份组、状态和消息内容权限。';
        view = 'settings';
      }
      // Persisted sessions can still have the previous single-select menu.
      if (action === 'role') {
        notice = '申请身份组已改为多选。旧选择未保存，请在新菜单中确认要监听的全部身份组。';
        view = 'settings';
      }
      if (['source','review','channels','roles','saveaddress'].includes(action)) {
        if (jobs.some(busy)) throw new Notice('请等正在采集和排队的任务结束后再修改范围。');
        if (!value && action !== 'saveaddress' && action !== 'roles') throw new Notice('请选择本服务器的频道或身份组。');
        const delta = {};
        if (action === 'roles') {
          if (!Array.isArray(i.values) || values.length > MAX_APPLICATION_ROLES ||
              values.some(id => id === guild.id || !guild.roles.cache.has(id))) {
            throw new Notice('请选择本服的申请身份组，不能选择全员。');
          }
          delta.applicationRoleIds = [...new Set(values)];
          delta.role = '';
        } else if (action === 'channels') {
          const actor = await resolveActor();
          for (const id of values) await loadAnswerChannel(guild, id, actor);
          delta.channels = values;
        } else {
          if (action === 'saveaddress') {
            for (const key of ['source','review']) {
              const input = i.fields.getTextInputValue(key).trim();
              if (input) delta[key] = channelIdFrom(input, guild.id);
            }
            if (!Object.keys(delta).length) throw new Notice('请至少填写一个频道或子区。');
          } else delta[action] = value;
          const actor = await resolveActor();
          if (delta.review) await loadDestination(guild, delta.review, actor, true);
          if (delta.source) await loadDestination(guild, delta.source, actor);
        }
        // Discord lookups can outlive this session or overlap a newly queued application.
        if (session !== getSession(user) || access(config, owner, i) !== 3 || jobs.some(busy)) {
          throw new Notice('面板或任务状态已变化，未保存设置。请刷新后重试。');
        }
        store.configure(delta);
        view = 'settings';
      }
      if (action === 'auto') {
        store.configure({ auto: !config.auto });
        view = 'settings';
      }
      if (['trust','untrust','reviewers'].includes(action)) {
        if (action === 'reviewers') {
          if (values.some(id => id === guild.id || !guild.roles.cache.has(id))) throw new Notice('不能授权全员或未知身份组。');
          store.configure({ reviewers: values });
        } else {
          if (!value || value === owner) throw new Notice('模块所有者固定保留。');
          const trusted = new Set(config.trusted);
          if (action === 'trust') trusted.add(value);
          else trusted.delete(value);
          if (trusted.size > 25) throw new Notice('最多添加 25 名信任对象。');
          store.configure({ trusted:[...trusted] });
        }
        view = 'rights';
      }
      let job;
      if (action === 'manual') {
        if (!i.members?.get(value) || i.users?.get(value)?.bot) throw new Notice('请选择本服的申请成员。');
        job = queue.manual(value, user);
        view = 'detail';
      }
      if (['detail', 'choose', 'cancel', 'resume'].includes(action)) {
        job = jobs.find(j => j.id === (action === 'choose' ? value : arg));
        if (!job) throw new Notice('没有找到此任务，可能已过期。');
        if (action === 'cancel') queue.cancel(job);
        if (action === 'resume') queue.resume(job, user);
        view = 'detail';
      }

      switch (view) {
        case 'settings': {
          const { ids, unresolved } = applicationRoles(config, guild);
          title = '监听与投递';
          text = '申请区 <#' + config.source + '> · 审核区 <#' + config.review + '>\n答疑区 ' + channels(config.channels) +
            '\n申请身份组 ' + (ids.map(id => '<@&' + id + '>').join('、') || '暂无匹配') +
            (unresolved.length ? '\n以下身份组未找到或存在重名，请手动选择 ' + unresolved.join('、') : '') +
            '\n来源 <@' + config.parliament + '> · 自动采集' + (config.auto ? '已开启' : '已关闭');
          rows = [
            picker(C.ChannelSelect, 'source', '选择申请区（文字频道或子区）', {channel_types:destinations}),
            picker(C.ChannelSelect, 'review', '选择私密审核区（频道或子区）', {channel_types:destinations}),
            picker(C.ChannelSelect, 'channels', '替换答疑区，可多选', {max_values:10, channel_types:[0,5,15]}),
            picker(C.RoleSelect, 'roles', '替换申请身份组，可多选，清空恢复默认', {
              min_values:0, max_values:MAX_APPLICATION_ROLES, default_values:ids.map(id=>({id,type:'role'})),
            }),
            row(button('auto', config.auto ? '暂停自动采集' : '开启自动采集'), button('address','填写频道 ID'), button('test','测试识别'), button('rights','权限管理'), back),
          ];
          break;
        }
        case 'rights':
          title = '仅限盾构的权限';
          text = '所有者 <@' + owner + '>\n信任对象 ' + (config.trusted.map(id => '<@' + id + '>').join(' ') || '无') +
            '\n审核员 ' + (config.reviewers.map(id => '<@&' + id + '>').join(' ') || '无') +
            '\n审核员可采集和更新。信任对象还可取消和查看网关。仅所有者可改配置。';
          rows = [picker(C.UserSelect,'trust','添加信任对象'), picker(C.UserSelect,'untrust','移除信任对象'),
            picker(C.RoleSelect, 'reviewers','替换审核员身份组，清空可撤销', {min_values:0, max_values:10,
              default_values:config.reviewers.map(id => ({id,type:'role'}))}), row(set,back)];
          break;
        case 'gateways':
          title = '网关状态';
          text = (probeResult ?? search.status()) + '\n凭据由服务端管理。';
          if (rank === 3) text += '\n测试连接会让每个已配置来源查询你在 <#' + config.channels[0] + '> 的一条发言，不保存、不投递。';
          rows = [row(...(rank === 3 ? [button('probe','测试连接',1)] : []), button('gateways','刷新'), back)];
          break;
        case 'tasks':
        case 'history': {
          const running = view === 'tasks';
          title = running ? '任务管理' : '历史记录';
          const all = jobs.filter(j => busy(j) === running).reverse();
          const index = Math.min(Number(arg) || 0, Math.max(0, Math.ceil(all.length / 10) - 1));
          const list = all.slice(index * 10, index * 10 + 10);
          text = list.map(j => '<@' + j.userId + '> · ' + labels[j.state] + ' · ' + j.count + ' 条 · ' + time(j)).join('\n') || '暂无记录';
          if (list.length) rows.push(picker(C.StringSelect,'choose','查看任务详情', {
            options:list.map(j => ({label:j.applicationId + ' · ' + j.userId, value:j.id})),
          }));
          rows.push(row(...(index ? [button(view + ':' + (index-1), '上一页')] : []),
            ...(all.length > (index+1)*10 ? [button(view + ':' + (index+1), '下一页')] : []), button(view+':'+index,'刷新'), back));
          break;
        }
        case 'detail': {
          title = '申请 ' + job.applicationId;
          const shards = job.scopes[job.index]?.shards;
          const shardText = shards?.length ? ' · 时间分段 ' + shards.filter(s => s.done).length + '/' + shards.length : '';
          text = '<@' + job.userId + '> · ' + (job.roleId ? '<@&' + job.roleId + '> · ' : '') + job.decision + '\n' + labels[job.state] + ' · 已保存 ' + job.count + ' 条 · ' +
            job.index + '/' + job.scopes.length + ' 个频道已查完' + shardText + replyProgress(job) + '\n' + (job.notice || '');
          const post = job.reportId || job.posts[0];
          if (post) text += '\n[查看审核消息](https://discord.com/channels/' + guild.id + '/' +
            (job.postChannelId || (job.source === job.review && job.messageId) || job.review) + '/' + post + ')';
          const actions = [button('detail:' + job.id,'刷新')];
          if (!busy(job) && (!job.messageId || job.decision === '待审核')) actions.push(button('resume:' + job.id,job.state === 'done' ? '增量更新' : '断点续采',1));
          if (busy(job) && rank >= 2) actions.push(button('cancel:' + job.id,'取消任务',4));
          rows = [row(...actions, back)];
          break;
        }
        default: {
          const active = jobs.find(j => j.state === 'running');
          text = '自动采集' + (config.auto ? '已开启' : '已关闭') + ' · ' + jobs.filter(j => j.state === 'queued').length +
            ' 个排队中\n' + (active ? '采集中 <@' + active.userId + '> · 已保存 ' + active.count + ' 条' : '当前没有进行中的采集') +
            '\n审核区 <#' + config.review + '>';
          rows = [picker(C.UserSelect,'manual','手动采集 · 选择一位申请人'),
            row(button('tasks','任务管理',1), button('history','历史记录'), ...(rank >= 2 ? [button('gateways','网关状态')] : []),
              ...(rank === 3 ? [set] : []),button('home','刷新'))];
        }
      }
      const panel = { flags: MessageFlags.IsComponentsV2 | (slash ? MessageFlags.Ephemeral : 0),
        allowedMentions:{ parse:[] }, components:[{ type:C.Container, accent_color:0x487cbb, components:[
          {type:C.TextDisplay, content:'## ' + title + '\n' + text + (notice ? '\n\n' + notice : '')}, ...rows,
        ] }] };
      if (slash) {
        await i.reply(panel);
        setSession(user, session);
      }
      else await i.editReply(panel);
    } catch (error) {
      const response = privateReply(error instanceof Notice ? error.message : '操作未完成，请检查频道权限和模块配置。');
      if (i.deferred || i.replied) await i.followUp(response);
      else await i.reply(response);
    }
    return true;
  }
  return { handle };
}

module.exports = { createPanel, command };
