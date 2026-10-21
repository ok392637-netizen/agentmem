// ============================================================================
// 仓库交接点（memo handoff --scan / --now）。设计见 docs/design-session-facts.md（第二稿）。
//
// 一个会话**停下来**（2 小时没有新内容）时，给「上次交接之后的这一段」写一条交接点：已做 / 没做完 / 下一步，
// 带逐字摘段当证据，交给异族审核（review 里 kind=handoff 那一路），通过的进 facts/。
// 和 scribe 分开：单独一次模型调用、单独的交接水位、单独的暂存后缀（.json.htmp）。
// 动过的文件不靠模型，查修改历史的索引（chain/，见 lib/chain.mjs）。
// ============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  loadScribes, assertRunners, takeWriterLock, whyFailed, filesOf, unitsOf, joinText, READERS, FORMATS,
  runModel, parseLooseJson, locateQuotes, locateQuote, asQuotes, QUOTE_FORMAT, windowSha, EXCERPT_KEEP,
  MAX_WINDOW_CHARS, SHORT_FLUSH_IDLE_MS, idleFor, CANDIDATE_ERRORS, BAD_MAX, failpoint,
} from './scribe.mjs';
import { loadChain } from './chain.mjs';

// 这一段正文少于这么多字不写交接点（一两句问答，交接价值低）；水位不动，等后面攒上来。
// dsh 的会话摘要每轮被截到约 170 字（提问 50、回答 120），几轮加起来也很难过 1000 —— 真数据实测 3 个有工作的会话全被挡掉，所以单独放低。
const MIN_TEXT = { dsh: 300 };
const MIN_TEXT_DEFAULT = 1000;
const ASK_MAX = 500;              // 「这一段的第一条请求」截到这么长
const DONE_MIN = 12;
const FIELD_MAX = 300;
const FILES_MAX = 40;             // 提示和记录里最多列这么多个文件
const MAX_PER_AGENT = Number(process.env.AGENTMEM_HANDOFF_MAX) > 0 ? Number(process.env.AGENTMEM_HANDOFF_MAX) : 10;   // 每家每轮最多写几条

