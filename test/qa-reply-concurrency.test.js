'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep, setImmediate: turn } = require('node:timers/promises');
const { REST, Routes } = require('discord.js');
const { createSearch, createReplyTransport } = require('../src/qa/search');
const { collectReplies } = require('../src/qa/replies');

function makeSearch(transport,{env={},rest={},...options}={}) {
  const calls=[];
  const search=createSearch({
    client:{token:'fake-token',rest:{get:async()=>assert.fail('unexpected SDK lookup'),...rest}},
    env, maxAttempts:1, retryBaseMs:0, ...options,
    fetchImpl:async (url,{signal})=>{
      const [,channel,id]=url.pathname.match(/channels\/(\d+)\/messages\/(\d+)/);
      const call={channel,id,host:url.hostname,at:performance.now(),signal};
      calls.push(call);
      const response=await transport(call,calls.length);
      call.end=performance.now();
      return response;
    },
  });
  const get=(id,channelId='300',signal)=>search.message({
    guildId:'100',channelId,messageId:String(id),source:'bot',signal,
  });
  return {calls,search,get};
}

function ok({channel,id},remaining,reset=0.06,limit=5) {
  const headers=remaining==null ? {} : {
    'X-RateLimit-Remaining':String(remaining), 'X-RateLimit-Limit':String(limit),
    'X-RateLimit-Reset-After':String(reset), 'X-RateLimit-Bucket':'same-hash',
  };
  return Response.json({id,channel_id:channel,content:'demo',author:{id:'555'}},{headers});
}

test('one cold probe, bounded out-of-order reservations, then five concurrent requests after reset',async()=>{
  const probe=Promise.withResolvers(), release=Promise.withResolvers();
  let active=0,peak=0;
  const {get,calls}=makeSearch(async (call,n)=>{
    peak=Math.max(peak,++active);
    if(n===1)await probe.promise;
    if(n>=3 && n<=5)await release.promise;
    await Promise.resolve();
    active--;
    return ok(call, n===1 ? 4 : n===2 ? 0 : n<=5 ? n-2 : 10-n);
  });
  const pending=Promise.all(Array.from({length:10},(_,i)=>get(1000+i)));
  await turn();
  assert.equal(calls.length,1);
  probe.resolve();
  await turn();
  assert.equal(calls.length,5);
  release.resolve();
  const results=await pending;
  assert.equal(peak,5);
  assert.equal(new Set(results.map(m=>m.id)).size,10);
  assert.ok(calls[5].at-calls[4].end>=58);
});

test('exhausting one channel never blocks a second channel sharing the same bucket hash',async()=>{
  const {calls,get}=makeSearch(call=>ok(call,0,0.08));
  await get(100);
  const first=get(101);
  await get(102,'301');
  await first;
  assert.deepEqual(calls.map(x=>x.id),['100','102','101']);
  assert.ok(calls[2].at-calls[0].end>=78);
});

test('a global 429 pauses other channels and is respected by the SDK budget',async()=>{
  const {get,calls}=makeSearch((call,n)=>n===1 ?
    Response.json({global:true,retry_after:0.07},{status:429}) : ok(call,4),
    {rest:{options:{globalRequestsPerSecond:50},globalRemaining:40,globalReset:Date.now()+50}});
  await assert.rejects(get(100),{code:'QA_SEARCH_RATE'});
  await get(101,'301');
  assert.ok(calls[1].at-calls[0].end>=68);
});

test('an existing SDK global cooldown is honored, and queued cancellation sends nothing',async()=>{
  const reset=Date.now()+80;
  const {calls,get}=makeSearch(call=>ok(call,4),{
    rest:{options:{globalRequestsPerSecond:50},globalRemaining:0,globalReset:reset},
  });
  const controller=new AbortController();
  const cancelled=get(100,'300',controller.signal);
  const pending=get(101,'301');
  controller.abort();
  await assert.rejects(cancelled,{code:'QA_SEARCH_ABORTED'});
  await pending;
  assert.ok(Date.now()>=reset);
  assert.deepEqual(calls.map(c=>c.id),['101']);
});

test('a global response header blocks new channels even before the 429 JSON arrives',async()=>{
  const body=Promise.withResolvers(),received=Promise.withResolvers();
  const {get,calls}=makeSearch((call,n)=>{
    if(n!==1)return ok(call,4);
    const r=Response.json({},{status:429,headers:{'Retry-After':'0.05','X-RateLimit-Global':'true'}});
    r.json=()=>{received.resolve();return body.promise;};
    return r;
  });
  const first=assert.rejects(get(100),{code:'QA_SEARCH_RATE'});
  await received.promise;
  const next=get(101,'301');
  await turn();
  const sent=calls.length;
  body.resolve({});
  await Promise.all([first,next]);
  assert.equal(sent,1);
  assert.ok(calls[1].at-calls[0].end>=48);
});

