// ============================================================================
// 代码修改历史：扫描（memo history --scan）、查询（memo history <路径>）、自检（--probe）、清除摘要（--redact）。
// 设计见 docs/design-edit-history.md（第四稿）。这里只管「读哪些文件、读到哪、写什么行、怎么查」；
// 各家记录长什么样、怎么拆，归 lib/edits.mjs。
//
// 存的是**索引**，改动内容一个字都不存：要看改了什么时（--diff）回原会话记录取，用存下的那一行的哈希核对。
// chain/<agent>.jsonl 只追加，三种行：
//   call   一次原生调用在某个解析器版本、某个参数版本下的完整结果（key = 来源身份，ver = 参数哈希）；
//          ops 为空的是「盖掉」：全量重扫时所有还在的来源里都不再有这个调用
//   status 工具报告的结果
//   loc    同一个调用、同一个参数版本在另一个文件里的副本位置
// 查询时每个 key 取解析器版本最高、其中最后写进来的那一条（后来的覆盖先来的）；同一版本下参数有几种就报「来源里有几个版本」。
// ============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import { insideHome } from './data-boundary.mjs';
import os from 'node:os';
import path from 'node:path';
import { holdLock } from './oslock.mjs';
import { makeExtractor, execPatchTexts, PARSER } from './edits.mjs';
import { readFrameLines } from './zstdframes.mjs';
import { clip } from './redact.mjs';
import {
  parseOpencodeSource, listOpencodeSessions, statOpencodeSource,
  readOpencodeSnapshot, readOpencodeLineAt, serializeOpencodeCall, countOpencodeRawTools,
} from './opencode-db.mjs';

const HOME = os.homedir();
const BUDGET_MS = Number(process.env.AGENTMEM_HISTORY_BUDGET_MS) > 0 ? Number(process.env.AGENTMEM_HISTORY_BUDGET_MS) : 5 * 60 * 1000;
const FULL_EVERY_MS = 24 * 60 * 60 * 1000;   // 每隔这么久启动一遍全量重扫（分几轮做完；做完的时间记在水位里，--probe 显示）
const CHUNK = 32 * 1024 * 1024;               // JSONL 一次读这么多
// 单行上限：超过就停在它前面、报出来，不越过（验收用 AGENTMEM_HISTORY_MAX_LINE 调小）
const MAX_LINE = Number(process.env.AGENTMEM_HISTORY_MAX_LINE) > 0 ? Number(process.env.AGENTMEM_HISTORY_MAX_LINE) : 32 * 1024 * 1024;
// dsh 一帧解压后的上限（同上，验收用 AGENTMEM_HISTORY_MAX_FRAME 调小）
const MAX_FRAME = Number(process.env.AGENTMEM_HISTORY_MAX_FRAME) > 0 ? Number(process.env.AGENTMEM_HISTORY_MAX_FRAME) : 64 * 1024 * 1024;
const LIMITS = { maxLine: MAX_LINE, maxFrame: MAX_FRAME };
const ANCHOR = 4096;
const HASH_SCOPE = 'record-line-utf8-v1';
const DSH_SANDBOX = path.join(HOME, '.agentmem', 'dsh-sandbox');
const CLEARED = '[已清除]';

