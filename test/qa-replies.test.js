'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType } = require('discord.js');
const { openStore } = require('../src/qa/store');
const { createQueue } = require('../src/qa/queue');
const { createDelivery } = require('../src/qa/delivery');
const { collectReplies } = require('../src/qa/replies');
const { createSearch } = require('../src/qa/search');
const { replyIdFor } = require('../src/qa/replies');

const gid='100000000000000001', owner='100000000000000002', user='100000000000000003';
const parent='100000000000000004', thread='100000000000000005', review='100000000000000006';
const mid=n=>String(1500000000000000000n+BigInt(n));
const msg=(n,ref,content='answer '+n,channel_id=parent)=>({
  id:mid(n),channel_id,author:{id:user},content,type:ref?19:0,
  ...(ref?{message_reference:{message_id:mid(ref),channel_id,guild_id:gid}}:{}),
});
function fixture(t) {
  const store=openStore({directory:':memory:',guildId:gid,defaults:{channels:[parent],source:review,review}});
  t.after(store.close);
  const everyone={},bot={id:'100000000000000007'},sent=[];
  const permissionsFor=m=>({has:()=>m!==everyone && m?.user?.id!==user});
  const guild={id:gid,roles:{everyone},members:{me:bot,fetch:async ({user})=>({user:{id:user}})},
    channels:{fetch:async id=>({guildId:gid,id,type:id===thread?ChannelType.PublicThread:ChannelType.GuildText,
      parentId:id===thread?parent:null,permissionsFor,send:async()=>({id:'post'}),
      messages:{edit:async (_,p)=>{if(p.files)sent.push(p.files[0].attachment.toString());}}})}};
  const delivery=createDelivery(guild,store);
  const queueFor=search=>createQueue({store,guild,owner,delivery,search});
  return {store,guild,delivery,sent,queueFor};
}

test('queue exports three levels once per unique reference and keeps applicant counts separate',async t=>{
  const {store,sent,queueFor}=fixture(t);
  const calls=[];
  let deleted=false;
  const search=createSearch({env:{},client:{rest:{get:async (path,{query})=>{
    if (path.endsWith('/search')) {
      const rows=query.has('max_id') || query.has('min_id') ? [] : [msg(10,7),msg(9,7),msg(8,10)];
      return {total_results:rows.length,messages:rows.map(m=>[m])};
    }
    calls.push(path);
    if (deleted) throw Object.assign(new Error(),{status:404});
    const n=Number(BigInt(path.split('/').at(-1))-BigInt(mid(0)));
    return {...msg(n,n-1,'context '+n),author:{id:owner,username:'hidden-name'},
      attachments:[{filename:'hidden-file'}],referenced_message:{content:'hidden-nested'}};
  }}}});
  const queue=queueFor(search);
  const job=queue.manual(user,owner);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.equal(job.count,3);
  assert.equal(store.records(job).length,3);
  assert.equal(store.replies(job).length,3);
  assert.deepEqual(calls,[7,6,5].map(n=>'/channels/'+parent+'/messages/'+mid(n)));
  assert.doesNotMatch(JSON.stringify(store.replies(job)),/hidden-|100000000000000002/);
  const html=sent[0];
  assert.equal((html.match(/<article /g)||[]).length,3);
  assert.equal((html.match(/<details class="msg-context">/g)||[]).length,3);
  assert.ok(html.indexOf('context 5')<html.lastIndexOf('context 6'));
  assert.match(html,/其他成员/);
  assert.match(html,/ctx-role is-applicant/);
  assert.doesNotMatch(html,/hidden-|context 4/);
  deleted=true;
  queue.resume(job,owner);
  await queue.idle();
  assert.equal(sent.length,2);
  assert.equal(calls.length,4);
  assert.match(sent[1],/原文不可用/);
  assert.doesNotMatch(sent[1],/context 7/);
  assert.equal(store.replies(job).length,0);
  store.saveReply(job,{id:mid(7),channelId:parent,content:'prune'});
  job.updated=0;
  store.prune();
  assert.equal(store.replies(job).length,0);
});

test('missing references, repeated targets and cycles stop only their own branches',async t=>{
  const {store,queueFor,sent}=fixture(t);
  const calls=[];
  const search={sources:()=>['bot','bules','gateway'],
    page:async({before})=>({messages:before?[]:[msg(20,4),msg(19,4),msg(18,3),msg(17,2)],total:4}),
    message:async({messageId,source})=>{
      calls.push([messageId,source]);
      if(messageId===mid(4)) return null;
      if(messageId===mid(3)) return msg(3,18,'循环');
      return {...msg(2,1,'跨区前一条'),message_reference:{message_id:mid(1),channel_id:thread}};
    }};
  const queue=queueFor(search);
  const job=queue.manual(user,owner);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.equal(job.replies.missing,1);
  assert.equal(store.replies(job).length,2);
  assert.deepEqual(calls,[[mid(2),'bot'],[mid(3),'bules'],[mid(4),'gateway']]);
  assert.equal((sent[0].match(/原文不可用/g)||[]).length,2);
  assert.equal((sent[0].match(/class="ctx-body"/g)||[]).length,2);
});

