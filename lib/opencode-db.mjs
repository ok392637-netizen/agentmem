// ============================================================================
// OpenCode v2 (`~/.local/share/opencode/opencode.db`) 只读 SQLite WAL 适配器。
//
// OpenCode v2 将所有会话存在单个 SQLite WAL 库中（session_v2 / session_message / session_part）。
// 本模块将每个会话映射为确定性虚拟源 `<dbPath>#<sessionId>`，全程只读（readOnly + query_only），
// 并在单条只读事务（BEGIN ... COMMIT）内获取一致的 WAL 快照与 SHA-256 内容摘要，
// 供 chain（修改历史）、scribe（自动记忆）与 handoff（仓库交接点）共用，零第三方依赖。
// ============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const OPENCODE_SOURCE_RE = /^(.+\.(?:db|sqlite|sqlite3))#([A-Za-z0-9_-]+)$/i;
const OPENCODE_WRITE_TOOL_RE = /^(?:edit|write|multiedit|apply_patch)$/;

export function parseOpencodeSource(src) {
  if (typeof src !== 'string') return null;
  const m = src.match(OPENCODE_SOURCE_RE);
  if (!m) return null;
  return { dbPath: m[1], sessionId: m[2] };
}

export function formatOpencodeSource(dbPath, sessionId) {
  return `${dbPath}#${sessionId}`;
}

export function sha256Hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function withReadOnlyTx(dbPath, fn) {
  if (!fs.existsSync(dbPath)) {
    const err = new Error(`ENOENT: no such database ${dbPath}`);
    err.code = 'ENOENT';
    throw err;
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let inTx = false;
  try {
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;');
    db.exec('BEGIN');
    inTx = true;
    const res = fn(db);
    db.exec('COMMIT');
    inTx = false;
    return res;
  } catch (e) {
    if (inTx) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
    }
    throw e;
  } finally {
    try { db.close(); } catch { /* ignore close error */ }
  }
}

function inspectSchema(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  const names = new Set(rows.map((r) => r.name));
  const hasAnyV2 = names.has('session_v2') || names.has('session_message') || names.has('session_part');
  if (names.has('session_v2') && names.has('session_message') && names.has('session_part')) return 'v2';
  if (hasAnyV2) return 'unsupported';
  if (names.size === 0 || names.has('session')) return 'legacy-or-empty';
  return 'unsupported';
}

export function listOpencodeSessions(dbPath) {
  return withReadOnlyTx(dbPath, (db) => {
    const kind = inspectSchema(db);
    if (kind === 'legacy-or-empty') return [];
    if (kind !== 'v2') {
      const err = new Error(`UNSUPPORTED_SCHEMA: ${dbPath} missing session_v2/session_message/session_part`);
      err.code = 'UNSUPPORTED_SCHEMA';
      throw err;
    }
    const rows = db.prepare(
      'SELECT id, directory, parent_id, title, agent, model, time_created, time_updated, time_archived '
      + 'FROM session_v2 ORDER BY id ASC',
    ).all();
    return rows.map((r) => ({
      source: formatOpencodeSource(dbPath, r.id),
      dbPath,
      session: r.id,
      cwd: r.directory || null,
      parentId: r.parent_id || null,
      title: r.title || '',
      agent: r.agent || null,
      model: r.model || null,
      createdMs: Number(r.time_created) || 0,
      updatedMs: Number(r.time_updated) || Number(r.time_created) || 0,
      archived: r.time_archived !== null && r.time_archived !== undefined,
    }));
  });
}

