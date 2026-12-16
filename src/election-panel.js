'use strict';

const { randomBytes } = require('node:crypto');
const { MessageFlags, PermissionFlagsBits:P, ChannelType } = require('discord.js');
const { review, summary, reviewServer } = require('./election-review');
const { create, check, Notice, pool, cast, tally, settle } = require('./election');
const { view, pages, command, allowedMentions } = require('./election-ui');
const { electionPath, openElections } = require('./election-store');
const { deadlineTimer } = require('./economy');

const token = () => randomBytes(6).toString('hex');
const privateFlags = {flags:MessageFlags.Ephemeral, allowedMentions};
const fresh = (guild,id) => guild.members.fetch({user:id,force:true,cache:false});
const isAdmin = (g,m) => m.id===g.ownerId || m.permissions.has(P.Administrator);
const eligible = (e,m) => !m.user.bot && m.roles.cache.has(e.roles.candidate);
const publicOps = ['join','leave','ballot','roster'];
const voterOps = [...publicOps,'browse','pick','prev','next','clear','submit'];
const isReward = k => ['winner','reserve'].includes(k);

async function awardRole(g,actor,id) {
  const role = await g.roles.fetch(id,{force:true});
  const me = await g.members.fetchMe({force:true});
  check(role && role.id!==g.id && !role.managed && role.editable && me.permissions.has(P.ManageRoles),
    '请选取低于 Bot 的可管理身份组，并检查 Bot 的管理身份组权限。');
  check(actor.id===g.ownerId || actor.roles.highest.comparePositionTo(role)>0, '请选择低于你最高身份组的奖励。');
  check(!role.permissions.has(P.Administrator), '选举不能授予 Discord Administrator 权限。');
  return {role,me};
}

async function grant(g,e,seat,uid,save) {
  check(e.phase==='done' && isReward(seat) && e.roles[seat], '请先完成结算并配置该组奖励。');
  const failed = [];
  let completed = 0;
  for (const id of e[seat]) {
    if (e.awards[id]) continue;
    const actor = await fresh(g,uid);
    check(isAdmin(g,actor), '管理员权限已变更，已停止发放。');
    const {role,me} = await awardRole(g,actor,e.roles[seat]);
    let existing;
    try {
      const member = await fresh(g,id);
      check(eligible(e,member), '参选资格失效。');
      existing = member.roles.cache.has(role.id);
      if (!existing) {
        check(id!==g.ownerId && me.roles.highest.comparePositionTo(member.roles.highest)>0 &&
          (actor.id===g.ownerId || actor.roles.highest.comparePositionTo(member.roles.highest)>0),
          '无法管理该成员。');
        await member.roles.add(role.id,'管理选举 '+e.id+' · 管理员 '+uid);
      }
    } catch {
      failed.push('<@'+id+'>');
      continue;
    }
    e.awards[id] = {role:role.id, by:uid, at:Date.now(), existing};
    save(e);
    completed++;
  }
  return '本次已核实 '+completed+' 人（含原本持有）。'+(failed.length ?
    '以下成员未确认，请核对资格、层级及权限后重试，仅检查未完成者。'+failed.join(' ') : '');
}

