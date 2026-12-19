'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType } = require('discord.js');
const { openStore } = require('../src/qa/store');
const { createQueue } = require('../src/qa/queue');
const { createDelivery, replyProgress } = require('../src/qa/delivery');
const { collectReplies, captureReplies } = require('../src/qa/replies');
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
      parentId:id===thread?parent:null,permissionsFor,send:async p=>{
        if (!p.files) return {id:'progress'};
        sent.push(p.files[0].attachment.toString());
        return {id:'report-'+sent.length};
      },
      messages:{edit:async (_,p)=>assert.equal(p.files,undefined)}})}};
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

test('a slow source does not block unclaimed work; each source keeps one request in flight',async t=>{
  const {store}=fixture(t);
  const gate=Promise.withResolvers(), active=new Set(), seen=new Set();
  const job={id:'dynamic',userId:user,scopes:[{channelId:parent}]};
  store.save(job);
  const messages=Array.from({length:53},(_,i)=>({id:mid(i+100),channelId:parent,parentId:parent,
    replyId:mid(i+1),replyChecked:true}));
  const writes=[], save=store.saveReplies;
  store.saveReplies=(job,batch)=>{writes.push(batch.length);save(job,batch);};
  const search={sources:()=>['bot','bules','gateway'],message:async ({messageId,source})=>{
    assert.equal(active.has(source),false);
    assert.equal(seen.has(messageId),false);
    active.add(source);
    seen.add(messageId);
    if(source==='gateway')await gate.promise;
    active.delete(source);
    return {...msg(1,null),id:messageId};
  }};
  const work=collectReplies({job,messages,store,search,guildId:gid,signal:new AbortController().signal,
    canRead:async()=>true,onProgress:()=>{}});
  await new Promise(resolve=>setImmediate(resolve));
  const beforeRelease=seen.size;
  gate.resolve();
  await work;
  assert.equal(beforeRelease,53);
  assert.equal(job.replies.lookups.gateway,1);
  assert.equal(job.replies.resolved,53);
  assert.deepEqual(writes,[25,25,3]);
  assert.equal(store.replies(job).length,53);
  assert.equal(messages.every(m=>m.context[0].id===m.replyId),true);
});

test('search and single-message embeds save requests without persisting unrelated fields or stale snapshots',async t=>{
  const {store,sent,queueFor}=fixture(t);
  const other=(n,ref)=>({...msg(n,ref,'original '+n),author:{id:owner,username:'secret-name'}});
  const row={...msg(12,11),referenced_message:other(11,10)};
  const calls=[];
  let refresh=false;
  const search=createSearch({env:{},client:{rest:{get:async (path,{query})=>{
    if (path.endsWith('/search')) {
      const rows=query.has('max_id') || query.has('min_id') ? [] : [[row]];
      return {total_results:rows.length,messages:rows};
    }
    calls.push(path);
    if (refresh) throw Object.assign(new Error(),{status:404});
    return {...other(10,9),referenced_message:{...other(9,8),referenced_message:other(8,null)}};
  }}}});
  const queue=queueFor(search);
  const job=queue.manual(user,owner);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.deepEqual(calls,['/channels/'+parent+'/messages/'+mid(10)]);
  assert.equal(job.replies.embedded,2);
  assert.equal(job.replies.lookups.bot,1);
  assert.equal(store.replies(job).length,3);
  assert.match(sent[0],/original 9[\s\S]*original 10[\s\S]*original 11/);
  assert.doesNotMatch(sent[0],/original 8|secret-name/);
  assert.doesNotMatch(JSON.stringify(store.records(job)),/original|secret-name/);
  refresh=true;
  queue.resume(job,owner);
  await queue.idle();
  assert.equal(calls.at(-1),'/channels/'+parent+'/messages/'+mid(11));
  assert.doesNotMatch(sent[1],/original 11/);
  assert.match(sent[1],/原文不可用/);
});

test('permission checks share a parent only within an authorized run and still inspect each thread',async t=>{
  const {guild,delivery}=fixture(t);
  const other=mid(30),calls=[];
  const fetch=guild.channels.fetch;
  guild.channels.fetch=async id=>{
    calls.push(id);
    if(id===other)return {...await fetch(thread),id};
    return fetch(id);
  };
  const parents=new Map();
  assert.deepEqual(await Promise.all([thread,other].map(id=>delivery.canReadReplies(id,parent,null,parents))),[true,true]);
  assert.deepEqual(calls,[thread,other,parent]);
  assert.equal(await delivery.canReadReplies(thread,parent,null,new Map()),true);
  assert.deepEqual(calls,[thread,other,parent,thread,parent]);
});

