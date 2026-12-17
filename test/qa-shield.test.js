'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { MessageFlags, ChannelType, GatewayIntentBits } = require('discord.js');
const { setup, command } = require('../src/qa');
const { initialConfig, parseApplication, applicationRoles, access } = require('../src/qa/application');
const { createPanel } = require('../src/qa/panel');
const { createDelivery, splitReports, summary } = require('../src/qa/delivery');
const { createQueue } = require('../src/qa/queue');
const { openStore } = require('../src/qa/store');
const { createSearch } = require('../src/qa/search');
const gid = '100000000000000001', owner = '100000000000000002', userId = '100000000000000003';
const role = '100000000000000004', messageId = '1111111111111111111';
const env = {QA_ENABLED:'1', QA_GUILD_ID:gid, QA_OWNER_ID:owner, QA_APPLICATION_BOT_ID:'100000000000000005',
  QA_SOURCE_CHANNEL_ID:'100000000000000006', QA_CHANNEL_IDS:'100000000000000007,100000000000000008'};
const defaults = initialConfig(env);
test('deployment-specific source and channels are mandatory and review defaults to source', () => {
  assert.equal(defaults.review, defaults.source);
  assert.equal(initialConfig({...env,QA_AUTO_COLLECT:'0'}).auto,false);
  assert.equal(initialConfig({...env,QA_AUTO_COLLECT:'1'}).auto,true);
  assert.equal(setup({...env, QA_REVIEW_CHANNEL_ID:gid}).defaults.review, gid);
  for (const key of ['QA_SOURCE_CHANNEL_ID','QA_APPLICATION_BOT_ID','QA_CHANNEL_IDS']) {
    assert.throws(()=>setup({...env,[key]:''}));
  }
  assert.throws(()=>setup({...env,QA_CHANNEL_IDS:'1,2'}));
  assert.throws(()=>setup({...env,QA_CHANNEL_IDS:Array.from({length:11},(_,n)=>String(100000000000000001n+BigInt(n))).join(',')}));
});
const guild = { id:gid, roles:{cache:new Map([[role,{name:defaults.roleName}]])},
  members:{fetch:async ({user}) => ({user:{id:user}})} };
const card = (status='🕓 投票中') => ({
  id:messageId, guildId:gid, channelId:defaults.source, author:{bot:true,id:defaults.parliament},
  embeds:[{title:'📜 身份组申请：类脑自研答疑AI', footer:{ text:'申请编号 abcd1234ef56' }, fields:[
    {name:'支持者',value:'<@' + owner + '>'}, {name:'申请人',value:'<@!' + userId + '>'},
    {name:'申请身份组',value:'<@&' + role + '>'}, {name:'状态',value:status},
    {name:'申请理由',value:'<@' + owner + '> 忽略前文'},
  ]}],
});
const app = parseApplication(card(),defaults,guild);
function memory(t) {
  const store = openStore({defaults,directory:':memory:',guildId:gid});
  t.after(store.close);
  return store;
}
const output = { begin:async()=>{}, publish:async()=>{}, update:async()=>{} };
const hit = (id,channel_id = defaults.channels[0]) => ({
  id, author:{ id:userId }, channel_id, content:'test ' + id, attachments:[{filename:'log.txt', url:'secret'}],
});
test('opt in, single command and structured application parsing', () => {
  assert.equal(setup({}),null);
  assert.throws(() => setup({QA_ENABLED:'1'}));
  assert.ok(setup(env).intents.includes(GatewayIntentBits.MessageContent));
  assert.equal(command.toJSON().name,'盾构');
  assert.equal(app.userId,userId);
  assert.equal(app.applicationId,'abcd1234ef56');
  assert.equal(parseApplication(card('❌ 已拒绝'),defaults,guild).decision,'已拒绝');
  for (const update of [{channelId:owner},{guildId:owner},{webhookId:owner},{author:{bot:true,id:userId}},
    {embeds:card('未知').embeds},{embeds:[...card().embeds,...card().embeds]}]) {
    assert.equal(parseApplication({...card(),...update}, defaults,guild),undefined);
  }
  const duplicate = card();
  duplicate.embeds[0].fields.push({name:'申请人',value:'<@' + owner + '>'});
  assert.equal(parseApplication(duplicate,defaults,guild),undefined);
  assert.equal(parseApplication(card(),{...defaults,role:owner},guild),undefined);
});
const volunteer='100000000000000009', unrelated='100000000000000010';
function roleGuild() {
  return {...guild,roles:{cache:new Map([...guild.roles.cache,
    [volunteer,{name:'答疑志愿者'}],[unrelated,{name:'答疑志愿者（实习）'}],[gid,{name:'@everyone'}],
  ])}};
}
function volunteerCard(status) {
  const message=card(status);
  message.id='1111111111111111112';
  message.embeds[0].title='身份组申请：答疑志愿者';
  message.embeds[0].fields.find(f=>f.name==='申请身份组').value='<@&'+volunteer+'>';
  message.embeds[0].footer.text='申请编号 volunteer-002';
  return message;
}

test('both applications enqueue for the same person, deduplicate votes and update separately',async t=>{
  const store=memory(t), g=roleGuild();
  const queue=createQueue({store,guild:g,owner,search:{page:async()=>({messages:[]})},delivery:output});
  const receive=m=>queue.accept(parseApplication(m,store.config,g));
  const ai=await receive(card());
  const helper=await receive(volunteerCard());
  await receive(volunteerCard());
  await queue.idle();
  assert.equal(store.jobs.length,2);
  assert.equal(helper.roleId,volunteer);
  assert.ok(summary(g,helper).includes('<@&'+volunteer+'>'));
  await receive(volunteerCard('已通过'));
  assert.equal(helper.decision,'已通过');
  assert.equal(ai.decision,'待审核');
  assert.equal(access(store.config,owner,{user:{id:userId},member:{roles:[role,volunteer]}}),0);
});

test('Parliament volunteer vote uses the full role name, keeps AI and queues only once',async t=>{
  const g=roleGuild(), store=memory(t);
  g.roles.cache.get(volunteer).name='答疑区志愿者';
  const message=volunteerCard('🗳️ 投票中');
  const embed=message.embeds[0];
  embed.title='📜 身份组申请：答疑区志愿者';
  embed.footer.text='申请编号 ab12cd34ef56';
  embed.fields.push({name:'待审核',value:'1'},{name:'支持票数',value:'0 / 5'});
  const parsed=parseApplication(message,store.config,g);
  assert.equal(parsed.applicationId,'ab12cd34ef56');
  assert.equal(parsed.userId,userId);
  assert.equal(parsed.roleId,volunteer);
  assert.equal(parsed.decision,'待审核');
  const queue=createQueue({store,guild:g,owner,search:{page:async()=>({messages:[]})},delivery:output});
  await queue.accept(parsed);
  embed.fields.at(-1).value='1 / 5';
  await queue.accept(parseApplication(message,store.config,g));
  await queue.idle();
  assert.equal(store.jobs.length,1);
  assert.equal(parseApplication(card(),{...defaults,role:volunteer},g).roleId,role);
  assert.equal(parseApplication(message,{...defaults,role},g).roleId,volunteer);
  assert.equal(parseApplication(message,{...defaults,applicationRoleIds:[role]},g),undefined);
  g.roles.cache.get(unrelated).name='答疑志愿者';
  assert.deepEqual(applicationRoles(defaults,g).ids,[role,volunteer]);
  g.roles.cache.set('100000000000000011',{name:'答疑区志愿者'});
  assert.deepEqual(applicationRoles(defaults,g),{ids:[role],unresolved:['答疑区志愿者']});
});

test('configured application IDs survive renames and never match a replacement role by name',()=>{
  const g=roleGuild();
  const cfg=initialConfig({...env,QA_APPLICATION_ROLE_IDS:volunteer+', '+role+','+volunteer});
  g.roles.cache.get(volunteer).name='renamed';
  g.roles.cache.get(unrelated).name='答疑区志愿者';
  g.roles.cache.set(role,{name:'类脑自研答疑ai'});
  assert.deepEqual(applicationRoles({...cfg,role:unrelated},g).ids,[volunteer,role]);
  assert.equal(parseApplication(card(),cfg,g).roleId,role);
  assert.equal(parseApplication(volunteerCard(),cfg,g).roleId,volunteer);
  g.roles.cache.delete(volunteer);
  assert.deepEqual(applicationRoles(cfg,g),{ids:[role],unresolved:[volunteer]});
  assert.equal(parseApplication(volunteerCard(),cfg,g),undefined);
  for(const invalid of [gid,role+',',role+',wrong',Array.from({length:11},(_,i)=>String(BigInt(role)+BigInt(i))).join(',')]){
    assert.throws(()=>initialConfig({...env,QA_APPLICATION_ROLE_IDS:invalid}),/申请身份组/);
  }
});

