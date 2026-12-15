'use strict';
const { DatabaseSync } = require('node:sqlite');
const { mkdirSync } = require('node:fs');
const path = require('node:path');

const RETENTION = 30 * 86400000;
function openStore({ directory, guildId, seal, open, defaults }) {
  if (directory !== ':memory:') mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(directory === ':memory:' ? directory : path.join(directory, guildId + '.sqlite'));
  db.exec([
    'PRAGMA journal_mode=WAL', 'PRAGMA busy_timeout=5000', 'PRAGMA secure_delete=ON',
    'CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, updated INTEGER, data TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS records (job TEXT REFERENCES jobs(id) ON DELETE CASCADE, mid TEXT, data TEXT NOT NULL, PRIMARY KEY(job,mid))',
  ].join(';'));
  const row = db.prepare('SELECT data FROM settings WHERE id=1').get();
  const config = { ...structuredClone(defaults), ...(row ? open(row.data) : {}), parliament:defaults.parliament };
  const put = db.prepare('INSERT INTO jobs VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,data=excluded.data');
  const insert = db.prepare('INSERT OR IGNORE INTO records VALUES (?,?,?)');
  const jobs = db.prepare('SELECT data FROM jobs ORDER BY rowid').all().map(r => open(r.data));
  function save(job) {
    job.updated = Date.now();
    put.run(job.id, job.updated, seal(job));
  }
  function configure(delta) {
    const data = { ...config, ...delta };
    db.prepare('INSERT OR REPLACE INTO settings VALUES (1,?)').run(seal(data));
    Object.assign(config, data);
  }
  function savePage(job, page, parentId, { total, supplement = false } = {}) {
    const next = structuredClone(job);
    const scope = next.scopes[next.index];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const m of page) {
        if (!supplement && m.channel_id !== parentId) scope.threadHit = true;
        const ref = m.message_reference;
        const item = { id: m.id, channelId: m.channel_id, parentId,
          content: m.content || '', files: (m.attachments || []).map(f => f.filename),
          replyId: ref && (!ref.channel_id || ref.channel_id === m.channel_id) ? ref.message_id : null };
        next.count += insert.run(job.id, m.id, seal(item)).changes;
        if (!scope.newest || BigInt(m.id) > BigInt(scope.newest)) scope.newest = m.id;
      }
      // Explicit thread checks must never advance the parent search cursor.
      if (!supplement && page.length) {
        scope.expected ??= total;
        scope.received = (scope.received || 0) + page.length;
        scope.before = page.at(-1).id;
      } else if (!supplement) {
        scope.before = undefined;
        scope.after = scope.newest;
        delete scope.expected;
        delete scope.received;
        delete scope.primaryOnly;
        delete scope.threadHit;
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
  function prune() {
    for (let i = jobs.length - 1; i >= 0; i--) {
      const job = jobs[i];
      if (['queued','running'].includes(job.state) || job.updated > Date.now() - RETENTION) continue;
      db.prepare('DELETE FROM jobs WHERE id=?').run(job.id);
      jobs.splice(i, 1);
    }
  }
  function records(job) {
    return db.prepare('SELECT data FROM records WHERE job=? ORDER BY length(mid),mid').all(job.id).map(r => open(r.data));
  }
  return { jobs, config, configure, save, savePage, records, prune, close: () => db.close() };
}
module.exports = { openStore };
