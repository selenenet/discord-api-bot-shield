'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { createHmac } = require('node:crypto');
const { check } = require('./election');

function electionPath(env) {
  const root = env.ELECTION_DATA_DIR || (env.RAILWAY_VOLUME_MOUNT_PATH &&
    path.join(env.RAILWAY_VOLUME_MOUNT_PATH,'elections'));
  check(root || !env.RAILWAY_ENVIRONMENT_ID, '请为选举指定持久存储目录。');
  return path.resolve(root || 'data/elections','ballots.sqlite');
}

function openElections({file, encrypt, decrypt, key}) {
  const { DatabaseSync } = require('node:sqlite');
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), {recursive:true,mode:0o700});
  const db = new DatabaseSync(file);
  if (file !== ':memory:' && process.platform !== 'win32') fs.chmodSync(file,0o600);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;' +
    'CREATE TABLE IF NOT EXISTS rounds(guild TEXT PRIMARY KEY, id TEXT UNIQUE, revision INTEGER, data TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS ballots(round TEXT NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,' +
    'stamp TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(round, stamp));'+
    'CREATE TABLE IF NOT EXISTS activity(round TEXT NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,'+
    'stamp TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(round,stamp));');
  function unpack(row, type) {
    const {value, encrypted} = decrypt(JSON.parse(row.data));
    check(encrypted && value.type === type && value.id === row.id &&
      (type === 'round' ? value.guild === row.guild && value.version === row.revision : value.stamp === row.stamp),
      '选举记录校验失败，已停止操作。');
    return type === 'round' ? value : value.vote;
  }
  const current = db.prepare('SELECT * FROM rounds WHERE guild=?');
  const entry = db.prepare('SELECT round AS id,stamp,data FROM ballots WHERE round=? AND stamp=?');
  const list = db.prepare('SELECT b.round AS id,b.stamp,b.data,COALESCE(a.n,0) AS n FROM ballots b '+
    'LEFT JOIN activity a ON a.round=b.round AND a.stamp=b.stamp WHERE b.round=?');
  const increment = db.prepare('INSERT INTO activity VALUES(?,?,1) ON CONFLICT(round,stamp) DO UPDATE SET n=n+1 WHERE n<3');
  const stamp = (e,user) => createHmac('sha256',key).update('election/'+e.id+'/'+user).digest('hex');
  function get(guild) {
    const row = current.get(guild);
    return row && unpack(row,'round');
  }
  function save(e, replaceId) {
    const next = {...e, type:'round', version:e.version+1};
    const payload = encrypt(next);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (replaceId) {
        const old = get(e.guild);
        check(old?.id === replaceId && ['cancelled','done'].includes(old.phase), '本服已有进行中的选举。');
        db.prepare('DELETE FROM rounds WHERE guild=?').run(e.guild);
      }
      const written = e.version === 0 ?
        db.prepare('INSERT OR IGNORE INTO rounds VALUES(?,?,?,?)').run(e.guild,e.id,next.version,payload) :
        db.prepare('UPDATE rounds SET revision=?,data=? WHERE guild=? AND id=? AND revision=?')
          .run(next.version,payload,e.guild,e.id,e.version);
      check(written.changes === 1, '面板已更新，请重新打开。');
      db.exec('COMMIT');
      e.version++;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  function vote(e,user) {
    const row = entry.get(e.id,stamp(e,user));
    return row && unpack(row,'ballot');
  }
  function put(e,user,v) {
    const id = stamp(e,user);
    const current = get(e.guild);
    check(current?.id === e.id && current.phase === 'open' &&
      (vote(e,user)?.revision || 0)+1 === v.revision, '选票已变化，请重新打开。');
    db.prepare('INSERT INTO ballots VALUES(?,?,?) ON CONFLICT(round, stamp) DO UPDATE SET data=excluded.data')
      .run(e.id,id,encrypt({id:e.id,type:'ballot',stamp:id,vote:v}));
  }
  return { get, save, vote, put, all:() => db.prepare('SELECT guild FROM rounds').all().map(r => get(r.guild)),
    record:(e,user) => increment.run(e.id,stamp(e,user)),
    votes:e => Array.from(list.iterate(e.id),r => ({...unpack(r,'ballot'),messages:r.n})), close:() => db.close() };
}
module.exports = { electionPath, openElections };
