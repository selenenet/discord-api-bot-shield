'use strict';
const http = require('node:http');
const { createHmac, timingSafeEqual } = require('node:crypto');

const DAY = 86400000, WINDOW = 300000;
const endpoint = '/api/election/v1/review';
function review(e, votes, candidate, cases, now) {
  if (!['signup','open','tie','done'].includes(e?.phase) || !e.candidates.some(c=>c.id===candidate)) return null;
  const support = votes.filter(v=>v.choices.includes(candidate));
  const times = support.map(v=>v.first?.[candidate] ?? v.at).sort((a,b)=>a-b);
  let peak=0, start=null, end=null;
  for (let i=0,j=0;i<times.length;i++) {
    while (times[i]-times[j]>=WINDOW) j++;
    if (i-j+1>peak) {
      peak=i-j+1;
      start=times[j];
      end=times[i];
    }
  }
  const observed = Math.max(0,Math.min(now,e.ends||now)-(e.signupAt??now));
  const sufficient = observed>=DAY;
  const recent = support.filter(v=>v.recent===true);
  const low = v=>v.messages<3;
  const records = cases.filter(c=>c.guildId===e.guild && c.userId===candidate)
    .sort((a,b)=>b.createdAt-a.createdAt);
  const revoked = c=>c.status==='revoked' || !!c.revokedAt;
  const history = records.slice(0,10).map(c=>{
    const types = [c.hasWarning && '警告',c.hasTimeout && '禁言',(c.hasBan||c.mode==='ban') && '封禁'].filter(Boolean);
    return {created:c.createdAt || null, type:types.join('、')||'其他', status:revoked(c)?'已撤销':
      c.status==='superseded'?'已被后续记录替代':c.status==='active'?'未登记撤销':'状态不详', revokedAt:c.revokedAt||null};
  });
  return {candidate, total:support.length, peak, clustered:peak>=5,
    from:peak>=5?start:null, to:peak>=5?end:null, joinedUnder7d:recent.length,
    unknownJoin:support.filter(v=>v.recent==null).length,
    windowHours:Math.floor(observed/3600000),
    under3Messages:sufficient?support.filter(low).length:null,
    newAndQuiet:sufficient?recent.filter(low).length:null,
    penalties:{total:records.length,revoked:records.filter(revoked).length,
      superseded:records.filter(c=>!revoked(c)&&c.status==='superseded').length,history} };
}

const stamp = t=>t?'<t:'+Math.floor(t/1000)+':f>':'时间不详';
function summary(r) {
  const {penalties:p}=r;
  return ['候选人 <@'+r.candidate+'> · 当前有效支持 '+r.total+' 人',
    '**集中投票**　5 分钟内峰值 '+r.peak+' 人'+(r.clustered?' · 请复核 '+stamp(r.from)+' 至 '+stamp(r.to):''),
    '**入服时间**　投票时不足 7 天 '+r.joinedUnder7d+' 人，未知 '+r.unknownJoin+' 人',
    '**本届可见公开频道发言**　观察窗口 '+r.windowHours+' 小时',
    r.newAndQuiet===null?'不足 24 小时，暂不判断活跃度。':
      '少于 3 条 '+r.under3Messages+' 人，其中新成员 '+r.newAndQuiet+' 人'+(r.newAndQuiet>=3?' · 请复核':''),
    '**本服处罚档案**　共 '+p.total+' 条，已撤销 '+p.revoked+' 条，已被替代 '+p.superseded+' 条',
    ...p.history.map(c=>stamp(c.created)+'　'+c.type+' · '+c.status+(c.revokedAt?' '+stamp(c.revokedAt):'')),
    '仅列最近 10 条，未登记撤销不代表处罚仍在执行。记录可能缺失，离线和频道权限也会影响观察。以上不证明违规，不改变计票。'].join('\n');
}

// This route has no mutation or generic database/query interface. Sign the exact
// request bytes, including time and nonce. No identifiers in URLs or access logs.
function sign(key,body) {
  return createHmac('sha256',key).update('POST '+endpoint+'\n'+body).digest('hex');
}
function reviewServer(key,lookup,now=Date.now) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid election review key');
  const used=new Map();
  const server=http.createServer(async(req,res)=>{
    const reply=(code,data={})=>{
      res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
      res.end(JSON.stringify(data));
    };
    try {
      const signature=req.headers['x-election-signature'];
      if (req.method!=='POST' || req.url!==endpoint || !/^[a-f0-9]{64}$/.test(signature)) return reply(404);
      let body='';
      for await (const chunk of req) {
        body+=chunk;
        if (body.length>512) return reply(413);
      }
      if (!timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(sign(key,body),'hex'))) return reply(403);
      const {guild,candidate,time,nonce}=JSON.parse(body);
      const id = v=>typeof v==='string' && /^[1-9]\d{16,19}$/.test(v);
      if (![guild,candidate].every(id) || !Number.isSafeInteger(time) || Math.abs(now()-time)>30000 ||
          typeof nonce!=='string' || !/^[a-f0-9]{32}$/.test(nonce)) return reply(400);
      for (const [n,expires] of used) if (expires<now()) used.delete(n);
      if (used.has(nonce)) return reply(409);
      if (used.size>=60) return reply(429);
      used.set(nonce,now()+61000);
      const result=lookup(guild,candidate);
      if (!result) return reply(404,{error:'本服当前名单没有该候选人'});
      reply(200,result);
    } catch { reply(400); }
  });
  server.requestTimeout=10000;
  server.headersTimeout=5000;
  return server;
}
module.exports = { review, summary, reviewServer, sign, endpoint };
