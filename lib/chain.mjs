// ============================================================================
// 代码修改历史：扫描（memo history --scan）、查询（memo history <路径>）、自检（--probe）、清除摘要（--redact）。
// 设计见 docs/design-edit-history.md（第三稿）。这里只管「读哪些文件、读到哪、写什么行、怎么查」；
// 各家记录长什么样、怎么拆，归 lib/edits.mjs。
//
// 存的是**索引**，改动内容一个字都不存：要看改了什么时（--diff）回原会话记录取，用存下的那一行的哈希核对。
// chain/<agent>.jsonl 只追加，三种行：call（一次原生调用在某个解析器版本下的完整结果）、status（工具报告的结果）、
// loc（同一调用在另一个文件里的副本位置）。查询时每个调用取解析器版本最高的那条。
// ============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { holdLock } from './oslock.mjs';
import { makeExtractor, PARSER } from './edits.mjs';
import { readFrameLines } from './zstdframes.mjs';
import { clip, redact } from './redact.mjs';

const HOME = os.homedir();
const BUDGET_MS = Number(process.env.AGENTMEM_HISTORY_BUDGET_MS) > 0 ? Number(process.env.AGENTMEM_HISTORY_BUDGET_MS) : 5 * 60 * 1000;
const FULL_EVERY_MS = 24 * 60 * 60 * 1000;   // 全量重扫的间隔：只追加以外的改写，最长这么久之后被补上
const CHUNK = 32 * 1024 * 1024;               // JSONL 一次读这么多
const MAX_LINE = 32 * 1024 * 1024;            // 单行上限：超过就停在它前面、报出来，不越过
const ANCHOR = 4096;
const HASH_SCOPE = 'record-line-utf8-v1';
const DSH_SANDBOX = path.join(HOME, '.agentmem', 'dsh-sandbox');

// ---------------------------------------------------------------- 来源
// AGENTMEM_HISTORY_SOURCES（验收用）：{"claude":["目录",…],…}，替换默认的根目录
function sourceRoots() {
  const def = {
    claude: [path.join(HOME, '.claude', 'projects')],
    codex: [path.join(HOME, '.codex', 'sessions'), path.join(HOME, '.codex', 'archived_sessions')],
    dsh: [path.join(HOME, '.dsh', 'sessions')],
    kimi: [path.join(HOME, '.kimi-code', 'sessions')],
  };
  if (!process.env.AGENTMEM_HISTORY_SOURCES) return def;
  return JSON.parse(process.env.AGENTMEM_HISTORY_SOURCES);
}
const MATCH = {
  claude: (n) => n.endsWith('.jsonl'),
  codex: (n) => /^rollout-.*\.jsonl$/.test(n),
  dsh: (n) => n === 'session.v3.jsonl.zstd',
  kimi: (n) => n === 'wire.jsonl',
};
function walk(dir, pred, out, failed) {
  let es;
  try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code !== 'ENOENT') failed.push({ dir, why: e.code }); return; }
  for (const e of es) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, pred, out, failed);
    else if (e.isFile() && pred(e.name)) out.push(p);
  }
}
// 返回 [{ agent, file, format, seed }]，按 (agent, 路径) 排好 —— 轮转续扫靠这个顺序稳定
export function discover() {
  const out = []; const failed = []; const roots = sourceRoots();
  for (const agent of ['claude', 'codex', 'dsh', 'kimi']) {
    const files = [];
    for (const r of roots[agent] || []) walk(r, MATCH[agent], files, failed);
    for (const file of files.sort()) out.push({ agent, file, format: agent === 'dsh' ? 'zstd' : 'jsonl', seed: seedOf(agent, file) });
  }
  return { sources: out, failed };
}
function seedOf(agent, file) {
  if (agent === 'codex') return { fileId: (path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/) || [])[1] || null };
  if (agent === 'kimi') {
    // .../session_<id>/agents/<agent>/wire.jsonl：会话 id 和 agent id 是 kimi 自己起的名字，不是存储路径
    const parts = file.split(path.sep); const ai = parts.lastIndexOf('agents');
    const sessDir = ai > 0 ? parts.slice(0, ai).join(path.sep) : path.dirname(file);
    let cwd = null;
    try { cwd = JSON.parse(fs.readFileSync(path.join(sessDir, 'state.json'), 'utf8')).workDir || null; } catch { /* 没有 state.json：相对路径解析不了，标 unknown */ }
    return { session: path.basename(sessDir).replace(/^session_/, ''), sub: ai > 0 ? parts[ai + 1] : 'main', cwd };
  }
  return {};
}

