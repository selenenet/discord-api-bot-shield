'use strict';

const DISCORD_EPOCH = 1420070400000n;
const MAX_UINT64 = 18446744073709551615n;
const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 20;

const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

function parseSnowflake(value) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) {
    return null;
  }
  const num = BigInt(value);
  if (num > MAX_UINT64) {
    return null;
  }
  return value;
}

function parseApplicationId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(value)) {
    return null;
  }
  return value;
}

function snowflakeToTimestampMs(id) {
  const valid = parseSnowflake(id);
  if (!valid) {
    return null;
  }
  const ms = Number((BigInt(valid) >> 22n) + DISCORD_EPOCH);
  return Number.isSafeInteger(ms) ? ms : null;
}

function formatTimestampCn(ms) {
  if (ms === null || !Number.isFinite(ms)) {
    return { full: '未知时间', date: '', iso: '' };
  }
  const shifted = new Date(ms + CST_OFFSET_MS);
  const yyyy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mi = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  return {
    full: `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`,
    date: `${yyyy}-${mm}-${dd}`,
    iso: new Date(ms).toISOString(),
  };
}

function normalizeFileName(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const cleaned = value.replace(/[\r\n\t\0]+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeMessage(raw, index) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const id = parseSnowflake(raw.id);
  const channelId = parseSnowflake(raw.channelId);
  const parentId = parseSnowflake(raw.parentId);
  const replyId = parseSnowflake(raw.replyId);
  const content = typeof raw.content === 'string' ? raw.content.replace(/\0/g, '') : '';
  const files = Array.isArray(raw.files)
    ? raw.files.map(normalizeFileName).filter(Boolean)
    : [];
  const timestampMs = id ? snowflakeToTimestampMs(id) : null;
  const time = formatTimestampCn(timestampMs);

  return {
    index,
    id,
    idBigInt: id ? BigInt(id) : null,
    channelId,
    parentId,
    replyId,
    content,
    files,
    timestampMs,
    time,
  };
}

function compareMessagesChronological(a, b) {
  if (a.idBigInt !== null && b.idBigInt !== null) {
    if (a.idBigInt < b.idBigInt) return -1;
    if (a.idBigInt > b.idBigInt) return 1;
  } else if (a.idBigInt !== null) {
    return -1;
  } else if (b.idBigInt !== null) {
    return 1;
  }
  return a.index - b.index;
}

function buildDiscordMessageUrl(guildId, channelId, messageId) {
  if (!guildId || !channelId || !messageId) {
    return null;
  }
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

function renderMessageCard(msg, seq, ctx) {
  let anchorId;
  if (msg.id) {
    const seen = (ctx.anchorCounts.get(msg.id) || 0) + 1;
    ctx.anchorCounts.set(msg.id, seen);
    anchorId = seen === 1 ? `m-${msg.id}` : `m-${msg.id}-${seen}`;
  } else {
    anchorId = `m-row-${seq}`;
  }

  const jumpUrl = buildDiscordMessageUrl(ctx.guildId, msg.channelId, msg.id);
  const replyUrl = buildDiscordMessageUrl(ctx.guildId, msg.channelId, msg.replyId);
  const replyInReport = Boolean(msg.replyId && ctx.idSet.has(msg.replyId));
  const isThread = Boolean(msg.parentId && msg.channelId && msg.parentId !== msg.channelId);

  const locationParts = [];
  if (msg.parentId) {
    locationParts.push(
      `<button type="button" class="chip chip-parent" data-filter-parent="${msg.parentId}" title="按该父频道筛选">父频道 ${msg.parentId}</button>`
    );
  }
  if (isThread) {
    locationParts.push(
      `<button type="button" class="chip chip-channel" data-filter-channel="${msg.channelId}" data-filter-parent="${msg.parentId}" title="按该帖子筛选">帖子 ${msg.channelId}</button>`
    );
  } else if (msg.channelId) {
    if (!msg.parentId) {
      locationParts.push(
        `<button type="button" class="chip chip-channel" data-filter-channel="${msg.channelId}" title="按该频道筛选">频道 ${msg.channelId}</button>`
      );
    }
  } else {
    locationParts.push('<span class="chip chip-muted">未归属频道</span>');
  }

  const timeTag = msg.time.iso
    ? `<time datetime="${msg.time.iso}">${msg.time.full}</time>`
    : `<span>${msg.time.full}</span>`;

  const idMeta = msg.id
    ? `<span class="msg-id">#${msg.id}</span>`
    : '<span class="msg-id is-missing">无有效消息ID</span>';

  const jumpLink = jumpUrl
    ? `<a class="msg-link" href="${jumpUrl}" target="_blank" rel="noopener noreferrer" title="在 Discord 中打开原消息">原消息 ↗</a>`
    : '';

  let replyHtml = '';
  if (msg.replyId) {
    const innerJump = replyInReport
      ? `<a class="reply-jump" href="#m-${msg.replyId}" data-jump-id="${msg.replyId}">跳至本记录 #${msg.replyId}</a>`
      : `<span class="reply-outside">引用消息 #${msg.replyId}（不在本导出记录中）</span>`;
    const externalJump = replyUrl
      ? `<a class="reply-ext" href="${replyUrl}" target="_blank" rel="noopener noreferrer">原引用 ↗</a>`
      : '';
    replyHtml = `<div class="msg-reply"><span class="reply-label">回复</span>${innerJump}${externalJump}</div>`;
  }

  const bodyHtml = msg.content.length > 0
    ? `<div class="msg-body">${escapeHtml(msg.content)}</div>`
    : '<div class="msg-body is-empty" data-empty="1">（无文字内容）</div>';

  let filesHtml = '';
  if (msg.files.length > 0) {
    const items = msg.files
      .map((name) => `<li class="file-chip"><span class="file-tag">附件</span><span class="file-name">${escapeHtml(name)}</span></li>`)
      .join('');
    filesHtml = `<ul class="msg-files" aria-label="附件文件名">${items}</ul>`;
  }

  return [
    `<article class="msg" id="${anchorId}" data-seq="${seq}" data-id="${msg.id || ''}" data-ch="${msg.channelId || ''}" data-parent="${msg.parentId || ''}" data-date="${msg.time.date}" data-reply="${msg.replyId || ''}">`,
    '<header class="msg-head">',
    '<div class="msg-head-main">',
    `<a class="msg-time" href="#${anchorId}" data-anchor-id="${anchorId}" title="定位到此条消息">${timeTag}</a>`,
    `<span class="msg-locs">${locationParts.join('')}</span>`,
    '</div>',
    `<div class="msg-head-actions">${idMeta}${jumpLink}</div>`,
    '</header>',
    replyHtml,
    bodyHtml,
    filesHtml,
    '</article>',
  ].join('');
}

const CSS = `
:root {
  --bg: #f6f7f9;
  --surface: #ffffff;
  --surface-subtle: #f1f3f6;
  --border: #dfe3ea;
  --border-strong: #c8cfd9;
  --text: #1c2430;
  --text-muted: #5a6577;
  --accent: #2457b8;
  --accent-soft: #eaf1fe;
  --highlight: #fff3b0;
  --target-ring: #2457b8;
  --radius: 8px;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #12161c;
    --surface: #1a2029;
    --surface-subtle: #222a36;
    --border: #2e3746;
    --border-strong: #3f4b5e;
    --text: #e6ebf2;
    --text-muted: #9aa6b8;
    --accent: #6ea3ff;
    --accent-soft: #1d2d4a;
    --highlight: #5a4800;
    --target-ring: #6ea3ff;
  }
}
*, *::before, *::after { box-sizing: border-box; }
html { font-size: 16px; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  line-height: 1.6;
  -webkit-text-size-adjust: 100%;
}
.page {
  max-width: 960px;
  margin: 0 auto;
  padding: 20px 16px 48px;
}
.report-header {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 18px 20px;
  margin-bottom: 14px;
}
.report-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 16px;
}
.report-title {
  margin: 0;
  font-size: 1.25rem;
  font-weight: 600;
  letter-spacing: 0.01em;
}
.report-badge {
  font-size: 0.8125rem;
  color: var(--text-muted);
}
.meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px 16px;
  margin: 14px 0 0;
  padding: 12px 0 0;
  border-top: 1px solid var(--border);
}
.meta-item dt {
  font-size: 0.75rem;
  color: var(--text-muted);
  margin: 0 0 2px;
}
.meta-item dd {
  margin: 0;
  font-family: var(--mono);
  font-size: 0.875rem;
  word-break: break-all;
}
.controls {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px 16px;
  margin-bottom: 14px;
}
.control-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px 12px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.field-wide {
  grid-column: span 2;
}
.field label {
  font-size: 0.75rem;
  color: var(--text-muted);
  font-weight: 500;
}
.field input,
.field select {
  width: 100%;
  min-height: 38px;
  padding: 6px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 0.9375rem;
}
.field input:focus,
.field select:focus,
.btn:focus-visible,
.chip:focus-visible,
a:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.control-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
  font-size: 0.875rem;
}
.status-text {
  color: var(--text-muted);
}
.status-notice {
  color: var(--accent);
  font-size: 0.8125rem;
  margin-left: 8px;
}
.control-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  padding: 4px 12px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 0.875rem;
  cursor: pointer;
}
.btn:hover:not(:disabled) {
  background: var(--surface-subtle);
}
.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.group-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  margin: 18px 0 8px;
  padding: 7px 12px;
  background: var(--surface-subtle);
  border-left: 3px solid var(--accent);
  border-radius: 0 6px 6px 0;
  font-size: 0.875rem;
  font-weight: 600;
}
.group-header:first-child {
  margin-top: 0;
}
.group-meta {
  font-family: var(--mono);
  font-weight: 400;
  font-size: 0.8125rem;
  color: var(--text-muted);
}
.msg-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.msg {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px 15px;
  scroll-margin-top: 16px;
  transition: box-shadow 0.2s ease, border-color 0.2s ease;
}
.msg.is-target {
  border-color: var(--target-ring);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.msg-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  margin-bottom: 8px;
  font-size: 0.8125rem;
}
.msg-head-main,
.msg-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  min-width: 0;
}
.msg-time {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  color: var(--text);
  font-weight: 600;
  text-decoration: none;
}
.msg-time:hover {
  color: var(--accent);
  text-decoration: underline;
}
.msg-locs {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 6px;
}
.chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  color: var(--text-muted);
  font-family: var(--mono);
  font-size: 0.75rem;
  line-height: 1.4;
  cursor: pointer;
}
.chip:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.chip-muted {
  cursor: default;
}
.msg-id {
  font-family: var(--mono);
  font-size: 0.75rem;
  color: var(--text-muted);
}
.msg-link {
  color: var(--accent);
  text-decoration: none;
  font-weight: 500;
  white-space: nowrap;
}
.msg-link:hover {
  text-decoration: underline;
}
.msg-reply {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  margin-bottom: 8px;
  padding: 5px 10px;
  background: var(--surface-subtle);
  border-left: 2px solid var(--border-strong);
  border-radius: 4px;
  font-size: 0.8125rem;
}
.reply-label {
  color: var(--text-muted);
  font-weight: 600;
}
.reply-jump,
.reply-ext {
  color: var(--accent);
  text-decoration: none;
  font-family: var(--mono);
}
.reply-jump:hover,
.reply-ext:hover {
  text-decoration: underline;
}
.reply-outside {
  color: var(--text-muted);
  font-family: var(--mono);
}
.msg-body {
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  font-size: 0.9375rem;
  line-height: 1.65;
}
.msg-body.is-empty {
  color: var(--text-muted);
  font-style: italic;
}
.msg-files {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  list-style: none;
  margin: 10px 0 0;
  padding: 8px 0 0;
  border-top: 1px dashed var(--border);
}
.file-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-subtle);
  font-size: 0.8125rem;
}
.file-tag {
  color: var(--text-muted);
  font-size: 0.75rem;
  flex-shrink: 0;
}
.file-name {
  font-family: var(--mono);
  word-break: break-all;
  overflow-wrap: anywhere;
}
mark.kw {
  background: var(--highlight);
  color: inherit;
  padding: 0 2px;
  border-radius: 3px;
}
.empty-state {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 32px 16px;
  text-align: center;
  color: var(--text-muted);
}
.pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 16px;
  padding: 12px 14px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.875rem;
}
.pager-nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.pager-select {
  min-height: 34px;
  padding: 4px 8px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
}
.is-hidden { display: none !important; }
@media (max-width: 640px) {
  .page { padding: 12px 10px 32px; }
  .report-header, .controls { padding: 12px; }
  .control-grid { grid-template-columns: 1fr; }
  .field-wide { grid-column: auto; }
  .field input, .field select { font-size: 1rem; }
  .msg { padding: 11px 12px; }
  .pager { justify-content: center; }
}
@media print {
  .controls, .pager { display: none !important; }
  body { background: #fff; color: #000; }
  .msg { break-inside: avoid; border-color: #ccc; }
}
`;

const CLIENT_SCRIPT = `
(function () {
  'use strict';

  var listEl = document.getElementById('msg-list');
  if (!listEl) return;

  var parentSelect = document.getElementById('filter-parent');
  var channelSelect = document.getElementById('filter-channel');
  var groupSelect = document.getElementById('view-group');
  var sortSelect = document.getElementById('view-sort');
  var searchInput = document.getElementById('filter-search');
  var dateJumpSelect = document.getElementById('jump-date');
  var pageSizeSelect = document.getElementById('page-size');
  var resetBtn = document.getElementById('btn-reset');
  var statusEl = document.getElementById('status-text');
  var noticeEl = document.getElementById('status-notice');
  var emptyEl = document.getElementById('empty-state');
  var pagerEl = document.getElementById('pager');
  var pagerInfoEl = document.getElementById('pager-info');
  var pageJumpSelect = document.getElementById('page-jump');
  var btnFirst = document.getElementById('btn-first');
  var btnPrev = document.getElementById('btn-prev');
  var btnNext = document.getElementById('btn-next');
  var btnLast = document.getElementById('btn-last');

  var cards = Array.prototype.slice.call(listEl.querySelectorAll('article.msg'));
  var allItems = cards.map(function (el) {
    var bodyEl = el.querySelector('.msg-body');
    var isEmpty = Boolean(bodyEl && bodyEl.getAttribute('data-empty') === '1');
    var bodyText = bodyEl && !isEmpty ? bodyEl.textContent : '';
    var fileEls = Array.prototype.slice.call(el.querySelectorAll('.file-name'));
    var fileTexts = fileEls.map(function (f) { return f.textContent; });
    var id = el.getAttribute('data-id') || '';
    var ch = el.getAttribute('data-ch') || '';
    var parent = el.getAttribute('data-parent') || '';
    var date = el.getAttribute('data-date') || '';
    var reply = el.getAttribute('data-reply') || '';
    var seq = Number(el.getAttribute('data-seq') || '0');
    var searchHaystack = [bodyText, fileTexts.join(' '), id, ch, parent, reply].join('\\n').toLowerCase();
    return {
      el: el,
      anchorId: el.id || '',
      seq: seq,
      id: id,
      ch: ch,
      parent: parent,
      date: date,
      reply: reply,
      bodyEl: isEmpty ? null : bodyEl,
      bodyText: bodyText,
      fileEls: fileEls,
      fileTexts: fileTexts,
      searchHaystack: searchHaystack
    };
  });

  var state = {
    parent: '',
    channel: '',
    group: 'time',
    sort: 'asc',
    query: '',
    pageSize: ${DEFAULT_PAGE_SIZE},
    page: 1
  };

  var orderedItems = [];
  var highlightedEl = null;

  function setNotice(text) {
    if (!noticeEl) return;
    noticeEl.textContent = text || '';
  }

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function appendOption(select, value, label) {
    var opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    select.appendChild(opt);
  }

  function buildParentOptions() {
    var counts = Object.create(null);
    var order = [];
    allItems.forEach(function (item) {
      var key = item.parent || '__none__';
      if (!counts[key]) {
        counts[key] = 0;
        order.push(key);
      }
      counts[key] += 1;
    });
    clearChildren(parentSelect);
    appendOption(parentSelect, '', '全部父频道 (' + allItems.length + ')');
    order.forEach(function (key) {
      var label = key === '__none__'
        ? '未归属父频道 (' + counts[key] + ')'
        : '父频道 ' + key + ' (' + counts[key] + ')';
      appendOption(parentSelect, key, label);
    });
    parentSelect.value = state.parent;
  }

  function buildChannelOptions() {
    var counts = Object.create(null);
    var meta = Object.create(null);
    var order = [];
    var total = 0;
    allItems.forEach(function (item) {
      if (state.parent) {
        var pKey = item.parent || '__none__';
        if (pKey !== state.parent) return;
      }
      total += 1;
      var cKey = item.ch || '__none__';
      if (!counts[cKey]) {
        counts[cKey] = 0;
        meta[cKey] = item.parent && item.ch && item.parent !== item.ch ? '帖子' : '频道';
        order.push(cKey);
      }
      counts[cKey] += 1;
    });
    clearChildren(channelSelect);
    appendOption(channelSelect, '', '全部频道 / 帖子 (' + total + ')');
    order.forEach(function (cKey) {
      var label = cKey === '__none__'
        ? '未归属频道 (' + counts[cKey] + ')'
        : meta[cKey] + ' ' + cKey + ' (' + counts[cKey] + ')';
      appendOption(channelSelect, cKey, label);
    });
    if (state.channel && !counts[state.channel]) {
      state.channel = '';
    }
    channelSelect.value = state.channel;
  }

  function buildDateJumpOptions(items) {
    var counts = Object.create(null);
    var order = [];
    items.forEach(function (item) {
      if (!item.date) return;
      if (!counts[item.date]) {
        counts[item.date] = 0;
        order.push(item.date);
      }
      counts[item.date] += 1;
    });
    clearChildren(dateJumpSelect);
    appendOption(dateJumpSelect, '', order.length > 0 ? '选择日期跳转...' : '无可用日期');
    order.forEach(function (d) {
      appendOption(dateJumpSelect, d, d + ' (' + counts[d] + ' 条)');
    });
    dateJumpSelect.value = '';
  }

  function getGroupInfo(item, mode) {
    if (mode === 'parent') {
      var pKey = item.parent || item.ch || '__none__';
      var pTitle = item.parent
        ? '父频道 ' + item.parent
        : (item.ch ? '频道 ' + item.ch : '未归属频道');
      return { key: 'p:' + pKey, title: pTitle };
    }
    if (mode === 'channel') {
      var cKey = (item.parent || '') + '/' + (item.ch || '__none__');
      var cTitle;
      if (item.parent && item.ch && item.parent !== item.ch) {
        cTitle = '父频道 ' + item.parent + ' / 帖子 ' + item.ch;
      } else if (item.parent) {
        cTitle = '父频道 ' + item.parent;
      } else if (item.ch) {
        cTitle = '频道 ' + item.ch;
      } else {
        cTitle = '未归属频道';
      }
      return { key: 'c:' + cKey, title: cTitle };
    }
    return { key: '', title: '' };
  }

  function parseTerms(query) {
    return query.trim().toLowerCase().split(/\\s+/).filter(Boolean);
  }

  function renderHighlightedText(el, text, terms) {
    if (!el) return;
    if (!terms.length || !text) {
      el.textContent = text;
      return;
    }
    var lower = text.toLowerCase();
    // Case folding may expand a single character (e.g. capital dotted I).
    var offsets = [];
    if (lower.length !== text.length) {
      for (var k = 0; k < text.length; k++) {
        var size = text[k].toLowerCase().length;
        for (var n = 0; n < size; n++) offsets.push(k);
      }
    }
    var ranges = [];
    terms.forEach(function (term) {
      var pos = 0;
      while (pos < lower.length) {
        var idx = lower.indexOf(term, pos);
        if (idx === -1) break;
        ranges.push(offsets.length ? [offsets[idx], offsets[idx + term.length - 1] + 1] : [idx, idx + term.length]);
        pos = idx + term.length;
      }
    });
    if (!ranges.length) {
      el.textContent = text;
      return;
    }
    ranges.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
    var merged = [ranges[0]];
    for (var i = 1; i < ranges.length; i += 1) {
      var prev = merged[merged.length - 1];
      if (ranges[i][0] <= prev[1]) {
        if (ranges[i][1] > prev[1]) prev[1] = ranges[i][1];
      } else {
        merged.push(ranges[i]);
      }
    }
    clearChildren(el);
    var cursor = 0;
    merged.forEach(function (r) {
      if (r[0] > cursor) {
        el.appendChild(document.createTextNode(text.slice(cursor, r[0])));
      }
      var mark = document.createElement('mark');
      mark.className = 'kw';
      mark.textContent = text.slice(r[0], r[1]);
      el.appendChild(mark);
      cursor = r[1];
    });
    if (cursor < text.length) {
      el.appendChild(document.createTextNode(text.slice(cursor)));
    }
  }

  function computeOrderedItems() {
    var terms = parseTerms(state.query);
    var filtered = allItems.filter(function (item) {
      if (state.parent && (item.parent || '__none__') !== state.parent) {
        return false;
      }
      if (state.channel && (item.ch || '__none__') !== state.channel) {
        return false;
      }
      for (var i = 0; i < terms.length; i += 1) {
        if (item.searchHaystack.indexOf(terms[i]) === -1) {
          return false;
        }
      }
      return true;
    });

    var dir = state.sort === 'desc' ? -1 : 1;
    filtered.sort(function (a, b) { return (a.seq - b.seq) * dir; });

    if (state.group === 'time') {
      return filtered.map(function (item) {
        return { item: item, groupKey: '', groupTitle: '', groupCount: 0, isGroupFirst: false };
      });
    }

    var groups = [];
    var groupMap = Object.create(null);
    filtered.forEach(function (item) {
      var info = getGroupInfo(item, state.group);
      var bucket = groupMap[info.key];
      if (!bucket) {
        bucket = { key: info.key, title: info.title, items: [] };
        groupMap[info.key] = bucket;
        groups.push(bucket);
      }
      bucket.items.push(item);
    });

    var flattened = [];
    groups.forEach(function (bucket) {
      var total = bucket.items.length;
      bucket.items.forEach(function (item, idx) {
        flattened.push({
          item: item,
          groupKey: bucket.key,
          groupTitle: bucket.title,
          groupCount: total,
          isGroupFirst: idx === 0
        });
      });
    });
    return flattened;
  }

  function render() {
    orderedItems = computeOrderedItems();
    var total = orderedItems.length;
    var pageSize = state.pageSize > 0 ? state.pageSize : Math.max(total, 1);
    var totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (state.page > totalPages) state.page = totalPages;
    if (state.page < 1) state.page = 1;

    var startIdx = (state.page - 1) * pageSize;
    var endIdx = Math.min(total, startIdx + pageSize);
    var pageSlice = orderedItems.slice(startIdx, endIdx);
    var terms = parseTerms(state.query);

    clearChildren(listEl);

    if (total === 0) {
      emptyEl.classList.remove('is-hidden');
      emptyEl.textContent = allItems.length === 0 ? '暂无可查阅的答疑记录' : '未找到匹配的答疑记录，可调整筛选条件或重置。';
    } else {
      emptyEl.classList.add('is-hidden');
      var frag = document.createDocumentFragment();
      var activeGroupKey = '';
      pageSlice.forEach(function (entry) {
        if (state.group !== 'time' && entry.groupKey !== activeGroupKey) {
          activeGroupKey = entry.groupKey;
          var gh = document.createElement('div');
          gh.className = 'group-header';
          var titleSpan = document.createElement('span');
          titleSpan.textContent = entry.groupTitle + (entry.isGroupFirst ? '' : '（续）');
          var countSpan = document.createElement('span');
          countSpan.className = 'group-meta';
          countSpan.textContent = entry.groupCount + ' 条';
          gh.appendChild(titleSpan);
          gh.appendChild(countSpan);
          frag.appendChild(gh);
        }
        var item = entry.item;
        renderHighlightedText(item.bodyEl, item.bodyText, terms);
        for (var i = 0; i < item.fileEls.length; i += 1) {
          renderHighlightedText(item.fileEls[i], item.fileTexts[i], terms);
        }
        frag.appendChild(item.el);
      });
      listEl.appendChild(frag);
    }

    if (allItems.length === 0) {
      statusEl.textContent = '共 0 条记录';
    } else if (total === 0) {
      statusEl.textContent = '匹配 0 条（共 ' + allItems.length + ' 条）';
    } else {
      statusEl.textContent = '显示第 ' + (startIdx + 1) + '–' + endIdx + ' 条 / 匹配 ' + total + ' 条（共 ' + allItems.length + ' 条）';
    }

    buildDateJumpOptions(orderedItems.map(function (entry) { return entry.item; }));

    if (total === 0) {
      pagerEl.classList.add('is-hidden');
    } else {
      pagerEl.classList.remove('is-hidden');
      pagerInfoEl.textContent = '第 ' + state.page + ' / ' + totalPages + ' 页';
      btnFirst.disabled = state.page <= 1;
      btnPrev.disabled = state.page <= 1;
      btnNext.disabled = state.page >= totalPages;
      btnLast.disabled = state.page >= totalPages;
      clearChildren(pageJumpSelect);
      for (var p = 1; p <= totalPages; p += 1) {
        appendOption(pageJumpSelect, String(p), '第 ' + p + ' 页');
      }
      pageJumpSelect.value = String(state.page);
    }
  }

  function focusElement(el) {
    if (!el) return;
    if (highlightedEl && highlightedEl !== el) {
      highlightedEl.classList.remove('is-target');
    }
    highlightedEl = el;
    el.classList.add('is-target');
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function jumpToMessageById(targetId, byAnchor) {
    if (!targetId) return;
    function findIndex(list) {
      for (var i = 0; i < list.length; i += 1) {
        var it = list[i].item;
        if (byAnchor ? it.anchorId === targetId : it.id === targetId) {
          return i;
        }
      }
      return -1;
    }

    var idx = findIndex(orderedItems);
    if (idx === -1) {
      var existsInAll = allItems.some(function (it) {
        return byAnchor ? it.anchorId === targetId : it.id === targetId;
      });
      if (!existsInAll) {
        setNotice('目标消息不在当前导出记录中');
        return;
      }
      state.parent = '';
      state.channel = '';
      state.query = '';
      parentSelect.value = '';
      searchInput.value = '';
      buildChannelOptions();
      orderedItems = computeOrderedItems();
      idx = findIndex(orderedItems);
      setNotice('已自动重置筛选以定位目标消息');
    } else {
      setNotice('');
    }

    if (idx === -1) return;
    var targetEl = orderedItems[idx].item.el;
    var pageSize = state.pageSize > 0 ? state.pageSize : Math.max(orderedItems.length, 1);
    state.page = Math.floor(idx / pageSize) + 1;
    render();
    focusElement(targetEl);
  }

  function jumpToDate(dateStr) {
    if (!dateStr) return;
    var idx = -1;
    for (var i = 0; i < orderedItems.length; i += 1) {
      if (orderedItems[i].item.date === dateStr) {
        idx = i;
        break;
      }
    }
    if (idx === -1) return;
    var targetEl = orderedItems[idx].item.el;
    setNotice('');
    var pageSize = state.pageSize > 0 ? state.pageSize : Math.max(orderedItems.length, 1);
    state.page = Math.floor(idx / pageSize) + 1;
    render();
    focusElement(targetEl);
  }

  parentSelect.addEventListener('change', function () {
    state.parent = parentSelect.value;
    state.page = 1;
    setNotice('');
    buildChannelOptions();
    render();
  });

  channelSelect.addEventListener('change', function () {
    state.channel = channelSelect.value;
    state.page = 1;
    setNotice('');
    render();
  });

  groupSelect.addEventListener('change', function () {
    state.group = groupSelect.value;
    state.page = 1;
    setNotice('');
    render();
  });

  sortSelect.addEventListener('change', function () {
    state.sort = sortSelect.value;
    state.page = 1;
    setNotice('');
    render();
  });

  searchInput.addEventListener('input', function () {
    state.query = searchInput.value;
    state.page = 1;
    setNotice('');
    render();
  });

  dateJumpSelect.addEventListener('change', function () {
    jumpToDate(dateJumpSelect.value);
  });

  pageSizeSelect.addEventListener('change', function () {
    state.pageSize = Number(pageSizeSelect.value);
    state.page = 1;
    setNotice('');
    render();
  });

  resetBtn.addEventListener('click', function () {
    state.parent = '';
    state.channel = '';
    state.group = 'time';
    state.sort = 'asc';
    state.query = '';
    state.page = 1;
    parentSelect.value = '';
    groupSelect.value = 'time';
    sortSelect.value = 'asc';
    searchInput.value = '';
    setNotice('');
    buildChannelOptions();
    render();
  });

  function goToPage(nextPage) {
    state.page = nextPage;
    setNotice('');
    render();
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  btnFirst.addEventListener('click', function () { goToPage(1); });
  btnPrev.addEventListener('click', function () { goToPage(state.page - 1); });
  btnNext.addEventListener('click', function () { goToPage(state.page + 1); });
  btnLast.addEventListener('click', function () {
    var ps = state.pageSize > 0 ? state.pageSize : Math.max(orderedItems.length, 1);
    goToPage(Math.max(1, Math.ceil(orderedItems.length / ps)));
  });
  pageJumpSelect.addEventListener('change', function () {
    goToPage(Number(pageJumpSelect.value) || 1);
  });

  listEl.addEventListener('click', function (ev) {
    var target = ev.target;
    if (!target || typeof target.closest !== 'function') return;

    var jumpLink = target.closest('[data-jump-id]');
    if (jumpLink) {
      ev.preventDefault();
      jumpToMessageById(jumpLink.getAttribute('data-jump-id'), false);
      return;
    }

    var anchorLink = target.closest('[data-anchor-id]');
    if (anchorLink) {
      ev.preventDefault();
      var anchorId = anchorLink.getAttribute('data-anchor-id');
      if (anchorId && typeof history !== 'undefined' && typeof history.replaceState === 'function') {
        history.replaceState(null, '', '#' + anchorId);
      }
      jumpToMessageById(anchorId, true);
      return;
    }

    var chChip = target.closest('[data-filter-channel]');
    if (chChip) {
      var pVal = chChip.getAttribute('data-filter-parent') || '';
      var cVal = chChip.getAttribute('data-filter-channel') || '';
      state.parent = pVal;
      parentSelect.value = pVal;
      buildChannelOptions();
      state.channel = cVal;
      channelSelect.value = cVal;
      state.page = 1;
      setNotice('');
      render();
      return;
    }

    var parentChip = target.closest('[data-filter-parent]');
    if (parentChip) {
      var onlyP = parentChip.getAttribute('data-filter-parent') || '';
      state.parent = onlyP;
      state.channel = '';
      parentSelect.value = onlyP;
      buildChannelOptions();
      state.page = 1;
      setNotice('');
      render();
    }
  });

  buildParentOptions();
  buildChannelOptions();
  render();

  if (typeof location !== 'undefined' && location.hash && location.hash.length > 1) {
    jumpToMessageById(location.hash.slice(1), true);
  }
})();
`;

function renderReport(input) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const guildId = parseSnowflake(safeInput.guildId);
  const userId = parseSnowflake(safeInput.userId);
  const applicationId = parseApplicationId(safeInput.applicationId);
  const rawMessages = Array.isArray(safeInput.messages) ? safeInput.messages : [];

  const normalized = [];
  for (let i = 0; i < rawMessages.length; i += 1) {
    const item = normalizeMessage(rawMessages[i], i);
    if (item) {
      normalized.push(item);
    }
  }
  normalized.sort(compareMessagesChronological);

  const idSet = new Set();
  for (const msg of normalized) {
    if (msg.id) {
      idSet.add(msg.id);
    }
  }

  let firstTime = null;
  let lastTime = null;
  for (const msg of normalized) {
    if (msg.timestampMs !== null) {
      if (!firstTime) firstTime = msg.time.full;
      lastTime = msg.time.full;
    }
  }
  const timeRangeText = firstTime
    ? (firstTime === lastTime ? `${firstTime} (UTC+8)` : `${firstTime} ~ ${lastTime} (UTC+8)`)
    : '无有效时间';

  const ctx = {
    guildId,
    idSet,
    anchorCounts: new Map(),
  };

  const cardsHtml = normalized
    .map((msg, seq) => renderMessageCard(msg, seq, ctx))
    .join('');

  const pageTitle = applicationId
    ? `答疑记录查阅 · 申请 #${applicationId}`
    : '答疑记录查阅报告';

  const emptyClass = normalized.length === 0 ? 'empty-state' : 'empty-state is-hidden';

  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\';">',
    `<title>${pageTitle}</title>`,
    `<style>${CSS}</style>`,
    '</head>',
    '<body>',
    '<div class="page">',
    '<header class="report-header">',
    '<div class="report-title-row">',
    '<h1 class="report-title">答疑记录查阅报告</h1>',
    '<span class="report-badge">单申请人已授权记录 · 离线只读</span>',
    '</div>',
    '<dl class="meta-grid">',
    `<div class="meta-item"><dt>申请编号</dt><dd>${applicationId || '未提供'}</dd></div>`,
    `<div class="meta-item"><dt>申请人 ID</dt><dd>${userId || '未提供'}</dd></div>`,
    `<div class="meta-item"><dt>服务器 ID</dt><dd>${guildId || '未提供'}</dd></div>`,
    `<div class="meta-item"><dt>时间范围</dt><dd>${timeRangeText}</dd></div>`,
    '</dl>',
    '</header>',
    '<section class="controls" aria-label="筛选与查阅工具">',
    '<div class="control-grid">',
    '<div class="field field-wide">',
    '<label for="filter-search">关键词搜索（正文 / 附件文件名 / ID）</label>',
    '<input id="filter-search" type="search" placeholder="输入关键词，空格分隔可同时匹配多项">',
    '</div>',
    '<div class="field">',
    '<label for="filter-parent">答疑区父频道</label>',
    '<select id="filter-parent"><option value="">全部父频道</option></select>',
    '</div>',
    '<div class="field">',
    '<label for="filter-channel">频道 / 帖子</label>',
    '<select id="filter-channel"><option value="">全部频道 / 帖子</option></select>',
    '</div>',
    '<div class="field">',
    '<label for="view-group">分组方式</label>',
    '<select id="view-group">',
    '<option value="time">按时间顺序</option>',
    '<option value="parent">按父频道分组</option>',
    '<option value="channel">按频道 / 帖子分组</option>',
    '</select>',
    '</div>',
    '<div class="field">',
    '<label for="view-sort">时间排序</label>',
    '<select id="view-sort">',
    '<option value="asc">正序（最早优先）</option>',
    '<option value="desc">倒序（最新优先）</option>',
    '</select>',
    '</div>',
    '<div class="field">',
    '<label for="jump-date">按日期跳转</label>',
    '<select id="jump-date"><option value="">选择日期跳转...</option></select>',
    '</div>',
    '<div class="field">',
    '<label for="page-size">每页条数</label>',
    '<select id="page-size">',
    `<option value="20"${DEFAULT_PAGE_SIZE === 20 ? ' selected' : ''}>20 条 / 页</option>`,
    '<option value="50">50 条 / 页</option>',
    '<option value="100">100 条 / 页</option>',
    '<option value="0">全部显示</option>',
    '</select>',
    '</div>',
    '</div>',
    '<div class="control-footer">',
    `<div><span id="status-text" class="status-text" aria-live="polite">共 ${normalized.length} 条记录</span><span id="status-notice" class="status-notice" aria-live="polite"></span></div>`,
    '<div class="control-actions"><button type="button" id="btn-reset" class="btn">重置筛选</button></div>',
    '</div>',
    '</section>',
    `<main id="msg-list" class="msg-list" aria-label="答疑消息列表">${cardsHtml}</main>`,
    `<div id="empty-state" class="${emptyClass}">暂无可查阅的答疑记录</div>`,
    '<nav id="pager" class="pager is-hidden" aria-label="分页导航">',
    '<span id="pager-info">第 1 / 1 页</span>',
    '<div class="pager-nav">',
    '<button type="button" id="btn-first" class="btn">首页</button>',
    '<button type="button" id="btn-prev" class="btn">上一页</button>',
    '<select id="page-jump" class="pager-select" aria-label="跳转页码"></select>',
    '<button type="button" id="btn-next" class="btn">下一页</button>',
    '<button type="button" id="btn-last" class="btn">末页</button>',
    '</div>',
    '</nav>',
    '</div>',
    `<script>${CLIENT_SCRIPT}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

module.exports = {
  renderReport,
};
