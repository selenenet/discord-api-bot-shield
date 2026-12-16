'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { PermissionFlagsBits:P } = require('discord.js');
const { create, cast, tally, points, settle, pool } = require('../src/election');
const { createElections, command, grant } = require('../src/election-panel');
const { view } = require('../src/election-ui');
const { electionPath, openElections } = require('../src/election-store');

const key = crypto.randomBytes(32);
function encrypt(data) {
  const iv=crypto.randomBytes(12);
  const cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
  const blob=Buffer.concat([cipher.update(JSON.stringify(data)),cipher.final()]);
  return JSON.stringify([iv,cipher.getAuthTag(),blob].map(x=>x.toString('base64')));
}
function decrypt(row) {
  const [iv,tag,blob]=row.map(x=>Buffer.from(x,'base64'));
  const decipher=crypto.createDecipheriv('aes-256-gcm',key,iv);
  decipher.setAuthTag(tag);
  return {encrypted:true,value:JSON.parse(Buffer.concat([decipher.update(blob),decipher.final()]).toString())};
}
const database = (file=':memory:') => openElections({file,encrypt,decrypt,key});
const member = (id,...roles) => ({id,user:{id,bot:false},displayName:'成员'+id,roles:{cache:new Set(roles),
  highest:{comparePositionTo:()=>1}},permissions:{has:p=>roles.includes('admin') && p===P.Administrator}});
function round(n=26) {
  const e=create('server','channel','owner');
  e.roles={candidate:'c',management:'m',public:'p'};
  e.phase='open';
  e.ends=1000;
  e.candidates=Array.from({length:n},(_,i)=>({name:'成员'+i,id:String(101+i)}));
  return e;
}
const votesFor = (group,ids) => ids.map(id=>({group,choices:[id]}));
test('elector pools, exact 30/70 weighting, admin-only role and no public totals',()=>{
  const e=round();
  assert.equal(command.toJSON().default_member_permissions,'8');
  assert.equal(pool(e,member('v','p','m')),'management');
  assert.throws(()=>pool(e,member('v','admin')),/管理或大众/);
  assert.throws(()=>pool(e,{...member('v','p'),user:{bot:true}}),/机器人/);
  const ballots=[...votesFor('management',['101','102']),...votesFor('public',['102','103','103','103'])];
  const r=tally(e,ballots);
  assert.deepEqual(r.totals,{management:2,public:4});
  assert.deepEqual(r.rows.slice(0,3).map(x=>points(x.score,r.den)),['52.500','32.500','15.000']);
  assert.equal(r.rows[0].id,'103');
  assert.equal(points(tally(e,[ballots[0]]).rows[0].score,1n),'30.000');
  assert.match(view(e,'admin').stats(r,0).embeds[0].description,/距管理.*距预备/);
  assert.doesNotMatch(JSON.stringify(view(e).board()),/52.500|票数分析/);
});
test('ballot enforces 12 distinct candidates, eligibility, edit version, close and withdrawal',()=>{
  const e=round(), v=member('v','p'), ids=e.candidates.map(x=>x.id);
  const ballot=cast(e,v,ids.slice(0,12),null,0,999);
  for(const bad of [ids.slice(0,13),['101','101'],['alien']])
    assert.throws(()=>cast(e,v,bad,ballot,1,999),/不同/);
  assert.throws(()=>cast(e,v,[],ballot,0,999),/另一个/);
  assert.throws(()=>cast(e,v,[],ballot,1,1000),/截止/);
  const next=cast(e,v,[],ballot,1,999);
  assert.equal(tally(e,[next]).voters,0);
});
test('both seat boundaries and exact live gaps, no zero vote fill',()=>{
  const e=round(), votes=e.candidates.flatMap((c,i)=>Array(26-i).fill({choices:[c.id],group:'public'}));
  const r=settle(e,votes,null,null,1000);
  assert.deepEqual(e.winner,e.candidates.slice(0,12).map(x=>x.id));
  assert.deepEqual(e.reserve,e.candidates.slice(12,24).map(x=>x.id));
  assert.deepEqual(r.rows[24].gaps,[13n*70n,70n]);
  assert.deepEqual(r.rows[12].gaps,[70n,0n]);
  assert.equal(r.rows[24].seat,'out');
  assert.equal(e.phase,'done');
  assert.throws(()=>settle(e,votes,null,null,1001),/已经/);
  const empty=round();
  settle(empty,[],null,null,1000);
  assert.deepEqual(empty.winner,[]);
  assert.deepEqual(empty.reserve,[]);
});
test('one tie spanning both lines needs separate administrator selections',()=>{
  const e=round(), ids=e.candidates.map(c=>c.id).reverse(),votes=votesFor('management',ids);
  const result=settle(e,votes,null,null,1000);
  assert.equal(e.phase,'tie');
  assert.equal(result.ties[0].count,12);
  assert.throws(()=>settle(e,votes,'other','admin',1001),/同分/);
  for (let i=0;i<24;i++) {
    assert.equal(e.phase,'tie');
    const r=settle(e,votes,ids[i],'admin',1001+i);
    if (i===11) {
      assert.equal(r.ties[0].line,24);
      assert.equal(r.ties[0].count,12);
      assert.throws(()=>settle(e,votes,ids[0],'admin',1002),/同分/);
    }
  }
  assert.equal(e.phase,'done');
  assert.deepEqual(e.winner,ids.slice(0,12));
  assert.deepEqual(e.reserve,ids.slice(12,24));
  assert.equal(new Set([...e.winner,...e.reserve]).size,24);
});
test('encrypted storage survives restart and rejects stale submissions and cross-round replacement',t=>{
  assert.equal(electionPath({RAILWAY_VOLUME_MOUNT_PATH:'/data'}),path.resolve('/data/elections/ballots.sqlite'));
  assert.throws(()=>electionPath({RAILWAY_ENVIRONMENT_ID:'production'}),/持久/);
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'bot-election-'));
  const file=path.join(tmp,'test.sqlite');
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  let db=database(file);
  const e=round(), v=member('sensitive-voter-123','m');
  e.candidates[0].name='sensitive-candidate';
  db.save(e);
  const original=cast(e,v,['101'],null,0,100);
  db.put(e,v.id,original);
  assert.throws(()=>db.put(e,v.id,original),/变化/);
  db.put(e,v.id,cast(e,v,['102'],original,1,500));
  db.close();
  assert.equal(fs.readFileSync(file).includes('sensitive-voter'),false);
  assert.equal(fs.readFileSync(file).includes('sensitive-candidate'),false);
  db=database(file);
  assert.equal(db.all().length,1);
  assert.equal(db.get('other'),undefined);
  assert.deepEqual(db.vote(e,v.id).choices,['102']);
  assert.equal(db.votes(e).length,1);
  const next=create(e.guild,'channel','owner');
  assert.throws(()=>db.save(next,e.id),/进行中/);
  settle(e,db.votes(e),null,null,1100);
  db.save(e);
  db.save(next,e.id);
  assert.deepEqual(db.votes(e),[]);
  assert.throws(()=>db.put(e,v.id,original),/变化/);
  db.close();
});

