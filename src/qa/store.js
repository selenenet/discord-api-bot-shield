'use strict';
const { DatabaseSync } = require('node:sqlite');
const { safeMedia } = require('./attachments');
const { replyIdFor } = require('./search');
const { mkdirSync, chmodSync } = require('node:fs');
const path = require('node:path');

const RETENTION = 30 * 86400000;
// Early builds stored encrypted JSON envelopes. Convert once, in bounded
// batches, and commit the schema version together with all three tables.
function migrateLegacy(db, decryptLegacy) {
  if (db.prepare('PRAGMA user_version').get().user_version !== 0) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of ['settings', 'jobs', 'records']) {
      const select = db.prepare(`SELECT rowid AS rid, data FROM ${table}
        WHERE rowid > ? AND json_extract(data, '$.format') = 'discord-api-bot-encrypted-json'
        ORDER BY rowid LIMIT 250`);
      const update = db.prepare(`UPDATE ${table} SET data=? WHERE rowid=?`);
      let cursor = 0;
      for (;;) {
        const batch = select.all(cursor);
        if (!batch.length) break;
        for (const {rid, data} of batch) {
          const decoded = decryptLegacy?.(JSON.parse(data));
          if (!decoded?.encrypted) throw new Error('Cannot decode legacy shield cache');
          update.run(JSON.stringify(decoded.value), rid);
          cursor = rid;
        }
      }
    }
    db.exec('PRAGMA user_version=1; COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function openStore({ directory, guildId, defaults, decryptLegacy }) {
  if (directory !== ':memory:') mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = directory === ':memory:' ? directory : path.join(directory, guildId + '.sqlite');
  const db = new DatabaseSync(file);
  try {
    if (file !== ':memory:' && process.platform !== 'win32') chmodSync(file, 0o600);
    return initialize(db, defaults, decryptLegacy, guildId);
  } catch (error) {
    db.close();
    throw error;
  }
}

