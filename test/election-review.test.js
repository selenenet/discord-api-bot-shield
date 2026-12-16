'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const { once } = require('node:events');
const { cast }=require('../src/election');
const { review, summary, reviewServer, sign, endpoint } = require('../src/election-review');

const guild='100000000000000001';
const candidate='200000000000000002';
const now=1700000000000;
const day=86400000;
const e={guild,candidates:[{id:candidate}],phase:'open',signupAt:now-2*day,ends:now+10000,roles:{public:'p'}};
test('rolling window counts currently supporting voters only, ignores removed choices and never leaks identities',()=>{
  const votes=[0,1000,4000,9000,299999,300000].map((t,i)=>({
    at:now-day+t,choices:[candidate],recent:i<5,messages:i<3?2:3,actor:'sensitive'}));
  votes.push({at:now-day+5000,choices:[],recent:true,messages:0});
  const cases=[
    {guildId:guild,userId:candidate,createdAt:now-10,status:'revoked',reason:'sensitive',hasTimeout:true},
    {guildId:guild,userId:candidate,createdAt:now-20,status:'superseded',hasWarning:true},
    {guildId:guild,userId:candidate,createdAt:now-30,status:'active',mode:'ban'},
    {guildId:'other',userId:candidate},{guildId:guild,userId:'other'}];
  const r=review(e,votes,candidate,cases,now);
  assert.equal(r.peak,5);
  assert.equal(r.clustered,true);
  assert.equal(r.newAndQuiet,3);
  assert.equal(r.joinedUnder7d,5);
  assert.equal(r.total,6);
  assert.equal(r.penalties.revoked,1);
  assert.equal(r.penalties.superseded,1);
  assert.equal(r.penalties.total,3);
  assert.doesNotMatch(JSON.stringify(r),/sensitive/);
  assert.match(summary(r),/已撤销/);
  assert.equal(review(e,votes,'other',cases,now),null);
  assert.equal(review({...e,phase:'cancelled'},votes,candidate,cases,now),null);
  const short=review({...e,signupAt:now-60000},votes,candidate,[],now);
  assert.equal(short.under3Messages,null);
  assert.match(summary(short),/不足 24 小时/);
});
test('changing other choices preserves candidate time and 7 day boundary uses actual membership',()=>{
  const v={user:{bot:false},roles:{cache:new Set(['p'])},joinedTimestamp:now-7*day};
  const first=cast(e,v,[candidate],null,0,now);
  assert.equal(first.recent,false);
  assert.equal(cast(e,v,[candidate],first,1,now+2000).first[candidate],now);
  v.joinedTimestamp=now-7*day+1;
  assert.equal(cast(e,v,[candidate],null,0,now).recent,true);
  v.joinedTimestamp=null;
  assert.equal(cast(e,v,[candidate],null,0,now).recent,null);
});
test('operator endpoint accepts scoped signed reads and rejects missing, altered, stale, replayed and cross-guild requests',async t=>{
  const key=randomBytes(32).toString('hex');
  let count=0;
  const server=reviewServer(key,(g,c)=>{
    count++;
    if(g===guild) return review(e,[],c,[],now);
  },()=>now);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+endpoint;
  const body=(props={})=>JSON.stringify({guild,candidate,time:now,nonce:randomBytes(16).toString('hex'),...props});
  const request=(data,sig=sign(key,data))=>fetch(url,{method:'POST',body:data,headers:{'x-election-signature':sig}});
  const data=body();
  assert.equal((await fetch(url)).status,404);
  assert.equal((await request(body(),sign(key,data))).status,403);
  assert.equal((await request(body({time:now-31000}))).status,400);
  assert.equal((await request(data)).status,200);
  assert.equal((await request(data)).status,409);
  assert.equal((await request(body({guild:candidate}))).status,404);
  assert.equal((await request(body({candidate:guild}))).status,404);
  assert.equal(count,3);
});