// ---------------------------------------------------------------- 读
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const stripCR = (b) => (b.length && b[b.length - 1] === 0x0d ? b.subarray(0, b.length - 1) : b);
function readRange(fd, from, len) {
  const buf = Buffer.alloc(len);
  const n = fs.readSync(fd, buf, 0, len, from);
  return buf.subarray(0, n);
}
function hashRange(fd, from, to) { return to > from ? sha(readRange(fd, from, to - from)) : sha(Buffer.alloc(0)); }

// JSONL 从 from 开始读到最多 size：只交出完整的行（最后一行没有换行但能解析 = 写全了）。
// 返回 { recs: [{ obj, loc: { at, hash } }], next, bad, overlong }
function readJsonl(fd, from, size, deadline) {
  const recs = []; let bad = 0; let pos = from; let carry = Buffer.alloc(0); let carryAt = from;
  while (pos < size) {
    if (Date.now() > deadline && recs.length) break;
    const chunk = readRange(fd, pos, Math.min(CHUNK, size - pos));
    if (!chunk.length) break;
    const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const base = carry.length ? carryAt : pos;
    let s = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] !== 0x0a) continue;
      const line = stripCR(buf.subarray(s, i));
      if (line.length) {
        try { recs.push({ obj: JSON.parse(line.toString('utf8')), loc: { at: base + s, hash: sha(line) } }); } catch { bad += 1; }
      }
      s = i + 1;
    }
    pos += chunk.length;
    carry = buf.subarray(s); carryAt = base + s;
    if (carry.length > MAX_LINE) return { recs, next: carryAt, bad, overlong: carryAt };
  }
  let next = carry.length ? carryAt : pos;
  if (carry.length && pos >= size) {
    // 文件尾那一行没有换行：能完整解析就是写全了（JSON 对象的前缀不可能是合法 JSON）
    const line = stripCR(carry);
    try { recs.push({ obj: JSON.parse(line.toString('utf8')), loc: { at: carryAt, hash: sha(line) } }); next = size; } catch { /* 还在写，下一轮再读 */ }
  }
  return { recs, next, bad, overlong: null };
}

// ---------------------------------------------------------------- chain 文件
const lp = (...xs) => xs.map((x) => { const s = typeof x === 'string' ? x : JSON.stringify(x ?? null); return `${Buffer.byteLength(s)}:${s}`; }).join('|');
const keyOf = (c) => (c.weakId ? sha(lp(c.agent, c.session, c.sub, 'weak', c.src.at, c.src.hash)) : sha(lp(c.agent, c.session, c.sub, c.call)));
const locId = (key, file, at) => sha(lp(key, file, at));