function initialize(db, defaults, decryptLegacy, guildId) {
  db.exec([
    'PRAGMA journal_mode=WAL', 'PRAGMA busy_timeout=5000', 'PRAGMA secure_delete=ON',
    'CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, updated INTEGER, data TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS records (job TEXT REFERENCES jobs(id) ON DELETE CASCADE, mid TEXT, data TEXT NOT NULL, PRIMARY KEY(job,mid))',
    'CREATE TABLE IF NOT EXISTS replies (job TEXT REFERENCES jobs(id) ON DELETE CASCADE, channel TEXT, mid TEXT, data TEXT NOT NULL, PRIMARY KEY(job,channel,mid))',
    'CREATE TABLE IF NOT EXISTS sessions (uid TEXT PRIMARY KEY, token TEXT NOT NULL, updated INTEGER NOT NULL)',
  ].join(';'));
  migrateLegacy(db, decryptLegacy);
  const row = db.prepare('SELECT data FROM settings WHERE id=1').get();
  const config = { ...structuredClone(defaults), ...(row ? JSON.parse(row.data) : {}),
    parliament:defaults.parliament, defaultRoleIds:defaults.defaultRoleIds };
  const put = db.prepare('INSERT INTO jobs VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,data=excluded.data');
  const insert = db.prepare('INSERT OR IGNORE INTO records VALUES (?,?,?)');
  const putReply = db.prepare('INSERT OR REPLACE INTO replies VALUES (?,?,?,?)');
  const getReplies = db.prepare('SELECT data FROM replies WHERE job=?');
  const deleteReplies = db.prepare('DELETE FROM replies WHERE job=?');
  const setReference = db.prepare(`UPDATE records SET data=json_set(data,'$.replyId',?,'$.replyChecked',json('true'))
    WHERE job=? AND mid=? AND json_extract(data,'$.channelId')=?`);
  const refreshMedia = db.prepare(`UPDATE records SET data=json_set(data,'$.files',json(?),'$.media',json(?))
    WHERE job=? AND mid=? AND json_extract(data,'$.channelId')=?`);
  const getSession = db.prepare('SELECT token FROM sessions WHERE uid=?');
  const putSession = db.prepare('INSERT OR REPLACE INTO sessions VALUES (?,?,?)');
  const jobs = db.prepare('SELECT data FROM jobs ORDER BY rowid').all().map(r => JSON.parse(r.data));
  function save(job) {
    job.updated = Date.now();
    put.run(job.id, job.updated, JSON.stringify(job));
  }
  function configure(delta) {
    const data = { ...config, ...delta };
    db.prepare('INSERT OR REPLACE INTO settings VALUES (1,?)').run(JSON.stringify(data));
    Object.assign(config, data);
  }
  function writeMessages(next, scope, page, parentId, supplement) {
    const parentHits = new Set(scope.parentHits);
    for (const m of page) {
      if (!supplement && m.channel_id !== parentId) parentHits.add(m.channel_id);
      const attachments = Array.isArray(m.attachments) ? m.attachments : [];
      const media = attachments.map(f => safeMedia(f, m.channel_id));
      const item = { id: m.id, channelId: m.channel_id, parentId,
        content: m.content || '', files: attachments.map(f => f?.filename),
        ...(media.some(Boolean) ? {media} : {}),
        replyId: replyIdFor(m, guildId), replyChecked:true };
      const added = insert.run(next.id, m.id, JSON.stringify(item)).changes;
      if (!added && m.message_reference) setReference.run(item.replyId,next.id,m.id,m.channel_id);
      if (!added && item.media) {
        refreshMedia.run(JSON.stringify(item.files), JSON.stringify(item.media), next.id, m.id, m.channel_id);
      }
      next.count += added;
      if (!scope.newest || BigInt(m.id) > BigInt(scope.newest)) scope.newest = m.id;
    }
    if (parentHits.size) scope.parentHits = [...parentHits];
  }
  function clearScope(scope) {
    scope.before = undefined;
    scope.after = scope.newest;
    delete scope.expected;
    delete scope.received;
    delete scope.primaryOnly;
    delete scope.directCursor;
    delete scope.threadHit;
    delete scope.parentHits;
    delete scope.shards;
  }
  function savePage(job, page, parentId, { total, supplement = false, scanned, cursor } = {}) {
    const next = structuredClone(job);
    const scope = next.scopes[next.index];
    db.exec('BEGIN IMMEDIATE');
    try {
      writeMessages(next, scope, page, parentId, supplement);
      // Explicit thread checks must never advance the parent search cursor.
      if (!supplement && (page.length || cursor)) {
        scope.expected ??= total;
        scope.received = (scope.received || 0) + (scanned ?? page.length);
        scope.before = cursor ?? page.at(-1).id;
        // A cursor past an excluded private hit must stay on the direct route.
        if (cursor) scope.directCursor = true;
        else delete scope.directCursor;
      } else if (!supplement) {
        clearScope(scope);
        next.index++;
      }
      save(next);
      db.exec('COMMIT');
      Object.assign(job, next);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function saveShardPage(job, shardId, page, parentId, { scanned, cursor, source } = {}) {
    const next = structuredClone(job);
    const scope = next.scopes[next.index];
    const shard = scope?.shards?.find(s => s.id === shardId);
    if (!shard) throw new Error('Missing search shard');
    db.exec('BEGIN IMMEDIATE');
    try {
      writeMessages(next, scope, page, parentId, false);
      if (page.length || cursor) {
        const delta = scanned ?? page.length;
        shard.received = (shard.received || 0) + delta;
        scope.received = (scope.received || 0) + delta;
        const nextBefore = cursor ?? page.at(-1).id;
        shard.before = nextBefore;
        if (shard.after !== undefined && BigInt(nextBefore) <= BigInt(shard.after) + 1n) {
          shard.done = true;
          delete shard.directCursor;
        } else if (cursor || (source === 'bot' && shard.source !== 'bot')) {
          shard.directCursor = true;
        } else {
          delete shard.directCursor;
        }
      } else {
        shard.done = true;
        delete shard.directCursor;
      }
      save(next);
      db.exec('COMMIT');
      Object.assign(job, next);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function completeScope(job) {
    const next = structuredClone(job);
    clearScope(next.scopes[next.index]);
    next.index++;
    save(next);
    Object.assign(job, next);
  }
  function prune() {
    const cutoff = Date.now() - RETENTION;
    for (let i = jobs.length - 1; i >= 0; i--) {
      const job = jobs[i];
      if (['queued','running'].includes(job.state) || job.updated > cutoff) continue;
      db.prepare('DELETE FROM jobs WHERE id=?').run(job.id);
      jobs.splice(i, 1);
    }
    db.prepare('DELETE FROM sessions WHERE updated<=?').run(cutoff);
  }
  function records(job) {
    return db.prepare('SELECT data FROM records WHERE job=? ORDER BY length(mid),mid').all(job.id).map(r => JSON.parse(r.data));
  }
  function saveReplies(job,replies) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const reply of replies) putReply.run(job.id,reply.channelId,reply.id,JSON.stringify(reply));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    jobs, config, configure, save, savePage, saveShardPage, completeScope, records, prune,
    replies: job => getReplies.all(job.id).map(row=>JSON.parse(row.data)),
    clearReplies: job => deleteReplies.run(job.id),
    checkReference: (job,m) => setReference.run(m.replyId,job.id,m.id,m.channelId),
    saveReplies,
    saveReply: (job,reply) => saveReplies(job,[reply]),
    session: uid => getSession.get(uid)?.token,
    setSession: (uid, token) => putSession.run(uid, token, Date.now()),
    close: () => db.close(),
  };
}
module.exports = { openStore };
