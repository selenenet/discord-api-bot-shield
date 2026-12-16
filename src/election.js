'use strict';

const { randomBytes } = require('node:crypto');
const SIZE = 12;
class Notice extends Error {}
function check(condition, message) { if (!condition) throw new Notice(message); }

function create(guild, channel, actor) {
  return { id:randomBytes(8).toString('hex'), guild, channel, actor,
    phase:'draft', hours:24, candidates:[], roles:{}, rulings:[], awards:{}, version:0 };
}

function pool(e, member) {
  check(!member.user.bot, '机器人不能投票。');
  if (member.roles.cache.has(e.roles.management)) return 'management';
  if (member.roles.cache.has(e.roles.public)) return 'public';
  throw new Notice('需要管理或大众投票身份组。');
}

function cast(e, member, choices, previous, revision, now) {
  check(e.phase === 'open' && now < e.ends, '投票已截止。');
  const group = pool(e, member);
  check((previous?.revision || 0) === revision, '你的选票已在另一个面板修改，请重新打开选票。');
  check(choices.length <= SIZE && new Set(choices).size === choices.length &&
    choices.every(id => e.candidates.some(c => c.id === id)), '只能选择最多 12 位不同的候选人。');
  const joined = member.joinedTimestamp;
  const first = Object.fromEntries(choices.map(id=>[id,previous?.first?.[id] ?? now]));
  return { group, choices, revision:revision+1, at:now, first,
    recent:Number.isFinite(joined) && now>=joined ? now-joined < 7*86400000 : null };
}

// Scores share one denominator. No display rounding participates in a tie.
function tally(e, votes) {
  const rows = e.candidates.map(c => ({...c, management:0, public:0}));
  const byId = new Map(rows.map(r => [r.id,r]));
  const totals = { management:0, public:0 };
  let voters = 0;
  for (const {group, choices} of votes) {
    if (!choices.length) continue;
    voters++;
    for (const id of choices) {
      byId.get(id)[group]++;
      totals[group]++;
    }
  }
  const m = BigInt(totals.management || 1), p = BigInt(totals.public || 1);
  const den = m*p;
  for (const r of rows) {
    r.m = 30n*BigInt(r.management)*p;
    r.p = 70n*BigInt(r.public)*m;
    r.score = r.m+r.p;
  }
  const order = new Map(e.rulings.map((r,i) => [r.id,i]));
  rows.sort((a,b) => a.score !== b.score ? (a.score > b.score ? -1 : 1)
    : (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || a.id.localeCompare(b.id));
  const ties = [];
  for (const line of [SIZE,2*SIZE]) {
    const score = rows[line]?.score;
    if (!score || rows[line-1].score !== score || order.has(rows[line-1].id)) continue;
    const pending = rows.filter(r => r.score === score && !order.has(r.id));
    const count = line-rows.indexOf(pending[0]);
    ties.push({line, pending, count});
    for (const r of pending) r.tied = true;
  }
  for (const [i,r] of rows.entries()) {
    r.rank = i+1;
    r.seat = !r.score ? 'vacant' : r.tied ? 'tied' : i<SIZE ? 'winner' : i<2*SIZE ? 'reserve' : 'out';
    r.gaps = [SIZE, SIZE*2].map(k => {
      const diff = (rows[k-1]?.score || 0n)-r.score;
      return diff > 0n ? diff : 0n;
    });
  }
  return { rows, ties, den, totals, voters };
}

function points(n, den) {
  if (n>0n && n*1000n<den) return '<0.001';
  return (Number(n)/Number(den)).toFixed(3);
}

function settle(e, votes, choice, admin, now) {
  check(e.phase === 'open' || e.phase === 'tie', '本场已经结算。');
  if (e.phase === 'tie') {
    const tie = tally(e,votes).ties[0];
    check(tie?.pending.some(r => r.id === choice), '请从当前卡线同分人选中裁定。');
    e.rulings.push({id:choice, line:tie.line, admin, at:now});
  } else {
    check(now >= e.ends, '投票尚未截止。');
  }
  const result = tally(e,votes);
  e.phase = result.ties.length ? 'tie' : 'done';
  if (e.phase === 'done') {
    for (const seat of ['winner','reserve']) e[seat] = result.rows.filter(r => r.seat === seat).map(r => r.id);
  }
  return result;
}

module.exports = { create, cast, tally, points, settle, check, Notice, pool };