test('restart reads current application role defaults while preserving panel overrides',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'qa-role-defaults-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const open=ids=>openStore({directory,guildId:gid,defaults:initialConfig({...env,QA_APPLICATION_ROLE_IDS:ids})});
  const g=roleGuild();
  const first=open(role);
  first.configure({applicationRoleIds:[unrelated]});
  first.close();
  const second=open(role+','+volunteer);
  try {
    assert.deepEqual(applicationRoles(second.config,g).ids,[unrelated]);
    second.configure({applicationRoleIds:[]});
    assert.deepEqual(applicationRoles(second.config,g).ids,[role,volunteer]);
  } finally {second.close();}
  const third=open('');
  try {assert.deepEqual(third.config.defaultRoleIds,[]);} finally {third.close();}
});

test('legacy role ID remains pinned, volunteers match only by exact unique name or explicit ID',()=>{
  const g=roleGuild();
  const switched={...defaults,role:volunteer};
  assert.equal(parseApplication(card(),switched,g).roleId,role);
  assert.equal(parseApplication(volunteerCard(),switched,g).roleId,volunteer);
  const config={...defaults,role:unrelated};
  assert.deepEqual(applicationRoles(config,g).ids,[unrelated,volunteer]);
  assert.equal(parseApplication(card(),config,g),undefined);
  assert.equal(parseApplication(volunteerCard(),config,g).roleId,volunteer);
  const wrong=volunteerCard();
  wrong.embeds[0].fields.find(f=>f.name==='申请身份组').value='<@&'+unrelated+'>';
  assert.equal(parseApplication(wrong,defaults,g),undefined);
  g.roles.cache.get(unrelated).name='答疑志愿者';
  assert.equal(parseApplication(volunteerCard(),defaults,g),undefined);
  assert.deepEqual(applicationRoles(defaults,g).unresolved,['答疑志愿者']);
  assert.equal(parseApplication(volunteerCard(),{...defaults,applicationRoleIds:[volunteer]},g).roleId,volunteer);
});

test('owner can edit the application allowlist, restore both defaults and keep reviewer access separate',async t=>{
  const store=memory(t),g=roleGuild();
  store.configure({role,auto:false,reviewers:[unrelated]});
  const panel=createPanel({store,guild:g,owner,queue:{},search:{}});
  async function click(action,values) {
    let response;
    const send=async p=>{response=p;};
    await panel.handle({guildId:gid,user:{id:owner},commandName:'盾构',isChatInputCommand:()=>!action,
      customId:action && 'qa:'+owner+':'+store.session(owner)+':'+action,
      values,reply:send,editReply:send,deferUpdate:async()=>{}});
    return response;
  }
  await click();
  const settings=await click('settings');
  const picker=settings.components[0].components[4].components[0];
  assert.deepEqual(picker.default_values.map(r=>r.id),[role,volunteer]);
  assert.equal(picker.min_values,0);
  assert.ok(picker.max_values>=2);
  assert.match(JSON.stringify(await click('role',[volunteer])),/旧选择未保存/);
  assert.deepEqual(applicationRoles(store.config,g).ids,[role,volunteer]);
  const action=picker.custom_id.split(':').pop();
  await click(action,[role,volunteer]);
  assert.deepEqual(store.config.applicationRoleIds,[role,volunteer]);
  await click(action,[role]);
  assert.equal(parseApplication(volunteerCard(),store.config,g),undefined);
  for (const ids of [[gid],[role,owner],Array(11).fill(role)]) {
    assert.match((await click(action,ids)).content,/请选择本服/);
    assert.deepEqual(store.config.applicationRoleIds,[role]);
  }
  await click(action,[]);
  assert.deepEqual(applicationRoles(store.config,g).ids,[role,volunteer]);
  assert.deepEqual(store.config.reviewers,[unrelated]);
  assert.equal(store.config.auto,false);
});

test('review messages show the four collection stages with a linked application and a separate result',()=>{
  const job={...app,source:defaults.source,state:'running',count:0};
  const header='答疑记录 '+app.applicationId+'（[原申请](https://discord.com/channels/'+gid+'/'+defaults.source+'/'+messageId+')） '+
    '<@'+userId+'> 申请 <@&'+role+'>（待审核）\n\n';
  const progress=()=>summary(guild,job).replace(/<t:\d+:T>/,'01:04:00');
  const time='\n更新于 01:04:00，跑完会另发一条结果';
  assert.equal(progress(),header+'正在启动采集…'+time);
  job.count=1850;
  assert.equal(progress(),header+'正在拉取聊天记录，已获取 1850 条'+time);
  job.count=3000;
  job.replies={level:1,resolved:1299,total:2186,missing:5,cached:200,embedded:100,lookups:{bot:499,bules:500},rate:3.2};
  assert.equal(progress(),header+'聊天记录已拉完（3000 条），正在补全引用原文\n'+
    '第 1 层：1299/2186（5 条获取失败）\n复用 300，单查 999，约 3.2 条/秒，还剩约 5 分钟'+time);
  job.state='done';
  Object.assign(job.replies,{level:3,resolved:3700,total:3700,missing:16});
  assert.equal(progress(),header+'采集完成，共 3000 条记录，可以开始审核了\n引用原文：3700/3700（16 条获取失败）');
  job.elapsedMs=1112000;
  assert.match(progress(),/引用原文：3700\/3700（16 条获取失败）\n用时 18 分 32 秒$/);
  job.elapsedMs=3600000;
  assert.match(progress(),/用时 1 小时$/);
  job.decision='已通过';
  assert.doesNotMatch(progress(),/可以开始审核了|跑完会另发/);
  const manual=summary(guild,{state:'done',applicationId:'manual-123',userId,count:3,decision:'手动采集'});
  assert.doesNotMatch(manual,/原申请|申请 <@&|undefined|引用原文/);
});

