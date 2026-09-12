#!/usr/bin/env node
// ============================================================================
// agentmem —— 五个 agent（claude / codex / kimi / dsh / gemini）共享的本地记忆。
//
// 为什么是 CLI 而不是 MCP：实测本机 MCP 只覆盖 5 个里的 4 个（dsh 未确认），
// 而 5 个都能跑 shell。地基不能压在只覆盖 4/5 的通道上。
//
// 为什么真相源是每 agent 一个 append-only JSONL，而不是一个 SQLite：
// 本机前科 —— claude-memo 曾被 25 个孤儿进程锁死数据库，那时还只有 1 个 agent。
// 每个 agent 只写自己的文件，写冲突在物理上不存在；SQLite 降级成派生索引，
// 坏了删掉重建即可。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'libsql';

const ROOT = process.env.AGENTMEM_HOME || path.join(os.homedir(), '.agentmem');
const LOG_DIR = path.join(ROOT, 'log');
const PRESENCE_DIR = path.join(ROOT, 'presence');
const INDEX_PATH = path.join(ROOT, 'index.sqlite');
// 在线判定 15 分钟。读时按 ts 过滤而不是定时清理 —— 没有人会去维护清理任务，
// 而「过期即失效」是不需要维护的形态。
const PRESENCE_TTL_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------- 参数解析
// 不引入 CLI 框架：四个命令、六七个选项，手写比依赖便宜。
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

function die(msg) {
  process.stderr.write(`memo: ${msg}\n`);
  process.exit(1);
}

// 归属错了比没有更糟：缺身份一律拒绝，绝不默认成某个 agent。
function resolveAgent(args) {
  const name = (typeof args.agent === 'string' && args.agent.trim())
    || (process.env.AGENTMEM_AGENT || '').trim();
  if (!name) {
    die('缺少 agent 身份。设置环境变量 AGENTMEM_AGENT，或传 --agent <名字>。'
      + '\n     不提供默认值是刻意的：记错归属比没有归属更糟。');
  }
  if (!/^[\w.:-]+$/.test(name)) die(`agent 名只允许字母数字和 . : _ -，收到：${name}`);
  return name;
}

function ensureDirs() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.mkdirSync(PRESENCE_DIR, { recursive: true });
}

// ---------------------------------------------------------------- presence
// 任何一次调用都刷新在线状态：agent 不会记得单独「报到」，
// 所以让 presence 成为「用了记忆」的副产品，不依赖自律。
function touchPresence(agent, task) {
  const file = path.join(PRESENCE_DIR, `${agent}.json`);
  const rec = {
    agent,
    cwd: process.cwd(),
    task: task || '',
    ts: new Date().toISOString(),
    pid: process.pid,
  };
  try {
    fs.writeFileSync(file, JSON.stringify(rec), 'utf8');
  } catch {
    // 状态写不进去不该让主命令失败：它是辅助信息，不是数据。
  }
}

function readPresence(selfAgent) {
  const now = Date.now();
  const out = [];
  let names;
  try { names = fs.readdirSync(PRESENCE_DIR); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(PRESENCE_DIR, n), 'utf8'));
    } catch {
      // 单个状态文件损坏时当这个 agent 不在线，不能让它拖垮整条查询。
      continue;
    }
    if (!rec || rec.agent === selfAgent) continue;
    if (now - Date.parse(rec.ts || 0) > PRESENCE_TTL_MS) continue;
    out.push(rec);
  }
  return out.sort((a, b) => (a.ts < b.ts ? 1 : -1));
}

// Windows 上大小写和分隔符都可能不一致，比较前先归一。
function normPath(p) {
  return path.resolve(p || '').replace(/\\/g, '/').toLowerCase();
}