// ---------------------------------------------------------------- 仓库
// 从 cwd 往上找 .git（目录或文件都算：worktree 和子模块的 .git 是文件，各自是各自的根）。采集时算好存下。
const gitRoots = new Map();
export function gitRootOf(dir) {
  if (!dir || typeof dir !== 'string') return null;
  if (gitRoots.has(dir)) return gitRoots.get(dir);
  let d = dir; let root = null;
  for (let i = 0; i < 64; i++) {
    try { if (fs.existsSync(path.join(d, '.git'))) { root = d; break; } } catch { /* 查不了就当不是 */ }
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  gitRoots.set(dir, root);
  return root;
}

// ---------------------------------------------------------------- 水位
const markPath = (ROOT) => path.join(ROOT, 'handoffmark.json');
function loadMark(ROOT) {
  try { return JSON.parse(fs.readFileSync(markPath(ROOT), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return { since: null, files: {} };
    throw new Error(`handoffmark.json 读不了（${e.code || e.message}）—— 这一轮不跑，免得把它覆盖掉`);
  }
}
function saveMark(ROOT, m) {
  fs.writeFileSync(`${markPath(ROOT)}.tmp`, JSON.stringify(m), 'utf8');
  fs.renameSync(`${markPath(ROOT)}.tmp`, markPath(ROOT));
}

// ---------------------------------------------------------------- 对账：上次发布到一半被杀留下的 .json.htmp
// 交接水位已越过它的终点 → 补发布；能证明没越过、源还在扫描范围 → 删（这一段会重做）；其余原样挪成 .corrupt 留给人看。
function reconcile(ROOT, mark, scanned) {
  const pend = path.join(ROOT, 'pending');
  let names;
  try { names = fs.readdirSync(pend).filter((n) => n.endsWith('.json.htmp')); } catch (e) {
    if (e.code === 'ENOENT') return;
    throw new Error(`对账时列不出 pending（${e.code || e.message}）—— 这一轮不跑`);
  }
  for (const n of names) {
    const p = path.join(pend, n);
    let c = null;
    try { c = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {
      if (!(e instanceof SyntaxError)) throw new Error(`对账时读不了 ${n}（${e.code || e.message}）—— 这一轮不跑`);
    }
    const w = c && c.window;
    const ok = c && typeof c.sourceFile === 'string' && c.sourceFile && Array.isArray(w) && Number.isInteger(w[1]);
    if (!ok) { fs.renameSync(p, `${p}.corrupt`); process.stderr.write(`handoff: ${n} 解析不了或缺元数据，已原样挪成 .corrupt\n`); continue; }
    const m = mark.files[c.sourceFile];
    if (m && m.end >= w[1]) {
      fs.renameSync(p, p.slice(0, -'.htmp'.length) + '');
      process.stdout.write(`  补发布上次没来得及发布的交接点：${String(c.done).slice(0, 40)}\n`);
    } else if (scanned.has(c.sourceFile)) fs.rmSync(p, { force: true });
    else { fs.renameSync(p, `${p}.corrupt`); process.stderr.write(`handoff: ${n} 的源会话不在扫描范围里，已原样挪成 .corrupt\n`); }
  }
}

// ---------------------------------------------------------------- 这一段的会话 id、cwd、时间范围
function spanMeta(format, lines, start, end, file) {
  const meta = { session: null, cwd: null, firstTs: null, lastTs: null, child: false };
  const ts = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null);
  if (format === 'dsh') {
    meta.session = path.basename(file).replace(/\.json$/, '');
    try { meta.cwd = JSON.parse(fs.readFileSync(file, 'utf8')).record?.identity?.cwd || null; } catch { /* 读不了就不知道 */ }
    return meta;
  }
  for (let k = 0; k < end; k++) {
    let r;
    // 段之前只需要会话头和 cwd 变化；段之内每行都看
    if (k < start && !lines[k].includes('"session_meta"') && !lines[k].includes('"turn_context"') && !lines[k].includes('"sessionId"')) continue;
    try { r = JSON.parse(lines[k]); } catch { continue; }
    if (format === 'claude') {
      if (r.sessionId) meta.session = r.sessionId;
      if (k >= start && r.cwd) meta.cwd = r.cwd;
      if (k < start && r.cwd && !meta.cwd) meta.cwd = r.cwd;
    } else {
      const p = r.payload || {};
      if (r.type === 'session_meta' && !meta.session) {
        meta.session = p.id || null;
        meta.child = !!(p.source && typeof p.source === 'object' && p.source.subagent);
        if (p.cwd) meta.cwd = p.cwd;
      }
      if (r.type === 'turn_context' && p.cwd) meta.cwd = p.cwd;
    }
    if (k >= start) {
      const t = ts(r.timestamp);
      if (t !== null) { if (meta.firstTs === null) meta.firstTs = t; meta.lastTs = t; }
    }
  }
  return meta;
}

// 这一段动过的文件：修改历史索引里，这个 agent、这个会话、某个时刻之后的调用。工具结果保留五种状态。
function filesOf_(chain, agent, session, sinceMs) {
  if (!chain || !session) return [];
  const byPath = new Map();
  for (const c of chain.calls.values()) {
    if (c.agent !== agent || c.session !== session || !c.ops || !c.ops.length) continue;
    if (sinceMs && !(c.ts && Date.parse(c.ts) > sinceMs)) continue;
    const st = c.static ? 'static' : (chain.statuses.get(c.key) || {}).status || 'unknown';
    for (const o of c.ops) {
      const p = o.path && (o.path.resolved || o.path.raw);
      if (!p) continue;
      const e = byPath.get(p) || { path: p, ops: [], status: null, last: '' };
      if (!e.ops.includes(o.op)) e.ops.push(o.op);
      e.status = e.status === null || e.status === st ? st : 'mixed';
      if ((c.ts || '') > e.last) e.last = c.ts || '';
      byPath.set(p, e);
    }
  }
  return [...byPath.values()].sort((a, b) => b.last.localeCompare(a.last)).slice(0, FILES_MAX).map(({ last, ...x }) => x);
}
const STATUS_TEXT = { ok: '成功', error: '失败', unknown: '结果未知', mixed: '有成功有失败', static: '静态发现、执行未知' };

// ---------------------------------------------------------------- 提示与校验
const HANDOFF_PROMPT = (window, ask, files) => `你是交接记录员。下面是某个 agent 在一个仓库里的一段工作记录，这段会话已经停下来了。
写一条「交接点」，让下一个接手的人（或 agent）知道做到哪了。

只输出 JSON，不要代码块围栏，不要任何解释：
{"done":"已经做完的，一两句","open":"没做完或卡住的，没有就写空字符串","next":"下一步该做什么，没有就写空字符串","quotes":["原话一","原话二"]}
这一段只是闲聊、没有任何工作进展的，输出 {"skip":true}。

**按这个顺序做**：先在【会话片段】里挑 1 到 3 段**逐字复制**的原话（每段 20 到 200 字）当 quotes，再**只看着这几段**写 done / open / next；quotes 里没有的事不许写。
没做成、只做了一半、测试没过、被驳回的，写进 open，**不要写成 done**。只是计划、或者用户提出的要求，不算 done。
quotes 不要改写、不要把相隔两处拼成一段。一段之内要跳过内容就写 …。**会被程序逐字核对，对不上整条作废。**

【这一段的第一条请求】
${ask || '（没有）'}

【这一段动过的文件】（程序从工具调用里取的，供参考；**不要**从这里挑 quotes）
${files.length ? files.map((f) => `· ${f.path}（${f.ops.join('/')}，${STATUS_TEXT[f.status] || f.status}）`).join('\n') : '（没有记录到）'}

【会话片段】
${window}`;
const HANDOFF_RETRY_PROMPT = (window, ask, files, bad) => `你刚才给的引证在原文里逐字对不上，整条因此作废了。

对不上的是这段：
${bad.length > BAD_MAX ? `${bad.slice(0, BAD_MAX)}…（后面略）` : bad}

重来一次。quotes 里的每一段都必须像**用鼠标框选复制**那样逐字照搬，而且只能从【会话片段】里挑。

${HANDOFF_PROMPT(window, ask, files)}`;

function handoffOf(g, window) {
  if (g && g.skip === true) return { skip: true };
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const done = str(g && g.done); const open = str(g && g.open); const next = str(g && g.next);
  if (!g || !done) return { ok: false, why: 'missing' };
  if (done.length < DONE_MIN || done.length > FIELD_MAX || open.length > FIELD_MAX || next.length > FIELD_MAX) return { ok: false, why: 'length', done };
  const mq = asQuotes(g);
  const located = mq.length ? locateQuotes(mq, window) : null;
  if (!located) return { ok: false, why: 'quote', done, bad: mq.filter((q) => locateQuote(q, window) === null).join('\n---\n') || '（你根本没给 quotes，或者给了超过 3 段）' };
  return { ok: true, done, open, next, quotes: located, modelQuotes: mq };
}

// ---------------------------------------------------------------- memo handoff --scan / --now
export async function cmdHandoff(ctx, args) {
  const { ROOT } = ctx;
  const scribes = loadScribes(ROOT);
  if (!(await takeWriterLock(ROOT, 'handoff'))) return;
  const mark = loadMark(ROOT);
  mark.files ||= {};
  const all = Object.entries(scribes).filter(([, s]) => FORMATS.has(s.format)).flatMap(([agent, spec]) => filesOf(spec).map((f) => ({ agent, spec, f })));
  reconcile(ROOT, mark, new Set(all.map((x) => x.f)));

  // 第一次运行：记下上线时刻，那时已经存在的会话从当前末尾算（不回填历史）
  if (!mark.since) {
    mark.since = Date.now();
    let n = 0;
    for (const { spec, f } of all) {
      try { mark.files[f] = { end: READERS[spec.format](f).length, at: 0 }; n += 1; } catch { /* 读不了的下次再说 */ }
    }
    saveMark(ROOT, mark);
    process.stdout.write(`handoff：第一次运行，${n} 个已有会话从当前末尾开始算（不回填历史）。\n`);
    return;
  }

  assertRunners(scribes);
  const pend = path.join(ROOT, 'pending');
  fs.mkdirSync(pend, { recursive: true });
  let chain = null;
  try { chain = loadChain(ROOT); } catch (e) { process.stderr.write(`handoff: 读不了修改历史索引（${whyFailed(e)}），这一轮的交接点不带文件清单\n`); }
  const tally = { made: 0, skipped: 0, short: 0, calls: 0, fails: 0, dropped: 0 };
  const perAgent = new Map();
  const down = new Set();
  for (const { agent, spec, f } of all) {
    if (down.has(agent) || (perAgent.get(agent) || 0) >= MAX_PER_AGENT) continue;
    let lines;
    try { lines = READERS[spec.format](f); } catch { continue; }
    let m = mark.files[f];
    if (!m) {
      // 上线之后才新建的会话从头算；创建时间读不到的按「已有的」处理（宁可漏一段，不回填整个历史）
      let birth = 0;
      try { birth = fs.statSync(f).birthtimeMs; } catch { /* 读不到 */ }
      m = mark.files[f] = { end: birth >= mark.since ? 0 : lines.length, at: 0 };
      saveMark(ROOT, mark);
    }
    if (lines.length <= m.end) continue;
    if (!args.now && !idleFor(f, SHORT_FLUSH_IDLE_MS)) continue;   // 还在动：等它停下来
    const meta = spanMeta(spec.format, lines, m.end, lines.length, f);
    if (meta.child) { m.end = lines.length; saveMark(ROOT, mark); continue; }   // 子会话：父会话那边有交接
    const units = unitsOf(spec.format, lines, m.end, lines.length);
    const text = joinText(units);
    if (text.length < (MIN_TEXT[spec.format] ?? MIN_TEXT_DEFAULT)) { tally.short += 1; continue; }   // 太短：水位不动，等后面攒上来
    const askUnit = units.find((u) => u.user && u.text);
    const ask = askUnit ? askUnit.text.replace(/^用户：/, '').slice(0, ASK_MAX) : '';
    const window = text.slice(-MAX_WINDOW_CHARS);
    const since = meta.firstTs || m.at || mark.since;
    const files = filesOf_(chain, agent, meta.session, since ? since - 1 : 0);

    let got = null; let bad = null; let failed = false; let stuck = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      tally.calls += 1;
      let raw;
      try {
        raw = runModel(spec, attempt === 0 ? HANDOFF_PROMPT(window, ask, files) : HANDOFF_RETRY_PROMPT(window, ask, files, bad));
      } catch (e) {
        if (CANDIDATE_ERRORS.has(e && e.code)) { stuck = true; process.stderr.write(`handoff: ${path.basename(f)} 的提示送不出去（${whyFailed(e)}），这一轮跳过\n`); break; }
        process.stderr.write(`handoff: ${agent} 的模型调用失败（${whyFailed(e)}），这一家本轮不再做\n`);
        failed = true;
        break;
      }
      got = handoffOf(parseLooseJson(raw), window);
      if (got.ok || got.skip || got.why !== 'quote') break;
      bad = got.bad;
    }
    if (failed) { tally.fails += 1; down.add(agent); continue; }   // 运行故障：水位不动，下一轮原样重来
    if (stuck) continue;
    perAgent.set(agent, (perAgent.get(agent) || 0) + 1);
    const end = lines.length;
    if (got.skip) { tally.skipped += 1; m.end = end; m.at = Date.now(); saveMark(ROOT, mark); continue; }
    if (!got.ok) {
      // 留档：事后能回答「闸挡掉了什么」
      const rd = path.join(ROOT, 'rejected');
      fs.mkdirSync(rd, { recursive: true });
      fs.writeFileSync(path.join(rd, `${crypto.randomUUID()}.json`), `${JSON.stringify({
        kind: 'handoff', agent, model: spec.model, rejectedBy: `script:${got.why}`, title: `交接：${String(got.done || '（模型没给）').slice(0, 40)}`,
        done: got.done, quote: got.bad, sourceFile: f, window: [m.end, end], excerpt: window.slice(-3000),
      }, null, 2)}\n`, 'utf8');
      tally.dropped += 1;
      m.end = end; m.at = Date.now(); saveMark(ROOT, mark);
      continue;
    }
    // 发布三步：① 写 .json.htmp → ② 存交接水位 → ③ 改名成 .json（中途被杀由开头的 reconcile 收拾）
    const id = crypto.randomUUID();
    const out = path.join(pend, `${id}.json`);
    fs.writeFileSync(`${out}.htmp`, `${JSON.stringify({
      id, kind: 'handoff', ts: meta.lastTs ? new Date(meta.lastTs).toISOString() : new Date().toISOString(), scannedAt: new Date().toISOString(),
      agent, model: spec.model, source: path.basename(f), sourceFile: f, window: [m.end, end],
      session: meta.session, cwd: meta.cwd, repo: gitRootOf(meta.cwd),
      title: `交接：${got.done.slice(0, 40)}`, done: got.done, open: got.open, next: got.next,
      quotes: got.quotes, quoteFormat: QUOTE_FORMAT, modelQuotes: got.modelQuotes, files,
      excerpt: window.slice(-EXCERPT_KEEP), windowSha: windowSha(window),
    }, null, 2)}\n`, 'utf8');
    m.end = end; m.at = Date.now();
    saveMark(ROOT, mark);
    failpoint('handoff-after-mark');
    fs.renameSync(`${out}.htmp`, out);
    tally.made += 1;
    process.stdout.write(`  交接点 [${agent}/${spec.model}] ${got.done.slice(0, 46)}\n`);
  }
  process.stdout.write(`handoff 完成：新交接点 ${tally.made} 条，调模型 ${tally.calls} 次，判为闲聊 ${tally.skipped} 段，引证对不上丢弃 ${tally.dropped} 段，`
    + `太短还在等的 ${tally.short} 段。${tally.fails ? `⚠ ${tally.fails} 家模型调用失败，那些会话水位未推进，下次重来。` : ''}\n`);
}