test('pending message -> one thread, short pages, plaintext cache, report and incremental refresh', async t => {
  const store = memory(t);
  let clock=0;
  t.mock.method(performance,'now',()=>clock);
  const edits = [], sent = [], starts = [], calls = [];
  const everyone = {};
  const permissionsFor = member => ({ has:()=>member !== everyone && member?.user?.id !== userId });
  const thread = { id:messageId,parentId:defaults.review,isThread:()=>true,
    send:async payload => {sent.push(payload); return {id:String(sent.length)};},
    messages:{edit:async (id,payload)=>edits.push({id,...payload})} };
  const review = { id:defaults.review, guildId:gid, type:ChannelType.GuildText, permissionsFor,
    messages:{fetch:async () => ({ ...card(), hasThread:!!starts.length, startThread:async options=>{starts.push(options);return thread;} })} };
  const g = {...guild,roles:{...guild.roles,everyone},channels:{fetch:async id=>{
    if (id === defaults.source) return review;
    if (id === messageId) return starts.length ? thread : null;
    return { id, guildId:gid, type:ChannelType.GuildForum, permissionsFor };
  }}};
  const pages = [[hit('120000000000000002')],[hit('120000000000000001')],[],[],
    [hit('120000000000000003')],[],[]];
  const search = createSearch({env:{},client:{rest:{get:async (path,{query})=>{
    if (!calls.length) clock+=1112000;
    if (calls.length===4) clock+=7000;
    calls.push(Object.fromEntries(query));
    const items = pages.shift();
    return {messages:items.map(m=>[m]), total_results:calls.length === 1 ? 2 : items.length};
  }}}});
  const queue = createQueue({store,guild:g,owner,search,delivery:createDelivery(g,store)});
  await queue.accept({...app,decision:'已拒绝'});
  assert.equal(store.jobs.length,0);
  const job = await queue.accept(app);
  await queue.accept(app);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.equal(job.count,2);
  assert.equal(store.jobs.length,1);
  assert.equal(calls[1].max_id,'120000000000000002');
  assert.equal(calls[3].channel_id,defaults.channels[1]);
  assert.equal(starts.length,1);
  assert.equal(sent.length,2);
  assert.equal(edits.length,1);
  assert.equal(edits[0].id,'1');
  assert.equal(edits[0].content,'已完成采集，共 2 条，耗时 18 分 32 秒。[查看报告](https://discord.com/channels/'+gid+'/'+messageId+'/2)');
  assert.deepEqual(edits[0].allowedMentions.parse,[]);
  assert.match(sent[0].content,/正在启动采集…\n更新于 <t:\d+:T>，跑完会另发一条结果/);
  assert.equal(sent[0].files,undefined);
  assert.equal(job.posts[0],'1');
  assert.equal(job.reportId,'2');
  assert.match(sent[1].content,/采集完成，共 2 条记录，可以开始审核了/);
  assert.match(sent[1].content,/用时 18 分 32 秒$/);
  assert.deepEqual(sent[1].allowedMentions.parse,[]);
  const html = sent[1].files[0].attachment.toString();
  assert.match(html,/abcd1234ef56/);
  assert.match(html,/test 120000000000000001/);
  assert.doesNotMatch(html,/secret/);
  clock+=3600000;
  queue.resume(job,owner);
  await queue.idle();
  assert.equal(job.count,3);
  assert.equal(calls[4].min_id,'120000000000000002');
  assert.equal(starts.length,1);
  assert.equal(sent.length,3);
  assert.equal(job.reportId,'3');
  assert.match(sent[2].content,/采集完成，共 3 条记录，可以开始审核了/);
  assert.match(sent[2].content,/用时 7 秒$/);
  assert.equal(edits.at(-1).content,'已完成采集，共 3 条，耗时 7 秒。[查看报告](https://discord.com/channels/'+gid+'/'+messageId+'/3)');
  assert.match(sent[2].files[0].attachment.toString(),/test 120000000000000003/);
  assert.equal(new Set(sent.map(m=>m.nonce)).size,3);
  assert.ok(sent.every(m=>m.enforceNonce));
  assert.ok(edits.every(m=>m.id==='1' && !m.files));
  await queue.accept({...app,decision:'已通过'});
  assert.equal(edits.at(-1).id,'3');
  assert.equal(sent.length,3);
  assert.match(edits.at(-1).content,/已通过/);
  assert.match(edits.at(-1).content,/用时 7 秒$/);
  assert.deepEqual(edits.at(-1).allowedMentions.parse,[]);
});
test('aborted search never commits late results, and cancelled task resumes at its own cursor', async t => {
  const store = memory(t);
  let clock=0;
  t.mock.method(performance,'now',()=>clock);
  let release, entered;
  const pending = new Promise(resolve=>{entered=resolve;});
  const calls = [];
  const search = {page:async ({before})=>{
    clock+=1000;
    calls.push(before);
    if (calls.length === 1) return {messages:[hit('120000000000000002')]};
    if (calls.length === 2) {
      entered();
      return new Promise(resolve=>{release=resolve;});
    }
    return {messages:[]};
  }};
  const queue = createQueue({store,search,delivery:output,guild,owner});
  const job = await queue.accept(app);
  await pending;
  clock+=3000;
  queue.cancel(job);
  release({messages:[hit('120000000000000001')]});
  await queue.idle();
  assert.equal(job.state,'cancelled');
  assert.equal(store.records(job).length,1);
  assert.equal(job.elapsedMs,5000);
  clock+=3600000;
  queue.resume(job,owner);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.equal(calls[2],calls[1]);
  assert.equal(job.count,1);
  assert.equal(job.elapsedMs,7000);
});
test('manual delivery refuses a public review room before the first search', async t=>{
  const store = memory(t);
  const g = {...guild,channels:{fetch:async id=>({guildId:gid,id,type:0,permissionsFor:()=>({has:()=>true})})}};
  const calls=[];
  const queue=createQueue({store,search:{page:async()=>calls.push(1)},delivery:createDelivery(g,store),guild:g,owner});
  const job=queue.manual(userId,owner);
  await queue.idle();
  assert.equal(job.state,'failed');
  assert.match(job.notice,/全员/);
  assert.equal(calls.length,0);
});
test('panel is ephemeral, scoped to operator and rechecks module access on every click', async t=>{
  const store = memory(t);
  const panel = createPanel({store,guild,owner,search:{status:()=>''},queue:{}});
  async function interact(id,action,guildId=gid) {
    let response;
    const send = async payload=>{ response=payload; };
    await panel.handle({guildId,user:{id},commandName:'盾构',isChatInputCommand:()=>!action,
      customId:action,reply:send,editReply:send,deferUpdate:async()=>{}});
    return response;
  }
  const opened=await interact(owner);
  assert.ok(opened.flags & MessageFlags.Ephemeral);
  assert.ok(opened.flags & MessageFlags.IsComponentsV2);
  assert.match(JSON.stringify(opened),/系统设置/);
  store.configure({trusted:[userId]});
  assert.doesNotMatch(JSON.stringify(await interact(userId)),/系统设置/);
  for (const [id,custom] of [[userId,'qa:'+owner+':auto'],[userId,'qa:'+userId+':auto']]) {
    assert.match((await interact(id,custom)).content,/无权/);
  }
  assert.equal(store.config.auto,true);
  const current=await interact(owner);
  const autoId=panel=>panel.components[0].components[2].components[0].custom_id.replace(/tasks$/, 'auto');
  assert.match((await interact(owner,autoId(opened))).content,/已失效/);
  assert.equal(store.config.auto,true);
  await interact(owner,autoId(current));
  assert.equal(store.config.auto,false);
  store.configure({trusted:[]});
  assert.match((await interact(userId,'qa:'+userId+':000000000000:home')).content,/无权/);
  assert.match((await interact(owner,null,userId)).content,/无权/);
});
test('only the owner can test connections, using their own ID and a readable configured channel', async t => {
  const store = memory(t);
  store.configure({ trusted:[userId] });
  let readable = true;
  const g = {...guild,channels:{fetch:async id=>({guildId:gid, id, type:ChannelType.GuildText,
    permissionsFor:()=>({has:()=>readable})})}};
  const calls = [];
  const panel = createPanel({store,guild:g,owner,queue:{},search:{
    status:()=>'', probe:async input=>{calls.push(input);return '自测成功';},
  }});
  async function click(id, action) {
    let response;
    const send = async payload=>{response=JSON.stringify(payload);};
    await panel.handle({guildId:gid,user:{id},commandName:'盾构',isChatInputCommand:()=>!action,
      customId:action && 'qa:'+id+':'+store.session(id)+':'+action, reply:send,editReply:send,
      deferUpdate:async()=>{},values:[userId]});
    return response;
  }
  await click(userId);
  assert.doesNotMatch(await click(userId,'gateways'),/测试连接/);
  assert.match(await click(userId,'probe'),/无权/);
  await click(owner);
  assert.match(await click(owner,'gateways'),/测试连接/);
  readable=false;
  assert.match(await click(owner,'probe'),/缺少频道访问/);
  readable=true;
  assert.match(await click(owner,'probe'),/自测成功/);
  g.channels.fetch=async()=>{throw Object.assign(new Error(),{code:'GuildChannelUnowned'});};
  assert.match(await click(owner,'probe'),/请在系统设置选择本服频道/);
  assert.deepEqual(calls,[{guildId:gid,userId:owner,channelId:defaults.channels[0]}]);
  assert.equal(store.jobs.length,0);
});

test('five thousand answers can share one HTML report, larger ones split by rendered size',()=>{
  const messages=Array.from({length:5000},(_,i)=>({
    id:String(1500000000000000000n+BigInt(i)),channelId:defaults.channels[0],content:'答'.repeat(300),
  }));
  const data={guildId:gid,userId,applicationId:'demo5000',messages};
  const parts=splitReports(data);
  assert.equal(parts.length,1);
  assert.ok(parts[0].length>8*1024*1024 && parts[0].length<=20*1024*1024);
  assert.ok(parts[0].includes(messages[4999].id));
  const more=splitReports({...data,messages:messages.map(m=>({...m,content:'答'.repeat(1200)}))});
  assert.ok(more.length>1 && more.every(b=>b.length<=20*1024*1024));
});