function createElections({client, encrypt, decrypt, key, env=process.env, storage, now=Date.now, managed=()=>true,
  cases=()=>[], ready=()=>true}) {
  let db, server, stopped=false;
  const watching=new Map();
  function watch(e) {
    if (['signup','open'].includes(e.phase)) watching.set(e.guild,e);
    else watching.delete(e.guild);
  }
  function message(m) {
    const e=watching.get(m.guildId);
    if (!e || stopped || (e.ends && e.ends<=now()) || m.author?.bot || !m.member ||
        m.webhookId || m.system || m.channel.type!==ChannelType.GuildText ||
        !(m.member.roles.cache.has(e.roles.public) || m.member.roles.cache.has(e.roles.management))) return;
    try {
      if (m.channel.permissionsFor(m.guild.roles.everyone)?.has(P.ViewChannel)) db.record(e,m.author.id);
    } catch { console.warn('选举公开发言次数未能更新。'); }
  }
  function lookup(guild,candidate) {
    if (!ready() || !managed(guild) || !client.guilds.cache.has(guild)) return null;
    const e=db.get(guild);
    return e && review(e,db.votes(e),candidate,cases(),now());
  }
  const queues = new Map();
  const drafts = new Map();
  const timers = new Map();
  function serial(guild,fn) {
    const job = (queues.get(guild)||Promise.resolve()).catch(()=>{}).then(fn);
    queues.set(guild,job);
    const clear = () => {if (queues.get(guild)===job) queues.delete(guild);};
    job.then(clear,clear);
    return job;
  }
  function schedule(e, retry=0) {
    watch(e);
    timers.get(e.guild)?.stop();
    timers.delete(e.guild);
    if (stopped || e.phase!=='open') return;
    const timer = deadlineTimer(() => {
      serial(e.guild,async()=>{
        const latest = db.get(e.guild);
        if (latest?.id===e.id && latest.phase==='open') await expire(latest);
      }).catch(()=>{
        console.warn('选举截止结算暂不可用，将在一分钟后核对。');
        schedule(e,60000);
      });
    },{now});
    timers.set(e.guild,timer);
    timer.at(Math.max(e.ends,now()+retry));
  }
  async function sync(e) {
    if (!e.message) return '';
    try {
      const ch = await client.channels.fetch(e.channel);
      check(ch.guildId===e.guild, '选举频道已失效。');
      const msg = await ch.messages.fetch({message:e.message,force:true});
      check(msg.author.id===client.user.id, '选举消息已失效。');
      await msg.edit(view(e).board());
      return '';
    } catch {
      console.warn('选举状态已保存，公示刷新失败。');
      return '状态已保存，公示更新失败。请检查权限后刷新公示。';
    }
  }
  async function expire(e) {
    if (e.phase!=='open' || now()<e.ends) return;
    settle(e,db.votes(e),null,null,now());
    db.save(e);
    schedule(e);
    await sync(e);
  }
  async function start() {
    db = storage || openElections({file:electionPath(env),encrypt,decrypt,key:key()});
    for (const e of db.all()) {
      if (!managed(e.guild)) continue;
      if (e.phase==='open' && now()>=e.ends) await serial(e.guild,()=>expire(e));
      else schedule(e);
    }
    if (env.ELECTION_REVIEW_KEY && !(env.DISCORD_RPG_ENABLED!=='0' && env.GM_WEB_ENABLED==='1')) {
      server=reviewServer(env.ELECTION_REVIEW_KEY,lookup);
      server.on('error',()=>console.error('选举只读接口启动失败。'));
      server.listen(Number(env.PORT||3000),'::',()=>console.log('选举只读接口已启动。'));
    }
  }
  async function stop() {
    stopped=true;
    server?.close();
    watching.clear();
    for (const timer of timers.values()) timer.stop();
    await Promise.allSettled([...queues.values()]);
    db?.close();
    db=null;
  }
  function ballot(i,e,op,arg,actor) {
    const user = actor.id;
    const index = e.guild+'/'+user;
    check(e.phase==='open' && now()<e.ends,'投票已截止。');
    const group = pool(e,actor);
    const prev = db.vote(e,user);
    let d = drafts.get(index);
    if (op==='ballot') {
      for (const [k,s] of drafts) if (now()>=s.expires) drafts.delete(k);
      d = {id:e.id,choices:prev?.choices||[],page:0,revision:prev?.revision||0,group};
    } else {
      check(d && d.id===e.id && d.token===arg && now()<d.expires,'选票面板已更新或过期，请从公示重新打开。');
      check(group===d.group,'投票身份组已变更，请重新打开选票。');
      const p = pages(e.candidates,d.page);
      if (op==='pick') {
        const ids = p.items.map(c=>c.id);
        check(i.values.every(id=>ids.includes(id)), '该候选人不在当前页。');
        const choices = [...d.choices.filter(id=>!ids.includes(id)),...i.values];
        check(choices.length<=12 && new Set(choices).size===choices.length, '每人最多选择 12 位不同候选人。');
        d.choices = choices;
      } else if (op==='clear') d.choices=[];
      else if (op==='prev') d.page=Math.max(0,p.page-1);
      else if (op==='next') d.page=Math.min(p.last,p.page+1);
      else if (op==='submit') {
        const vote = cast(e,actor,d.choices,prev,d.revision,now());
        db.put(e,user,vote);
        drafts.delete(index);
        return view(e,user).card('我的选票',vote.choices.length ?
          '已保存 '+vote.choices.length+' 票，计入'+(group==='management'?'管理':'大众')+'池。截止前可重新打开修改。' : '选票已撤回。');
      }
    }
    d.token = token();
    d.expires = Math.min(e.ends,now()+15*60000);
    drafts.set(index,d);
    return view(e,user).ballot(d);
  }
  async function processPanel(i, target, owner, version, op, arg, actor) {
    const guild = i.guild, gid = guild.id, uid = i.user.id;
    const admin = !voterOps.includes(op);
    if (admin) check(isAdmin(guild,actor), '仅服务器管理员可配置选举或查看分析。');
    let e = db.get(gid);
    if (op==='launch' && !e) {
      e=create(gid,i.channelId,uid);
      db.save(e);
    }
    check(e && (op==='launch'||target===e.id),'该场选举已结束或不存在。');
    if (owner==='board') check(e.channel===i.channelId && e.message===i.message?.id &&
      i.message.author.id===client.user.id, '此公示已失效。');
    await expire(e);
    const screen = note => view(e,uid,note);
    if (op==='launch' || op==='home') return screen().home();
    if (op==='roster' || op==='browse' || op==='list') return screen().roster(arg,admin);
    if (op==='checks' || op==='inspect') {
      check(['signup','open','tie','done'].includes(e.phase),'当前没有可核查名单。');
      if (op==='checks') return screen().checks(arg);
      const result=review(e,db.votes(e),i.values[0],cases(),now());
      check(result,'该成员已不在本届候选人名单中。');
      return screen().checks(arg,summary(result));
    }
    if (op==='stats') {
      check(['open','tie','done'].includes(e.phase),'尚未开始投票。');
      return screen().stats(tally(e,db.votes(e)),arg);
    }
    if (op==='join'||op==='leave') {
      check(e.phase==='signup','报名已结束。');
      if (op==='join') {
        check(eligible(e,actor),'需要参选前置身份组。');
        check(!e.candidates.some(c=>c.id===uid),'你已报名。');
        e.candidates.push({id:uid,name:actor.displayName});
      } else {
        check(e.candidates.some(c=>c.id===uid),'你还没有报名。');
        e.candidates=e.candidates.filter(c=>c.id!==uid);
      }
      db.save(e);
      return screen().card('管理选举',op==='join'?'报名成功。':'已退出参选。');
    }
    if (!admin) return ballot(i,e,op,arg,actor);
    if (op==='sync') return screen(await sync(e)||'已刷新公示。').home();
    if (op==='rewards') return screen().rewards();
    if (op==='decide') {
      check(e.phase==='tie','当前无需裁定同分。');
      return screen().decide(tally(e,db.votes(e)),arg);
    }
    // Registration can change under an open admin panel. Add/remove by ID only.
    if (!(e.phase==='signup' && ['add','remove','start'].includes(op)))
      check(Number(version)===e.version,'选举或报名名单已更新，请重新使用 /管理选举 查看最新状态。');
    if (['cancel','early','replace'].includes(op)) return screen().confirm(op);
    if (op==='yes') {
      if (arg==='replace') {
        const old = e.id;
        e=create(gid,i.channelId,uid);
        db.save(e,old);
        return screen().home();
      }
      if (arg==='early') {
        check(e.phase==='open','尚未投票或投票已结束。');
        e.ends=now();
        e.closedBy=uid;
        settle(e,db.votes(e),null,uid,now());
      } else {
        check(arg==='cancel' && ['draft','signup','open','tie'].includes(e.phase),'当前无法取消。');
        e.phase='cancelled';
        e.cancelledBy=uid;
      }
    } else if (op==='duration') {
      check(e.phase==='draft' && [1,6,12,24,48,72,168].includes(Number(i.values[0])),'请选择有效投票时长。');
      e.hours=Number(i.values[0]);
    } else if (op==='role') {
      const reward = isReward(arg);
      check(reward ? ['draft','signup','done'].includes(e.phase) && !e[arg]?.some(id=>e.awards[id]) :
        e.phase==='draft' && ['candidate','management','public'].includes(arg), '当前不能修改此身份组。');
      const id = i.values[0];
      if (id) {
        const role = await guild.roles.fetch(id,{force:true});
        check(role && id!==gid, '请选择本服的具体身份组。');
        if (reward) await awardRole(guild,actor,id);
      } else check(reward,'该身份组不能为空。');
      e.roles[arg]=id||null;
      check(!id || (e.roles.management!==e.roles.public || !e.roles.management) &&
        (e.roles.winner!==e.roles.reserve || !e.roles.winner), '两种票池必须不同，两个奖励组也须分别设置。');
      db.save(e);
      return reward ? screen().rewards() : screen().home();
    } else if (op==='publish') {
      check(e.phase==='draft','报名已发布。');
      for (const k of ['candidate','management','public']) {
        check(e.roles[k] && await guild.roles.fetch(e.roles[k],{force:true}),'请先配置有效的参选、管理票和大众票身份组。');
      }
      check(i.channel?.guildId===gid && i.channel.isTextBased(),'请在本服文字频道发布。');
      e.channel=i.channelId;
      e.phase='signup';
      e.signupAt=now();
      const msg=await i.channel.send({...view(e).board(),nonce:e.id,enforceNonce:true});
      e.message=msg.id;
      db.save(e);
      watch(e);
      return screen('报名已发布。').home();
    } else if (op==='add'||op==='remove') {
      check(e.phase==='signup','请在报名期间管理候选人。');
      if (op==='remove') e.candidates=e.candidates.filter(c=>!i.values.includes(c.id));
      else for (const id of new Set(i.values)) {
        if (e.candidates.some(c=>c.id===id)) continue;
        const member=await fresh(guild,id);
        check(eligible(e,member),'存在没有参选身份组的成员或机器人，本批未添加。');
        e.candidates.push({id,name:member.displayName});
      }
    } else if (op==='start') {
      check(e.phase==='signup' && e.candidates.length,'请先让候选人报名。');
      const invalid=[];
      for (const c of e.candidates) {
        const member=await fresh(guild,c.id).catch(err=>{if(err.code===10007)return null; throw err;});
        if (!member || !eligible(e,member)) invalid.push(c.id);
        else c.name=member.displayName;
      }
      if (invalid.length) {
        e.candidates=e.candidates.filter(c=>!invalid.includes(c.id));
        db.save(e);
        return screen('已移除 '+invalid.length+' 位离服或失去资格的成员，请核对名单后重新开票。').home();
      }
      check(isAdmin(guild,await fresh(guild,uid)),'管理员权限已变更。');
      e.phase='open';
      e.ends=now()+e.hours*3600000;
    } else if (op==='rule') {
      check(e.phase==='tie','没有待裁定的同分席位。');
      settle(e,db.votes(e),i.values[0],uid,now());
    } else if (op==='grant') {
      const notice=await grant(guild,e,arg,uid,db.save);
      return screen(notice).home();
    } else throw new Notice('请重新打开选举面板。');
    db.save(e);
    schedule(e);
    const warning = e.message && !['duration','add','remove'].includes(op) ? await sync(e) : '';
    return screen(warning).home();
  }

  async function handle(i) {
    const slash = i.isChatInputCommand() && i.commandName==='管理选举';
    if (!slash && !i.customId?.startsWith('elec:')) return false;
    const [, target,owner,version,op='launch',arg] = slash ? [] : i.customId.split(':');
    try {
      if (!i.guild || !managed(i.guildId) || !db || stopped || i.user.bot ||
        (!slash && (owner==='board' ? !publicOps.includes(op) : owner!==i.user.id || publicOps.includes(op)))) {
        await i.reply({...privateFlags,content:'该选举面板暂不可用，请在原服务器重新打开。'});
        return true;
      }
      if (slash || owner==='board') await i.deferReply(privateFlags);
      else await i.deferUpdate();
      // A queue can be busy verifying a batch of nominees or granting roles.
      // Re-read privileges after waiting. Voting navigation can use this interaction's member.
      const quick = ['pick','prev','next','clear','roster','browse'].includes(op) && i.member?.roles?.cache;
      const started = now();
      const actor = quick ? i.member : await fresh(i.guild,i.user.id);
      const result = await serial(i.guildId,async()=>{
        check(!stopped,'服务正在重启，请稍后再试。');
        return processPanel(i,target,owner,version,op,arg,now()-started>3000 ? await fresh(i.guild,i.user.id) : actor);
      });
      await i.editReply(result);
    } catch (err) {
      const content = err instanceof Notice ? err.message :
        '选举操作未能确认。请重新打开面板核对结果和频道权限，不要重复发放。';
      if (!(err instanceof Notice)) console.warn('选举操作未能确认。',Number(err.code)||0);
      if (i.deferred || i.replied) {
        if (!slash && owner!=='board') await i.followUp({...privateFlags,content}).catch(()=>{});
        else await i.editReply({content,allowedMentions}).catch(()=>{});
      } else await i.reply({...privateFlags,content}).catch(()=>{});
    }
    return true;
  }
  return {handle,start,stop,message};
}
module.exports = { createElections, command, grant };