function chainDir(ROOT) { return path.join(ROOT, 'chain'); }
function chainLines(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const out = [];
  for (const l of text.split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { /* 坏尾：追加前会被隔离 */ } }
  return out;
}
// 去重集合：call / status / loc 的 id，加上每条 call 自己那份副本位置的 loc id
// 另外按来源文件记下每个调用已有的最高解析器版本：解析器升级后重扫这个文件时，
// 旧版本记过、新版本不再产出的调用要补一条空的（ops 为空）把它盖掉（见设计「解析器升级 = 整条替换」）
function loadIds(ROOT) {
  const ids = new Set(); const keysByFile = new Map();
  let names = [];
  try { names = fs.readdirSync(chainDir(ROOT)).filter((n) => n.endsWith('.jsonl')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const n of names) {
    for (const r of chainLines(path.join(chainDir(ROOT), n))) {
      if (r.id) ids.add(r.id);
      if (r.kind === 'call' && r.src) {
        ids.add(locId(r.key, r.src.file, r.src.at));
        if (!keysByFile.has(r.src.file)) keysByFile.set(r.src.file, new Map());
        const m = keysByFile.get(r.src.file);
        m.set(r.key, Math.max(m.get(r.key) ?? -1, Number(r.parser) || 0));
      }
    }
  }
  ids.keysByFile = keysByFile;
  return ids;
}
// 解析器升级、这个文件重扫完：旧版本有、新版本没产出的调用补空记录
function tombstonesFor(file, ids) {
  const out = [];
  const old = ids.keysByFile && ids.keysByFile.get(file);
  if (!old) return out;
  for (const [key, parser] of old) {
    if (parser >= PARSER) continue;
    const id = sha(lp(key, PARSER));
    if (ids.has(id)) continue;
    out.push({ kind: 'call', key, parser: PARSER, id, ops: [], src: { file }, replaced: true });
    ids.add(id);
  }
  return out;
}
// 一批行一次写进去，再整段回读、逐字节比对；对不上就抛（水位不推进）
function appendBatch(file, lines) {
  if (!lines.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a+');
  try {
    let size = fs.fstatSync(fd).size;
    if (size > 0 && readRange(fd, size - 1, 1)[0] !== 0x0a) { fs.writeSync(fd, '\n'); size += 1; }   // 隔离上次留下的半截尾
    const data = Buffer.from(lines.map((l) => `${JSON.stringify(l)}\n`).join(''), 'utf8');
    fs.writeSync(fd, data);
    const back = readRange(fd, size, data.length);
    if (!back.equals(data)) throw new Error(`chain 回读对不上：${path.basename(file)}`);
  } finally { fs.closeSync(fd); }
}

// ---------------------------------------------------------------- 水位
function markPath(ROOT) { return path.join(ROOT, 'chainmark.json'); }
function loadMarks(ROOT) {
  try { return JSON.parse(fs.readFileSync(markPath(ROOT), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return { files: {}, rr: 0 };
    throw new Error(`chainmark.json 读不了（${e.code || e.message}）—— 不扫，免得从头重扫把它覆盖掉`);
  }
}
function saveMarks(ROOT, m) {
  const p = markPath(ROOT);
  fs.writeFileSync(`${p}.tmp`, JSON.stringify(m), 'utf8');
  fs.renameSync(`${p}.tmp`, p);
}

// ---------------------------------------------------------------- 一个文件做一批
function canonicalOf(p) {
  if (!p || !p.resolved) return null;
  try { return fs.realpathSync.native(p.resolved); } catch { return null; }
}
function withCanon(p) { return p ? { ...p, canonical: canonicalOf(p) } : null; }

function linesFor(agent, file, ex, ids) {
  const out = [];
  for (const c of ex.calls) {
    if (agent === 'dsh' && ex.state.cwd && path.resolve(ex.state.cwd).toLowerCase() === DSH_SANDBOX.toLowerCase()) continue;
    const key = keyOf(c);
    const id = sha(lp(key, PARSER));
    const lid = locId(key, file, c.src.at);
    if (!ids.has(id)) {
      out.push({ kind: 'call', key, parser: PARSER, id, agent, session: c.session, sub: c.sub, call: c.call, ts: c.ts, tool: c.tool,
        static: c.static || undefined, parent: c.parent, weakId: c.weakId || undefined,
        ops: c.ops.map((o) => ({ ...o, path: withCanon(o.path), moveTo: withCanon(o.moveTo) })),
        context: c.context, request: c.request, src: { file, at: c.src.at, hash: c.src.hash, hashScope: HASH_SCOPE } });
      ids.add(id); ids.add(lid);
    } else if (!ids.has(lid)) {
      out.push({ kind: 'loc', key, id: lid, file, at: c.src.at, hash: c.src.hash });   // 重放 / 复制出来的另一份
      ids.add(lid);
    }
  }
  for (const s of ex.statuses) {
    const key = s.call ? sha(lp(s.agent, s.session, s.sub, s.call)) : null;
    if (!key) continue;
    const id = sha(lp(key, s.resultHash));   // 不含位置：重放到别的文件里的同一个结果（字节相同）只记一次
    if (ids.has(id)) continue;
    out.push({ kind: 'status', key, id, status: s.status, resultTs: s.resultTs, resultAt: s.resultAt, resultHash: s.resultHash, file });
    ids.add(id);
  }
  return out;
}

// 增量：从水位接着读；快速检查不过就从头重扫这个文件（靠 id 去重）。full=true 时用全量重扫自己的游标，不做快速检查。
function scanOne(ROOT, src, cur, ids, deadline, full) {
  const { agent, file, format } = src;
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { return { cur, err: e.code || e.message }; }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const ident = `${st.dev}:${st.ino}`;
    const size = Number(st.size);
    let reason = null;
    if (!cur) reason = 'new';
    else if (cur.parser !== PARSER) reason = 'parser';
    else if (!full) {
      const end = format === 'zstd' ? cur.pos.frame : cur.end;
      if (cur.id !== ident) reason = 'identity';
      else if (size < end) reason = 'shrunk';
      // 头部按上次记下的长度比：文件不到 4KB 时头部会随追加变长，那不是改写
      else if (cur.head && hashRange(fd, 0, Math.min(cur.headLen || 0, size)) !== cur.head) reason = 'head';
      else if (hashRange(fd, Math.max(0, end - ANCHOR), end) !== cur.anchor) reason = 'anchor';
    }
    if (reason) cur = { id: ident, parser: PARSER, end: 0, pos: { frame: 0, off: 0 }, state: {}, upgrading: reason === 'parser' || (cur && cur.upgrading) || undefined };
    const ex = makeExtractor(agent, cur.state, src.seed);
    let next; let bad = 0; let overlong = null; let stop = null; let gaps = [];
    if (format === 'zstd') {
      if (size <= cur.pos.frame && !reason) return { cur, lines: [], idle: true };
      const r = readFrameLines(fs.readFileSync(file), cur.pos);
      for (const l of r.lines) {
        let obj; try { obj = JSON.parse(l.text); } catch { bad += 1; continue; }
        ex.feed(obj, { at: l.at, hash: l.hash });
      }
      next = r.next; stop = r.stop.stop === 'corrupt' ? r.stop : null; gaps = r.gaps;
    } else {
      if (size <= cur.end && !reason) return { cur, lines: [], idle: true };
      const r = readJsonl(fd, cur.end, size, deadline);
      for (const x of r.recs) ex.feed(x.obj, x.loc);
      next = r.next; bad = r.bad; overlong = r.overlong;
    }
    const lines = linesFor(agent, file, ex, ids);
    const done = (format === 'zstd' ? next.frame : next) >= size;
    if (done && cur.upgrading) lines.push(...tombstonesFor(file, ids));
    const end = format === 'zstd' ? next.frame : next;
    const nextCur = { id: ident, parser: PARSER, end: format === 'zstd' ? 0 : next, pos: format === 'zstd' ? next : { frame: 0, off: 0 },
      state: ex.state, head: hashRange(fd, 0, Math.min(ANCHOR, size)), headLen: Math.min(ANCHOR, size), anchor: hashRange(fd, Math.max(0, end - ANCHOR), end),
      upgrading: done ? undefined : cur.upgrading };
    return { cur: nextCur, lines, reason, bad, overlong, stop, gaps, done };
  } finally { fs.closeSync(fd); }
}

// ---------------------------------------------------------------- memo history --scan
export async function cmdHistoryScan(ROOT, { quiet = false } = {}) {
  const lk = await holdLock(ROOT, 'chain');
  if (!lk.ok) {
    if (lk.busy) { process.stdout.write('history: 另一个扫描正在跑，这次让路。\n'); return; }
    throw new Error(`拿不到进程锁（${String((lk.error && (lk.error.code || lk.error.message)) || '?')}）`);
  }
  const deadline = Date.now() + BUDGET_MS;
  const marks = loadMarks(ROOT);
  marks.files ||= {};
  if (!marks.fullAt && !marks.full && !Object.keys(marks.files).length) marks.fullAt = Date.now();   // 首次扫描从头读，本身就是一遍全量
  const ids = loadIds(ROOT);
  const { sources, failed } = discover();
  const tally = { files: sources.length, calls: 0, statuses: 0, locs: 0, rescanned: 0, errors: [], bad: 0, stuck: [] };

  const runPass = (full) => {
    const curs = full ? marks.full.files : marks.files;
    const n = sources.length;
    const start = n ? ((full ? marks.full.rr : marks.rr) || 0) % n : 0;
    for (let k = 0; k < n; k++) {
      const i = (start + k) % n;
      // 至少做一个文件再看时间：一开始就超时的话，每一轮都一个文件不做、永远推进不了
      if (k > 0 && Date.now() > deadline) {
        if (full) marks.full.rr = i; else marks.rr = i;
        saveMarks(ROOT, marks);   // 轮转位置要落盘，否则下一轮又从第一个文件开始（验收 C8 发现）
        return false;
      }
      const src = sources[i];
      for (;;) {
        const r = scanOne(ROOT, src, curs[src.file], ids, deadline, full);
        if (r.err) { tally.errors.push(`${path.basename(src.file)}：${r.err}`); break; }
        if (r.idle) break;
        if (r.reason && r.reason !== 'new' && !full) tally.rescanned += 1;
        const byAgent = r.lines;
        appendBatch(path.join(chainDir(ROOT), `${src.agent}.jsonl`), byAgent);   // 先写行、回读校验
        for (const l of byAgent) tally[l.kind === 'call' ? 'calls' : l.kind === 'status' ? 'statuses' : 'locs'] += 1;
        tally.bad += r.bad || 0;
        if (r.overlong !== null && r.overlong !== undefined) tally.stuck.push(`${path.basename(src.file)}：第 ${r.overlong} 字节起的一行超过上限`);
        if (r.stop) tally.stuck.push(`${path.basename(src.file)}：来源损坏，停在 offset ${r.stop.at}（${r.stop.why}）`);
        for (const g of r.gaps || []) tally.stuck.push(`${path.basename(src.file)}：帧 ${g.frame} 解不出来（${g.why}），已跳过`);
        curs[src.file] = r.cur;
        saveMarks(ROOT, marks);                                                     // 再推水位
        if (r.done || r.stop || r.overlong !== null || Date.now() > deadline) break;
      }
    }
    if (full) marks.full.rr = 0; else marks.rr = 0;
    return true;
  };

  const incDone = runPass(false);
  // 全量重扫：每 24 小时一遍，不信水位、从头解析、按 id 去重补漏。有自己的游标，和增量互不干扰。
  if (incDone && Date.now() < deadline) {
    if (!marks.full && Date.now() - (marks.fullAt || 0) > FULL_EVERY_MS) marks.full = { startedAt: Date.now(), files: {}, rr: 0 };
    if (marks.full) {
      const fullDone = runPass(true) && sources.every((s) => {
        const c = marks.full.files[s.file];
        if (!c) return false;
        try { const size = fs.statSync(s.file).size; return (s.format === 'zstd' ? c.pos.frame : c.end) >= size; } catch { return true; }
      });
      if (fullDone) { marks.fullAt = marks.full.startedAt; delete marks.full; }
      saveMarks(ROOT, marks);
    }
  }
  if (!quiet) {
    process.stdout.write(`history 完成：${tally.files} 个会话文件，新记调用 ${tally.calls} 条、结果 ${tally.statuses} 条、副本位置 ${tally.locs} 条。`
      + `${tally.rescanned ? `⚠ ${tally.rescanned} 个文件被改写过，已从头重扫。` : ''}`
      + `${incDone ? '' : '⚠ 到了本轮时间上限，剩下的下一轮接着扫。'}`
      + `${marks.full ? '（全量重扫进行中）' : ''}\n`);
    for (const e of [...failed.map((f) => `目录读不了 ${f.dir}（${f.why}）`), ...tally.errors, ...tally.stuck].slice(0, 20)) process.stderr.write(`history: ${e}\n`);
    if (tally.bad) process.stderr.write(`history: ${tally.bad} 行完整但不是合法 JSON，已跳过\n`);
  }
  return tally;
}

// ---------------------------------------------------------------- 查询
// 每个调用取解析器版本最高的那条；结果按结果事件的时间取最新；副本位置全留着
export function loadChain(ROOT) {
  const calls = new Map(); const statuses = new Map(); const locs = new Map();
  let names = [];
  try { names = fs.readdirSync(chainDir(ROOT)).filter((n) => n.endsWith('.jsonl')); } catch { return { calls, statuses, locs }; }
  for (const n of names) {
    for (const r of chainLines(path.join(chainDir(ROOT), n))) {
      if (r.kind === 'call') { const o = calls.get(r.key); if (!o || r.parser > o.parser) calls.set(r.key, r); }
      else if (r.kind === 'status') {
        const o = statuses.get(r.key);
        if (!o || (r.resultTs || '') >= (o.resultTs || '')) statuses.set(r.key, r);
      } else if (r.kind === 'loc') { if (!locs.has(r.key)) locs.set(r.key, []); locs.get(r.key).push(r); }
    }
  }
  return { calls, statuses, locs };
}

const winNorm = (p) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const posixNorm = (p) => p.replace(/\/+$/, '');
function samePrefix(cand, target, dir) {
  if (!cand) return false;
  const win = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(target);
  const a = win ? winNorm(cand) : posixNorm(cand);
  const b = win ? winNorm(target) : posixNorm(target);
  if (a === b) return true;
  return dir && a.startsWith(b + (win ? '\\' : '/'));
}
function opMatches(op, target, dir) {
  for (const p of [op.path, op.moveTo]) {
    if (!p) continue;
    if (samePrefix(p.resolved, target, dir) || samePrefix(p.canonical, target, dir)) return true;
  }
  return false;
}

const STATUS_TEXT = { ok: '工具报告成功', error: '工具报告失败', unknown: '结果未知' };
const CTX_TEXT = { human: '关联的请求', task: '委派来的任务', notification: '后台通知', summary: '恢复摘要', meta: '系统注入', inherited: '从父会话复制来的上下文', unknown: '上下文来源判不了' };
const z2 = (n) => String(n).padStart(2, '0');
const fmtTs = (ts) => {
  const d = ts ? new Date(ts) : null;
  return d && !Number.isNaN(d.getTime()) ? `${d.getFullYear()}-${z2(d.getMonth() + 1)}-${z2(d.getDate())} ${z2(d.getHours())}:${z2(d.getMinutes())}` : '（时间未知）';
};

export function cmdHistoryQuery(ROOT, args) {
  const raw = String(args._[0] || '').trim();
  if (!raw && !args.unknown) throw new Error('用法：memo history <路径或目录> [--grep 文本] [--by agent] [--since 日期] [--limit N] [--diff] [--raw] [--unknown]');
  const { calls, statuses, locs } = loadChain(ROOT);
  const limit = Number(args.limit) > 0 ? Number(args.limit) : 20;
  const since = typeof args.since === 'string' ? Date.parse(args.since) : NaN;
  const by = typeof args.by === 'string' ? args.by : null;
  const grep = typeof args.grep === 'string' ? args.grep.toLowerCase() : null;
  const pick = (c) => (!by || c.agent === by) && (Number.isNaN(since) || (c.ts && Date.parse(c.ts) >= since))
    && (!grep || [c.tool, c.context && c.context.snippet, ...c.ops.flatMap((o) => [o.path && o.path.resolved, o.moveTo && o.moveTo.resolved])]
      .some((x) => x && String(x).toLowerCase().includes(grep)));

  const all = [...calls.values()].filter((c) => c.ops && c.ops.length && pick(c));   // ops 为空 = 被新版本解析器盖掉了
  const unknownOps = all.filter((c) => c.ops.some((o) => o.op === 'unknown' || !(o.path && (o.path.resolved || o.path.canonical))));
  let hits;
  if (args.unknown) hits = unknownOps;
  else {
    const target = path.resolve(raw);
    const dirHint = args.dir === true || /[\\/]$/.test(raw);
    hits = all.filter((c) => c.ops.some((o) => opMatches(o, target, dirHint)));
    if (!hits.length && !dirHint) hits = all.filter((c) => c.ops.some((o) => opMatches(o, target, true)));
  }
  hits.sort((a, b) => (b.ts || '').localeCompare(a.ts || '') || String(a.session).localeCompare(String(b.session)) || String(a.call).localeCompare(String(b.call)));
  const shown = hits.slice(0, limit);
  for (const c of shown) {
    const st = statuses.get(c.key);
    const res = st ? (c.tool === 'exec' ? '结果未知（exec 里嵌套的调用）' : STATUS_TEXT[st.status] || st.status) : '未见工具结果（结果未知）';
    const files = c.ops.map((o) => `${o.op}${o.path ? ` ${o.path.resolved || o.path.raw}` : ' （路径未知）'}${o.moveTo ? ` → ${o.moveTo.resolved || o.moveTo.raw}` : ''}`);
    process.stdout.write(`${fmtTs(c.ts)}  [${c.agent}] ${c.tool}${c.static ? '（静态发现的可能调用，执行未知）' : ''} —— ${res}\n`);
    for (const f of files.slice(0, 8)) process.stdout.write(`    ${f}\n`);
    if (files.length > 8) process.stdout.write(`    …另 ${files.length - 8} 个文件操作\n`);
    if (c.context) {
      const label = CTX_TEXT[c.context.kind] || c.context.kind;
      process.stdout.write(`    ${label}${(c.context.kind === 'human' || c.context.kind === 'task') && c.context.snippet ? `：${c.context.snippet}` : ''}\n`);
    }
    if (c.request && c.request.snippet) process.stdout.write(`    再往前最近的${c.request.kind === 'task' ? '委派任务' : '请求'}（更早，未必相关）：${c.request.snippet}\n`);
    process.stdout.write(`    会话记录：${c.src.file} @ ${JSON.stringify(c.src.at)}${(locs.get(c.key) || []).length ? `（另有 ${locs.get(c.key).length} 份副本）` : ''}\n`);
    if (args.diff) process.stdout.write(`${showDiff(c, locs.get(c.key) || [], !!args.raw)}\n`);
  }
  if (!hits.length) process.stdout.write('没有记录。\n');
  else if (hits.length > shown.length) process.stdout.write(`（共 ${hits.length} 条，只显示最近 ${shown.length} 条，用 --limit 看更多）\n`);
  if (!args.unknown && unknownOps.length) process.stdout.write(`另有 ${unknownOps.length} 次调用含路径未知 / 表达式未解析的操作，按路径查不到，用 --unknown 查看。\n`);
}

// ---------------------------------------------------------------- 回源（--diff）
function lineAt(file, at) {
  if (at && typeof at === 'object') {
    const r = readFrameLines(fs.readFileSync(file), at);
    return r.lines.length ? Buffer.from(r.lines[0].text, 'utf8') : null;
  }
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size; let pos = at; const parts = [];
    while (pos < size) {
      const b = readRange(fd, pos, Math.min(1024 * 1024, size - pos));
      const nl = b.indexOf(0x0a);
      if (nl >= 0) { parts.push(b.subarray(0, nl)); break; }
      parts.push(b); pos += b.length;
      if (pos - at > MAX_LINE) return null;
    }
    return stripCR(Buffer.concat(parts));
  } finally { fs.closeSync(fd); }
}
const SHOW = 1200;
function fieldsOf(c, obj) {
  // 按调用 id 在那一行里找到参数
  if (c.agent === 'claude') {
    const b = ((obj.message && obj.message.content) || []).find((x) => x && x.type === 'tool_use' && x.id === c.call);
    return b ? b.input || {} : null;
  }
  if (c.agent === 'codex') return obj.payload && obj.payload.call_id === c.call ? { patch: obj.payload.input } : null;
  if (c.agent === 'dsh') { try { return obj.data && obj.data.callId === c.call ? JSON.parse(obj.data.arguments || '{}') : null; } catch { return null; } }
  if (c.agent === 'kimi') return obj.event && obj.event.toolCallId === c.call ? obj.event.args || {} : null;
  return null;
}
function showDiff(c, extra, raw) {
  const tries = [{ file: c.src.file, at: c.src.at, hash: c.src.hash }, ...extra.map((l) => ({ file: l.file, at: l.at, hash: l.hash }))];
  for (const t of tries) {
    let line;
    try { line = lineAt(t.file, t.at); } catch { continue; }
    if (!line || sha(line) !== t.hash) continue;
    let obj; try { obj = JSON.parse(line.toString('utf8')); } catch { continue; }
    const f = fieldsOf(c, obj);
    if (!f) continue;
    const show = (s) => (raw ? String(s) : clip(String(s), SHOW));
    const out = [];
    if (f.patch !== undefined) out.push(`    补丁：\n${show(f.patch).replace(/^/gm, '      ')}`);
    if (f.old_string !== undefined) out.push(`    旧：\n${show(f.old_string).replace(/^/gm, '      ')}`);
    if (f.new_string !== undefined) out.push(`    新：\n${show(f.new_string).replace(/^/gm, '      ')}`);
    if (f.content !== undefined) out.push(`    ${f.mode === 'append' ? '追加的内容' : '写入的内容（没有覆盖前的全文）'}：\n${show(f.content).replace(/^/gm, '      ')}`);
    if (f.new_source !== undefined) out.push(`    新的单元格内容（旧内容不可得）：\n${show(f.new_source).replace(/^/gm, '      ')}`);
    return out.join('\n') || '    （这次调用没有可显示的参数）';
  }
  return '    内容已不可得（原会话记录不在了，或那一行已经被改过）';
}

// ---------------------------------------------------------------- --redact <id>：唯一的非追加操作
export async function cmdHistoryRedact(ROOT, id) {
  const lk = await holdLock(ROOT, 'chain');
  if (!lk.ok) throw new Error('另一个扫描正在跑，稍后再试');
  let names = [];
  try { names = fs.readdirSync(chainDir(ROOT)).filter((n) => n.endsWith('.jsonl')); } catch { names = []; }
  let hit = 0;
  for (const n of names) {
    const f = path.join(chainDir(ROOT), n);
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    let changed = false;
    const out = lines.map((l) => {
      if (!l) return l;
      let r; try { r = JSON.parse(l); } catch { return l; }
      if (r.kind !== 'call' || (r.id !== id && r.key !== id && r.call !== id) || !r.context) return l;
      hit += 1; changed = true;
      return JSON.stringify({ ...r, context: { ...r.context, snippet: '[已清除]' } });
    });
    if (changed) { fs.writeFileSync(`${f}.tmp`, out.join('\n'), 'utf8'); fs.renameSync(`${f}.tmp`, f); }
  }
  process.stdout.write(hit ? `已清除 ${hit} 条记录的上下文摘要。\n` : '没有找到这条记录。\n');
}

// ---------------------------------------------------------------- --probe
// 发现清单 + 对已发现输入的解析交叉检查。**抓不到**：两边都没发现的新目录 / 新文件名、两边都不认识的新工具名。
const RAW_HINT = {
  claude: /"type":"tool_use"[^\n]*?"name":"(?:Edit|Write|NotebookEdit|MultiEdit)"/g,
  codex: /tools\.apply_patch\(|"name":"apply_patch"/g,
  dsh: /"type":"tool\/call"[^\n]*?\\?"name\\?":\\?"(?:edit|write)\\?"/g,
  kimi: /"type":"tool\.call"[^\n]*?"name":"(?:Edit|Write)"/g,
};
export function cmdHistoryProbe(ROOT) {
  const { sources, failed } = discover();
  const { calls } = loadChain(ROOT);
  const marks = (() => { try { return loadMarks(ROOT); } catch { return { files: {} }; } })();
  const byFile = new Map();
  for (const c of calls.values()) byFile.set(c.src.file, (byFile.get(c.src.file) || 0) + c.ops.length);
  const per = {};
  for (const s of sources) {
    const p = (per[s.agent] ||= { files: 0, unscanned: 0, unreadable: 0, raw: 0, indexedOps: 0, gaps: [] });
    p.files += 1;
    if (!marks.files[s.file]) p.unscanned += 1;
    let text;
    try {
      text = s.format === 'zstd' ? readFrameLines(fs.readFileSync(s.file)).lines.map((l) => l.text).join('\n') : fs.readFileSync(s.file, 'utf8');
    } catch { p.unreadable += 1; continue; }
    const n = (text.match(RAW_HINT[s.agent]) || []).length;
    p.raw += n;
    const got = byFile.get(s.file) || 0;
    p.indexedOps += got;
    if (n > got) p.gaps.push(`${path.basename(s.file)}：原始行里 ${n} 处，索引里 ${got} 个操作`);
  }
  for (const f of failed) process.stdout.write(`目录读不了：${f.dir}（${f.why}）\n`);
  for (const [agent, p] of Object.entries(per)) {
    process.stdout.write(`${agent}  文件 ${p.files}（未扫 ${p.unscanned}、读不了 ${p.unreadable}）；原始行里的候选 ${p.raw}；索引里的文件操作 ${p.indexedOps}`
      + `${p.gaps.length ? `；候选多于索引的文件 ${p.gaps.length} 个（继承 / 重放 / 沙盒跳过也会算在这里，逐个看）` : ''}\n`);
    for (const g of p.gaps.slice(0, 5)) process.stdout.write(`    ${g}\n`);
  }
  process.stdout.write('注意：两边都不认识的新工具名、没被发现的新目录，这里看不到。CLI 升级后要人工看一眼工具列表。\n');
}