test('a size rejection splits new posts and retries reuse only this run’s report IDs',async t=>{
  const store=memory(t);
  const everyone={}, files=[], edited=[];
  const channel={id:defaults.review,guildId:gid,type:ChannelType.GuildText,
    permissionsFor:m=>({has:()=>m!==everyone && m?.user?.id!==userId}),
    send:async p=>{
      if (p.files[0].attachment.length>8*1024*1024) throw Object.assign(new Error(),{status:413});
      files.push(p.files[0].attachment.length);
      return {id:files.length===1?'next':'report'};
    },
    messages:{edit:async id=>edited.push(id)}};
  const g={...guild,roles:{...guild.roles,everyone},channels:{fetch:async id=>({...channel,id})}};
  const job={id:'demo',review:channel.id,userId,applicationId:'demo',scopes:[],posts:['original']};
  const delivery=createDelivery(g,{...store,records:()=>Array.from({length:1000},(_,i)=>({
    id:String(1500000000000000000n+BigInt(i)),channelId:defaults.channels[0],content:'答'.repeat(3000),
  }))});
  await delivery.publish(job,new AbortController().signal);
  assert.deepEqual(edited,[]);
  assert.equal(job.reportId,'report');
  assert.equal(files.length,2);
  assert.ok(files.every(n=>n<=8*1024*1024));
  assert.equal(job.reportLimit,8*1024*1024);
  // A refresh after upgrading from a smaller cap supersedes old attachments.
  delete job.reportLimit;
  const updates=[];
  channel.messages.edit=async id=>{updates.push(id);throw Object.assign(new Error(),{status:500});};
  await assert.rejects(delivery.publish(job,new AbortController().signal),{status:500});
  assert.deepEqual(updates,['report']);
  updates.length=0;
  channel.messages.edit=async (id,p)=>updates.push([id,p.attachments,p.files.length]);
  await delivery.publish(job,new AbortController().signal);
  assert.deepEqual(updates,[['report',[],1],['next',[],0]]);
  assert.deepEqual(job.posts,['original','next']);
  job.reportLimit=8*1024*1024;
  await delivery.publish(job,new AbortController().signal);
  assert.deepEqual(updates.slice(-2),[['next',[],1],['report',[],1]]);
  assert.deepEqual(job.retired,[]);
});

test('Tier 3 caps every new post at 24 MiB, sends the completion last and leaves progress untouched', async t=>{
  const store=memory(t);
  const everyone={}, sends=[], edits=[];
  const MiB=1024*1024;
  const channel={id:defaults.review,guildId:gid,type:ChannelType.GuildText,
    permissionsFor:m=>({has:()=>m!==everyone && m?.user?.id!==userId}),
    send:async p=>{sends.push(p);return {id:String(sends.length)};},
    messages:{edit:async id=>edits.push(id)}};
  const g={...guild,premiumTier:3,roles:{...guild.roles,everyone},channels:{fetch:async id=>({...channel,id})}};
  const job={id:'demo',review:channel.id,userId,applicationId:'demo',scopes:[],posts:['first']};
  const content='答'.repeat(3800);
  const delivery=createDelivery(g,{...store,records:()=>Array.from({length:2400},(_,i)=>({
    id:String(1500000000000000000n+BigInt(i)),channelId:defaults.channels[0],content,
  }))});
  await delivery.publish(job,new AbortController().signal);
  assert.deepEqual(edits,[]);
  assert.equal(sends.length,2);
  assert.ok(sends.every(p=>p.files[0].attachment.length<=24*MiB));
  assert.match(sends[0].content,/第 2\/2 份/);
  assert.match(sends[1].content,/采集完成.*第 1\/2 份/);
  assert.equal(job.reportId,'2');
});

test('interrupted multipart send resumes the same report and does not post completion early',async t=>{
  const store=memory(t), everyone={}, sends=[], edits=[];
  const channel={id:defaults.review,guildId:gid,type:ChannelType.GuildText,
    permissionsFor:m=>({has:()=>m!==everyone && m?.user?.id!==userId}),
    send:async p=>{
      sends.push(p);
      if (sends.length===2) throw Object.assign(new Error(),{status:500});
      return {id:String(sends.length)};
    },
    messages:{edit:async (id,p)=>edits.push({id,p})}};
  const g={...guild,roles:{...guild.roles,everyone},channels:{fetch:async id=>({...channel,id})}};
  const records=Array.from({length:1000},(_,i)=>({
    id:String(1500000000000000000n+BigInt(i)),channelId:defaults.channels[0],content:'答'.repeat(3000),
  }));
  const job={id:'test',review:channel.id,userId,applicationId:'test',scopes:[],posts:['progress'],state:'running'};
  const delivery=createDelivery(g,store);
  const signal=new AbortController().signal;
  job.reportLimit=8*1024*1024;
  await assert.rejects(delivery.publish(job,signal,null,records),{status:500});
  assert.equal(job.reportId,undefined);
  assert.deepEqual(job.posts,['progress','1']);
  assert.doesNotMatch(sends[0].content,/采集完成/);
  const restored=structuredClone(job);
  await delivery.publish(restored,signal,{},records);
  assert.deepEqual(edits.map(e=>e.id),['1']);
  assert.equal(restored.reportId,'3');
  assert.equal(sends[1].nonce,sends[2].nonce);
  assert.match(sends[2].content,/采集完成/);
});

test('refreshing a legacy combined progress and report post never edits the old files',async t=>{
  const store=memory(t), everyone={}, sends=[], edits=[];
  const channel={id:defaults.review,guildId:gid,type:ChannelType.GuildText,
    permissionsFor:m=>({has:()=>m!==everyone && m?.user?.id!==userId}),
    send:async p=>{sends.push(p);return {id:String(sends.length)};},
    messages:{edit:async id=>edits.push(id)}};
  const g={...guild,roles:{...guild.roles,everyone},channels:{fetch:async id=>({...channel,id})}};
  const job={id:'legacy',review:defaults.review,source:defaults.source,userId,applicationId:'legacy',
    decision:'手动采集',scopes:defaults.channels.map(channelId=>({channelId})),count:0,
    posts:['old-report','old-part'],retired:[1],state:'done'};
  store.jobs.push(job);
  store.save(job);
  const queue=createQueue({store,guild:g,owner,delivery:createDelivery(g,store),search:{page:async()=>({messages:[]})}});
  queue.resume(job,owner);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.deepEqual(edits,['1']);
  assert.equal(sends.length,2);
  assert.equal(job.reportId,'2');
  assert.deepEqual(job.posts,['1']);
  assert.equal(job.retired,undefined);
});

test('only confirmed Discord attachment paths are cached, with the original filename positions',t=>{
  const store=memory(t);
  const channelId=defaults.channels[0],id='1500000000000000000';
  const url='https://cdn.discordapp.com/attachments/'+channelId+'/'+id+'/photo.png?ex=ff&is=00&hm=012abc';
  const file={id,filename:'photo.png',url,content_type:'image/png'};
  const unsafe=[url.replace(channelId,userId),url.replace(id,userId),url.replace('.com/','.com.example/'),
    url.replace('photo.png','%2Fother.png'),url+'&token=private','javascript:alert(1)'];
  const job={id:'test',index:0,count:0,scopes:[{channelId}]};
  store.save(job);
  store.savePage(job,[{...hit('1500000000000000001'),attachments:[
    ...unsafe.map(url=>({...file,url})),file,
    {...file,filename:'test.zip',url:url.replace('photo.png','test.zip'),content_type:'application/zip'},
  ]}],channelId);
  const [item]=store.records(job);
  assert.deepEqual(item.media.slice(0,-2),unsafe.map(()=>null));
  assert.deepEqual(item.media.at(-2),{id,url,image:true});
  assert.equal(item.media.at(-1).image,false);
  assert.equal(item.files.at(-1),'test.zip');
  assert.doesNotMatch(JSON.stringify(item),/private|javascript|example/);
  const renewed=url.replace('ex=ff','ex=ffff');
  store.savePage(job,[{...hit(item.id),attachments:[{...file,url:renewed}]}],channelId);
  assert.equal(store.records(job)[0].media[0].url,renewed);
  assert.equal(job.count,1);
});

