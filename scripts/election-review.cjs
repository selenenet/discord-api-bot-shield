'use strict';
// Supply the operator key through stdin or the environment. Never use command line arguments for credentials.
const {randomBytes}=require('node:crypto');
const {readFileSync}=require('node:fs');
const {sign,endpoint}=require('../src/election-review');
async function main() {
  const [guild,candidate]=process.argv.slice(2);
  if (![guild,candidate].every(id=>/^[1-9]\d{16,19}$/.test(id))) throw Error('请指定服务器和本届候选人 ID。');
  const key=process.env.ELECTION_REVIEW_KEY || (!process.stdin.isTTY && readFileSync(0,'utf8').trim());
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error('缺少只读接口密钥。');
  const body=JSON.stringify({guild,candidate,time:Date.now(),nonce:randomBytes(16).toString('hex')});
  const response=await fetch('https://discord-api-bot-production.up.railway.app'+endpoint,{
    method:'POST',headers:{'content-type':'application/json','x-election-signature':sign(key,body)},
    body,redirect:'error',signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw Error(response.status===404 ? '未找到本届候选人，或接口未开启。' : '查询失败 '+response.status);
  const result=await response.json();
  if (result.candidate!==candidate) throw Error('响应不匹配。');
  console.log(JSON.stringify(result));
}
main().catch(err=>{console.error(err.message);process.exitCode=1;});