function isoOf(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parseJsonStrict(raw) {
  if (typeof raw !== 'string') return { ok: false, val: null, empty: true };
  if (!raw.trim()) return { ok: true, val: null, empty: true };
  try {
    return { ok: true, val: JSON.parse(raw), empty: false };
  } catch {
    return { ok: false, val: null, empty: false };
  }
}

function isValidToolObj(d) {
  return Boolean(d && typeof d === 'object' && typeof d.name === 'string' && d.name.trim());
}

function buildRecordFromMsgPart(sessionMeta, msg, part) {
  if (!part) {
    if (msg.type !== 'user') return { rec: null, bad: false };
    const parsed = parseJsonStrict(msg.data);
    if (!parsed.ok) return { rec: null, bad: !parsed.empty };
    const d = parsed.val;
    const text = typeof d?.text === 'string' ? d.text.trim() : '';
    if (!text) return { rec: null, bad: false };
    const obj = {
      kind: 'user',
      session: sessionMeta.id,
      cwd: sessionMeta.directory || null,
      seq: Number(msg.seq),
      ordinal: -1,
      ts: isoOf(msg.time_created),
      text,
    };
    const json = JSON.stringify(obj);
    return {
      rec: {
        at: { seq: Number(msg.seq), ordinal: -1, msgId: msg.id },
        obj,
        json,
        recKey: `${msg.id}:-1`,
        recHash: sha256Hex(json),
      },
      bad: false,
    };
  }

  if (part.type === 'text') {
    const parsed = parseJsonStrict(part.data);
    if (!parsed.ok) return { rec: null, bad: !parsed.empty };
    const d = parsed.val;
    const text = typeof d?.text === 'string' ? d.text.trim() : '';
    if (!text) return { rec: null, bad: false };
    const obj = {
      kind: 'text',
      session: sessionMeta.id,
      cwd: sessionMeta.directory || null,
      seq: Number(msg.seq),
      ordinal: Number(part.ordinal),
      ts: isoOf(part.time_created || msg.time_created),
      text,
    };
    const json = JSON.stringify(obj);
    return {
      rec: {
        at: { seq: Number(msg.seq), ordinal: Number(part.ordinal), msgId: msg.id },
        obj,
        json,
        recKey: `${msg.id}:${part.ordinal}`,
        recHash: sha256Hex(json),
      },
      bad: false,
    };
  }

  if (part.type === 'tool') {
    const parsed = parseJsonStrict(part.data);
    if (!parsed.ok || parsed.empty) return { rec: null, bad: true };
    const d = parsed.val;
    if (!isValidToolObj(d)) return { rec: null, bad: true };
    const st = d.state && typeof d.state === 'object' ? d.state : {};
    const obj = {
      kind: 'tool',
      session: sessionMeta.id,
      cwd: sessionMeta.directory || null,
      seq: Number(msg.seq),
      ordinal: Number(part.ordinal),
      call_id: d.id || part.call_id || `${msg.seq}:${part.ordinal}`,
      name: d.name,
      status: typeof st.status === 'string' ? st.status : 'unknown',
      input: st.input && typeof st.input === 'object' ? st.input : {},
      ts: isoOf(d.time?.created || part.time_created || msg.time_created),
      result_ts: isoOf(d.time?.completed || part.time_updated || part.time_created),
    };
    const json = JSON.stringify(obj);
    return {
      rec: {
        at: { seq: Number(msg.seq), ordinal: Number(part.ordinal), msgId: msg.id },
        obj,
        json,
        recKey: `${msg.id}:${part.ordinal}`,
        recHash: sha256Hex(json),
      },
      bad: false,
    };
  }

  return { rec: null, bad: false };
}

// 供 chain --diff 回源校验使用的稳定调用序列化：排除 SQLite 原地更新的易变字段（status / result_ts / ts），
// 避免工具从 running -> completed 或补齐 time.created 后导致历史调用的 src.hash 失效。
export function serializeOpencodeCall(obj) {
  if (obj && obj.kind === 'tool') {
    return JSON.stringify({
      kind: obj.kind,
      session: obj.session,
      cwd: obj.cwd,
      seq: obj.seq,
      ordinal: obj.ordinal,
      call_id: obj.call_id,
      name: obj.name,
      input: obj.input,
    });
  }
  return JSON.stringify(obj);
}

function readSnapshotInTx(db, dbPath, sessionId) {
  const kind = inspectSchema(db);
  if (kind !== 'v2') {
    const err = new Error(`ENOENT: session_v2 missing in ${dbPath}`);
    err.code = kind === 'legacy-or-empty' ? 'ENOENT' : 'UNSUPPORTED_SCHEMA';
    throw err;
  }
  const sess = db.prepare(
    'SELECT id, directory, parent_id, time_created, time_updated, time_archived FROM session_v2 WHERE id = ?',
  ).get(sessionId);
  if (!sess) {
    const err = new Error(`ENOENT: session ${sessionId} not found in ${dbPath}`);
    err.code = 'ENOENT';
    throw err;
  }
  const msgs = db.prepare(
    'SELECT id, type, seq, time_created, time_updated, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC, id ASC',
  ).all(sessionId);
  const parts = db.prepare(
    "SELECT message_id, ordinal, type, call_id, time_created, time_updated, data FROM session_part WHERE session_id = ? AND type IN ('text', 'tool') ORDER BY message_id ASC, ordinal ASC",
  ).all(sessionId);

  const hash = crypto.createHash('sha256');
  hash.update(`S\0${sess.id}\0${sess.directory || ''}\0${sess.parent_id || ''}\0${sess.time_created || 0}\0${sess.time_updated || 0}\n`);

  const createdMs = Number(sess.time_created) || 0;
  let mtimeMs = Number(sess.time_updated) || createdMs;
  let bytes = 0;

  const partsByMsg = new Map();
  for (const p of parts) {
    let arr = partsByMsg.get(p.message_id);
    if (!arr) { arr = []; partsByMsg.set(p.message_id, arr); }
    arr.push(p);
  }

  const records = [];
  const lines = [];
  const sigs = [];
  let badJson = 0;

  for (const m of msgs) {
    const mUpd = Number(m.time_updated) || Number(m.time_created) || 0;
    if (mUpd > mtimeMs) mtimeMs = mUpd;
    const mData = typeof m.data === 'string' ? m.data : '';
    bytes += Buffer.byteLength(mData, 'utf8') + 1;
    hash.update(`M\0${m.id}\0${m.type}\0${m.seq}\0${mUpd}\0${mData}\n`);

    if (m.type === 'user') {
      const r = buildRecordFromMsgPart(sess, m, null);
      if (r.bad) badJson += 1;
      if (r.rec) {
        records.push(r.rec);
        lines.push(r.rec.json);
        sigs.push(`${r.rec.recKey}:${r.rec.recHash.slice(0, 16)}`);
      }
      continue;
    }
    if (m.type === 'assistant') {
      const mp = partsByMsg.get(m.id) || [];
      for (const p of mp) {
        const pUpd = Number(p.time_updated) || Number(p.time_created) || 0;
        if (pUpd > mtimeMs) mtimeMs = pUpd;
        const pData = typeof p.data === 'string' ? p.data : '';
        bytes += Buffer.byteLength(pData, 'utf8') + 1;
        hash.update(`P\0${p.message_id}\0${p.ordinal}\0${p.type}\0${p.call_id || ''}\0${pUpd}\0${pData}\n`);

        const r = buildRecordFromMsgPart(sess, m, p);
        if (r.bad) badJson += 1;
        if (r.rec) {
          records.push(r.rec);
          lines.push(r.rec.json);
          sigs.push(`${r.rec.recKey}:${r.rec.recHash.slice(0, 16)}`);
        }
      }
    }
  }

  // 把未挂到 assistant 消息上的孤立 text/tool part 也纳进 digest，并严格检测完整性：
  // 孤立的 tool part 无法可靠归属，一律计为损坏以禁止全量重扫误 tombstone。
  const visitedMsgIds = new Set(msgs.filter((m) => m.type === 'assistant').map((m) => m.id));
  for (const p of parts) {
    if (visitedMsgIds.has(p.message_id)) continue;
    const pUpd = Number(p.time_updated) || Number(p.time_created) || 0;
    if (pUpd > mtimeMs) mtimeMs = pUpd;
    const pData = typeof p.data === 'string' ? p.data : '';
    bytes += Buffer.byteLength(pData, 'utf8') + 1;
    hash.update(`O\0${p.message_id}\0${p.ordinal}\0${p.type}\0${pUpd}\0${pData}\n`);
    if (p.type === 'tool') {
      badJson += 1;
    } else if (p.type === 'text') {
      const parsed = parseJsonStrict(p.data);
      if (!parsed.ok) badJson += 1;
    }
  }

  const digest = hash.digest('hex');
  return {
    stat: {
      session: sess.id,
      cwd: sess.directory || null,
      parentId: sess.parent_id || null,
      archived: sess.time_archived !== null && sess.time_archived !== undefined,
      birthtimeMs: createdMs,
      mtimeMs,
      size: bytes,
      digest,
      badJson,
      complete: badJson === 0,
    },
    records,
    lines,
    sigs,
  };
}

export function readOpencodeSnapshot(src) {
  const parsed = parseOpencodeSource(src);
  if (!parsed) {
    const err = new Error(`Invalid OpenCode source: ${src}`);
    err.code = 'EINVAL';
    throw err;
  }
  return withReadOnlyTx(parsed.dbPath, (db) => readSnapshotInTx(db, parsed.dbPath, parsed.sessionId));
}

export function statOpencodeSource(src) {
  return readOpencodeSnapshot(src).stat;
}

export function readOpencodeRecords(src) {
  return readOpencodeSnapshot(src).records;
}

export function readOpencodeLines(src) {
  return readOpencodeSnapshot(src).lines;
}

export function commonPrefixLen(prevSigs, curSigs) {
  if (!Array.isArray(prevSigs) || !Array.isArray(curSigs)) return 0;
  const lim = Math.min(prevSigs.length, curSigs.length);
  let i = 0;
  while (i < lim && prevSigs[i] === curSigs[i]) i += 1;
  return i;
}

export function countOpencodeRawTools(src) {
  const parsed = parseOpencodeSource(src);
  if (!parsed) throw new Error(`Invalid OpenCode source: ${src}`);
  return withReadOnlyTx(parsed.dbPath, (db) => {
    const kind = inspectSchema(db);
    if (kind !== 'v2') throw Object.assign(new Error(`Missing session_v2 in ${parsed.dbPath}`), { code: 'ENOENT' });
    const rows = db.prepare(
      "SELECT p.message_id, p.ordinal, p.call_id, p.data, m.id AS msg_id "
      + "FROM session_part p "
      + "LEFT JOIN session_message m ON m.id = p.message_id AND m.session_id = p.session_id AND m.type = 'assistant' "
      + "WHERE p.session_id = ? AND p.type = 'tool'",
    ).all(parsed.sessionId);
    let raw = 0;
    let badJson = 0;
    const seen = new Set();
    for (const r of rows) {
      if (!r.msg_id) {
        badJson += 1;
        continue;
      }
      const p = parseJsonStrict(r.data);
      if (!p.ok || p.empty) {
        badJson += 1;
        continue;
      }
      const d = p.val;
      if (!isValidToolObj(d)) {
        badJson += 1;
        continue;
      }
      if (!OPENCODE_WRITE_TOOL_RE.test(d.name)) continue;
      const id = String(d.id || r.call_id || `${r.message_id}:${r.ordinal}`);
      if (seen.has(id)) continue;
      seen.add(id);
      raw += 1;
    }
    return { raw, badJson };
  });
}

export function readOpencodeLineAt(src, at) {
  const parsed = parseOpencodeSource(src);
  if (!parsed || !at || typeof at !== 'object') return null;
  const seq = Number(at.seq);
  const ordinal = Number(at.ordinal);
  if (!Number.isInteger(seq) || !Number.isInteger(ordinal)) return null;
  return withReadOnlyTx(parsed.dbPath, (db) => {
    if (inspectSchema(db) !== 'v2') return null;
    const sess = db.prepare('SELECT id, directory FROM session_v2 WHERE id = ?').get(parsed.sessionId);
    if (!sess) return null;
    const msg = typeof at.msgId === 'string' && at.msgId
      ? db.prepare('SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? AND id = ?').get(parsed.sessionId, at.msgId)
      : db.prepare('SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? AND seq = ?').get(parsed.sessionId, seq);
    if (!msg) return null;
    if (ordinal === -1) {
      const r = buildRecordFromMsgPart(sess, msg, null);
      return r.rec ? Buffer.from(serializeOpencodeCall(r.rec.obj), 'utf8') : null;
    }
    const part = db.prepare(
      'SELECT message_id, ordinal, type, call_id, time_created, time_updated, data FROM session_part WHERE message_id = ? AND ordinal = ?',
    ).get(msg.id, ordinal);
    if (!part) return null;
    const r = buildRecordFromMsgPart(sess, msg, part);
    return r.rec ? Buffer.from(serializeOpencodeCall(r.rec.obj), 'utf8') : null;
  });
}
