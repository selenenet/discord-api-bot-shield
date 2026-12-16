'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { renderReport } = require('../src/qa/report');

const DISCORD_EPOCH = 1420070400000n;

function makeSnowflake(isoUtc, lowBits = 0n) {
  const ms = BigInt(Date.parse(isoUtc));
  return String(((ms - DISCORD_EPOCH) << 22n) | (lowBits & 0x3fffffn));
}

function unescapeHtml(str) {
  return str
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function extractInlineScript(html) {
  const matches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(matches.length, 1, 'should contain exactly one inline script block');
  return matches[0][1];
}

// Lightweight offline DOM shim to execute the rendered page script in node:vm
function createHarnessFromHtml(html, initialHash = '') {
  class MiniNode {
    constructor(tag, text = null) {
      this.tagName = tag ? tag.toUpperCase() : '#TEXT';
      this.nodeType = tag ? 1 : 3;
      this.parentNode = null;
      this.children = [];
      this.attrs = Object.create(null);
      this.listeners = Object.create(null);
      this._text = text || '';
      this.id = '';
      this.value = '';
      this.disabled = false;
      this.scrolledIntoView = 0;
      const self = this;
      this._classes = new Set();
      this.classList = {
        add(cls) { self._classes.add(cls); },
        remove(cls) { self._classes.delete(cls); },
        contains(cls) { return self._classes.has(cls); },
      };
    }

    get className() {
      return [...this._classes].join(' ');
    }

    set className(val) {
      this._classes = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }

    get firstChild() {
      return this.children[0] || null;
    }

    get textContent() {
      if (this.nodeType === 3) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }

    set textContent(val) {
      this.children = [];
      if (this.nodeType === 3) {
        this._text = String(val);
      } else if (val !== '' && val !== null && val !== undefined) {
        this.appendChild(new MiniNode(null, String(val)));
      }
    }

    setAttribute(name, val) {
      const str = String(val);
      this.attrs[name] = str;
      if (name === 'id') this.id = str;
      if (name === 'class') this.className = str;
      if (name === 'value') this.value = str;
    }

    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    }

    appendChild(child) {
      if (child.tagName === '#FRAGMENT') {
        for (const sub of child.children.slice()) {
          this.appendChild(sub);
        }
        child.children = [];
        return child;
      }
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }

    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }

    dispatch(type, extra = {}) {
      const ev = {
        type,
        target: extra.target || this,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
      };
      for (const fn of this.listeners[type] || []) {
        fn(ev);
      }
      return ev;
    }

    matches(selector) {
      if (this.nodeType !== 1) return false;
      if (selector === 'article.msg') return this.tagName === 'ARTICLE' && this.classList.contains('msg');
      if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
      if (selector.startsWith('[') && selector.endsWith(']')) {
        const attr = selector.slice(1, -1);
        return this.getAttribute(attr) !== null;
      }
      return this.tagName === selector.toUpperCase();
    }

    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches && cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.nodeType === 1) {
            if (ch.matches(selector)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    scrollIntoView() {
      this.scrolledIntoView += 1;
    }
  }

  const byId = Object.create(null);
  function reg(id, tag, initialValue = '') {
    const el = new MiniNode(tag);
    el.setAttribute('id', id);
    el.value = initialValue;
    byId[id] = el;
    return el;
  }

  const listEl = reg('msg-list', 'main');
  reg('filter-parent', 'select', '');
  reg('filter-channel', 'select', '');
  reg('view-group', 'select', 'time');
  reg('view-sort', 'select', 'asc');
  reg('filter-search', 'input', '');
  reg('jump-date', 'select', '');
  reg('page-size', 'select', '20');
  reg('btn-reset', 'button');
  reg('status-text', 'span');
  reg('status-notice', 'span');
  reg('empty-state', 'div');
  reg('pager', 'nav');
  reg('pager-info', 'span');
  reg('page-jump', 'select', '1');
  reg('btn-first', 'button');
  reg('btn-prev', 'button');
  reg('btn-next', 'button');
  reg('btn-last', 'button');
  if (html.includes('id="media-lightbox"')) {
    reg('media-lightbox','div').className='lightbox is-hidden';
    reg('lightbox-title','span');
    reg('lightbox-open','a');
    reg('lightbox-jump','a');
    reg('lightbox-body','div');
    reg('lightbox-close','button').setAttribute('data-lightbox-close','1');
  }

  const articleRegex = /<article\s+([^>]+)>([\s\S]*?)<\/article>/g;
  let m;
  while ((m = articleRegex.exec(html)) !== null) {
    const attrStr = m[1];
    const inner = m[2];
    const art = new MiniNode('article');
    for (const am of attrStr.matchAll(/([a-z0-9-]+)="([^"]*)"/gi)) {
      art.setAttribute(am[1], unescapeHtml(am[2]));
    }
    const bodyMatch = inner.match(/<div class="msg-body([^"]*)"([^>]*)>([\s\S]*?)<\/div>/);
    if (bodyMatch) {
      const bodyEl = new MiniNode('div');
      bodyEl.className = 'msg-body' + bodyMatch[1];
      if (bodyMatch[2].includes('data-empty="1"')) {
        bodyEl.setAttribute('data-empty', '1');
      }
      bodyEl.textContent = unescapeHtml(bodyMatch[3]);
      art.appendChild(bodyEl);
    }
    for (const fm of inner.matchAll(/<span class="file-name">([\s\S]*?)<\/span>/g)) {
      const fileEl = new MiniNode('span');
      fileEl.className = 'file-name';
      fileEl.textContent = unescapeHtml(fm[1]);
      art.appendChild(fileEl);
    }
    for (const button of inner.matchAll(/<button [^>]*data-preview-url="([^"]+)"[^>]*>/g)) {
      const chip=art.appendChild(new MiniNode('li'));
      chip.className='file-chip';
      const toggle=chip.appendChild(new MiniNode('button'));
      toggle.setAttribute('data-preview-url',unescapeHtml(button[1]));
      chip.appendChild(new MiniNode('div')).className='file-preview is-hidden';
    }
    const original=inner.match(/class="msg-link" href="([^"]+)"/);
    if (original) {
      const link=art.appendChild(new MiniNode('a'));
      link.className='msg-link';
      link.setAttribute('href',original[1]);
    }
    const jumpMatch = inner.match(/<a class="reply-jump"[^>]*data-jump-id="(\d+)"[^>]*>/);
    if (jumpMatch) {
      const jumpEl = new MiniNode('a');
      jumpEl.className = 'reply-jump';
      jumpEl.setAttribute('data-jump-id', jumpMatch[1]);
      art.appendChild(jumpEl);
    }
    listEl.appendChild(art);
  }

  let scrolledTopCount = 0;
  const document = {
    getElementById(id) { return byId[id] || null; },
    createElement(tag) { return new MiniNode(tag); },
    createTextNode(text) { return new MiniNode(null, text); },
    createDocumentFragment() { return new MiniNode('#FRAGMENT'); },
  };
  const location = { hash: initialHash };
  const history = {
    replaceState(_s, _t, url) {
      location.hash = String(url);
    },
  };
  const window = {
    scrollTo() { scrolledTopCount += 1; },
  };

  const scriptCode = extractInlineScript(html);
  const sandbox = { document, window, location, history, console, URL };
  vm.runInNewContext(scriptCode, sandbox, { filename: 'qa-report-inline.js' });

  return {
    byId,
    listEl,
    location,
    getScrolledTopCount: () => scrolledTopCount,
    visibleMessageIds: () => listEl.children
      .filter((n) => n.tagName === 'ARTICLE')
      .map((n) => n.getAttribute('data-id')),
    visibleGroupHeaders: () => listEl.children
      .filter((n) => n.classList.contains('group-header'))
      .map((n) => n.textContent),
  };
}