test('wrong guild, cross-channel, forward and thread starter never become a lookup',()=>{
  const m=msg(9,1);
  assert.equal(replyIdFor(m,gid),mid(1));
  for (const delta of [{guild_id:owner},{channel_id:thread},{message_id:m.id},{type:1},{message_id:'not-an-id'}]) {
    assert.equal(replyIdFor({...m,message_reference:{...m.message_reference,...delta}},gid),null);
  }
  assert.equal(replyIdFor({...m,type:21},gid),null);
});

test('legacy reference IDs must pass a fresh root check before any expansion',async t=>{
  const {store}=fixture(t);
  const job={id:'legacy',userId:user,index:0,count:0,scopes:[{channelId:parent}]};
  store.save(job);
  store.savePage(job,[msg(10,7)],parent);
  const records=store.records(job);
  delete records[0].replyChecked;
  const calls=[];
  await collectReplies({job,messages:records,store,guildId:gid,signal:new AbortController().signal,
    canRead:async()=>true,onProgress:()=>{},search:{sources:()=>['bot'],message:async({messageId})=>{
      calls.push(messageId);
      return {...msg(10,7),message_reference:{type:1,message_id:mid(7)}};
    }}});
  assert.deepEqual(calls,[mid(10)]);
  assert.equal(store.records(job)[0].replyId,null);
  assert.equal(store.records(job)[0].replyChecked,true);
  assert.equal(records[0].context,undefined);
});

test('cancelling while Discord permission resolution is pending releases the worker',async t=>{
  const {store}=fixture(t);
  const gate=Promise.withResolvers(),entered=Promise.withResolvers();
  const controller=new AbortController();
  const action=collectReplies({job:{id:'cancel',scopes:[{channelId:parent}]},
    messages:[{id:mid(11),channelId:parent,parentId:parent,replyId:mid(3),replyChecked:true}],
    store,guildId:gid,signal:controller.signal,canRead:()=>{entered.resolve();return gate.promise;},
    onProgress:()=>{},search:{sources:()=>['bot'],message:()=>assert.fail('late permission')}});
  await entered.promise;
  controller.abort();
  await assert.rejects(action,{name:'AbortError'});
  gate.resolve(true);
});

test('only a verified public thread can supply reply text even when a gateway reports a hit',async t=>{
  const {guild,delivery,queueFor,sent}=fixture(t);
  assert.equal(await delivery.canReadReplies(thread,parent),true);
  assert.equal(await delivery.canReadReplies(thread,review),false);
  const original=guild.channels.fetch;
  guild.channels.fetch=async id=>({...await original(id),...(id===thread?{type:ChannelType.PrivateThread}:{})});
  const queue=queueFor({sources:()=>['bot'],page:async({before})=>({messages:before?[]:[msg(10,7,'answer',thread)]}),
    message:async()=>assert.fail('private thread lookup')});
  const job=queue.manual(user,owner);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.match(sent[0],/原文不可用/);
});

test('cancellation ignores late original messages, then resumes from the persisted reply cache',async t=>{
  const {store,sent,queueFor}=fixture(t);
  const entered=Promise.withResolvers(),late=Promise.withResolvers(),calls=[];
  const search={sources:()=>['bot'],page:async({before})=>({messages:before?[]:[msg(10,7)]}),
    message:async({messageId})=>{
      calls.push(messageId);
      if(messageId===mid(7))return msg(7,6,'first');
      if(calls.length===2){entered.resolve();return late.promise;}
      return msg(6,null,'resumed');
    }};
  const queue=queueFor(search);
  const job=queue.manual(user,owner);
  await entered.promise;
  queue.cancel(job);
  late.resolve(msg(6,null,'stale'));
  await queue.idle();
  assert.equal(job.state,'cancelled');
  assert.equal(store.replies(job).length,1);
  assert.equal(sent.length,0);
  queue.resume(job,owner);
  await queue.idle();
  assert.deepEqual(calls,[mid(7),mid(6),mid(6)]);
  assert.match(sent[0],/resumed/);
  assert.doesNotMatch(sent[0],/stale/);
});