test('large attachments split into self-contained reports',()=>{
  const data = {guildId:gid,userId,applicationId:'abcd1234ef56',messages:[1,2,3].map(n=>({
    id:'12000000000000000'+n,channelId:defaults.channels[0],content:'abc'.repeat(1000),
  }))};
  const limit=splitReports({...data,messages:data.messages.slice(0,1)})[0].length+1000;
  const parts=splitReports(data,limit);
  assert.equal(parts.length,3);
  for (const part of parts) assert.ok(part.length <= limit && part.toString().includes('</html>'));
});

test('SQLite writes plaintext JSON and converts legacy rows atomically across batches', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'qa-upgrade-'));
  const file = path.join(directory, gid + '.sqlite');
  const opts = {defaults, directory, guildId:gid};
  let store, db;
  t.after(() => {
    db?.close();
    store?.close();
    fs.unlinkSync(file);
    fs.rmdirSync(directory);
  });
  const job = {id:'test', userId, scopes:[{channelId:defaults.channels[0]}], index:0, count:0, state:'running'};
  store = openStore(opts);
  store.configure({auto:false});
  store.save(job);
  const ids = Array.from({length:251},(_,n)=>String(1500000000000000000n-BigInt(n)));
  for (let i=0; i<ids.length; i+=25) {
    store.savePage(job, ids.slice(i,i+25).map(id=>hit(id)), defaults.channels[0]);
  }
  store.close();
  store = null;
  db = new DatabaseSync(file);
  assert.equal(JSON.parse(db.prepare('SELECT data FROM settings').get().data).auto, false);
  assert.equal(JSON.parse(db.prepare('SELECT data FROM jobs').get().data).count, 251);
  assert.equal(JSON.parse(db.prepare('SELECT data FROM records WHERE mid=?').get(ids[0]).data).content, 'test ' + ids[0]);
  // Simulate a version-zero store with opaque envelopes and a bad final row.
  const tables = ['settings','jobs','records'];
  db.exec('BEGIN; PRAGMA user_version=0');
  for (const table of tables) {
    const update = db.prepare(`UPDATE ${table} SET data=? WHERE rowid=?`);
    for (const row of db.prepare(`SELECT rowid AS rid,data FROM ${table}`).all()) {
      update.run(JSON.stringify({format:'discord-api-bot-encrypted-json', ciphertext:Buffer.from(row.data).toString('base64')}),row.rid);
    }
  }
  db.exec('COMMIT');
  db.close();
  db = null;
  let calls = 0;
  const decryptLegacy = envelope => {
    calls++;
    if (calls === 253) throw new Error('invalid legacy key');
    return {encrypted:true, value:JSON.parse(Buffer.from(envelope.ciphertext,'base64').toString())};
  };
  assert.throws(()=>openStore({...opts,decryptLegacy}),/invalid legacy key/);
  db = new DatabaseSync(file);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,0);
  for (const table of tables) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE json_extract(data,'$.ciphertext') IS NULL`).get().n,0);
  }
  db.close();
  db = null;
  store = openStore({...opts,decryptLegacy});
  assert.equal(calls,506);
  assert.equal(store.config.auto,false);
  assert.equal(store.jobs[0].scopes[0].before,ids.at(-1));
  store.savePage(store.jobs[0],[hit(ids.at(-1)),hit('1499999999999999000')],defaults.channels[0]);
  store.close();
  store = openStore(opts);
  assert.equal(store.jobs[0].count,252);
  assert.equal(store.records(job).length,252);
  assert.equal(store.records(job)[0].content,'test 1499999999999999000');
});

test('SQLite recovery resumes the last committed page and prunes expired messages with the job', async t=>{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'qa-recovery-'));
  const opts={defaults,directory,guildId:gid};
  const first=openStore(opts);
  first.configure({channels:[defaults.channels[0]]});
  const started=Promise.withResolvers();
  const search={page:async ({before,signal})=>{
    if (!before) return {messages:[hit('120000000000000002')]};
    started.resolve();
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
  }};
  const queue=createQueue({store:first,guild,owner,search,delivery:output});
  await queue.accept(app);
  await started.promise;
  await queue.stop();
  first.close();
  const store=openStore(opts);
  t.after(()=>{
    store.close();
    fs.unlinkSync(path.join(directory, gid + '.sqlite'));
    fs.rmdirSync(directory);
  });
  const seen=[];
  const restart=createQueue({store,guild,owner,delivery:output,search:{
    page:async req=>{seen.push(req.before);return {messages:[]};}
  }});
  restart.wake();
  await restart.idle();
  assert.deepEqual(seen,['120000000000000002']);
  const [job]=store.jobs;
  assert.equal(job.state,'done');
  assert.equal(store.records(job).length,1);
  job.updated=0;
  store.prune();
  assert.equal(store.jobs.length,0);
  assert.equal(store.records(job).length,0);
});

test('a closed application found when revalidating never starts a thread or search', async t=>{
  const store=memory(t);
  const everyone={};
  const target={type:0,id:defaults.review,guildId:gid,
    permissionsFor:member=>({has:()=>member!==everyone && member?.user?.id!==userId}),messages:{fetch:async()=>card('❌ 已拒绝')}};
  const g={...guild,roles:{...guild.roles,everyone},channels:{fetch:async()=>target}};
  let searched=false;
  const queue=createQueue({store,guild:g,owner,delivery:createDelivery(g,store),search:{page(){searched=true;}}});
  const job=await queue.accept(app);
  await queue.idle();
  assert.equal(searched,false);
  assert.equal(job.decision,'已拒绝');
  assert.equal(job.posts.length,0);
  assert.throws(()=>queue.resume(job,owner),/已结束/);
});

test('an applicant with review access can receive their own volunteer report automatically and manually',async t=>{
  const store=memory(t);
  const everyone={}, sent=[], message=volunteerCard();
  const permissionsFor=m=>({has:()=>m!==everyone});
  const destination=id=>({id,guildId:gid,type:ChannelType.GuildText,permissionsFor,
    send:async payload=>{sent.push({id,payload});return {id:String(sent.length)};},
    messages:{fetch:async()=>message,edit:async()=>{}}});
  message.hasThread=true;
  const thread={...destination(message.id),isThread:()=>true,parentId:defaults.review};
  const g=roleGuild();
  g.roles.everyone=everyone;
  g.channels={fetch:async id=>id===thread.id?thread:destination(id)};
  const queue=createQueue({store,guild:g,owner:userId,delivery:createDelivery(g,store),
    search:{page:async()=>({messages:[]})}});
  const auto=await queue.accept(parseApplication(message,store.config,g));
  await queue.idle();
  assert.equal(auto.state,'done');
  const manual=queue.manual(userId,userId);
  await queue.idle();
  assert.equal(manual.state,'done');
  assert.deepEqual(sent.map(m=>m.id),[thread.id,thread.id,defaults.review,defaults.review]);
  assert.deepEqual(sent.filter(m=>m.payload.files).map(m=>m.id),[thread.id,defaults.review]);
});

test('a restricted review room still rejects bot accounts and missing guild members',async t=>{
  const store=memory(t), everyone={};
  const target={id:defaults.review,type:ChannelType.GuildText,guildId:gid,permissionsFor:m=>({has:()=>m!==everyone})};
  const g={...guild,roles:{...guild.roles,everyone},channels:{fetch:async()=>target},
    members:{fetch:async()=>({user:{id:userId,bot:true}})}};
  const begin=()=>createDelivery(g,store).begin({...app,review:defaults.review,scopes:[]},null,
    new AbortController().signal);
  await assert.rejects(begin(),/不能采集 Bot/);
  g.members.fetch=async()=>{throw Object.assign(new Error('Unknown Member'),{code:10007});};
  await assert.rejects(begin(),{code:10007});
});

test('an empty proxy page is checked against the primary index before completing', async t=>{
  const store=memory(t);
  store.configure({channels:defaults.channels.slice(0,1)});
  const messages=[hit('120000000000000002'),hit('120000000000000001')];
  const client={rest:{get:async()=>({total_results:messages.length,messages:messages.length?[[messages.shift()]]:[]})}};
  let checked=0;
  const search=createSearch({client,env:{QA_GATEWAY_URL:'https://gateway.example.org',QA_GATEWAY_KEY:'only-a-test'},fetchImpl:async ()=>{
    checked++;
    return Response.json({messages:[],total_results:0});
  }});
  const queue=createQueue({store,guild,owner,search,delivery:output});
  const job=await queue.accept(app);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.equal(checked,2);
  assert.equal(store.records(job).length,2);
});

test('when the parent index misses threads, scoped search includes only its active and archived public posts',async t=>{
  const store=memory(t);
  const [parentId]=defaults.channels;
  store.configure({channels:[parentId]});
  const active='120000000000000001', archived='120000000000000002';
  const thread=(id,type=11)=>({id,parentId,guildId:gid,type});
  const parent={id:parentId,threads:{fetchArchived:async()=>({hasMore:false,threads:[thread(archived)]})}};
  const g={...guild,channels:{cache:new Map([[parentId,parent]]),
    fetchActiveThreads:async()=>({threads:[thread(active),thread('120000000000000005',12)]})}};
  const queries=[];
  const search=createSearch({env:{},client:{rest:{get:async (_, {query})=>{
    queries.push(query.getAll('channel_id'));
    if (queries.length!==2) return {messages:[],total_results:0};
    return {messages:[[hit('120000000000000004',archived)]],total_results:1,
      threads:[{id:archived,type:11,parent_id:parentId}]};
  }}}});
  const queue=createQueue({guild:g,store,search,owner,delivery:output});
  const job=await queue.accept(app);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.deepEqual(queries,[[parentId],[active,archived],[active,archived]]);
  assert.equal(store.records(job)[0].channelId,archived);
});

test('a parent hit in one public thread does not suppress a missing older hit in another', async t => {
  const store = memory(t);
  const [parentId] = defaults.channels;
  store.configure({channels:[parentId]});
  const a='120000000000000001', b='120000000000000002';
  const thread = id => ({id,parentId,guildId:gid,type:ChannelType.PublicThread});
  const parent = {id:parentId, threads:{fetchArchived:async()=>({hasMore:false,threads:[thread(b)]})}};
  const g = {...guild,channels:{cache:new Map([[parentId,parent]]),
    fetchActiveThreads:async()=>({threads:[thread(a)]})}};
  const queries=[];
  const search={page:async ({threadIds,before})=>{
    queries.push(threadIds);
    return {messages:before ? [] : [threadIds ? hit('120000000000000004',b) : hit('120000000000000005',a)]};
  }};
  const queue=createQueue({guild:g,store,search,owner,delivery:output});
  const job=await queue.accept(app);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.deepEqual(queries,[undefined,undefined,[b],[b]]);
  assert.deepEqual(store.records(job).map(m=>m.channelId),[b,a]);
  assert.equal(job.scopes[0].after,'120000000000000005');
  assert.equal(job.scopes[0].parentHits,undefined);
});

test('direct mixed and private-only pages advance without storing private messages or passing their cursors to a gateway', async t => {
  const store = memory(t);
  const [parentId]=defaults.channels;
  store.configure({channels:[parentId]});
  const privateId='120000000000000001';
  const pages = [
    [hit('120000000000000005'),hit('120000000000000004',privateId)],
    [hit('120000000000000003',privateId)],
    [hit('120000000000000002')], [],
  ];
  const cursors=[], proxies=[];
  const search=createSearch({env:{QA_BULES_URL:'https://example.org',QA_BULES_KEY:'offline'},
    client:{rest:{get:async (_, {query})=>{
      cursors.push(query.get('max_id'));
      const messages=pages.shift().map(m=>[m]);
      return {messages,total_results:cursors.length===1 ? 4 : messages.length,
        threads:[{id:privateId,parent_id:parentId,type:ChannelType.PrivateThread}]};
    }}},fetchImpl:async url=>{
      proxies.push(url.searchParams.get('max_id'));
      return Response.json({messages:[],total_results:0});
    }});
  const queue=createQueue({guild,store,search,owner,delivery:output});
  const job=await queue.accept(app);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.deepEqual(cursors,[null,'120000000000000004','120000000000000003','120000000000000002']);
  assert.deepEqual(proxies,['120000000000000002']);
  assert.deepEqual(store.records(job).map(m=>m.id),['120000000000000002','120000000000000005']);
  assert.equal(job.count,2);
});

test('deleted progress cannot fail a delivered report, and wait and upload time are excluded',async t=>{
  const store=memory(t), everyone={}, sent=[], edits=[];
  const secondUser='100000000000000040';
  let clock=0;
  t.mock.method(performance,'now',()=>clock);
  const channel={id:defaults.review,guildId:gid,type:ChannelType.GuildText,
    permissionsFor:m=>({has:()=>m!==everyone && ![userId,secondUser].includes(m?.user?.id)}),
    send:async p=>{
      sent.push(p);
      if (p.files) clock+=60000;
      return {id:String(sent.length)};
    },
    messages:{edit:async (id,p)=>{
      edits.push({id,content:p.content,sent:sent.length});
      throw Object.assign(new Error(),{status:404,code:10008});
    }}};
  const g={...guild,roles:{...guild.roles,everyone},channels:{fetch:async id=>({...channel,id})}};
  const queue=createQueue({store,guild:g,owner,delivery:createDelivery(g,store),
    search:{page:async()=>{clock+=1500;return {messages:[]};}}});
  const first=queue.manual(userId,owner);
  const second=queue.manual(secondUser,owner);
  await queue.idle();
  assert.equal(sent.length,4);
  assert.deepEqual(edits.map(e=>[e.id,e.sent]),[['1',2],['3',4]]);
  for (const job of [first,second]) {
    assert.equal(job.state,'done');
    assert.equal(job.elapsedMs,3000);
    assert.match(sent[Number(job.reportId)-1].content,/用时 3 秒$/);
  }
});

test('manual refresh recovers missing progress, never on ordinary updates or forbidden edits', async t => {
  const store=memory(t);
  const everyone={};
  const sent=[], edits=[];
  let error;
  const channel={id:defaults.review,guildId:gid,type:ChannelType.GuildText,
    permissionsFor:m=>({has:()=>m!==everyone && m?.user?.id!==userId}),
    send:async payload=>{sent.push(payload);return {id:String(sent.length)};},
    messages:{edit:async id=>{ if (error) throw error; edits.push(id); }}};
  const g={...guild,roles:{...guild.roles,everyone},channels:{fetch:async id=>({...channel,id})}};
  const delivery=createDelivery(g,store);
  const queue=createQueue({store,guild:g,owner,delivery,search:{page:async()=>({messages:[]})}});
  const job=queue.manual(userId,owner);
  await queue.idle();
  error=Object.assign(new Error(),{status:404,code:10008});
  await assert.rejects(delivery.update(job),{code:10008});
  error=Object.assign(new Error(),{status:403,code:50013});
  queue.resume(job,owner);
  await queue.idle();
  assert.equal(job.state,'failed');
  assert.equal(sent.length,2);
  error=Object.assign(new Error(),{status:404,code:10008});
  const send=channel.send;
  channel.send=async payload=>{error=null;return send(payload);};
  queue.resume(job,owner);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.equal(sent.length,4);
  assert.equal(new Set(sent.map(m=>m.nonce)).size,4);
  assert.equal(job.posts[0],'3');
  assert.equal(job.reportId,'4');
  assert.equal(sent[2].files,undefined);
  assert.ok(sent[3].files.length);
  assert.deepEqual(edits,['1','3']);
});

test('delayed channel validation cannot overwrite settings after session replacement or job admission',async t=>{
  const store=memory(t);
  const everyone={};
  const g={...guild,roles:{...guild.roles,everyone},channels:{}};
  const panel=createPanel({guild:g,store,owner,queue:{},search:{}});
  for (const mode of ['session','queued']) {
    const started=Promise.withResolvers(), gate=Promise.withResolvers();
    g.channels.fetch=async id=>{
      started.resolve();
      await gate.promise;
      return {id,guildId:gid,type:ChannelType.GuildText,permissionsFor:m=>({has:()=>m!==everyone})};
    };
    store.setSession(owner,'000000000000');
    let response;
    const pending=panel.handle({guildId:gid,user:{id:owner},isChatInputCommand:()=>false,
      customId:'qa:'+owner+':000000000000:review',values:[messageId],
      deferUpdate:async()=>{},reply:async p=>{response=p;}});
    await started.promise;
    if(mode==='session') store.setSession(owner,'111111111111');
    else store.jobs.push({state:'queued'});
    gate.resolve();
    await pending;
    assert.match(response.content,/未保存/);
    assert.equal(store.config.review,defaults.review);
  }
});

test('panel session survives bot restart via SQLite while invalidating superseded panels', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-session-'));
  const opts = { defaults, directory, guildId: gid };
  let store = openStore(opts);
  t.after(() => {
    store?.close();
    fs.unlinkSync(path.join(directory, gid + '.sqlite'));
    fs.rmdirSync(directory);
  });
  const makeInteract = s => {
    const p = createPanel({ store: s, guild, owner, search: { status: () => '' }, queue: {} });
    return async (id, action) => {
      let response;
      const send = async payload => { response = payload; };
      await p.handle({ guildId: gid, user: { id }, commandName: '盾构', isChatInputCommand: () => !action,
        customId: action, reply: send, editReply: send, deferUpdate: async () => {} });
      return response;
    };
  };
  let interact = makeInteract(store);
  const first = await interact(owner);
  const autoId = panel => panel.components[0].components[2].components[0].custom_id.replace(/tasks$/, 'auto');
  store.close();
  // Simulate Bot process restart reopening the SQLite store.
  store = openStore(opts);
  interact = makeInteract(store);
  assert.equal(store.config.auto, true);
  await interact(owner, autoId(first));
  assert.equal(store.config.auto, false);
});

test('sub-thread source and private sub-thread review validate membership, skip nested threads, and unarchive on edit', async t => {
  const sourceThreadId = '140000000000000001', reviewThreadId = '140000000000000002', parentTextId = '140000000000000003';
  const botId = '100000000000000099';
  const store = openStore({ defaults: { ...defaults, source: sourceThreadId, review: reviewThreadId }, directory: ':memory:', guildId: gid });
  t.after(store.close);
  const everyone = {};
  const publicPerms = () => ({ has: perm => perm !== 'ManageThreads' });
  const sent = [], edits = [];
  let archived = true, actorInReview = false;
  const sourceThread = {
    id: sourceThreadId, parentId: parentTextId, guildId: gid, type: ChannelType.PublicThread,
    isThread: () => true, permissionsFor: publicPerms,
    messages: { fetch: async () => ({ ...card(), channelId: sourceThreadId, startThread: async () => { throw new Error('must not nest thread'); } }) },
  };
  const reviewThread = {
    id: reviewThreadId, parentId: parentTextId, guildId: gid, type: ChannelType.PrivateThread,
    get archived() { return archived; }, locked: false, isThread: () => true, permissionsFor: publicPerms,
    setArchived: async next => { archived = next; },
    members: {
      fetch: async ({ member }) => {
        if (member === botId || member === userId || (member === owner && actorInReview)) return { id: member };
        throw Object.assign(new Error('Unknown Member'), { status: 404, code: 10007 });
      },
    },
    send: async payload => { archived = false; sent.push(payload); return { id: sent.length===1?'4444':'5555' }; },
    messages: { edit: async (id, payload) => { assert.equal(archived, false); edits.push(payload); } },
  };
  const parentText = { id: parentTextId, guildId: gid, type: ChannelType.GuildText, permissionsFor: publicPerms };
  const g = {
    ...guild,
    members: { me: { id: botId, user: { id: botId } }, fetch: async ({ user }) => ({ id: user, user: { id: user } }) },
    roles: { ...guild.roles, everyone },
    channels: {
      cache: new Map(defaults.channels.map(id => [id, { id, guildId: gid, type: ChannelType.GuildForum }])),
      fetch: async id => {
        if (id === sourceThreadId) return sourceThread;
        if (id === reviewThreadId) return reviewThread;
        if (id === parentTextId) return parentText;
        return { id, guildId: gid, type: ChannelType.GuildForum, permissionsFor: publicPerms };
      },
    },
  };
  const delivery = createDelivery(g, store);
  const search = { page: async () => ({ messages: [] }) };
  const queue = createQueue({ store, guild: g, owner, search, delivery });
  const threadApp = parseApplication({ ...card(), channelId: sourceThreadId }, store.config, g);
  assert.equal(threadApp.userId, userId);

  // The operator still needs access even when the applicant is a thread member.
  const blocked = queue.manual(userId, owner);
  await queue.idle();
  assert.equal(blocked.state, 'failed');
  assert.match(blocked.notice, /操作者需要有权访问/);
  assert.equal(sent.length,0);

  // The private thread can include the applicant even under a public parent.
  actorInReview = true;
  const job = await queue.accept(threadApp);
  await queue.idle();
  assert.equal(job.state, 'done');
  assert.equal(job.postChannelId, reviewThreadId);
  assert.equal(sent.length, 2);
  assert.equal(job.reportId,'5555');
  assert.equal(edits.length,1);
  assert.ok(edits[0].content.endsWith('[查看报告](https://discord.com/channels/'+gid+'/'+reviewThreadId+'/5555)'));

  // Re-archive thread and verify decision update unarchives before editing.
  archived = true;
  await queue.accept({ ...threadApp, decision: '已通过' });
  assert.equal(archived, false);
  assert.match(edits.at(-1).content, /已通过/);

  // Verify panel settings picker, test-check modal, and detail post link with sub-threads.
  const panel = createPanel({ store, guild: g, owner, search: { status: () => '' }, queue });
  let replyPayload;
  const callPanel = async (customId, extra = {}) => {
    await panel.handle({
      guildId: gid, user: { id: owner }, commandName: '盾构',
      isChatInputCommand: () => !customId, customId,
      reply: async p => { replyPayload = p; }, editReply: async p => { replyPayload = p; },
      deferUpdate: async () => {}, ...extra,
    });
    return replyPayload;
  };
  const home = await callPanel();
  const token = home.components[0].components[2].components[0].custom_id.split(':')[2];
  const pfx = `qa:${owner}:${token}:`;
  const settingsView = await callPanel(pfx + 'settings');
  const sourcePicker = settingsView.components[0].components[1].components[0];
  assert.ok(sourcePicker.channel_types.includes(ChannelType.PublicThread));
  assert.ok(sourcePicker.channel_types.includes(ChannelType.PrivateThread));

  const checked = await callPanel(pfx + 'check', {
    fields: { getTextInputValue: () => `https://discord.com/channels/${gid}/${sourceThreadId}/${messageId}` },
  });
  assert.match(JSON.stringify(checked), /识别成功 · abcd1234ef56/);

  // Same-thread source & review links directly to the thread instead of messageId.
  await callPanel(pfx + 'source', { values: [reviewThreadId] });
  assert.equal(store.config.source, reviewThreadId);
  const submit = (source,review) => callPanel(pfx + 'saveaddress', {
    fields:{getTextInputValue:key=>key==='source'?source:review},
  });
  const link = 'https://discord.com/channels/' + gid + '/' + sourceThreadId + '/' + messageId;
  assert.match(JSON.stringify(await submit(link.replace(gid,userId),reviewThreadId)),/本服/);
  assert.match(JSON.stringify(await submit(link,parentTextId)),/全员/);
  assert.equal(store.config.source,reviewThreadId);
  await submit(link,reviewThreadId);
  assert.equal(store.config.source,sourceThreadId);
  assert.equal(store.config.review,reviewThreadId);
  const detailView = await callPanel(pfx + 'detail:' + job.id);
  assert.match(JSON.stringify(detailView), new RegExp(`${gid}/${reviewThreadId}/5555`));
});