test('short 429 sublimit supersedes a long non-empty window and requires a fresh probe',async()=>{
  const {get,calls}=makeSearch((call,n)=>n===2
    ? Response.json({retry_after:0.04},{status:429,headers:{
      'X-RateLimit-Limit':'5','X-RateLimit-Remaining':'3','X-RateLimit-Reset-After':'60',
    }}) : ok(call,4,60),{maxAttempts:2,maxCooldownMs:500});
  await get(100);
  await get(101);
  assert.deepEqual(calls.map(c=>c.id),['100','101','101']);
  assert.ok(calls[2].at-calls[1].end>=38);
});

test('discord.js GET and native GET share reservations without delaying unrelated routes',async t=>{
  const route='100000000000000123', guildId='100000000000000234';
  const events=[];
  const transport=async url=>{
    const path=new URL(url).pathname;
    const id=path.split('/').at(-1);
    events.push({id,at:performance.now()});
    if (path.endsWith('/users/@me'))return Response.json({id:'100'});
    return ok({channel:route,id},id==='101'?0:1,0.08,2);
  };
  const bridge=createReplyTransport(transport);
  const rest=new REST({version:'10',makeRequest:bridge.makeRequest,retries:0}).setToken('fake-token');
  t.after(()=>{rest.clearHashSweeper();rest.clearHandlerSweeper();});
  const search=createSearch({env:{},client:{rest,token:'fake-token'},replyTransport:bridge,fetchImpl:transport});
  const read=messageId=>search.message({guildId,channelId:route,messageId,source:'bot'});
  await read('100');
  await rest.get(Routes.channelMessage(route,'101'));
  const pending=read('102');
  await rest.get(Routes.user());
  await pending;
  assert.deepEqual(events.map(e=>e.id),['100','101','@me','102']);
  assert.ok(events[3].at-events[1].at>=78);
  assert.equal(rest.globalRemaining,rest.options.globalRequestsPerSecond-4);
});

test('no quota headers stays serial, configured cap limits simultaneous calls without burning extra credits',async()=>{
  for (const known of [false,true]) {
    let active=0,peak=0;
    const {get}=makeSearch(async (call,n)=>{
      peak=Math.max(peak,++active);
      await turn();
      active--;
      return ok(call,known ? 5-n : undefined,5);
    },{env:{QA_BOT_REPLY_CONCURRENCY:'2'},maxCooldownMs:100});
    await Promise.all([111,112,113,114,115].map(id=>get(id)));
    assert.equal(peak,known?2:1);
  }
});

test('single-worker and invalid configuration use the Discord SDK, never native fetch',async()=>{
  for (const value of ['1','0','6','abc']) {
    const {get,calls,search}=makeSearch(()=>assert.fail('unexpected fetch'),{
      env:{QA_BOT_REPLY_CONCURRENCY:value},
      rest:{get:async()=>({id:'100',channel_id:'300',author:{id:'400'},content:'demo'})},
    });
    assert.equal(search.replyConcurrency,1);
    assert.equal((await get(100)).content,'demo');
    assert.equal(calls.length,0);
  }
});

for (const bulesLimit of [1,2,4,5]) test('dispatcher mixes channels and reaches 5+'+bulesLimit+'+1 without duplicate or missing replies',async()=>{
  const peaks={},inFlight={};
  let peak=0;
  const {search,calls}=makeSearch(async call=>{
    const host=call.host;
    inFlight[host]=(inFlight[host]||0)+1;
    peaks[host]=Math.max(inFlight[host],peaks[host]||0);
    peak=Math.max(peak,Object.values(inFlight).reduce((a,b)=>a+b));
    await sleep(4);
    inFlight[host]--;
    const result=ok(call,4);
    if (host==='gateway.invalid' || (host==='bules.invalid' && bulesLimit>1)) {
      result.headers.set('X-QA-Reply-Concurrency','5');
    }
    return result;
  },{env:{QA_BULES_URL:'https://bules.invalid',QA_BULES_KEY:'a',
    ...([2,5].includes(bulesLimit) ? {QA_BULES_REPLY_CONCURRENCY:String(bulesLimit)} : {}),
    QA_GATEWAY_URL:'https://gateway.invalid',QA_GATEWAY_KEY:'b'}});
  const messages=Array.from({length:80},(_,n)=>({
    id:String(1000+n),replyId:String(200+n),replyChecked:true,parentId:'300',channelId:String(301+Math.floor(n/4)),
  }));
  const job={id:'test',userId:'999',scopes:[{channelId:'300'}]};
  await collectReplies({job,messages,store:{replies:()=>[],saveReplies(){}},search,
    guildId:'100',signal:new AbortController().signal,canRead:async()=>true,onProgress:()=>{}});
  assert.deepEqual(peaks,{'discord.com':5,'bules.invalid':bulesLimit,'gateway.invalid':1});
  assert.equal(peak,6+bulesLimit);
  assert.equal(calls.length,messages.length);
  assert.equal(new Set(calls.map(x=>x.id)).size,messages.length);
  assert.equal(new Set(calls.slice(0,7).map(x=>x.channel)).size,7);
  assert.ok(messages.every(m=>m.context[0].id===m.replyId));
});