// ---------------------------------------------------------------- 来源
// AGENTMEM_HISTORY_SOURCES（验收用）：{"claude":["目录",…],…}，替换默认的根目录
function sourceRoots() {
  const def = {
    claude: [path.join(HOME, '.claude', 'projects')],
    codex: [path.join(HOME, '.codex', 'sessions'), path.join(HOME, '.codex', 'archived_sessions')],
    dsh: [path.join(HOME, '.dsh', 'sessions')],
    kimi: [path.join(HOME, '.kimi-code', 'sessions')],
    antigravity: [
      path.join(HOME, '.gemini', 'antigravity', 'brain'),
      path.join(HOME, '.gemini', 'antigravity-cli', 'brain'),
      path.join(HOME, '.gemini', 'antigravity-ide', 'brain'),
    ],
    opencode: [path.join(HOME, '.local', 'share', 'opencode')],
  };
  if (!process.env.AGENTMEM_HISTORY_SOURCES) return def;
  return JSON.parse(process.env.AGENTMEM_HISTORY_SOURCES);
}
const MATCH = {
  claude: (n) => n.endsWith('.jsonl'),
  codex: (n) => /^rollout-.*\.jsonl$/.test(n),
  // dsh：0.2.x 内核起新会话写 session.v4.jsonl.zstd，v3 只剩历史会话（实测 628 个 v3 + 51 个 v4）；
  // 事件 schema 没变（tool/call 仍是 data.callId/data.name/data.arguments），所以两种版本一起收。
  dsh: (n) => /^session\.v[34]\.jsonl\.zstd$/.test(n),
  kimi: (n) => n === 'wire.jsonl',
  // 只收完整版：同目录的 transcript.jsonl 是截断压缩版且把 args 字符串二次 JSON 编码，不能一起收
  antigravity: (n) => n === 'transcript_full.jsonl',
  opencode: (n) => n === 'opencode.db',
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
  for (const agent of ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'opencode']) {
    const files = [];
    for (const r of roots[agent] || []) walk(r, MATCH[agent], files, failed);
    if (agent === 'opencode') {
      for (const dbPath of files.sort()) {
        let sessions = [];
        try { sessions = listOpencodeSessions(dbPath); } catch (e) { failed.push({ dir: dbPath, why: e.code || e.message }); continue; }
        for (const s of sessions) {
          out.push({
            agent: 'opencode',
            file: s.source,
            format: 'opencode',
            seed: { session: s.session, sub: s.parentId ? 'subagent' : 'main', cwd: s.cwd },
          });
        }
      }
      continue;
    }
    for (const file of files.sort()) out.push({ agent, file, format: agent === 'dsh' ? 'zstd' : 'jsonl', seed: seedOf(agent, file) });
  }
  return { sources: out, failed };
}
// .../brain/<convId>/.system_generated/logs/transcript_full.jsonl → { session: <convId>, convDir }
export function antigravityConvOf(file) {
  if (path.basename(file) === 'transcript_full.jsonl') {
    const logsDir = path.dirname(file);
    const sysDir = path.dirname(logsDir);
    if (path.basename(logsDir) === 'logs' && path.basename(sysDir) === '.system_generated') {
      const convDir = path.dirname(sysDir);
      return { session: path.basename(convDir), convDir };
    }
  }
  return { session: path.basename(file, '.jsonl'), convDir: null };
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
  if (agent === 'antigravity') {
    const { session, convDir } = antigravityConvOf(file);
    let cwd = null;
    if (convDir) {
      try { cwd = JSON.parse(fs.readFileSync(path.join(convDir, 'scratch', 'agentmem-session.json'), 'utf8')).cwd || null; } catch { /* 没有元数据：Antigravity 工具参数本来就是绝对路径 */ }
    }
    return { session, sub: 'main', cwd };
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
// **超过上限的行在解析之前就挡住**：停在它前面、报出来、不越过（第三稿复核：34MiB 的完整行先被解析、后检查，绕过了上限）。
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
      if (i - s > MAX_LINE) return { recs, next: base + s, bad, overlong: base + s };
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
const verOf = (c) => c.argsHash || sha(JSON.stringify(c.ops.map((o) => [o.op, o.nested, o.path && o.path.raw, o.moveTo && o.moveTo.raw]))).slice(0, 24);
const callId = (key, parser, ver) => sha(lp(key, parser, ver));
const locIdOf = (key, ver, file, at) => sha(lp(key, ver, file, at));
const short = (key) => key.slice(0, 24);   // 全量重扫期间「见过的调用」存短键，省水位体积

function chainDir(ROOT) { return path.join(ROOT, 'chain'); }
function chainLines(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const out = [];
  for (const l of text.split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { /* 坏尾：追加前会被隔离 */ } }
  return out;
}
function chainFiles(ROOT) {
  try { return fs.readdirSync(chainDir(ROOT)).filter((n) => n.endsWith('.jsonl')).map((n) => path.join(chainDir(ROOT), n)); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

// 每个 key 选哪一条：解析器版本最高的里面最后写进来的（后来的覆盖先来的：来源改写后的新版本、全量重扫补的空记录）
function pickVersion(o, r) { return !o || r.parser > o.parser || r.parser === o.parser; }

// 去重集合（call / status / loc 的 id）+ 每个 key 的情况：属于哪一家、出现在哪些来源文件、现在选中的是不是空记录
function loadIds(ROOT) {
  const ids = new Set(); const keys = new Map();
  for (const f of chainFiles(ROOT)) {
    for (const r of chainLines(f)) {
      if (r.id) ids.add(r.id);
      if (r.kind === 'call') {
        const k = keys.get(r.key) || { agent: r.agent || path.basename(f, '.jsonl'), files: new Set(), top: null };
        if (r.src && r.src.file) { k.files.add(r.src.file); if (r.ver !== undefined) ids.add(locIdOf(r.key, r.ver, r.src.file, r.src.at)); }
        if (pickVersion(k.top, r)) k.top = { parser: r.parser, empty: !(r.ops && r.ops.length), ver: r.ver ?? null, hash: r.src ? r.src.hash : null };
        keys.set(r.key, k);
      } else if (r.kind === 'status') {
        const k = keys.get(r.key) || { agent: path.basename(f, '.jsonl'), files: new Set(), top: null, topStatus: null };
        if (!k.topStatus || (r.parser || 0) >= (k.topStatus.parser || 0)) {
          k.topStatus = { parser: r.parser || 0, status: r.status, resultHash: r.resultHash || null };
        }
        keys.set(r.key, k);
      } else if (r.kind === 'loc') {
        const k = keys.get(r.key) || { agent: path.basename(f, '.jsonl'), files: new Set(), top: null };
        k.files.add(r.file);
        keys.set(r.key, k);
      }
    }
  }
  return { ids, keys };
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

// 清掉过的摘要：存它们的哈希。以后不管从哪次扫描、哪个调用、水位里带出来的同一段摘要，一律换成 [已清除]
function redactionsPath(ROOT) { return path.join(chainDir(ROOT), 'redactions.json'); }
function loadRedactions(ROOT) {
  let o;
  try { o = JSON.parse(fs.readFileSync(redactionsPath(ROOT), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return new Set();
    throw new Error(`redactions.json 读不了（${e.code || e.message}）—— 不扫，免得把清掉的摘要又写回去`);
  }
  // 结构不对（{}、hashes 不是字符串数组）也不能当成「没有清除过」：原来 {} 被当空集合，保护静默失效（修改历史第四稿复核 F4）
  if (!o || !Array.isArray(o.hashes) || !o.hashes.every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h))) {
    throw new Error('redactions.json 的结构不对（应为 {"hashes": [sha256, …]}）—— 不扫，免得把清掉的摘要又写回去；修好它再扫');
  }
  return new Set(o.hashes);
}
const scrubCtx = (ctx, red) => (ctx && ctx.snippet && red.has(sha(ctx.snippet)) ? { ...ctx, snippet: CLEARED } : ctx);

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

// ctx：{ ids, keys, red（清掉过的摘要哈希）, seen（全量重扫期间见过的调用，增量时为 null） }
function linesFor(agent, file, ex, ctx) {
  const { ids, keys, red, seen } = ctx;
  const out = [];
  for (const c of ex.calls) {
    if (agent === 'dsh' && ex.state.cwd && path.resolve(ex.state.cwd).toLowerCase() === DSH_SANDBOX.toLowerCase()) continue;
    const key = keyOf(c);
    const ver = verOf(c);
    if (seen) seen.add(short(key));
    let id = callId(key, PARSER, ver);
    const k = keys.get(key) || { agent, files: new Set(), top: null };
    const lid = locIdOf(key, ver, file, c.src.at);
    // 这个版本记过，但现在选中的是一条空记录（被盖掉过），或是 OpenCode 原地参数版本/来源哈希发生切回（如 A->B->A 或旧哈希迁移）：
    // 重新记一条把它设为当前生效版本。
    const revive = ids.has(id) && k.top && k.top.parser === PARSER
      && (k.top.empty || (agent === 'opencode' && (k.top.ver !== ver || (k.top.hash && k.top.hash !== c.src.hash))));
    if (revive) id = sha(lp(id, 'revive', Date.now(), out.length));
    if (!ids.has(id)) {
      out.push({ kind: 'call', key, parser: PARSER, ver, id, agent, session: c.session, sub: c.sub, call: c.call, ts: c.ts, tool: c.tool,
        static: c.static || undefined, parent: c.parent, weakId: c.weakId || undefined,
        ops: c.ops.map((o) => ({ ...o, path: withCanon(o.path), moveTo: withCanon(o.moveTo) })),
        context: scrubCtx(c.context, red), request: scrubCtx(c.request, red), src: { file, at: c.src.at, hash: c.src.hash, hashScope: HASH_SCOPE } });
      ids.add(id); ids.add(lid);
      k.files.add(file); k.top = { parser: PARSER, empty: false, ver, hash: c.src.hash };
      keys.set(key, k);
    } else if (!ids.has(lid)) {
      out.push({ kind: 'loc', key, ver, id: lid, file, at: c.src.at, hash: c.src.hash });   // 同一版本在另一个文件里的副本
      ids.add(lid);
      k.files.add(file);
      keys.set(key, k);
    }
  }
  for (const s of ex.statuses) {
    const key = s.call ? sha(lp(s.agent, s.session, s.sub, s.call)) : null;
    if (!key) continue;
    // 含解析器版本：新解析器重新解释同一个结果（例如旧版判错了）也能记下来，查询时取版本高的。
    // OpenCode 支持原地切回（如 completed -> error -> completed）：若当前生效状态不同，则重新激活新状态记录。
    let id = sha(lp(key, s.resultHash, PARSER));
    const k = keys.get(key) || { agent, files: new Set(), top: null, topStatus: null };
    const reviveStatus = ids.has(id) && agent === 'opencode' && k.topStatus && k.topStatus.parser === PARSER
      && (k.topStatus.status !== s.status || k.topStatus.resultHash !== s.resultHash);
    if (reviveStatus) id = sha(lp(id, 'revive-status', Date.now(), out.length));
    if (ids.has(id)) continue;
    out.push({ kind: 'status', key, parser: PARSER, id, status: s.status, resultTs: s.resultTs, resultAt: s.resultAt, resultHash: s.resultHash, file });
    ids.add(id);
    k.topStatus = { parser: PARSER, status: s.status, resultHash: s.resultHash };
    keys.set(key, k);
  }
  return out;
}

// dsh 的继承前缀：isSeeded 的会话里，**最后一条** data.inherited 的 end-seed 之前都是从父会话复制来的。
// 嵌套 fork 时种子里还带着父会话自己的那一条（第三稿复核 S3；装机 decoder 也是取最后一条）。
// 返回最后那条的下标；-1 = 这一批里没有（种子还没写完）
function lastInheritedMarker(objs) {
  let k = -1;
  objs.forEach((o, i) => { if (o && o.type === 'session/end-seed' && o.data && o.data.inherited === true) k = i; });
  return k;
}

// 增量：从水位接着读；快速检查不过就从头重扫这个文件（靠 id 去重）。full=true 时用全量重扫自己的游标，不做快速检查。
// 返回 progressed：这一批有没有往前推。**没推进就让路**，不在同一个文件上原地打转（第三稿复核 S5：
// 8 字节的残尾让每一轮都在它上面重试到预算用完，全量重扫永远轮不到）。
function scanOneOpencode(src, cur, ctx, full) {
  const { agent, file } = src;
  let snap;
  try { snap = readOpencodeSnapshot(file); } catch (e) { return { cur, err: e.code || e.message }; }
  const st = snap.stat;
  const recs = snap.records;
  const ident = `opencode:${st.session}:${st.birthtimeMs}`;
  let reason = null;
  if (!cur) reason = 'new';
  else if (cur.parser !== PARSER) reason = 'parser';
  else if (!full) {
    if (cur.id !== ident) reason = 'identity';
    else if (cur.digest && cur.digest === st.digest) return { cur, lines: [], idle: true };
  } else if (cur.done && cur.id === ident && cur.digest && cur.digest === st.digest) {
    return { cur, lines: [], idle: true };
  }
  const prevEnd = cur ? (cur.end || 0) : 0;
  const prevDigest = cur ? (cur.digest || null) : null;
  if (reason) cur = { id: ident, parser: PARSER, end: 0, mtimeMs: 0, size: 0, digest: null, state: {}, bad: 0 };
  // OpenCode 的 WAL 记录允许原地更新（running -> completed）和旧消息补插 part；
  // 只要内容摘要 digest 变化，就在同一事务快照下从 0 重放并用 linesFor 幂等去重，绝不漏前插、绝不漏等长修改。
  const ex = makeExtractor(agent, {}, src.seed);
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    const callBuf = Buffer.from(serializeOpencodeCall(r.obj), 'utf8');
    const fullBuf = Buffer.from(r.json, 'utf8');
    ex.feed(r.obj, { at: r.at, hash: sha(callBuf), resultHash: sha(fullBuf) });
  }
  const lines = linesFor(agent, file, ex, ctx);
  const bad = st.badJson || 0;
  const incomplete = bad > 0;
  const nextCur = {
    id: ident,
    parser: PARSER,
    end: recs.length,
    mtimeMs: st.mtimeMs,
    size: st.size,
    digest: st.digest,
    done: true,
    incomplete,
    state: { ...ex.state, context: scrubCtx(ex.state.context, ctx.red), request: scrubCtx(ex.state.request, ctx.red) },
    bad,
    anomaly: ex.state.anomaly || (incomplete ? `含 ${bad} 条损坏 JSON 记录（已禁止覆盖旧索引）` : undefined),
  };
  return {
    cur: nextCur,
    lines,
    reason,
    bad,
    overlong: null,
    stop: null,
    gaps: [],
    done: true,
    progressed: recs.length !== prevEnd || lines.length > 0 || st.digest !== prevDigest,
    newAnomaly: nextCur.anomaly && nextCur.anomaly !== cur.anomaly ? nextCur.anomaly : null,
  };
}

function scanOne(src, cur, ctx, deadline, full) {
  if (src.format === 'opencode') return scanOneOpencode(src, cur, ctx, full);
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
    const fresh = () => ({ id: ident, parser: PARSER, end: 0, pos: { frame: 0, off: 0 }, state: {}, bad: 0 });
    if (reason) cur = fresh();
    const startEnd = format === 'zstd' ? JSON.stringify(cur.pos) : cur.end;
    let ex = makeExtractor(agent, cur.state, src.seed);
    let next; let bad = 0; let overlong = null; let stop = null; let gaps = [];
    if (format === 'zstd') {
      if (size <= cur.pos.frame && !reason) return { cur, lines: [], idle: true };
      // 按打开的那个句柄读（不再按路径重开一次：文件被替换时会读到另一个文件）
      const r = readFrameLines(readRange(fd, 0, size), cur.pos, LIMITS);
      const objs = r.lines.map((l) => { try { return JSON.parse(l.text); } catch { bad += 1; return null; } });
      // isSeeded 的会话：先在这一批里找最后一条继承标记，它和它之前的都按继承处理
      const header = cur.pos.frame === 0 && cur.pos.off === 0 ? objs.find((o) => o && o.type === 'session') : null;
      const seeded = header ? header.isSeeded === true : cur.state.seeded === true;
      if (seeded) {
        const k = lastInheritedMarker(objs);
        if (!cur.state.inheritedDone && k < 0) return { cur, lines: [], progressed: false, waiting: true };   // 种子还没写完：等
        if (cur.state.inheritedDone && k >= 0 && !reason) {
          // 已经按某条标记切过，又出现了一条：上次读到的是还没写完的种子，切早了 —— 整个文件从头重扫
          // （切早时多记的调用不会再被产出，下一遍全量重扫时补空记录盖掉）
          cur = fresh(); ex = makeExtractor(agent, cur.state, src.seed);
          return scanOneAgain(src, cur, ctx, deadline, full, fd, size, ident);
        }
        objs.forEach((o, i) => { if (o && i < k) o.__inherited = true; if (o && i === k) o.__lastInherited = true; });
      }
      objs.forEach((o, i) => { if (o) ex.feed(o, { at: r.lines[i].at, hash: r.lines[i].hash }); });
      next = r.next; stop = r.stop.stop === 'corrupt' ? r.stop : null; gaps = r.gaps;
      if (r.stop.stop === 'overlong') overlong = r.stop.at;
    } else {
      if (size <= cur.end && !reason) return { cur, lines: [], idle: true };
      const r = readJsonl(fd, cur.end, size, deadline);
      for (const x of r.recs) ex.feed(x.obj, x.loc);
      next = r.next; bad = r.bad; overlong = r.overlong;
    }
    return finishOne(src, cur, ctx, ex, { next, bad, overlong, stop, gaps, reason, startEnd, fd, size, ident });
  } finally { fs.closeSync(fd); }
}
// 种子切早了、从头重扫：同一个句柄再读一遍（不递归 scanOne，避免重开文件）
function scanOneAgain(src, cur, ctx, deadline, full, fd, size, ident) {
  const r = readFrameLines(readRange(fd, 0, size), { frame: 0, off: 0 }, LIMITS);
  let bad = 0;
  const objs = r.lines.map((l) => { try { return JSON.parse(l.text); } catch { bad += 1; return null; } });
  const k = lastInheritedMarker(objs);
  objs.forEach((o, i) => { if (o && i < k) o.__inherited = true; if (o && i === k) o.__lastInherited = true; });
  const ex = makeExtractor(src.agent, cur.state, src.seed);
  objs.forEach((o, i) => { if (o) ex.feed(o, { at: r.lines[i].at, hash: r.lines[i].hash }); });
  return finishOne(src, cur, ctx, ex, { next: r.next, bad, overlong: r.stop.stop === 'overlong' ? r.stop.at : null, stop: r.stop.stop === 'corrupt' ? r.stop : null, gaps: r.gaps,
    reason: 'boundary', startEnd: JSON.stringify({ frame: -1 }), fd, size, ident });
}
function finishOne(src, cur, ctx, ex, { next, bad, overlong, stop, gaps, reason, startEnd, fd, size, ident }) {
  const { agent, file, format } = src;
  const lines = linesFor(agent, file, ex, ctx);
  const end = format === 'zstd' ? next.frame : next;
  const nowEnd = format === 'zstd' ? JSON.stringify(next) : next;
  const progressed = nowEnd !== startEnd || lines.length > 0;
  const done = end >= size;
  // 水位记的是这个打开的句柄的文件身份（不是按路径再 stat 一次）：读的过程中路径被换成了另一个文件，
  // 下一轮按路径打开时身份对不上，会从头重扫，不会把旧文件的位置当成新文件的
  const nextCur = { id: ident, parser: PARSER, end: format === 'zstd' ? 0 : next, pos: format === 'zstd' ? next : { frame: 0, off: 0 },
    // 水位里缓存的「最近一条上下文 / 请求」落盘前也按清除记录换掉（第四稿复核 F1：水位丢了、从头重扫时，清掉的摘要被原样存回水位）
    state: { ...ex.state, context: scrubCtx(ex.state.context, ctx.red), request: scrubCtx(ex.state.request, ctx.red) },
    head: hashRange(fd, 0, Math.min(ANCHOR, size)), headLen: Math.min(ANCHOR, size), anchor: hashRange(fd, Math.max(0, end - ANCHOR), end),
    bad: (cur.bad || 0) + (bad || 0), overlongAt: overlong ?? undefined, corruptAt: stop ? stop.at : undefined,
    gaps: (gaps && gaps.length) ? (cur.gaps || 0) + gaps.length : cur.gaps, anomaly: ex.state.anomaly,
    stuckAt: !done && !progressed ? end : undefined };
  return { cur: nextCur, lines, reason, bad, overlong, stop, gaps, done, progressed, newAnomaly: ex.state.anomaly && ex.state.anomaly !== cur.anomaly ? ex.state.anomaly : null };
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
  if (!marks.fullAt && !marks.full && !Object.keys(marks.files).length) { marks.fullAt = Date.now(); marks.parser = PARSER; }   // 首次扫描从头读，本身就是一遍全量
  const { ids, keys } = loadIds(ROOT);
  const red = loadRedactions(ROOT);
  const { sources, failed } = discover();
  const tally = { files: sources.length, calls: 0, statuses: 0, locs: 0, tombs: 0, rescanned: 0, errors: [], bad: 0, stuck: [] };

  // 解析器升级了：马上开一遍全量重扫（不等 24 小时），做完之后才判断哪些旧调用要盖掉
  if (marks.parser !== PARSER) { marks.full = { startedAt: Date.now(), files: {}, rr: 0, seen: [] }; marks.parser = PARSER; }
  if (!marks.full && Date.now() - (marks.fullAt || 0) > FULL_EVERY_MS) marks.full = { startedAt: Date.now(), files: {}, rr: 0, seen: [] };
  const seen = marks.full ? new Set(marks.full.seen || []) : null;

  const runPass = (full) => {
    const curs = full ? marks.full.files : marks.files;
    const ctx = { ids, keys, red, seen: full ? seen : null };
    const n = sources.length;
    const start = n ? ((full ? marks.full.rr : marks.rr) || 0) % n : 0;
    for (let k = 0; k < n; k++) {
      const i = (start + k) % n;
      // 至少做一个文件再看时间：一开始就超时的话，每一轮都一个文件不做、永远推进不了
      if (k > 0 && Date.now() > deadline) {
        if (full) { marks.full.rr = i; marks.full.seen = [...seen]; } else marks.rr = i;
        saveMarks(ROOT, marks);   // 轮转位置要落盘，否则下一轮又从第一个文件开始
        return false;
      }
      const src = sources[i];
      for (;;) {
        const r = scanOne(src, curs[src.file], ctx, deadline, full);
        // 全量重扫里，打不开的文件、等不到种子标记的 dsh 会话也要记一笔：否则 fullComplete() 永远等它，这一遍做不完
        // （它们不算「完整读过」，里面出现过的调用不会被盖掉）
        if (r.err) { tally.errors.push(`${path.basename(src.file)}：${r.err}`); if (full) curs[src.file] = { err: r.err }; break; }
        if (r.waiting && full) curs[src.file] = { ...r.cur, waitingSeed: true };
        if (r.idle || r.waiting) break;
        if (r.reason && r.reason !== 'new' && !full) tally.rescanned += 1;
        appendBatch(path.join(chainDir(ROOT), `${src.agent}.jsonl`), r.lines);   // 先写行、回读校验
        for (const l of r.lines) tally[l.kind === 'call' ? 'calls' : l.kind === 'status' ? 'statuses' : 'locs'] += 1;
        tally.bad += r.bad || 0;
        if (r.overlong !== null && r.overlong !== undefined) tally.stuck.push(`${path.basename(src.file)}：第 ${r.overlong} 字节起的一行超过上限`);
        if (r.stop) tally.stuck.push(`${path.basename(src.file)}：来源损坏，停在 offset ${r.stop.at}（${r.stop.why}）`);
        for (const g of r.gaps || []) tally.stuck.push(`${path.basename(src.file)}：帧 ${g.frame}：${g.why}`);
        if (r.newAnomaly) tally.stuck.push(`${path.basename(src.file)}：${r.newAnomaly}`);
        curs[src.file] = r.cur;
        if (full) marks.full.seen = [...seen];
        saveMarks(ROOT, marks);                                                     // 再推水位
        if (r.done || !r.progressed || r.stop || r.overlong !== null || Date.now() > deadline) break;
      }
    }
    if (full) marks.full.rr = 0; else marks.rr = 0;
    return true;
  };

  // 全量重扫做完：所有还在的来源都完整读过一遍、谁都没再产出的调用，补一条空记录盖掉。
  // 只有它出现过的每个来源文件**都还在、都完整读过**才盖（来源删了的保留：方案 A 接受「原会话删除后只剩索引」）。
  const finishFull = () => {
    const present = new Map(sources.map((s) => [s.file, s]));
    const complete = (f) => {
      const c = marks.full.files[f];
      if (!c || c.err || c.waitingSeed) return false;
      if (present.get(f).format === 'opencode') {
        if (c.incomplete || c.bad) return false;
        let st;
        try { st = statOpencodeSource(f); } catch { return false; }
        return Boolean(c.done) && !st.badJson && Boolean(c.digest) && c.digest === st.digest;
      }
      let size = 0;
      try { size = fs.statSync(f).size; } catch { return false; }
      const end = present.get(f).format === 'zstd' ? c.pos.frame : c.end;
      return (end >= size || c.stuckAt === end) && c.overlongAt === undefined && c.corruptAt === undefined && !c.gaps;
    };
    const tombs = new Map();
    for (const [key, k] of keys) {
      if (!k.top || k.top.empty || seen.has(short(key))) continue;
      const files = [...k.files];
      if (!files.length || !files.every((f) => present.has(f) && complete(f))) continue;
      const line = { kind: 'call', key, parser: PARSER, ver: null, id: sha(lp(key, PARSER, 'gone', marks.full.startedAt)), agent: k.agent, ops: [], replaced: true,
        reason: '全量重扫时，它出现过的每个来源都还在、都完整读过，但都不再有这个调用' };
      if (ids.has(line.id)) continue;
      if (!tombs.has(k.agent)) tombs.set(k.agent, []);
      tombs.get(k.agent).push(line);
    }
    for (const [agent, lines] of tombs) { appendBatch(path.join(chainDir(ROOT), `${agent}.jsonl`), lines); tally.tombs += lines.length; }
    marks.fullAt = marks.full.startedAt;
    marks.lastFull = { at: Date.now(), files: sources.length };
    delete marks.full;
    saveMarks(ROOT, marks);
  };
  const fullComplete = () => marks.full && sources.every((s) => {
    const c = marks.full.files[s.file];
    if (!c) return false;
    if (c.err || c.waitingSeed) return true;
    if (s.format === 'opencode') {
      if (c.incomplete || c.bad) return Boolean(c.done);
      try { const st = statOpencodeSource(s.file); return Boolean(c.done) && Boolean(c.digest) && c.digest === st.digest; } catch { return true; }
    }
    try { const size = fs.statSync(s.file).size; const end = s.format === 'zstd' ? c.pos.frame : c.end; return end >= size || c.stuckAt === end || c.overlongAt !== undefined || c.corruptAt !== undefined; } catch { return true; }
  });

  // 增量和全量轮流先跑：全量进行中时，每隔一轮先跑全量（第三稿复核：只在增量做完、还有剩余时间时才跑全量，持续有新内容就永远轮不到）
  marks.turn = (marks.turn || 0) + 1;
  const fullFirst = !!marks.full && marks.turn % 2 === 0;
  let incDone = true;
  if (fullFirst) { if (runPass(true) && fullComplete()) finishFull(); incDone = Date.now() < deadline ? runPass(false) : false; }
  else {
    incDone = runPass(false);
    if (marks.full && Date.now() < deadline && runPass(true) && fullComplete()) finishFull();
  }
  saveMarks(ROOT, marks);
  if (!quiet) {
    process.stdout.write(`history 完成：${tally.files} 个会话文件，新记调用 ${tally.calls} 条、结果 ${tally.statuses} 条、副本位置 ${tally.locs} 条`
      + `${tally.tombs ? `、盖掉 ${tally.tombs} 条来源里已经不在的调用` : ''}。`
      + `${tally.rescanned ? `⚠ ${tally.rescanned} 个文件被改写过，已从头重扫。` : ''}`
      + `${incDone ? '' : '⚠ 到了本轮时间上限，剩下的下一轮接着扫。'}`
      + `${marks.full ? '（全量重扫进行中）' : ''}\n`);
    for (const e of [...failed.map((f) => `目录读不了 ${f.dir}（${f.why}）`), ...tally.errors, ...tally.stuck].slice(0, 20)) process.stderr.write(`history: ${e}\n`);
    if (tally.bad) process.stderr.write(`history: ${tally.bad} 行完整但不是合法 JSON，已跳过（--probe 里按文件列出）\n`);
  }
  return tally;
}

// ---------------------------------------------------------------- 查询
// 每个 key 取解析器版本最高、其中最后写进来的那一条；同一解析器版本下有几种参数就是几个版本（来源被改写过 / 副本不一样）
export function loadChain(ROOT) {
  const calls = new Map(); const statuses = new Map(); const locs = new Map(); const vers = new Map();
  for (const f of chainFiles(ROOT)) {
    for (const r of chainLines(f)) {
      if (r.kind === 'call') {
        if (pickVersion(calls.get(r.key), r)) calls.set(r.key, r);
        if (r.ver) {
          if (!vers.has(r.key)) vers.set(r.key, new Map());
          const m = vers.get(r.key);
          if (!m.has(r.parser)) m.set(r.parser, new Set());
          m.get(r.parser).add(r.ver);
        }
      } else if (r.kind === 'status') {
        const o = statuses.get(r.key);
        if (!o || (r.parser || 0) > (o.parser || 0) || ((r.parser || 0) === (o.parser || 0))) statuses.set(r.key, r);
      } else if (r.kind === 'loc') { if (!locs.has(r.key)) locs.set(r.key, []); locs.get(r.key).push(r); }
    }
  }
  for (const [key, c] of calls) {
    const s = vers.get(key) && vers.get(key).get(c.parser);
    if (s && s.size > 1) c.versions = s.size;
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
  const { shown, hits, target, dirHint, unknownOps, locs, statuses } = selectHistory(ROOT, args);
  for (const c of shown) {
    const st = statuses.get(c.key);
    const res = st ? (c.tool === 'exec' ? '结果未知（exec 里嵌套的调用）' : STATUS_TEXT[st.status] || st.status) : '未见工具结果（结果未知）';
    // 命中的文件操作排在前面：一次调用改了几千个文件时，要查的那个不能藏在「另 N 个」里
    const ops = target ? [...c.ops.filter((o) => opMatches(o, target, dirHint)), ...c.ops.filter((o) => !opMatches(o, target, dirHint))] : c.ops;
    const files = ops.map((o) => `${o.op}${o.path ? ` ${o.path.resolved || o.path.raw}` : ' （路径未知）'}${o.moveTo ? ` → ${o.moveTo.resolved || o.moveTo.raw}` : ''}`);
    process.stdout.write(`${fmtTs(c.ts)}  [${c.agent}] ${c.tool}${c.static ? '（静态发现的可能调用，执行未知）' : ''} —— ${res}`
      + `${c.parser < PARSER ? '（旧解析器记的）' : ''}${c.versions ? `（⚠ 来源里有 ${c.versions} 个不同版本：被改写过或副本不一样，显示的是最后看到的那个）` : ''}\n`);
    for (const f of files.slice(0, 8)) process.stdout.write(`    ${f}\n`);
    if (files.length > 8) process.stdout.write(`    …另 ${files.length - 8} 个文件操作（这次调用共 ${files.length} 个）\n`);
    if (c.context) {
      const label = CTX_TEXT[c.context.kind] || c.context.kind;
      process.stdout.write(`    ${label}${(c.context.kind === 'human' || c.context.kind === 'task') && c.context.snippet ? `：${c.context.snippet}` : ''}\n`);
    }
    if (c.request && c.request.snippet) process.stdout.write(`    再往前最近的${c.request.kind === 'task' ? '委派任务' : '请求'}（更早，未必相关）：${c.request.snippet}\n`);
    const same = (locs.get(c.key) || []).filter((l) => l.ver === c.ver);
    process.stdout.write(`    会话记录：${c.src.file} @ ${JSON.stringify(c.src.at)}${same.length ? `（另有 ${same.length} 份内容相同的副本）` : ''}　id ${c.id.slice(0, 12)}\n`);
    if (args.diff) process.stdout.write(`${showDiff(c, same, !!args.raw, target)}\n`);
  }
  if (!hits.length) process.stdout.write('没有记录。\n');
  else if (hits.length > shown.length) process.stdout.write(`（共 ${hits.length} 条，只显示最近 ${shown.length} 条，用 --limit 看更多）\n`);
  if (!args.unknown && unknownOps.length) process.stdout.write(`另有 ${unknownOps.length} 次调用含路径未知 / 表达式未解析的操作，按路径查不到，用 --unknown 查看。\n`);
}

// ---------------------------------------------------------------- 回源（--diff）
function lineAt(file, at) {
  if (parseOpencodeSource(file)) return readOpencodeLineAt(file, at);
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (at && typeof at === 'object') {
      const r = readFrameLines(readRange(fd, 0, size), at, LIMITS);
      return r.lines.length ? Buffer.from(r.lines[0].text, 'utf8') : null;
    }
    let pos = at; const parts = [];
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
  if (c.agent === 'codex') {
    if (!(obj.payload && obj.payload.call_id === c.call)) return null;
    if (c.tool !== 'exec') return { patch: obj.payload.input };
    // exec：按嵌套序号取出那几段补丁的文本（静态解出来的字面量），不把整段 JavaScript 当补丁显示
    const texts = execPatchTexts(obj.payload.input || '');
    if (texts === null) return { note: '这段 exec 的 JavaScript 解析不了，显示不了补丁' };
    const nested = [...new Set(c.ops.map((o) => o.nested))];
    return { patches: nested.map((k) => ({ k, text: texts[k] })) };
  }
  if (c.agent === 'dsh') { try { return obj.data && obj.data.callId === c.call ? JSON.parse(obj.data.arguments || '{}') : null; } catch { return null; } }
  if (c.agent === 'kimi') return obj.event && obj.event.toolCallId === c.call ? obj.event.args || {} : null;
  if (c.agent === 'antigravity') {
    const [stepStr, idxStr] = String(c.call || '').split(':');
    if (String(obj.step_index) !== stepStr || !Array.isArray(obj.tool_calls)) return null;
    const tc = obj.tool_calls[Number(idxStr)];
    if (!tc || !tc.args || typeof tc.args !== 'object') return null;
    const a = tc.args;
    if (tc.name === 'write_file' || tc.name === 'write_to_file') {
      return { content: a.Content ?? a.CodeContent ?? '', ...(a.Append === true ? { mode: 'append' } : {}) };
    }
    const chunks = Array.isArray(a.Edits) ? a.Edits : Array.isArray(a.ReplacementChunks) ? a.ReplacementChunks : null;
    if (chunks) {
      return { patches: chunks.map((e, k) => ({ k, text: `--- 旧\n${e.Target ?? e.TargetContent ?? ''}\n+++ 新\n${e.Replacement ?? e.ReplacementContent ?? ''}` })) };
    }
    return { old_string: a.Target ?? a.TargetContent ?? '', new_string: a.Replacement ?? a.ReplacementContent ?? '' };
  }
  if (c.agent === 'opencode') {
    if (obj.kind !== 'tool' || String(obj.call_id) !== String(c.call)) return null;
    const a = obj.input && typeof obj.input === 'object' ? obj.input : {};
    if (obj.name === 'write') return { content: a.content ?? a.text ?? '' };
    if (obj.name === 'apply_patch') {
      const patch = a.patch ?? a.patchText ?? a.patch_text ?? a.input;
      if (typeof patch === 'string' && patch) return { patch };
      return { note: '这段 apply_patch 的参数结构无法识别，显示不了补丁' };
    }
    if (obj.name === 'multiedit') {
      if (Array.isArray(a.edits) && a.edits.length > 0) {
        return {
          patches: a.edits.map((e, k) => ({
            k,
            text: `--- 旧\n${e?.oldString ?? e?.old_string ?? ''}\n+++ 新\n${e?.newString ?? e?.new_string ?? ''}`,
          })),
        };
      }
      return { note: '这段 multiedit 的 edits 列表缺失或为空，显示不了补丁' };
    }
    return { old_string: a.oldString ?? a.old_string ?? '', new_string: a.newString ?? a.new_string ?? '' };
  }
  return null;
}
// 只试这个版本自己的来源和**内容相同**的副本（第三稿复核 S7：同一个调用、不同正文的副本，原来也会被拿来显示）
function showDiff(c, sameVer, raw) {
  const tries = [{ file: c.src.file, at: c.src.at, hash: c.src.hash }, ...sameVer.map((l) => ({ file: l.file, at: l.at, hash: l.hash }))];
  for (const t of tries) {
    let line;
    try { line = lineAt(t.file, t.at); } catch { continue; }
    if (!line || sha(line) !== t.hash) continue;
    let obj; try { obj = JSON.parse(line.toString('utf8')); } catch { continue; }
    const f = fieldsOf(c, obj);
    if (!f) continue;
    const show = (s) => (raw ? String(s) : clip(String(s), SHOW));
    const out = [];
    if (f.note) out.push(`    ${f.note}`);
    for (const p of f.patches || []) out.push(p.text === null ? `    第 ${p.k + 1} 段补丁：表达式是拼出来的，静态解不出来` : `    第 ${p.k + 1} 段补丁：\n${show(p.text).replace(/^/gm, '      ')}`);
    if (f.patch !== undefined) out.push(`    补丁：\n${show(f.patch).replace(/^/gm, '      ')}`);
    if (f.old_string !== undefined) out.push(`    旧：\n${show(f.old_string).replace(/^/gm, '      ')}`);
    if (f.new_string !== undefined) out.push(`    新：\n${show(f.new_string).replace(/^/gm, '      ')}`);
    if (f.content !== undefined) out.push(`    ${f.mode === 'append' ? '追加的内容' : '写入的内容（没有覆盖前的全文）'}：\n${show(f.content).replace(/^/gm, '      ')}`);
    if (f.new_source !== undefined) out.push(`    新的单元格内容（旧内容不可得）：\n${show(f.new_source).replace(/^/gm, '      ')}`);
    return out.join('\n') || '    （这次调用没有可显示的参数）';
  }
  return '    内容已不可得（原会话记录不在了，或那一行已经被改过）';
}

// ---------------------------------------------------------------- --redact <id>：清掉一条误存的上下文摘要
// 范围是**这一次调用**：它所有版本的上下文和「再往前的请求」、别的调用里同一段摘要、水位里带着的同一段（不然下一个调用又会从水位复制出来），
// 并把这段摘要的哈希记进 chain/redactions.json —— 以后重扫、升级重新从原会话里读到它，一律换成 [已清除]（第三稿复核 S6）。
// 不删原会话记录、不删备份。这是唯一会改写 chain 的操作。
export async function cmdHistoryRedact(ROOT, id) {
  const lk = await holdLock(ROOT, 'chain');
  if (!lk.ok) throw new Error('另一个扫描正在跑，稍后再试');
  // 先读已有的清除记录（坏了就什么都不改）
  const all = loadRedactions(ROOT);
  const files = chainFiles(ROOT);
  const parsed = files.map((f) => ({ f, lines: fs.readFileSync(f, 'utf8').split('\n') }));
  // 先找到这次调用（按 id 前缀、key 或原生调用 id），收集它所有版本里的摘要
  const keysHit = new Set(); const snippets = new Set();
  for (const { lines } of parsed) {
    for (const l of lines) {
      if (!l) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      if (r.kind !== 'call') continue;
      if ((r.id && (r.id === id || (id.length >= 8 && r.id.startsWith(id)))) || r.key === id || r.call === id) keysHit.add(r.key);
    }
  }
  for (const { lines } of parsed) {
    for (const l of lines) {
      if (!l) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      if (r.kind !== 'call' || !keysHit.has(r.key)) continue;
      for (const x of [r.context, r.request]) if (x && x.snippet && x.snippet !== CLEARED) snippets.add(x.snippet);
    }
  }
  if (!keysHit.size) { process.stdout.write('没有找到这条记录。\n'); return; }
  // **先把清除意图落盘**，再改 chain 和水位（第四稿复核 F2：原来最后才写哈希，中途失败后原文已经被改成 [已清除]，
  // 重试收集不到哈希、什么也不保护，重建后摘要复活）。之后两步都按**整份**哈希表清，重试能把上次没清完的接着清掉
  for (const s of snippets) all.add(sha(s));
  fs.mkdirSync(chainDir(ROOT), { recursive: true });
  fs.writeFileSync(`${redactionsPath(ROOT)}.tmp`, JSON.stringify({ hashes: [...all] }), 'utf8');
  fs.renameSync(`${redactionsPath(ROOT)}.tmp`, redactionsPath(ROOT));
  const clean = (x) => scrubCtx(x, all);
  let hit = 0;
  for (const { f, lines } of parsed) {
    let changed = false;
    const out = lines.map((l) => {
      if (!l) return l;
      let r; try { r = JSON.parse(l); } catch { return l; }
      if (r.kind !== 'call') return l;
      const c2 = clean(r.context); const q2 = clean(r.request);
      if (c2 === r.context && q2 === r.request) return l;
      hit += 1; changed = true;
      return JSON.stringify({ ...r, context: c2, request: q2 });
    });
    if (changed) { fs.writeFileSync(`${f}.tmp`, out.join('\n'), 'utf8'); fs.renameSync(`${f}.tmp`, f); }
  }
  // 水位里带着的同一段（增量和全量两套游标）。读不了就说出来（原来吞掉、还说清了）：之后的扫描落盘前会按清除记录换掉
  let marks = null;
  try { marks = loadMarks(ROOT); } catch (e) {
    process.stderr.write(`history: 水位文件读不了（${e.message}），这次没清水位里的缓存；修好它之后的扫描会按清除记录换掉\n`);
  }
  if (marks) {
    for (const curs of [marks.files || {}, (marks.full && marks.full.files) || {}]) {
      for (const c of Object.values(curs)) {
        if (!c || !c.state) continue;
        c.state.context = clean(c.state.context);
        c.state.request = clean(c.state.request);
      }
    }
    saveMarks(ROOT, marks);
  }
  process.stdout.write(`已清除 ${snippets.size} 段摘要（改了 ${hit} 条记录${marks ? '、清了水位里的同一段' : ''}；以后重扫读到也一律不再写进来）。\n`);
}

// ---------------------------------------------------------------- --probe
// 发现清单 + 对已发现输入的解析交叉检查（按**调用**比，不按文件操作数比：一次调用改几个文件会把另一处漏掉的调用抵消掉）。
// **抓不到**：两边都没发现的新目录 / 新文件名、两边都不认识的新工具名。
// 每家一条独立的粗规则，只认「工具调用」那一种记录，按原生调用 id 去重。原来按字面数，真实数据上十几个文件误报：
// claude 同一条 assistant 消息会在会话文件里写好几遍；codex 新版本每次调用另有一条 event_msg 镜像，
// 工具输出里也常出现源码里的 apply_patch 字样（审代码的会话）。剩下的已知误报：exec 的 JS 字符串里写着 tools.apply_patch(
const parseLine = (line) => { try { return JSON.parse(line); } catch { return null; } };
const RAW_COUNT = {
  claude: (line, seen) => {
    if (!line.includes('"tool_use"')) return 0;
    const o = parseLine(line);
    let n = 0;
    for (const b of (o && o.message && Array.isArray(o.message.content) ? o.message.content : [])) {
      if (b && b.type === 'tool_use' && /^(?:Edit|Write|NotebookEdit|MultiEdit)$/.test(b.name) && !seen.has(b.id)) { seen.add(b.id); n += 1; }
    }
    return n;
  },
  codex: (line, seen) => {
    if (!line.includes('"custom_tool_call"')) return 0;
    const o = parseLine(line);
    const p = o && o.type === 'response_item' ? o.payload : null;
    if (!p || p.type !== 'custom_tool_call' || seen.has(p.call_id)) return 0;
    seen.add(p.call_id);
    if (p.name === 'apply_patch') return 1;
    return p.name === 'exec' ? (String(p.input || '').match(/tools\.apply_patch\(/g) || []).length : 0;
  },
  dsh: (line) => (line.includes('"tool/call"') ? (line.match(/"name":"(?:edit|write)"/g) || []).length : 0),
  kimi: (line) => (line.includes('"tool.call"') ? (line.match(/"name":"(?:Edit|Write)"/g) || []).length : 0),
  antigravity: (line, seen) => {
    if (!line.includes('"tool_calls"')) return 0;
    const o = parseLine(line);
    if (!o || o.type !== 'PLANNER_RESPONSE' || !Array.isArray(o.tool_calls)) return 0;
    let n = 0;
    o.tool_calls.forEach((tc, j) => {
      const id = `${o.step_index}:${j}`;
      if (tc && /^(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$/.test(tc.name) && !seen.has(id)) {
        seen.add(id);
        n += 1;
      }
    });
    return n;
  },
  opencode: (line, seen) => {
    if (!line.includes('"kind":"tool"')) return 0;
    const o = parseLine(line);
    if (!o || o.kind !== 'tool' || !/^(?:edit|write|multiedit|apply_patch)$/.test(o.name)) return 0;
    const id = String(o.call_id || `${o.seq}:${o.ordinal}`);
    if (seen.has(id)) return 0;
    seen.add(id);
    return 1;
  },
};
export function cmdHistoryProbe(ROOT) {
  const { sources, failed } = discover();
  const { calls, locs } = loadChain(ROOT);
  const marks = (() => { try { return loadMarks(ROOT); } catch { return { files: {} }; } })();
  // 每个来源文件里索引到了几次调用（codex 按嵌套补丁数，因为一处 tools.apply_patch( 就是一个候选）。
  // 按调用去重：同一次调用在同一个文件里写了好几遍时有好几条副本位置，只算一次（和粗规则按 id 去重对齐）
  const byFile = new Map();
  const bump = (f, key, n) => { if (!byFile.has(f)) byFile.set(f, new Map()); byFile.get(f).set(key, n); };
  for (const c of calls.values()) {
    if (!c.ops || !c.ops.length) continue;
    const n = c.agent === 'codex' ? new Set(c.ops.map((o) => o.nested)).size : 1;
    bump(c.src.file, c.key, n);
    for (const l of (locs.get(c.key) || [])) if (l.ver === c.ver) bump(l.file, c.key, n);
  }
  const per = {};
  for (const s of sources) {
    const p = (per[s.agent] ||= { files: 0, unscanned: 0, unreadable: 0, raw: 0, indexed: 0, gaps: [], issues: [] });
    p.files += 1;
    const cur = marks.files[s.file];
    if (!cur) p.unscanned += 1;
    else {
      const issues = [cur.bad ? `${cur.bad} 行完整但不是合法 JSON` : '', cur.overlongAt !== undefined ? `第 ${cur.overlongAt} 字节起的一行超过上限、停在那里` : '',
        cur.corruptAt !== undefined ? `来源损坏、停在 offset ${cur.corruptAt}` : '', cur.gaps ? `${cur.gaps} 处帧缺口` : '', cur.anomaly || ''].filter(Boolean);
      if (issues.length) p.issues.push(`${path.basename(s.file)}：${issues.join('；')}`);
    }
    if (s.format === 'opencode') {
      let ocRaw;
      try { ocRaw = countOpencodeRawTools(s.file); } catch { p.unreadable += 1; continue; }
      if (ocRaw.badJson > 0) p.issues.push(`${path.basename(s.file)}：原始 SQLite 含 ${ocRaw.badJson} 条损坏 tool JSON`);
      const n = ocRaw.raw;
      p.raw += n;
      const got = byFile.has(s.file) ? [...byFile.get(s.file).values()].reduce((a, b) => a + b, 0) : 0;
      p.indexed += got;
      if (n > got) p.gaps.push(`${path.basename(s.file)}：原始行里 ${n} 处候选，索引里 ${got} 次调用`);
      continue;
    }
    let text;
    try {
      text = s.format === 'zstd'
        ? readFrameLines(fs.readFileSync(s.file), undefined, LIMITS).lines.map((l) => l.text).join('\n')
        : fs.readFileSync(s.file, 'utf8');
    } catch { p.unreadable += 1; continue; }
    let n = 0;
    const seen = new Set();
    for (const line of text.split('\n')) n += RAW_COUNT[s.agent](line, seen);
    p.raw += n;
    const got = byFile.has(s.file) ? [...byFile.get(s.file).values()].reduce((a, b) => a + b, 0) : 0;
    p.indexed += got;
    if (n > got) p.gaps.push(`${path.basename(s.file)}：原始行里 ${n} 处候选，索引里 ${got} 次调用`);
  }
  for (const f of failed) process.stdout.write(`目录读不了：${f.dir}（${f.why}）\n`);
  for (const [agent, p] of Object.entries(per)) {
    process.stdout.write(`${agent}  文件 ${p.files}（未扫 ${p.unscanned}、读不了 ${p.unreadable}）；原始行里的候选 ${p.raw}；索引里的调用 ${p.indexed}`
      + `${p.gaps.length ? `；候选多于索引的文件 ${p.gaps.length} 个（继承 / 沙盒跳过 / 静态找不到的表达式也会算在这里，逐个看）` : ''}\n`);
    for (const g of p.gaps.slice(0, 5)) process.stdout.write(`    ${g}\n`);
    for (const g of p.issues.slice(0, 5)) process.stdout.write(`    ⚠ ${g}\n`);
  }
  const lf = marks.lastFull;
  process.stdout.write(`最近一次完整的全量重扫：${lf ? `${fmtTs(new Date(lf.at).toISOString())}（${lf.files} 个文件）` : '还没有做完过'}${marks.full ? '；当前有一遍正在进行' : ''}。\n`);
  process.stdout.write('注意：两边都不认识的新工具名、没被发现的新目录，这里看不到。CLI 升级后要人工看一眼工具列表。\n');
}

function selectHistory(ROOT, args) {
  const raw = String(args._[0] || '').trim();
  if (!raw && !args.unknown) throw new Error('用法：memo history <路径或目录> [--grep 文本] [--by agent] [--since 日期] [--limit N] [--diff] [--raw] [--unknown]');
  const { calls, statuses, locs } = loadChain(ROOT);
  const limit = Number(args.limit) > 0 ? Number(args.limit) : 20;
  const since = typeof args.since === 'string' ? Date.parse(args.since) : NaN;
  const by = typeof args.by === 'string' ? args.by : null;
  const grep = typeof args.grep === 'string' ? args.grep.toLowerCase() : null;
  const pick = (c) => (!by || c.agent === by) && (Number.isNaN(since) || (c.ts && Date.parse(c.ts) >= since))
    && (!grep || [c.tool, c.context && c.context.snippet, c.request && c.request.snippet, ...c.ops.flatMap((o) => [o.path && o.path.resolved, o.moveTo && o.moveTo.resolved])]
      .some((x) => x && String(x).toLowerCase().includes(grep)));

  const all = [...calls.values()].filter((c) => c.ops && c.ops.length && pick(c));   // ops 为空 = 被盖掉了
  const unknownOps = all.filter((c) => c.ops.some((o) => o.op === 'unknown' || !(o.path && (o.path.resolved || o.path.canonical))));
  let hits; let target = null; let dirHint = false;
  if (args.unknown) hits = unknownOps;
  else {
    // 以 / 开头的按 posix 路径原样比（Windows 上 path.resolve 会把它变成带盘符的路径，查不到 WSL / Linux 的记录）；
    // 盘符 / UNC 路径按 win32 规范化（Linux 上 path.resolve 会把它拼在 cwd 下，查不到 Windows 的记录）。
    target = raw.startsWith('/') ? raw
      : /^(?:[A-Za-z]:[\\/]|\\\\)/.test(raw) ? path.win32.normalize(raw)
        : path.resolve(raw);
    dirHint = args.dir === true || /[\\/]$/.test(raw);
    hits = all.filter((c) => c.ops.some((o) => opMatches(o, target, dirHint)));
    if (!hits.length && !dirHint) { dirHint = true; hits = all.filter((c) => c.ops.some((o) => opMatches(o, target, true))); }
  }
  hits.sort((a, b) => (b.ts || '').localeCompare(a.ts || '') || String(a.session).localeCompare(String(b.session)) || String(a.call).localeCompare(String(b.call)));
  const shown = hits.slice(0, limit);
  return { shown, hits, target, dirHint, unknownOps, locs, statuses };
}

// UI 不回源到数据目录以外；命令行的回源约定保持原样。
export function queryHistory(ROOT, args) {
  const { shown, hits, target, dirHint, unknownOps, locs, statuses } = selectHistory(ROOT, args);
  const items = shown.map((c) => {
    const st = loadStatus(c);
    const same = (locs.get(c.key) || []).filter((l) => l.ver === c.ver);
    const safe = [{ file: c.src.file, at: c.src.at, hash: c.src.hash }, ...same].filter((l) => insideHome(ROOT, parseOpencodeSource(l.file)?.dbPath || l.file));
    const source = safe[0];
    const diff = source ? showDiff({ ...c, src: source }, safe.slice(1), false) : '内容不可读（原会话在 AGENTMEM_HOME 之外；UI 只访问库内来源）';
    const ops = target ? [...c.ops.filter((o) => opMatches(o, target, dirHint)), ...c.ops.filter((o) => !opMatches(o, target, dirHint))] : c.ops;
    return {
      id: c.id, agent: c.agent, ts: c.ts, tool: c.tool, status: st.status,
      statusText: st.text, context: c.context, request: c.request,
      files: ops.map((o) => `${o.op}${o.path ? ` ${o.path.resolved || o.path.raw}` : ' （路径未知）'}${o.moveTo ? ` → ${o.moveTo.resolved || o.moveTo.raw}` : ''}`),
      source: { file: c.src.file, at: c.src.at }, diff,
      static: c.static || false, versions: c.versions || 1, oldParser: c.parser < PARSER,
    };
  });
  return { items, total: hits.length, unknown: unknownOps.length };
  function loadStatus(c) {
    const st = statuses.get(c.key);
    return { status: c.tool === 'exec' || !st ? 'unknown' : st.status,
      text: st ? (c.tool === 'exec' ? '结果未知（exec 里嵌套的调用）' : STATUS_TEXT[st.status] || st.status) : '未见工具结果（结果未知）' };
  }
}