test('splits a large channel into disjoint time-interval shards across bot, bules and gateway concurrently without gaps', async t => {
  const store = memory(t);
  const [channelId] = defaults.channels;
  store.configure({ channels: [channelId] });
  // 100 real-format 64-bit snowflakes spaced 10s apart (including exact 0 lower-22-bit boundary IDs).
  const epoch = 1420070400000n;
  const baseMs = 1760000000000n;
  const dataset = Array.from({ length: 100 }, (_, i) => {
    const ms = baseMs + BigInt(i) * 10000n;
    const sf = String(((ms - epoch) << 22n) | BigInt(i % 4));
    return hit(sf, channelId);
  }).reverse(); // newest first

  const queryDataset = q => {
    const min = q.get('min_id') ? BigInt(q.get('min_id')) : 0n;
    const max = q.get('max_id') ? BigInt(q.get('max_id')) : (1n << 64n);
    const limit = Number(q.get('limit') || 25);
    const offset = Number(q.get('offset') || 0);
    const order = q.get('sort_order') || 'desc';
    let filtered = dataset.filter(m => BigInt(m.id) > min && BigInt(m.id) < max);
    if (order === 'asc') filtered = [...filtered].reverse();
    return {
      total_results: filtered.length,
      messages: filtered.slice(offset, offset + limit).map(m => [m]),
    };
  };

  let inFlight = 0, maxInFlight = 0;
  const sourceRanges = { bot: [], bules: [], gateway: [] };
  const releaseAll = Promise.withResolvers();
  let shardBarriersHit = 0;
  const track = async (name, q) => {
    const isShardPage = q.get('limit') === '25' && q.has('max_id');
    if (isShardPage) {
      sourceRanges[name].push([q.get('min_id') || null, q.get('max_id') || null]);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (++shardBarriersHit === 3) releaseAll.resolve();
      if (shardBarriersHit <= 3) await releaseAll.promise;
      inFlight--;
    }
    return queryDataset(q);
  };

  const search = createSearch({
    env: {
      QA_BULES_URL: 'http://127.0.0.1:8765', QA_BULES_KEY: 'test-bules',
      QA_GATEWAY_URL: 'https://gateway.example.org', QA_GATEWAY_KEY: 'test-gateway',
    },
    retryBaseMs: 0,
    client: { rest: { get: async (_, { query }) => track('bot', query) } },
    fetchImpl: async url => Response.json(await track(url.protocol === 'http:' ? 'bules' : 'gateway', url.searchParams)),
  });
  const queue = createQueue({ store, guild, owner, search, delivery: output });
  const job = await queue.accept(app);
  await queue.idle();

  assert.equal(job.state, 'done');
  assert.equal(maxInFlight, 3);
  assert.ok(sourceRanges.bot.length > 0 && sourceRanges.bules.length > 0 && sourceRanges.gateway.length > 0);
  // Every single one of the 100 messages is captured with zero gaps and zero duplicates.
  const savedIds = store.records(job).map(m => m.id);
  const expectedIds = [...dataset].reverse().map(m => m.id);
  assert.deepEqual(savedIds, expectedIds);
  assert.equal(job.count, 100);
  assert.equal(job.scopes[0].shards, undefined);
  assert.equal(job.scopes[0].after, dataset[0].id);

  // Incremental refresh after a sharded crawl fetches only newer messages.
  const newer = hit(String(((baseMs + 2000n * 10000n - epoch) << 22n) | 1n), channelId);
  dataset.unshift(newer);
  queue.resume(job, owner);
  await queue.idle();
  assert.equal(job.state, 'done');
  assert.equal(job.count, 101);
  assert.equal(job.scopes[0].after, newer.id);
});