// 冲突判据：同一目录，或一方是另一方的祖先。
// 这才是「并行看见对方」的有用形态 —— 五个 agent 的动态流会淹死人，
// 真正要的是「你正要动的目录，别人刚动过」。
function overlaps(a, b) {
  const x = normPath(a); const y = normPath(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

// ---------------------------------------------------------------- 索引
const CREATE_INDEX_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS mem USING fts5(
  id UNINDEXED, agent UNINDEXED, ts UNINDEXED, cwd UNINDEXED,
  type UNINDEXED, tags, title, text, tokenize='trigram'
)`;

// 水位表：记住每个日志文件已经索引到第几行。
// 日志是 append-only，所以「已索引行数」就是可靠水位，不需要比对内容。
const CREATE_MARK_SQL = 'CREATE TABLE IF NOT EXISTS srcmark(file TEXT PRIMARY KEY, lines INTEGER NOT NULL)';

function openIndex() {
  const db = new Database(INDEX_PATH);
  db.prepare(CREATE_INDEX_SQL).run();
  db.prepare(CREATE_MARK_SQL).run();
  return db;
}

// 把日志里还没进索引的行补进去。
//
// 为什么不在 add 里写索引：索引是**所有 agent 共用的一个 SQLite**，
// 在 add 里写等于把「写冲突」从 JSONL 请回到索引上 —— 实测 100 个并发 add
// 会互相撞锁，600 秒没跑完。add 现在只做纯文件追加（无锁、无 SQLite），
// 补索引推迟到 recall，反正只有检索才需要它。
function syncIndex(db) {
  let files;
  try { files = fs.readdirSync(LOG_DIR); } catch { return 0; }
  const getMark = db.prepare('SELECT lines FROM srcmark WHERE file=?');
  const setMark = db.prepare('INSERT INTO srcmark(file,lines) VALUES (?,?) '
    + 'ON CONFLICT(file) DO UPDATE SET lines=excluded.lines');
  let added = 0;
  for (const f of files) {
    if (!f.endsWith('.jsonl')) continue;
    const lines = fs.readFileSync(path.join(LOG_DIR, f), 'utf8').split('\n').filter(l => l.trim());
    const done = getMark.get(f)?.lines ?? 0;
    if (lines.length <= done) continue;
    const pending = lines.slice(done);
    db.transaction(() => {
      for (const line of pending) {
        try { indexOne(db, JSON.parse(line)); added += 1; } catch { /* 坏行跳过，不让一行毁掉索引 */ }
      }
      setMark.run(f, lines.length);
    })();
  }
  return added;
}

function indexOne(db, rec) {
  db.prepare('INSERT INTO mem(id,agent,ts,cwd,type,tags,title,text) VALUES (?,?,?,?,?,?,?,?)')
    .run(rec.id, rec.agent, rec.ts, rec.cwd || '', rec.type || '',
      (rec.tags || []).join(' '), rec.title || '', rec.text || '');
}

// ---------------------------------------------------------------- 命令
function cmdAdd(agent, args) {
  const title = typeof args.title === 'string' ? args.title : '';
  let text = '';

  // 读 stdin 必须是**显式**的。
  // 坑：早先写成「--text 缺失就读 stdin」，结果被 execFile 之类以管道方式起的调用
  // 永久阻塞 —— 那种 stdin 是个永不关闭的管道，readFileSync(0) 会一直等。
  // agent 调这个 CLI 基本都走管道，所以这是必然踩的，不是边缘情况。
  if (typeof args.text === 'string') {
    text = args.text;
  } else if (args.stdin === true) {
    try { text = fs.readFileSync(0, 'utf8'); } catch { text = ''; }
  }

  if (!title && !text.trim()) die('add 需要 --title，或正文（--text "…" / 管道进来加 --stdin）。');

  const rec = {
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    agent,
    cwd: process.cwd(),
    type: typeof args.type === 'string' ? args.type : 'note',
    title,
    text: text.trim(),
    tags: typeof args.tags === 'string' ? args.tags.split(',').map(s => s.trim()).filter(Boolean) : [],
  };

  // 纯文件追加：不开 SQLite、不加锁。索引由 recall 惰性补齐。
  fs.appendFileSync(path.join(LOG_DIR, `${agent}.jsonl`), `${JSON.stringify(rec)}\n`, 'utf8');
  process.stdout.write(`已记录 ${rec.id}  [${rec.agent}] ${rec.title || rec.text.slice(0, 40)}\n`);
}

function cmdRecall(agent, args) {
  const query = args._.join(' ').trim();
  if (!query) die('recall 需要查询词。');
  const limit = Number(args.limit) > 0 ? Math.min(Number(args.limit), 50) : 8;
  const db = openIndex();
  syncIndex(db);   // 惰性补齐：add 只写日志，索引在这里追上

  // 实测：FTS5 的 trigram 分词器需要 **3 个字符**起步 ——
  // 「额度耗」(3字) 命中，「额度」(2字) 命中 0。中文两字词极多，所以必须兜底。
  const chars = [...query].length;
  let rows;
  if (chars >= 3) {
    // FTS5 查询串里的双引号要转义，整体加引号当短语，避免被当成语法。
    const phrase = `"${query.replace(/"/g, '""')}"`;
    rows = db.prepare(
      'SELECT id,agent,ts,type,title,text FROM mem WHERE mem MATCH ? ORDER BY rank LIMIT ?'
    ).all(phrase, limit);
  } else {
    rows = db.prepare(
      `SELECT id,agent,ts,type,title,text FROM mem
       WHERE title LIKE '%'||?||'%' OR text LIKE '%'||?||'%' OR tags LIKE '%'||?||'%'
       ORDER BY ts DESC LIMIT ?`
    ).all(query, query, query, limit);
  }
  db.close();

  if (!rows.length) { process.stdout.write('没有命中。\n'); return; }
  for (const r of rows) {
    const when = (r.ts || '').replace('T', ' ').slice(0, 16);
    const body = (r.title || r.text || '').replace(/\s+/g, ' ').slice(0, 72);
    process.stdout.write(`${when}  [${r.agent}] ${r.type ? `(${r.type}) ` : ''}${body}\n`);
  }
}