test('derives UTC+8 timestamps from snowflake BigInt and sorts chronologically including 64-bit precision', () => {
  const idOld = makeSnowflake('2025-01-03T02:15:30.000Z', 1n); // 2025-01-03 10:15:30 UTC+8
  const idSameMsEarlier = makeSnowflake('2025-01-03T02:15:30.000Z', 2n);
  const idSameMsLater = makeSnowflake('2025-01-03T02:15:30.000Z', 3n);
  const idNew = makeSnowflake('2025-02-10T16:05:09.000Z', 0n); // 2025-02-11 00:05:09 UTC+8

  const html = renderReport({
    guildId: '100000000000000001',
    userId: '200000000000000002',
    applicationId: '9001',
    messages: [
      { id: idNew, channelId: '300000000000000001', parentId: '300000000000000000', content: '最新回答', replyId: null, files: [] },
      { id: idSameMsLater, channelId: '300000000000000001', parentId: '300000000000000000', content: '同毫秒后一条', replyId: idOld, files: [] },
      { id: idOld, channelId: '300000000000000001', parentId: '300000000000000000', content: '最早回答', replyId: '', files: ['guide.png'] },
      { id: idSameMsEarlier, channelId: '300000000000000001', parentId: '300000000000000000', content: '同毫秒前一条', replyId: null, files: [] },
    ],
  });

  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /2025-01-03 10:15:30/);
  assert.match(html, /2025-02-11 00:05:09/);
  assert.match(html, /2025-01-03 10:15:30 ~ 2025-02-11 00:05:09 \(UTC\+8\)/);

  const posOld = html.indexOf(`data-id="${idOld}"`);
  const posSameEarlier = html.indexOf(`data-id="${idSameMsEarlier}"`);
  const posSameLater = html.indexOf(`data-id="${idSameMsLater}"`);
  const posNew = html.indexOf(`data-id="${idNew}"`);
  assert.ok(posOld > 0 && posOld < posSameEarlier && posSameEarlier < posSameLater && posSameLater < posNew);
});