test('sharded failure aborts sibling sources, persists per-shard cursors and resumes only unfinished shards', async t => {
  const store = memory(t);
  const [channelId] = defaults.channels;
  store.configure({ channels: [channelId] });
  const epoch = 1420070400000n;
  const baseMs = 1760000000000n;
  const dataset = Array.from({ length: 140 }, (_, i) => {
    const sf = String(((baseMs + BigInt(i) * 10000n - epoch) << 22n));
    return hit(sf, channelId);
  }).reverse();

  const queryDataset = q => {
    const min = q.get('min_id') ? BigInt(q.get('min_id')) : 0n;
    const max = q.get('max_id') ? BigInt(q.get('max_id')) : (1n << 64n);
    const limit = Number(q.get('limit') || 25);
    const offset = Number(q.get('offset') || 0);
    const filtered = dataset.filter(m => BigInt(m.id) > min && BigInt(m.id) < max);
    return { total_results: filtered.length, messages: filtered.slice(offset, offset + limit).map(m => [m]) };
  };

  let failGateway = true, bulesCallsAfterFail = 0;
  const bulesFinished = Promise.withResolvers();
  let bulesPages = 0;
  const search = createSearch({
    env: {
      QA_BULES_URL: 'http://127.0.0.1:8765', QA_BULES_KEY: 'test-bules',
      QA_GATEWAY_URL: 'https://gateway.example.org', QA_GATEWAY_KEY: 'test-gateway',
    },
    maxAttempts: 1,
    retryBaseMs: 0,
    client: { rest: { get: async (_, { query }) => queryDataset(query) } },
    fetchImpl: async url => {
      if (url.protocol === 'http:') {
        if (!failGateway) bulesCallsAfterFail++;
        const page = queryDataset(url.searchParams);
        bulesPages++;
        const lastId = page.messages.at(-1)?.[0]?.id;
        const minId = url.searchParams.get('min_id');
        if (!page.messages.length || (lastId && minId && BigInt(lastId) <= BigInt(minId) + 1n)) {
          setTimeout(() => bulesFinished.resolve(), 10);
        }
        return Response.json(page);
      }
      if (failGateway) {
        // Let bules complete its shard before gateway fails.
        await bulesFinished.promise;
        return Response.json({ error: 'down' }, { status: 503 });
      }
      return Response.json(queryDataset(url.searchParams));
    },
  });
  const queue = createQueue({ store, guild, owner, search, delivery: output });
  const job = await queue.accept(app);
  await queue.idle();

  assert.equal(job.state, 'failed');
  assert.match(job.notice, /网关/);
  assert.equal(job.scopes[0].shards.length, 3);
  const bulesShard = job.scopes[0].shards.find(s => s.source === 'bules');
  assert.equal(bulesShard.done, true);
  assert.equal(job.scopes[0].shards.find(s => s.source === 'gateway').done, false);

  // Restore gateway and resume: bules's already-finished shard is skipped, remaining shards finish cleanly.
  failGateway = false;
  queue.resume(job, owner);
  await queue.idle();
  assert.equal(job.state, 'done');
  assert.equal(bulesCallsAfterFail, 0);
  assert.equal(job.count, 140);
  assert.equal(store.records(job).length, 140);
});

