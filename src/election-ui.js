'use strict';
const { ComponentType:C, SlashCommandBuilder, PermissionFlagsBits:P, escapeMarkdown } = require('discord.js');
const { points } = require('./election');

const command = new SlashCommandBuilder().setName('管理选举').setDescription('配置管理选举，查看实时票分、裁定同分或发放身份组')
  .setDefaultMemberPermissions(P.Administrator);
const phases = {draft:'准备中', signup:'报名中', open:'投票中', tie:'等待同分裁定', done:'已结算', cancelled:'已取消'};
const seats = {winner:'管理', reserve:'预备', out:'落选', vacant:'零票', tied:'卡线同分'};
const roleLabels = {candidate:'参选前置',management:'管理票池',public:'大众票池',winner:'当选管理',reserve:'当选预备'};
const row = (...components) => ({type:C.ActionRow,components});
const mention = id => '<@'+id+'>';
const names = ids => ids.map(mention).join('  ') || '空缺';
const allowedMentions = {parse:[]};
const PICK = 20;
function pages(items,index,size=PICK) {
  const last = Math.max(0, Math.ceil(items.length/size)-1);
  const page = Math.min(last, Math.max(0,Number(index)||0));
  return {page,last,items:items.slice(page*size,(page+1)*size)};
}

function view(e, user, note='') {
  const prefix = 'elec:'+e.id+':'+(user || 'board')+':'+e.version+':';
  const button = (op,label,style=2,disabled=false) => ({ type:C.Button,custom_id:prefix+op,label,style,disabled });
  const picker = (op,type,placeholder,extra={}) => row({type,custom_id:prefix+op,placeholder,min_values:1,max_values:1,...extra});
  const option = (c,selected=[]) => ({value:c.id, label:c.name.slice(0,80), description:'成员 '+c.id,default:selected.includes(c.id)});
  const role = k => e.roles[k] ? '<@&'+e.roles[k]+'>' : '未设置';
  const back = button('home','返回管理');
  const analysis = button('stats','实时票数分析',1);
  const nav = (key,p) => [button(key+':'+(p.page-1),'上一页',2,p.page===0),
    button(key+':'+(p.page+1),'下一页',2,p.page===p.last)];
  const pageNo = p => '第 '+(p.page+1)+' / '+(p.last+1)+' 页';
  function card(title,body,components=[]) {
    return { content:note || null, embeds:[{title,description:body,color:0x487c9d}],components,allowedMentions };
  }
  const rules = '管理池 30 分 · 大众池 70 分 · 双身份只计管理\n每人最多选 12 位，截止前可改票。前 12 名管理，其后 12 名预备。零票空缺，卡线同分由管理员裁定。';
  const config = '参选 '+role('candidate')+'\n管理投票 '+role('management')+'　大众投票 '+role('public');
  const info = phases[e.phase]+' · '+e.candidates.length+' 位候选人'+
    (e.ends ? ' · 截止 <t:'+Math.floor(e.ends/1000)+':f>' : ' · 投票时长 '+e.hours+' 小时');
  function board() {
    let text = (e.phase==='signup' ? '报名中 · 投票时长 '+e.hours+' 小时' : info)+'\n\n'+rules+'\n\n'+config+
      '\n\n本届仅统计具备投票身份成员在公开文字频道的发言次数（上限 3 条），不保存正文，用于汇总核查。';
    const actions = [];
    if (e.phase==='signup') actions.push(button('join','我要参选',3),button('leave','退出参选'));
    if (e.phase==='open') actions.push(button('ballot','投票 / 修改我的选票',3));
    if (e.phase==='done') text = info+'\n\n**当选管理**\n'+names(e.winner)+'\n\n**预备管理**\n'+names(e.reserve);
    if (e.phase==='cancelled') text = '本场选举已取消。';
    else actions.push(button('roster','候选名单'));
    return card('管理选举 · '+phases[e.phase],text,actions.length ? [row(...actions)] : []);
  }
  function home() {
    const body = info+'\n\n'+config+'\n\n管理奖励 '+role('winner')+'　预备奖励 '+role('reserve')+
      '\n身份组仅在结算后由管理员分别点击发放。不会自动撤销旧身份。';
    const actions = [];
    if (e.phase==='draft') {
      for (const k of ['candidate','management','public']) {
        actions.push(picker('role:'+k,C.RoleSelect,'选择'+roleLabels[k]+'身份组'));
      }
      actions.push(picker('duration',C.StringSelect,'设置投票时长',{options:[1,6,12,24,48,72,168].map(h =>
        ({label:h+' 小时',value:String(h),default:h===e.hours}))}));
      actions.push(row(button('rewards','配置奖励'),button('publish','在此频道发布报名',3),button('cancel','取消本场',4)));
    } else if (e.phase==='signup') {
      actions.push(picker('add',C.UserSelect,'批量添加符合参选条件的成员',{max_values:25}),
        picker('remove',C.UserSelect,'移除候选人',{max_values:25}),
        row(button('start','开始投票',3),button('rewards','配置奖励'),button('list','候选名单')),
        row(button('sync','刷新公示'),button('checks','候选人核查'),button('cancel','取消本场',4)));
    } else if (e.phase==='open' || e.phase==='tie') {
      actions.push(row(analysis, e.phase==='open' ? button('early','提前截止',4) : button('decide','裁定同分',1),
        button('sync','刷新公示'),button('checks','候选人核查'),button('cancel','取消本场',4)));
    } else {
      if (e.phase==='done') {
        actions.push(row(analysis, button('rewards','配置奖励'),button('checks','候选人核查'),button('sync','刷新公示')));
        actions.push(row(...['winner','reserve'].map(k => button('grant:'+k,
          '发放'+seats[k]+'组 · '+e[k].filter(id => e.awards[id]).length+'/'+e[k].length,
          3,!e.roles[k] || e[k].every(id => e.awards[id])))));
      }
      actions.push(row(button('replace','新一届选举')));
    }
    return card('管理选举 · 管理员工作台',body+(e.phase==='draft'?
      '\n\n发布报名后，Bot 会在本届统计具备投票身份成员的公开发言次数（每人最多 3 条），不记录内容。':''),actions);
  }
  function rewards() {
    const rows = [];
    for (const k of ['winner','reserve']) if (!e[k]?.some(id => e.awards[id])) {
      rows.push(picker('role:'+k,C.RoleSelect,'选择'+seats[k]+'奖励身份组（可选）',{min_values:0}));
    }
    rows.push(row(back));
    return card('可选身份组','管理 '+role('winner')+'　预备 '+role('reserve')+
      '\n清空选择可停用该组。已开始发放的组不可更换。选举只添加指定身份组，不撤销其他身份。',rows);
  }
  function roster(index,admin) {
    const p = pages(e.candidates,index);
    const lines = p.items.map(c => mention(c.id)+'　'+escapeMarkdown(c.name));
    return card('候选名单 · '+pageNo(p),lines.join('\n') || '暂无报名。',[
      row(...nav(admin?'list':'browse',p),...(admin?[back]:[]))]);
  }
  function ballot(draft) {
    const p = pages(e.candidates,draft.page);
    const op = draft.token;
    const options = p.items.map(c => option(c,draft.choices));
    const outside = draft.choices.filter(id => !p.items.some(c => c.id===id)).length;
    const slots = Math.min(12-outside,options.length);
    const rows = [];
    if (slots) rows.push(picker('pick:'+op,C.StringSelect,'选中或取消本页候选人',{options,min_values:0,max_values:slots}));
    return card('我的选票 · '+draft.choices.length+' / 12　'+pageNo(p),
      '当前按'+(draft.group==='management'?'管理':'大众')+'票计算。翻页保留已选，提交后替换原票。\n\n'+
      (draft.choices.length ? names(draft.choices) : '暂未选择')+
      (slots?'':'\n已选满，请先在其他页取消或清空。')+
      '\n截止 <t:'+Math.floor(e.ends/1000)+':R>，提交空票可撤回。',[
        ...rows,row(button('prev:'+op,'上一页',2,p.page===0),button('next:'+op,'下一页',2,p.page===p.last),
          button('clear:'+op,'清空选择'),button('submit:'+op,draft.choices.length?'提交选票':'撤回选票',3))]);
  }
  function stats(result,index) {
    const {rows,den,totals,voters} = result;
    const fmt = n => points(n,den);
    const p = pages(rows,index,8);
    const line = k => rows[k-1]?.score ? fmt(rows[k-1].score)+' 分' : '未满席';
    const header = voters+' 人投票 · 管理 '+totals.management+' 票 · 大众 '+totals.public+' 票'+
      '\n管理线 '+line(12)+'　预备线 '+line(24)+'\n分差按当前席位线计算，0 分可能仍需同分裁定。';
    const entries = p.items.map(r => '**'+r.rank+'**　'+mention(r.id)+'　**'+fmt(r.score)+' 分** · '+seats[r.seat]+
      '\n管理 '+r.management+'票 / '+fmt(r.m)+'分　大众 '+r.public+'票 / '+fmt(r.p)+'分'+
      '\n距管理 '+fmt(r.gaps[0])+' 分　距预备 '+fmt(r.gaps[1])+' 分');
    return card('票数分析 · '+phases[e.phase]+' · '+pageNo(p),header+'\n\n'+entries.join('\n\n'),[
      row(...nav('stats',p),button('stats:'+p.page,'刷新实时结果',1),...(e.phase==='tie'?[button('decide','裁定同分')]:[]),back)]);
  }
  function decide(result,index) {
    const tie = result.ties[0];
    const p = pages(tie.pending,index);
    return card('第 '+tie.line+' 名同分 · '+pageNo(p),'同分 '+points(tie.pending[0].score,result.den)+
      ' 分，剩余 '+tie.count+' 个'+(tie.line===12?'管理':'预备')+'席位。每次选择一位优先入选，裁定后立即记录。',[
      picker('rule',C.StringSelect,'选择优先入选的候选人',{options:p.items.map(c => option(c))}),
      row(...nav('decide',p),analysis,back)]);
  }
  function checks(index, body) {
    const p = pages(e.candidates,index);
    return card('候选人核查 · '+pageNo(p),body || '仅限本届本服，按当前有效票汇总。选择候选人查看，重新选择即可刷新。',[
      ...(p.items.length ? [picker('inspect:'+p.page,C.StringSelect,'选择要核查的候选人',{options:p.items.map(c=>option(c))})] : []),
      row(...nav('checks',p),back)]);
  }
  function confirm(action) {
    const label = {cancel:'取消本场并停止投票',early:'立即截止并结算',replace:'清除上一届私密选票和分析，创建新一届'}[action];
    return card('管理选举',label+'？公开消息保留。',[row(button('yes:'+action,'确定',4),back)]);
  }
  return {board,home,roster,rewards,stats,ballot,decide,confirm,card,checks};
}
module.exports = { command, view, pages, allowedMentions };