function cmdWho(agent) {
  const others = readPresence(agent);
  if (!others.length) { process.stdout.write(`只有 ${agent} 在线。\n`); return; }
  const here = process.cwd();
  for (const o of others) {
    const clash = overlaps(here, o.cwd);
    const mins = Math.round((Date.now() - Date.parse(o.ts)) / 60000);
    process.stdout.write(
      `${clash ? '⚠ 撞车 ' : '       '}[${o.agent}] ${mins} 分钟前  ${o.cwd}${o.task ? `  — ${o.task}` : ''}\n`
    );
  }
  if (others.some(o => overlaps(here, o.cwd))) {
    process.stdout.write('\n上面标 ⚠ 的 agent 和你在同一个目录（或互为上下级），动手前先确认。\n');
  }
}

function cmdReindex() {
  // 索引是派生的：直接删掉重建，不做增量修复。坏了也不用诊断。
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(INDEX_PATH + suffix, { force: true }); } catch { /* 不存在就算了 */ }
  }
  const db = openIndex();
  const n = syncIndex(db);   // 水位全清空后，syncIndex 自然等价于全量重建
  db.close();
  process.stdout.write(`索引已重建：${n} 条\n`);
}

// ---------------------------------------------------------------- 入口
function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));

  if (!cmd || cmd === '--help' || cmd === '-h') {
    process.stdout.write(`${[
      'memo —— 多 agent 共享记忆（本地）',
      '',
      '  memo add --title "…" [--text "…"] [--type …] [--tags a,b]   写一条',
      '      正文从管道进来时加 --stdin：  echo "…" | memo add --title "…" --stdin',
      '  memo recall <查询词> [--limit 8]                              检索',
      '  memo who                                                      谁在线 + 撞车预警',
      '  memo reindex                                                  从日志重建索引',
      '',
      '  身份来自环境变量 AGENTMEM_AGENT，或 --agent <名字>。没有默认值。',
      `  数据在 ${ROOT}`,
    ].join('\n')}\n`);
    return;
  }

  const agent = resolveAgent(args);
  ensureDirs();
  touchPresence(agent, typeof args.task === 'string' ? args.task : '');

  switch (cmd) {
    case 'add': return cmdAdd(agent, args);
    case 'recall': return cmdRecall(agent, args);
    case 'who': return cmdWho(agent);
    case 'reindex': return cmdReindex();
    default: return die(`未知命令 ${cmd}。可用：add / recall / who / reindex`);
  }
}

main();