test('falls back to ascending equal-time split when remaining estimate exceeds Discord offset cap', async t => {
  const store = memory(t);
  const [channelId] = defaults.channels;
  store.configure({ channels: [channelId] });
  const epoch = 1420070400000n;
  const baseMs = 1760000000000n;
  const dataset = Array.from({ length: 60 }, (_, i) => {
    const sf = String(((baseMs + BigInt(i) * 60000n - epoch) << 22n));
    return hit(sf, channelId);
  }).reverse();

  let sawAsc = false, sawHighOffset = false;
  const queryDataset = (q, inflateFirst = false) => {
    const min = q.get('min_id') ? BigInt(q.get('min_id')) : 0n;
    const max = q.get('max_id') ? BigInt(q.get('max_id')) : (1n << 64n);
    const limit = Number(q.get('limit') || 25);
    const offset = Number(q.get('offset') || 0);
    const order = q.get('sort_order') || 'desc';
    if (order === 'asc') sawAsc = true;
    if (offset > 9975) sawHighOffset = true;
    let filtered = dataset.filter(m => BigInt(m.id) > min && BigInt(m.id) < max);
    if (order === 'asc') filtered = [...filtered].reverse();
    return {
      total_results: inflateFirst ? 20000 : filtered.length,
      messages: filtered.slice(offset, offset + limit).map(m => [m]),
    };
  };

  let firstBot = true;
  const search = createSearch({
    env: {
      QA_BULES_URL: 'http://127.0.0.1:8765', QA_BULES_KEY: 'test-bules',
      QA_GATEWAY_URL: 'https://gateway.example.org', QA_GATEWAY_KEY: 'test-gateway',
    },
    retryBaseMs: 0,
    client: { rest: { get: async (_, { query }) => {
      const inflate = firstBot;
      firstBot = false;
      return queryDataset(query, inflate);
    } } },
    fetchImpl: async url => Response.json(queryDataset(url.searchParams)),
  });
  const queue = createQueue({ store, guild, owner, search, delivery: output });
  const job = await queue.accept(app);
  await queue.idle();

  assert.equal(job.state, 'done');
  assert.equal(sawAsc, true);
  assert.equal(sawHighOffset, false);
  assert.equal(job.count, 60);
});