function fixture(t,storage=database()) {
  let time=500;
  const admin=member('admin','admin');
  const members=new Map([admin,member('voter','m','p'),member('plain'),...round(31).candidates.map(c=>member(c.id,'c'))].map(m=>[m.id,m]));
  const message={id:'msg',author:{id:'bot'},edit:async data=>{message.data=data;}};
  const channel={id:'channel',guildId:'server',isTextBased:()=>true,send:async data=>{message.data=data;return message;},
    messages:{fetch:async()=>message}};
  const guild={id:'server',ownerId:'owner',members:{fetch:async({user})=>members.get(user)},
    roles:{fetch:async id=>({id})}};
  const client={user:{id:'bot'},channels:{fetch:async()=>channel}};
  const app=createElections({storage,client,now:()=>time});
  t.after(()=>app.stop());
  function get(data,action) {
    const control=data.components.flatMap(row=>row.components).find(c=>c.custom_id.split(':').slice(4).join(':').startsWith(action));
    assert.ok(control,'control '+action+' missing '+JSON.stringify(data));
    return control.custom_id;
  }
  async function interact(user,customId,values=[]) {
    let response;
    const i={commandName:'管理选举',isChatInputCommand:()=>!customId,user:members.get(user).user,guildId:guild.id,guild,channel,channelId:channel.id,
      message,customId,values,deferReply:async opts=>{assert.ok(opts.flags);i.deferred=true;},deferUpdate:async()=>{i.deferred=true;},
      editReply:async data=>{response=data;},reply:async data=>{response=data;},followUp:async data=>{response=data;}};
    assert.equal(await app.handle(i),true);
    return response;
  }
  return {app,storage,channel,message,guild,members,get,interact,setTime:x=>{time=x;}};
}
test('panel: sign up, admin nomination, two-page vote, concurrent click, edit, revoke admin and early close',async t=>{
  const {app,storage:db,members,get,interact,message}=fixture(t);
  await app.start();
  assert.match((await interact('plain')).content,/管理员/);
  let a=await interact('admin');
  const admin=(key,values)=>interact('admin',get(a,key),values);
  for (const [k,id] of [['candidate','c'],['management','m'],['public','p']]) a=await admin('role:'+k,[id]);
  a=await admin('publish');
  const open=(user,op)=>interact(user,get(message.data,op));
  assert.match((await open('plain','join')).content,/参选前置/);
  await open('101','join');
  const ids=round(24).candidates.map(c=>c.id);
  a=await admin('add',ids);
  a=await admin('start');
  assert.equal(db.get('server').phase,'open');
  assert.match((await open('plain','ballot')).content,/管理或大众/);
  let b=await open('voter','ballot');
  const edit=(op,values)=>interact('voter',get(b,op),values);
  b=await edit('pick',['101','102']);
  b=await edit('next');
  b=await edit('pick',['124']);
  await Promise.all([edit('submit'),edit('submit')]);
  const e=db.get('server');
  assert.deepEqual(db.vote(e,'voter').choices,['101','102','124']);
  assert.equal(db.votes(e).length,1);
  assert.equal(db.vote(e,'voter').group,'management');
  b=await open('voter','ballot');
  b=await edit('clear');
  b=await edit('pick',['102']);
  await edit('submit');
  assert.equal(db.vote(e,'voter').revision,2);
  assert.deepEqual(db.vote(e,'voter').choices,['102']);
  const stats=await admin('stats');
  assert.match(stats.embeds[0].description,/管理 1 票/);
  members.get('admin').permissions.has=()=>false;
  assert.match((await admin('stats')).content,/管理员/);
  members.get('admin').permissions.has=()=>true;
  a=await admin('early');
  a=await admin('yes:early');
  assert.deepEqual(db.get('server').winner,['102']);
  assert.match(message.data.embeds[0].description,/当选管理/);
  assert.equal(message.data.components[0].components.length,1);
});
test('public activity caps at 3, excludes private channels, bots, guests and stops at deadline',async t=>{
  const db=database(),e=round();
  db.save(e);
  const f=fixture(t,db);
  await f.app.start();
  const m=member('voter','p');
  db.put(e,m.id,cast(e,m,['101'],null,0,500));
  const msg={author:m.user,member:m,guildId:e.guild,guild:{roles:{}},channel:{type:0,permissionsFor:()=>({has:()=>true})}};
  f.app.message({...msg,channel:{type:0,permissionsFor:()=>({has:()=>false})}});
  f.app.message({...msg,author:{...m.user,bot:true}});
  f.app.message({...msg,member:member('voter')});
  assert.equal(db.votes(e)[0].messages,0);
  f.app.message(msg);
  f.setTime(1001);
  f.app.message(msg);
  assert.equal(db.votes(e)[0].messages,1);
  for(let i=0;i<5;i++) db.record(e,m.id);
  assert.equal(db.votes(e)[0].messages,3);
});
test('overdue round closes at boot before any new vote',async t=>{
  const db=database(),e=round();
  e.message='msg';
  db.save(e);
  db.put(e,'user',{revision:1,choices:['103'],group:'public'});
  const f=fixture(t,db);
  f.setTime(1001);
  await f.app.start();
  assert.equal(db.get(e.guild).phase,'done');
  assert.deepEqual(db.get(e.guild).winner,['103']);
});
test('independent opt-in grants, no duplicates after partial failure, no admin escalation',async t=>{
  const f=fixture(t);
  const e=round();
  e.phase='done';e.winner=['101','102'];e.reserve=['103'];e.roles.winner='reward';
  const role={id:'reward',editable:true,permissions:{has:()=>false}};
  f.guild.roles.fetch=async()=>role;
  const bot=member('bot');
  bot.permissions.has=()=>true;
  f.guild.members.fetchMe=async()=>bot;
  const added=[];
  f.members.get('101').roles.add=async()=>added.push('101');
  f.members.get('102').roles.add=async()=>{throw Error('forbidden');};
  await grant(f.guild,e,'winner','admin',()=>{});
  f.members.get('102').roles.add=async()=>added.push('102');
  await grant(f.guild,e,'winner','admin',()=>{});
  await grant(f.guild,e,'winner','admin',()=>{});
  assert.deepEqual(added,['101','102']);
  await assert.rejects(grant(f.guild,e,'reserve','admin',()=>{}),/配置/);
  e.roles.reserve='reward';
  role.permissions.has=()=>true;
  await assert.rejects(grant(f.guild,e,'reserve','admin',()=>{}),/Administrator/);
  assert.equal(e.awards['103'],undefined);
});
