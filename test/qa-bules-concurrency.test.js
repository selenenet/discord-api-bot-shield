'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {setImmediate:turn} = require('node:timers/promises');
const {createSearch} = require('../src/qa/search');
const {collectReplies} = require('../src/qa/replies');

const scope = {guildId:'100',channelId:'200',source:'bules'};
function response(id, limit='5', channel='200') {
  const headers = limit === null ? {} : {'X-QA-Reply-Concurrency':limit};
  const body = id === 'search' ? {messages:[],total_results:0} :
    {id,channel_id:channel,content:'reply '+id,author:{id:'555'}};
  return Response.json(body,{headers});
}
function fixture(transport, options={}) {
  const calls=[];
  const search=createSearch({
    env:{QA_BULES_URL:'https://bules.invalid',QA_BULES_KEY:'test-only',...options.env},
    maxAttempts:options.attempts ?? 1,retryBaseMs:0,
    fetchImpl:async (url,{headers,signal})=>{
      assert.equal(headers.Authorization,'Bot test-only');
      const id=url.pathname.split('/').at(-1);
      calls.push(id);
      return transport(id,signal);
    },
  });
  const get=(id,signal)=>search.message({...scope,messageId:String(id),signal});
  const page=signal=>search.page({...scope,userId:'300',signal});
  return {get,page,search,calls};
}

test('only validated Bules responses enable parallel reads, capped by both peers',async()=>{
  for(const [header,setting,expected] of [[null,'5',1],['6','5',1],['5, 5','5',1],['5','2',2],
    ['2','5',2],['5','0',1],['5','1',1],['5',undefined,4],['5','',4],['5','5',5]]) {
    let active=0,peak=0;
    const {search,get,page}=fixture(async id=>{
      peak=Math.max(peak,++active);
      await turn();
      active--;
      return response(id,header);
    },{env:{QA_BULES_REPLY_CONCURRENCY:setting}});
    assert.equal(search.bulesReplyConcurrency,1);
    await page();
    assert.equal(search.bulesReplyConcurrency,expected);
    const results=await Promise.all(Array.from({length:10},(_,i)=>get(400+i)));
    assert.equal(peak,expected);
    assert.deepEqual(results.map(r=>r.id),Array.from({length:10},(_,i)=>String(400+i)));
  }
  const invalid=fixture(id=>response(id,'5','201'));
  await assert.rejects(invalid.get(400),{code:'QA_SEARCH_SCOPE'});
  assert.equal(invalid.search.bulesReplyConcurrency,1);
});

test('Bules searches are exclusive in both directions and cancelling a queued read frees its place',async()=>{
  const reads=Promise.withResolvers(),barrier=Promise.withResolvers();
  const {calls,page,get}=fixture(async id=>{
    if(id==='search') await barrier.promise;
    if(['401','402'].includes(id)) await reads.promise;
    return response(id);
  });
  await get(400);
  const running=Promise.all([get(401),get(402)]);
  const pending=page();
  const abort=new AbortController();
  const cancelled=get(403,abort.signal);
  const tail=get(404);
  await turn();
  assert.deepEqual(calls,['400','401','402']);
  abort.abort();
  await assert.rejects(cancelled,{code:'QA_SEARCH_ABORTED'});
  reads.resolve();
  await running;
  await turn();
  assert.deepEqual(calls,['400','401','402','search']);
  barrier.resolve();
  await Promise.all([pending,tail]);
  assert.equal(calls.at(-1),'404');
  assert.equal(calls.length,5);
});

test('429 shrinks the gate, ignores stale success and retries on Bules after the shared cooldown',async()=>{
  let start,first=true;
  const stale=Promise.withResolvers(),retry=Promise.withResolvers();
  const {get,search,calls}=fixture(async id=>{
    if(id==='401' && first){
      first=false;
      start=performance.now();
      return Response.json({retry_after:0.08},{status:429,headers:{'Retry-After':'0.08'}});
    }
    if(id==='402') await stale.promise;
    if(id==='401') await retry.promise;
    return response(id);
  },{attempts:2,env:{QA_BULES_REPLY_CONCURRENCY:'5'}});
  await get(400);
  const a=get(401), b=get(402);
  await turn();
  assert.equal(search.bulesReplyConcurrency,1);
  stale.resolve();
  await b;
  assert.equal(search.bulesReplyConcurrency,1);
  const c=get(403);
  await turn();
  assert.deepEqual(calls,['400','401','402']);
  retry.resolve();
  await Promise.all([a,c]);
  assert.ok(performance.now()-start>=78);
  assert.deepEqual(calls,['400','401','402','401','403']);
  assert.equal(search.bulesReplyConcurrency,1);
  // Two successful reads after the 429 do not immediately restore five workers.
  for (let n=0;n<18;n++) await get(500+n);
  assert.equal(search.bulesReplyConcurrency,2);
  for (let n=0;n<60;n++) await get(600+n);
  assert.equal(search.bulesReplyConcurrency,5);
});

test('a missing header downgrades the pool even when older parallel reads return later',async()=>{
  const old=Promise.withResolvers();
  const {get,search}=fixture(async id=>{
    if(id==='401') await old.promise;
    return response(id,id==='402'?null:'5');
  });
  await get(400);
  const earlier=get(401);
  await get(402);
  old.resolve();
  await earlier;
  assert.equal(search.bulesReplyConcurrency,1);
});

test('a 429 racing a new admission cannot dispatch during cooldown or restore a stale limit',async()=>{
  const {get,search}=fixture(id=>{
    if (id==='401') return Response.json({retry_after:60},{status:429,headers:{'Retry-After':'60'}});
    if (id!=='400') assert.equal(search.bulesReplyConcurrency,4,'dispatch after cooldown began');
    return response(id);
  });
  await get(400);
  const first=assert.rejects(get(401),{code:'QA_SEARCH_RATE'});
  const requests=[];
  // Race the fetch and response callbacks by submitting on consecutive microtasks.
  for (let id=402;id<414;id++) {
    await Promise.resolve();
    requests.push(get(id).catch(error=>{
      assert.equal(error.code,'QA_SEARCH_COOLDOWN');
    }));
  }
  await Promise.all([first,...requests]);
  assert.equal(search.bulesReplyConcurrency,1);
});

test('a cold one-layer resume expands after its first valid reply, drains workers and deduplicates',async()=>{
  let active=0,peak=0;
  const {search,calls}=fixture(async id=>{
    peak=Math.max(peak,++active);
    await turn();
    active--;
    return response(id);
  });
  const messages=Array.from({length:32},(_,i)=>({id:String(1000+i),replyId:String(400+i%30),
    channelId:'200',parentId:'200',replyChecked:true}));
  const job={scopes:[{channelId:'200'}],userId:'300'};
  await collectReplies({job,messages,search,store:{replies:()=>[],saveReplies(){}},
    guildId:'100',signal:new AbortController().signal,canRead:async()=>true,onProgress(){}});
  assert.equal(peak,4);
  assert.equal(active,0);
  assert.equal(calls.length,30);
  assert.equal(new Set(calls).size,30);
  assert.equal(job.replies.lookups.bules,30);
  assert.ok(messages.every(m=>m.context[0].content==='reply '+m.replyId));
});