test('renders Discord original links, in-report and out-of-report reply jumps, and filename-only attachments', () => {
  const guildId = '111111111111111111';
  const parentId = '222222222222222222';
  const threadId = '333333333333333333';
  const msg1 = makeSnowflake('2025-03-01T08:00:00.000Z', 1n);
  const msg2 = makeSnowflake('2025-03-01T08:05:00.000Z', 2n);
  const externalReplyId = makeSnowflake('2025-03-01T07:59:00.000Z', 9n);

  const html = renderReport({
    guildId,
    userId: '444444444444444444',
    applicationId: '20250301',
    messages: [
      {
        id: msg1,
        channelId: threadId,
        parentId,
        content: '请先检查端口配置。',
        replyId: externalReplyId,
        files: ['error-log.txt', 'network_diagram.png', '', 123, null],
      },
      {
        id: msg2,
        channelId: threadId,
        parentId,
        content: '补充说明如上。',
        replyId: msg1,
        files: [],
      },
    ],
  });

  // Original message Discord jump links
  assert.ok(html.includes(`href="https://discord.com/channels/${guildId}/${threadId}/${msg1}"`));
  assert.ok(html.includes(`href="https://discord.com/channels/${guildId}/${threadId}/${msg2}"`));
  assert.ok(html.includes('target="_blank" rel="noopener noreferrer"'));

  // External reply jump (target not in report)
  assert.ok(html.includes(`引用消息 #${externalReplyId}（不在本导出记录中）`));
  assert.ok(html.includes(`href="https://discord.com/channels/${guildId}/${threadId}/${externalReplyId}"`));

  // Internal reply jump (target is in report)
  assert.ok(html.includes(`href="#m-${msg1}" data-jump-id="${msg1}"`));

  // Attachments: filenames only, no <img> or attachment <a>
  assert.ok(html.includes('<span class="file-name">error-log.txt</span>'));
  assert.ok(html.includes('<span class="file-name">network_diagram.png</span>'));
  assert.doesNotMatch(html, /<img\b/i);
  assert.doesNotMatch(html, /error-log\.txt"[^>]*>/i);
});

test('reply context is collapsed, escaped, ordered, and excluded from applicant text searches',()=>{
  const html=renderReport({guildId:'100',userId:'200',applicationId:'demo',messages:[{
    id:'10',channelId:'300',replyId:'9',content:'申请人正文',context:[
      {id:'9',content:'近一层<script>danger()</script>'},
      {id:'8',content:'中间一层',applicant:true},
      {id:'7',content:'最早的问题'},
      {id:'6',content:'不要展示第四层'},
    ],
  }]});
  assert.match(html,/<details class="msg-context"><summary/);
  assert.match(html,/最早的问题[\s\S]*中间一层[\s\S]*近一层&lt;script&gt;/);
  assert.doesNotMatch(html,/不要展示第四层|<script>danger|不在本导出记录中/);
  assert.ok(html.includes('href="https://discord.com/channels/100/300/7"'));
  const ui=createHarnessFromHtml(html);
  assert.deepEqual(ui.visibleMessageIds(),['10']);
  ui.byId['filter-search'].value='最早的问题';
  ui.byId['filter-search'].dispatch('input');
  assert.deepEqual(ui.visibleMessageIds(),[]);
});

test('attachment previews load only on demand, keep a Discord fallback and revalidate cached links', () => {
  const channelId='300000000000000001', guildId='100000000000000001';
  const id='1500000000000000100', fileId='1500000000000000101';
  const root='https://cdn.discordapp.com/attachments/'+channelId+'/';
  const url=root+fileId+"/it's.png?ex=ab&is=cd&hm=0123";
  const zipId='1500000000000000102', zip=root+zipId+'/trace.zip?ex=aa&is=bb&hm=1234';
  const data={guildId,userId:'200000000000000002',applicationId:'example',messages:[{
    id, parentId:channelId, channelId,content:'测试',files:['photo.png','trace.zip','broken.jpeg','older.png'],
    media:[{id:fileId,url,image:true},{id:zipId,url:zip,image:false},
      {id:fileId,url:url.replace('cdn.discordapp.com','untrusted.example'),image:true},null],
  }]};
  const html=renderReport(data);
  assert.match(html,/img-src https:\/\/cdn\.discordapp\.com/);
  assert.ok(unescapeHtml(html).includes(url));
  assert.ok(unescapeHtml(html).includes('href="'+zip+'"'));
  assert.ok(html.includes('https://discord.com/channels/'+guildId+'/'+channelId+'/'+id));
  assert.doesNotMatch(html,/<img\b[^>]*\ssrc\s*=|untrusted\.example|<iframe\b|<video\b|<object\b/i);
  assert.match(html,/broken\.jpeg/);
  assert.match(html,/older\.png/);
  const {listEl,byId}=createHarnessFromHtml(html);
  const click=target=>listEl.dispatch('click',{target});
  assert.equal(listEl.querySelector('img'),null);
  click(listEl.querySelector('[data-preview-url]'));
  const preview=listEl.querySelector('img');
  assert.equal(preview.getAttribute('src'),url);
  assert.equal(preview.getAttribute('referrerpolicy'),'no-referrer');
  preview.dispatch('error');
  assert.match(listEl.querySelector('.file-preview').textContent,/过期/);
  click(listEl.querySelector('[data-preview-retry]'));
  const reloaded=listEl.querySelector('img');
  reloaded.dispatch('load');
  click(reloaded);
  assert.equal(byId['lightbox-body'].querySelector('img').getAttribute('src'),url);
  byId['media-lightbox'].dispatch('click',{target:byId['lightbox-close']});
  assert.equal(byId['lightbox-body'].querySelector('img'),null);
});

test('prevents XSS, script tag breakout, hostile IDs, and never leaks raw chat metadata', () => {
  const validMsgId = makeSnowflake('2025-04-01T12:00:00.000Z', 5n);
  const xssPayload = '</script><script>alert("xss")</script><img src=x onerror=alert(1)>';
  const filePayload = '"><svg onload=alert(2)></script>.png';

  const html = renderReport({
    guildId: '12345" onclick="alert(1)',
    userId: '<script>evilUser()</script>',
    applicationId: '"><img src=x onerror=alert(3)>',
    rawSecretField: 'TOP_SECRET_SHOULD_NOT_APPEAR',
    messages: [
      {
        id: validMsgId,
        channelId: '555555555555555555',
        parentId: '444444444444444444',
        content: xssPayload,
        replyId: 'javascript:alert(4)',
        files: [filePayload],
        // Extra raw Discord metadata that must never be embedded
        author: { username: 'RAW_USERNAME_SECRET', avatar: 'RAW_AVATAR_HASH' },
        attachments: [{ url: 'https://cdn.discordapp.com/attachments/secret/file.png' }],
        embeds: [{ title: 'RAW_EMBED_TITLE_SECRET' }],
        mentions: [{ id: '999999999999999999' }],
        raw: { token: 'RAW_TOKEN_LEAK' },
      },
      {
        id: '99999999999999999999', // exceeds uint64 max
        channelId: 'not-a-snowflake',
        parentId: '../evil',
        content: '无效ID降级展示',
        replyId: 'bad-reply-id',
        files: [],
      },
    ],
  });

  // Strictly one script tag (the static client script); zero script injection
  const scriptCode = extractInlineScript(html);
  assert.doesNotMatch(scriptCode, /alert\(/);
  assert.doesNotMatch(html, /<script>alert/i);
  assert.doesNotMatch(html, /<script>evilUser/i);
  assert.doesNotMatch(html, /<img\s+src=x/i);
  assert.doesNotMatch(html, /<svg\s+onload=/i);
  assert.doesNotMatch(html, /onclick="alert/i);
  assert.doesNotMatch(html, /javascript:/i);

  // Escaped content and filename appear safely as text
  assert.ok(html.includes('&lt;/script&gt;&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('&quot;&gt;&lt;svg onload=alert(2)&gt;&lt;/script&gt;.png'));

  // Invalid guildId disables Discord jump links instead of injecting invalid URLs
  assert.doesNotMatch(html, /https:\/\/discord\.com\/channels\//);

  // Zero raw metadata embedded anywhere in HTML
  assert.doesNotMatch(html, /TOP_SECRET_SHOULD_NOT_APPEAR/);
  assert.doesNotMatch(html, /RAW_USERNAME_SECRET/);
  assert.doesNotMatch(html, /RAW_AVATAR_HASH/);
  assert.doesNotMatch(html, /cdn\.discordapp\.com/);
  assert.doesNotMatch(html, /RAW_EMBED_TITLE_SECRET/);
  assert.doesNotMatch(html, /RAW_TOKEN_LEAK/);
  assert.doesNotMatch(html, /application\/json/i);
});

test('enforces offline self-contained HTML with no external loads, AI, scoring, or profiling', () => {
  const html = renderReport({
    guildId: '100000000000000001',
    userId: '200000000000000002',
    applicationId: '101',
    messages: [
      {
        id: makeSnowflake('2025-05-01T10:00:00.000Z', 1n),
        channelId: '300000000000000001',
        parentId: '300000000000000000',
        content: '常规排查步骤。',
        replyId: null,
        files: ['step1.png'],
      },
    ],
  });

  // Strict CSP blocks external assets
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none';"/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /@media \(max-width: 640px\)/);

  // No external stylesheet, script, font, image, or network call
  assert.doesNotMatch(html, /<link\b/i);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /@import\b/i);
  assert.doesNotMatch(html, /\bfetch\s*\(/);
  assert.doesNotMatch(html, /XMLHttpRequest/);

  // Every http(s) URL in the output must only be a Discord channel jump link
  const urls = html.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  assert.ok(urls.length > 0);
  for (const url of urls) {
    assert.match(url, /^https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+$/);
  }
});

test('handles empty, missing, and malformed inputs gracefully', () => {
  for (const input of [undefined, null, {}, { messages: [] }, { messages: 'invalid' }, { messages: [null, 42, {}] }]) {
    const html = renderReport(input);
    assert.equal(typeof html, 'string');
    assert.ok(html.startsWith('<!DOCTYPE html>'));
    // Inline script must still be syntactically valid
    const scriptCode = extractInlineScript(html);
    assert.doesNotThrow(() => new vm.Script(scriptCode));
  }
});

test('highlight offsets follow original text even when case folding expands a character', () => {
  const html = renderReport({guildId:'1',userId:'2',applicationId:'ab-1234',
    messages:[{id:'120000000000000001',channelId:'3',parentId:'3',content:'İabc'}]});
  const ui = createHarnessFromHtml(html);
  ui.byId['filter-search'].value = 'abc';
  ui.byId['filter-search'].dispatch('input');
  assert.equal(ui.listEl.children[0].querySelectorAll('mark')[0].textContent,'abc');
});

test('interactive client script supports pagination, filtering, grouping, search, date jump, and reply jump', () => {
  const guildId = '100000000000000001';
  const parentA = '200000000000000001';
  const parentB = '200000000000000002';
  const threadA1 = '300000000000000011';
  const threadA2 = '300000000000000012';
  const threadB1 = '300000000000000021';

  const messages = [];
  const baseMs = Date.parse('2025-06-01T01:00:00.000Z'); // 2025-06-01 09:00:00 UTC+8
  for (let i = 0; i < 25; i += 1) {
    const dayOffset = Math.floor(i / 5); // 5 days: 2025-06-01 .. 2025-06-05
    const iso = new Date(baseMs + dayOffset * 86400000 + (i % 5) * 60000).toISOString();
    const id = makeSnowflake(iso, BigInt(i));
    const inB = i >= 18;
    const parentId = inB ? parentB : parentA;
    const channelId = inB ? threadB1 : (i % 2 === 0 ? threadA1 : threadA2);
    messages.push({
      id,
      channelId,
      parentId,
      content: i === 22
        ? '解决 Docker 端口冲突问题 <script>safe</script>'
        : `第 ${i + 1} 条答疑记录`,
      replyId: i === 24 ? messages[2].id : null,
      files: i === 22 ? ['docker-compose.yml'] : [],
    });
  }

  const html = renderReport({
    guildId,
    userId: '500000000000000001',
    applicationId: '888',
    messages,
  });

  const ui = createHarnessFromHtml(html);

  // 1. Default pagination: 20 per page, chronological ascending
  assert.equal(ui.visibleMessageIds().length, 20);
  assert.equal(ui.visibleMessageIds()[0], messages[0].id);
  assert.equal(ui.visibleMessageIds()[19], messages[19].id);
  assert.equal(ui.byId['pager-info'].textContent, '第 1 / 2 页');
  assert.equal(ui.byId['btn-prev'].disabled, true);
  assert.equal(ui.byId['btn-next'].disabled, false);

  // Next page shows remaining 5
  ui.byId['btn-next'].dispatch('click');
  assert.equal(ui.visibleMessageIds().length, 5);
  assert.equal(ui.visibleMessageIds()[0], messages[20].id);
  assert.equal(ui.visibleMessageIds()[4], messages[24].id);
  assert.equal(ui.byId['pager-info'].textContent, '第 2 / 2 页');
  assert.equal(ui.getScrolledTopCount(), 1);

  // 2. Sort descending
  ui.byId['view-sort'].value = 'desc';
  ui.byId['view-sort'].dispatch('change');
  assert.equal(ui.visibleMessageIds()[0], messages[24].id);

  // Back to ascending
  ui.byId['view-sort'].value = 'asc';
  ui.byId['view-sort'].dispatch('change');

  // 3. Filter by parent channel & thread
  ui.byId['filter-parent'].value = parentB;
  ui.byId['filter-parent'].dispatch('change');
  assert.equal(ui.visibleMessageIds().length, 7);
  assert.equal(ui.visibleMessageIds()[0], messages[18].id);

  // 4. Reply jump across filter & pages (message 24 replies to message 2 in parentA)
  const msg24El = ui.listEl.children.find((n) => n.getAttribute('data-id') === messages[24].id);
  const replyLink = msg24El.querySelector('.reply-jump');
  assert.ok(replyLink);
  ui.listEl.dispatch('click', { target: replyLink });
  assert.equal(ui.byId['filter-parent'].value, '');
  assert.equal(ui.byId['pager-info'].textContent, '第 1 / 2 页');
  assert.match(ui.byId['status-notice'].textContent, /已自动重置筛选/);
  const msg2El = ui.listEl.children.find((n) => n.getAttribute('data-id') === messages[2].id);
  assert.ok(msg2El.classList.contains('is-target'));
  assert.ok(msg2El.scrolledIntoView >= 1);

  // 5. Grouping by parent channel (with continuation header on page 2)
  ui.byId['view-group'].value = 'parent';
  ui.byId['view-group'].dispatch('change');
  const page1Headers = ui.visibleGroupHeaders();
  assert.ok(page1Headers.some((h) => h.includes(`父频道 ${parentA}`) && h.includes('18 条')));
  assert.ok(page1Headers.some((h) => h.includes(`父频道 ${parentB}`) && h.includes('7 条')));
  ui.byId['btn-next'].dispatch('click');
  const page2Headers = ui.visibleGroupHeaders();
  assert.ok(page2Headers.some((h) => h.includes(`父频道 ${parentB}（续）`)));

  // 6. Grouping by channel / thread
  ui.byId['view-group'].value = 'channel';
  ui.byId['view-group'].dispatch('change');
  const chHeaders = ui.visibleGroupHeaders();
  assert.ok(chHeaders.some((h) => h.includes(`帖子 ${threadA1}`)));
  assert.ok(chHeaders.some((h) => h.includes(`帖子 ${threadA2}`)));

  // 7. Keyword search (multi-word AND across content + filename) with safe <mark>
  ui.byId['view-group'].value = 'time';
  ui.byId['view-group'].dispatch('change');
  ui.byId['filter-search'].value = 'docker compose';
  ui.byId['filter-search'].dispatch('input');
  assert.deepEqual(ui.visibleMessageIds(), [messages[22].id]);
  const hitEl = ui.listEl.children[0];
  const marks = hitEl.querySelectorAll('mark');
  assert.ok(marks.length >= 2);
  assert.equal(hitEl.querySelector('.msg-body').textContent, '解决 Docker 端口冲突问题 <script>safe</script>');

  // 8. Reset and date jump to page 2 (2025-06-05 starts at index 20 -> page 2)
  ui.byId['btn-reset'].dispatch('click');
  assert.equal(ui.byId['pager-info'].textContent, '第 1 / 2 页');
  ui.byId['jump-date'].value = '2025-06-05';
  ui.byId['jump-date'].dispatch('change');
  assert.equal(ui.byId['pager-info'].textContent, '第 2 / 2 页');
  const msg20El = ui.listEl.children.find((n) => n.getAttribute('data-id') === messages[20].id);
  assert.ok(msg20El && msg20El.classList.contains('is-target'));

  // 9. Initial URL hash jumps directly to target message across pages
  const hashUi = createHarnessFromHtml(html, `#m-${messages[22].id}`);
  assert.equal(hashUi.byId['pager-info'].textContent, '第 2 / 2 页');
  const hashTarget = hashUi.listEl.children.find((n) => n.getAttribute('data-id') === messages[22].id);
  assert.ok(hashTarget && hashTarget.classList.contains('is-target'));
});

test('handles boundary snowflakes, duplicate IDs, and attachment-only empty content search accurately', () => {
  const dupId = makeSnowflake('2025-07-01T00:00:00.000Z', 10n);
  const html = renderReport({
    guildId: '100000000000000001',
    userId: '200000000000000002',
    applicationId: '0',
    messages: [
      { id: '0', channelId: '300000000000000001', parentId: '300000000000000001', content: '', replyId: null, files: ['only-attachment.log'] },
      { id: dupId, channelId: '300000000000000001', parentId: '300000000000000001', content: '第一份', replyId: null, files: [] },
      { id: dupId, channelId: '300000000000000001', parentId: '300000000000000001', content: '第二份', replyId: null, files: [] },
      { id: '18446744073709551615', channelId: '300000000000000001', parentId: '300000000000000001', content: '最大雪花', replyId: null, files: [] },
    ],
  });

  assert.ok(html.includes('2015-01-01 08:00:00'));
  assert.ok(html.includes('2154-05-15 15:35:11'));
  assert.ok(html.includes(`id="m-${dupId}"`));
  assert.ok(html.includes(`id="m-${dupId}-2"`));

  const ui = createHarnessFromHtml(html);
  // Searching for placeholder text "无文字" must not falsely match attachment-only messages
  ui.byId['filter-search'].value = '无文字';
  ui.byId['filter-search'].dispatch('input');
  assert.deepEqual(ui.visibleMessageIds(), []);

  // Searching for attachment filename matches the attachment-only message
  ui.byId['filter-search'].value = 'only-attachment';
  ui.byId['filter-search'].dispatch('input');
  assert.deepEqual(ui.visibleMessageIds(), ['0']);
});