test('a rejected parent check does not hide a later accessible thread',async t=>{
  const {guild,delivery}=fixture(t);
  const parents=new Map(),fetch=guild.channels.fetch;
  let attempts=0;
  guild.channels.fetch=async id=>{
    if (id===parent && !attempts++) throw Object.assign(new Error(),{status:403});
    return fetch(id);
  };
  assert.equal(await delivery.canReadReplies(thread,parent,null,parents),false);
  assert.equal(await delivery.canReadReplies(thread,parent,null,parents),true);
  assert.equal(attempts,2);
});

test('expired, deleted and explicitly refreshed candidates always require a new lookup',async t=>{
  const {store}=fixture(t);
  for (const reason of ['old','deleted','refresh']) {
    const job={id:reason,scopes:[{channelId:parent}],refreshReplies:reason==='refresh'};
    const hit={...msg(12,11),referenced_message:msg(11,null,'stale')};
    let calls=0;
    const search={sources:()=>['bot'],page:async()=>({messages:[hit]}),message:async()=>{calls++;return null;}};
    const pages=captureReplies(search,gid);
    await pages.page({});
    assert.equal(pages.hints.size,1);
    if(reason==='old') pages.hints.values().next().value.at-=301000;
    if(reason==='deleted'){
      hit.referenced_message=null;
      await pages.page({});
    }
    const messages=[{id:mid(12),replyId:mid(11),channelId:parent,parentId:parent,replyChecked:true}];
    await collectReplies({job,messages,store,search,guildId:gid,signal:new AbortController().signal,
      canRead:async()=>true,onProgress:()=>{},hints:pages.hints});
    assert.equal(calls,1);
    assert.deepEqual(messages[0].context,[{id:mid(11),unavailable:true}]);
  }
});

test('running progress distinguishes reuse, original lookups and the current layer estimate',()=>{
  const replies={level:2,resolved:150,total:200,cached:60,embedded:30,lookups:{bot:40,bules:20},rate:2};
  const text=replyProgress({state:'running',replies});
  assert.match(text,/第 2 层：累计 150\/200/);
  assert.match(text,/复用 90，单查 60，约 2.0 条\/秒，还剩约 25 秒/);
  assert.doesNotMatch(replyProgress({state:'done',replies}),/还剩约|复用|获取失败/);
});

test('Bules cooldown explains the wait without a misleading ETA or stale final notice',()=>{
  const replies={level:1,resolved:260,total:538,cached:0,embedded:0,missing:2,lookups:{bules:260},rate:2,
    bulesWait:{busy:true,until:Date.now()+35000}};
  const running=()=>replyProgress({state:'running',replies});
  assert.match(running(),/260\/538（2 条获取失败）/);
  assert.match(running(),/Bules 网关繁忙，<t:\d+:R>自动重试/);
  assert.doesNotMatch(running(),/还剩约/);
  replies.bulesWait.busy=false;
  assert.match(running(),/Bules 触发限流/);
  assert.doesNotMatch(replyProgress({state:'done',replies}),/自动重试/);
  replies.bulesWait.until=Date.now()-1;
  assert.doesNotMatch(running(),/自动重试/);
  assert.match(running(),/还剩约/);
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
  const item={...msg(10,7,'answer',thread),referenced_message:msg(7,null,'hidden-text',thread)};
  const queue=queueFor({sources:()=>['bot'],page:async({before})=>({messages:before?[]:[item]}),
    message:async()=>assert.fail('private thread lookup')});
  const job=queue.manual(user,owner);
  await queue.idle();
  assert.equal(job.state,'done');
  assert.match(sent[0],/原文不可用/);
  assert.doesNotMatch(sent[0],/hidden-text/);
});

test('withdrawing an application during a Bules rate wait releases the next job', {timeout:3000}, async t=>{
  const {store,guild}=fixture(t);
  store.configure({auto:true});
  const waiting=Promise.withResolvers(), published=[];
  const search=createSearch({env:{QA_BULES_URL:'https://bules.invalid',QA_BULES_KEY:'offline'},
    fetchImpl:async()=>Response.json({retry_after:600},{status:429})});
  const queue=createQueue({store,guild,owner,
    search:{...search,page:async({userId,before})=>({messages:userId===user && !before?[msg(10,7)]:[]})},
    delivery:{begin:async()=>{},canReadReplies:async()=>true,
      update:async job=>{if(job.replies?.bulesWait)waiting.resolve();},
      publish:async job=>{published.push(job.id);}}});
  t.after(()=>queue.stop());
  const app={applicationId:'withdrawn',userId:user,messageId:mid(500),roleId:mid(501),decision:'待审核'};
  const first=await queue.accept(app);
  const next=queue.manual(owner,owner);
  await waiting.promise;
  assert.equal(next.state,'queued');
  await queue.accept({...app,decision:'已结束'});
  await queue.idle();
  assert.equal(first.state,'cancelled');
  assert.equal(first.count,1);
  assert.equal(next.state,'done');
  assert.deepEqual(published,[next.id]);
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
