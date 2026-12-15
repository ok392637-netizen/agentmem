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
import os from 'node:os';
import path from 'node:path';
import {
  loadScribes, assertRunners, takeWriterLock, whyFailed, filesOf, unitsOf, joinText, READERS, FORMATS,
  runModel, parseLooseJson, locateQuotes, locateQuote, asQuotes, QUOTE_FORMAT, windowSha, EXCERPT_KEEP,
  MAX_WINDOW_CHARS, SHORT_FLUSH_IDLE_MS, idleFor, statSource, CANDIDATE_ERRORS, BAD_MAX, failpoint,
} from './scribe.mjs';
import { loadChain, antigravityConvOf } from './chain.mjs';
import {
  parseOpencodeSource, statOpencodeSource, readOpencodeSnapshot, commonPrefixLen, sha256Hex,
} from './opencode-db.mjs';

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
    // 元数据要能证明是一段合法的区间（交接点复核第二稿 C：原来只查终点是整数，[null,10]、[0,-1] 照样发布）
    const ok = c && typeof c.sourceFile === 'string' && c.sourceFile && Array.isArray(w) && w.length === 2
      && Number.isInteger(w[0]) && Number.isInteger(w[1]) && w[0] >= 0 && w[1] > w[0];
    if (!ok) { fs.renameSync(p, `${p}.corrupt`); process.stderr.write(`handoff: ${n} 解析不了或缺元数据，已原样挪成 .corrupt\n`); continue; }
    const m = mark.files[c.sourceFile];
    // 水位本身不像样（end 不是整数）：判断不了越没越过，不能当「没越过」删掉 —— 隔离
    if (m && !Number.isInteger(m.end)) { fs.renameSync(p, `${p}.corrupt`); process.stderr.write(`handoff: ${n} 对应的交接水位坏了，已原样挪成 .corrupt\n`); continue; }
    if (parseOpencodeSource(c.sourceFile)) {
      if (typeof c.opencodePrefixSha !== 'string' || c.opencodePrefixSha.length !== 64) {
        fs.renameSync(p, `${p}.corrupt`);
        process.stderr.write(`handoff: ${n} 缺 OpenCode 版本摘要，已原样挪成 .corrupt\n`);
        continue;
      }
      const committed = m && m.end >= w[1]
        && Array.isArray(m.sigs) && m.sigs.length >= w[1]
        && sha256Hex(m.sigs.slice(0, w[1]).join('\n')) === c.opencodePrefixSha;
      if (committed) {
        fs.renameSync(p, p.slice(0, -'.htmp'.length) + '');
        process.stdout.write(`  补发布上次没来得及发布的交接点：${String(c.done).slice(0, 40)}\n`);
      } else if (scanned.has(c.sourceFile)) fs.rmSync(p, { force: true });
      else { fs.renameSync(p, `${p}.corrupt`); process.stderr.write(`handoff: ${n} 的源会话不在扫描范围里，已原样挪成 .corrupt\n`); }
      continue;
    }
    if (m && m.end >= w[1]) {
      fs.renameSync(p, p.slice(0, -'.htmp'.length) + '');
      process.stdout.write(`  补发布上次没来得及发布的交接点：${String(c.done).slice(0, 40)}\n`);
    } else if (scanned.has(c.sourceFile)) fs.rmSync(p, { force: true });
    else { fs.renameSync(p, `${p}.corrupt`); process.stderr.write(`handoff: ${n} 的源会话不在扫描范围里，已原样挪成 .corrupt\n`); }
  }
}

// ---------------------------------------------------------------- 这一段的会话 id、cwd、时间范围
function spanMeta(format, lines, start, end, file, st0 = null) {
  const meta = { session: null, cwd: null, firstTs: null, lastTs: null, child: false, unknownParent: false };
  const ts = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null);
  if (format === 'dsh') {
    meta.session = path.basename(file).replace(/\.json$/, '');
    try { meta.cwd = JSON.parse(fs.readFileSync(file, 'utf8')).record?.identity?.cwd || null; } catch { /* 读不了就不知道 */ }
    return meta;
  }
  if (format === 'antigravity') {
    const { session, convDir } = antigravityConvOf(file);
    meta.session = session;
    if (convDir) {
      try { meta.cwd = JSON.parse(fs.readFileSync(path.join(convDir, 'scratch', 'agentmem-session.json'), 'utf8')).cwd || null; } catch { /* 无工作区会话没有这份元数据，下面按工具触碰的仓库兜底 */ }
    }
    const geminiHome = path.resolve(os.homedir(), '.gemini').toLowerCase() + path.sep;
    const isExternalAbs = (p) => typeof p === 'string' && path.isAbsolute(p) && !path.resolve(p).toLowerCase().startsWith(geminiHome);
    let priorRepo = null;
    let spanRepo = null;
    for (let k = 0; k < end; k++) {
      let r;
      if (k < start && meta.cwd) continue;
      try { r = JSON.parse(lines[k]); } catch { continue; }
      if (k >= start) {
        const t = ts(r.created_at);
        if (t !== null) { if (meta.firstTs === null) meta.firstTs = t; meta.lastTs = t; }
      }
      if (!meta.cwd && Array.isArray(r.tool_calls)) {
        for (const tc of r.tool_calls) {
          if (!tc || !/^(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|read_file)$/.test(tc.name)) continue;
          const raw = tc.args && (tc.args.Path ?? tc.args.TargetFile);
          if (!isExternalAbs(raw)) continue;
          const root = gitRootOf(path.dirname(raw));
          if (root) { if (k >= start) spanRepo = root; else priorRepo = root; }
        }
      }
    }
    if (!meta.cwd) meta.cwd = spanRepo || priorRepo;
    return meta;
  }
  if (format === 'opencode') {
    let st = st0;
    if (!st) {
      try { st = statOpencodeSource(file); } catch { st = null; }
    }
    if (st) {
      meta.session = st.session;
      meta.cwd = st.cwd;
      meta.child = Boolean(st.parentId);
    } else {
      // 无法核实父子关系时 fail-closed（调用方跳过且不推水位），防止子代理会话误产主交接点
      meta.unknownParent = true;
    }
    for (let k = start; k < end; k++) {
      let r;
      try { r = JSON.parse(lines[k]); } catch { continue; }
      if (!meta.session && r.session) meta.session = r.session;
      if (!meta.cwd && r.cwd) meta.cwd = r.cwd;
      const t = ts(r.ts);
      if (t !== null) { if (meta.firstTs === null) meta.firstTs = t; meta.lastTs = t; }
    }
    return meta;
  }
  for (let k = 0; k < end; k++) {
    let r;
    // 段之前只需要会话头和 cwd 变化；段之内每行都看
    if (k < start && !lines[k].includes('"session_meta"') && !lines[k].includes('"turn_context"') && !lines[k].includes('"sessionId"')) continue;
    try { r = JSON.parse(lines[k]); } catch { continue; }
    if (format === 'claude') {
      if (r.sessionId) meta.session = r.sessionId;
      // 取最后一个 cwd（段前的也是）：原来段前只取第一个，cwd 中途从 A 换到 B、本段没有 cwd 时被归到 A（交接点复核第二稿 J）
      if (r.cwd) meta.cwd = r.cwd;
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

// 这一段动过的文件：修改历史索引里，这个 agent、这个会话、(sinceMs, untilMs] 之间的调用。工具结果保留五种状态。
// 上界：修改历史可能已经索引到比这一段正文更晚的调用，不加上界会把后面那段的文件也算进来（交接点复核第二稿 E）。
// 改名的新路径也列出来（原来只取 o.path）。只是参考清单：最多 FILES_MAX 个、按最近的排，修改历史没索引到的不在里面。
function filesOf_(chain, agent, session, sinceMs, untilMs) {
  if (!chain || !session) return [];
  const byPath = new Map();
  for (const c of chain.calls.values()) {
    if (c.agent !== agent || c.session !== session || !c.ops || !c.ops.length) continue;
    const t = c.ts ? Date.parse(c.ts) : NaN;
    if (sinceMs && !(t > sinceMs)) continue;
    if (untilMs && !(t <= untilMs)) continue;
    const st = c.static ? 'static' : (chain.statuses.get(c.key) || {}).status || 'unknown';
    for (const o of c.ops) {
      for (const [pp, op] of [[o.path, o.op], [o.moveTo, `${o.op}→新路径`]]) {
        const p = pp && (pp.resolved || pp.raw);
        if (!p) continue;
        const e = byPath.get(p) || { path: p, ops: [], statuses: [], last: '' };
        if (!e.ops.includes(op)) e.ops.push(op);
        if (!e.statuses.includes(st)) e.statuses.push(st);
        if ((c.ts || '') > e.last) e.last = c.ts || '';
        byPath.set(p, e);
      }
    }
  }
  return [...byPath.values()].sort((a, b) => b.last.localeCompare(a.last)).slice(0, FILES_MAX)
    .map(({ last, statuses, ...x }) => ({ ...x, status: statuses.length === 1 ? statuses[0] : 'mixed', statuses }));
}
const STATUS_TEXT = { ok: '成功', error: '失败', unknown: '结果未知', mixed: '多种结果', static: '静态发现、执行未知' };
// 几种结果混在一起时照实列出：原来一律写「有成功有失败」，static + unknown 也这么写，凭空多出成功和失败（交接点复核第二稿 E）
export const statusText = (f) => (f.status === 'mixed' && Array.isArray(f.statuses)
  ? `多种结果：${f.statuses.map((s) => STATUS_TEXT[s] || s).join('、')}` : STATUS_TEXT[f.status] || f.status || '结果未知');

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
${files.length ? files.map((f) => `· ${f.path}（${f.ops.join("/")}，${statusText(f)}）`).join('\n') : '（没有记录到）'}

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
  // 只卡住、什么也没做成的一段：done 可以空，但 open 要有（原来 done 必须 ≥12 字，逼模型编一个已做出来，交接点复核第二稿 D）
  if (!g || (!done && !open)) return { ok: false, why: 'missing' };
  if ((done && done.length < DONE_MIN) || done.length > FIELD_MAX || open.length > FIELD_MAX || next.length > FIELD_MAX) return { ok: false, why: 'length', done };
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
    const strictAll = Object.entries(scribes).filter(([, s]) => FORMATS.has(s.format))
      .flatMap(([agent, spec]) => filesOf(spec, { strict: true }).map((f) => ({ agent, spec, f })));
    mark.since = Date.now();
    let n = 0;
    for (const { spec, f } of strictAll) {
      if (spec.format === 'opencode') {
        // OpenCode 冷启动必须严格读完完整快照；任一读取失败或含损坏 JSON 直接中止，绝不保存残缺基线
        const snap = readOpencodeSnapshot(f);
        if (snap.stat.badJson > 0) {
          throw new Error(`handoff 冷启动遇到损坏的 OpenCode 会话 ${f}（badJson=${snap.stat.badJson}）—— 已中止，未保存基线`);
        }
        mark.files[f] = { end: snap.lines.length, at: 0, size: snap.stat.size, digest: snap.stat.digest, sigs: snap.sigs };
        n += 1;
        continue;
      }
      try {
        const size = statSource(f).size;
        mark.files[f] = { end: READERS[spec.format](f).length, at: 0, size };
        n += 1;
      } catch { /* 读不了的下次再说 */ }
    }
    saveMark(ROOT, mark);
    process.stdout.write(`handoff：第一次运行，${n} 个已有会话从当前末尾开始算（不回填历史）。\n`);
    return;
  }
  if (mark.since > Date.now() + 60 * 1000) process.stderr.write(`handoff: 交接水位里的上线时刻在未来（${new Date(mark.since).toISOString()}），时钟可能被调过；之后新建的会话可能被当成上线前就有的\n`);

  assertRunners(scribes);
  const pend = path.join(ROOT, 'pending');
  fs.mkdirSync(pend, { recursive: true });
  let chain = null;
  try { chain = loadChain(ROOT); } catch (e) { process.stderr.write(`handoff: 读不了修改历史索引（${whyFailed(e)}），这一轮的交接点不带文件清单\n`); }
  const seen = seenWindows(ROOT);
  const tally = { made: 0, skipped: 0, short: 0, calls: 0, fails: 0, dropped: 0, replay: 0 };
  const perAgent = new Map();
  const down = new Set();
  // 一段处理完（写了交接点 / 判为闲聊 / 丢弃 / 是重放）：水位推到读的那一刻的末尾。
  // at 用**开始读之前**的时刻，不是模型返回之后：模型调用期间新写进来的调用要留给下一段的文件清单（交接点复核第二稿 E：
  // 原来用模型返回之后的墙钟当下一段的下界，这期间 dsh 新写的编辑永远落不进任何一条交接点）
  const consumed = (m, end, st0, readAt, sigs = null) => {
    m.end = end;
    m.at = readAt;
    m.size = st0.size;
    if (st0.digest) m.digest = st0.digest;
    if (sigs) m.sigs = sigs.slice(0, end);
    delete m.checked;
    delete m.checkedDigest;
    saveMark(ROOT, mark);
  };
  for (const { agent, spec, f } of all) {
    if (down.has(agent) || (perAgent.get(agent) || 0) >= MAX_PER_AGENT) continue;
    // 先 stat 再读：size / mtime 是「读的这一刻」的样子；OpenCode 在单条 WAL 只读事务内一次取完 stat + lines + sigs
    let st0;
    let lines;
    let curSigs = null;
    const readAt = Date.now();
    try {
      if (spec.format === 'opencode') {
        const snap = readOpencodeSnapshot(f);
        st0 = snap.stat;
        lines = snap.lines;
        curSigs = snap.sigs;
      } else {
        st0 = statSource(f);
        lines = READERS[spec.format](f);
      }
    } catch { continue; }
    let m = mark.files[f];
    if (!m) {
      // 上线之后才新建的会话从头算；创建时间读不到的按「已有的」处理（宁可漏一段，不回填整个历史），**说出来**
      const birth = st0.birthtimeMs;
      const known = Number.isFinite(birth) && birth > 0;
      if (!known) process.stderr.write(`handoff: ${path.basename(f)} 读不到创建时间，按上线前就有的处理（从当前末尾开始算，这之前的不写交接点）\n`);
      const fresh = known && birth >= mark.since;
      m = mark.files[f] = {
        end: fresh ? 0 : lines.length,
        at: 0,
        size: fresh ? 0 : st0.size,
        ...(st0.digest ? { digest: fresh ? null : st0.digest } : {}),
        ...(curSigs ? { sigs: fresh ? [] : curSigs } : {}),
      };
      saveMark(ROOT, mark);
    }
    let start = m.end;
    if (spec.format === 'opencode' && curSigs && Array.isArray(m.sigs)) {
      const stable = commonPrefixLen(m.sigs, curSigs);
      if (stable < start) {
        let turnStart = Math.min(stable, lines.length - 1);
        while (turnStart > 0) {
          try { if (JSON.parse(lines[turnStart]).kind === 'user') break; } catch { /* ignore */ }
          turnStart -= 1;
        }
        start = Math.max(0, turnStart);
      }
    }
    if (lines.length <= start) {
      const changed = st0.digest ? (m.digest !== st0.digest || m.size !== st0.size) : (m.size !== st0.size);
      if (changed) {
        m.size = st0.size;
        if (st0.digest) m.digest = st0.digest;
        if (curSigs) m.sigs = curSigs;
        saveMark(ROOT, mark);
      }
      continue;
    }
    const isIdle = spec.format === 'opencode' ? (Date.now() - st0.mtimeMs > SHORT_FLUSH_IDLE_MS) : idleFor(f, SHORT_FLUSH_IDLE_MS);
    if (!args.now && !isIdle) continue;   // 还在动：等它停下来（到点由计时器回来看，见 bin/handoff-timer.mjs）
    const meta = spanMeta(spec.format, lines, start, lines.length, f, st0);
    if (meta.unknownParent) continue;
    const end = lines.length;
    if (meta.child) { consumed(m, end, st0, readAt, curSigs); continue; }   // 子会话：父会话那边有交接
    const units = unitsOf(spec.format, lines, start, lines.length);
    const text = joinText(units);
    if (text.length < (MIN_TEXT[spec.format] ?? MIN_TEXT_DEFAULT)) {
      // 太短：水位不动，等后面攒上来。记下「这个样子看过了」，计时器不会对着同一个样子反复回来
      tally.short += 1;
      m.checked = st0.mtimeMs;
      if (st0.digest) m.checkedDigest = st0.digest;
      saveMark(ROOT, mark);
      continue;
    }
    const askUnit = units.find((u) => u.user && u.text);
    const ask = askUnit ? askUnit.text.replace(/^用户：/, '').slice(0, ASK_MAX) : '';
    const window = text.slice(-MAX_WINDOW_CHARS);
    // 同一个会话、一模一样的一段已经交接过（会话文件被复制 / 改名之后，按路径的水位不认识它，会从头再来一遍）：不再写第二条
    const wkey = `${agent}\u0000${meta.session}\u0000${windowSha(window)}`;
    if (seen.has(wkey)) { tally.replay += 1; consumed(m, end, st0, readAt, curSigs); continue; }
    // 文件清单的范围：(这一段的开头, 这一段的结尾]。dsh 的摘要没有逐轮时间：下界用上次读之前的时刻，上界用这次读之前的时刻
    const lower = meta.firstTs || m.at || mark.since;
    const upper = spec.format === 'dsh' ? readAt : (meta.lastTs || readAt);
    const files = filesOf_(chain, agent, meta.session, lower ? lower - 1 : 0, upper);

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
    if (got.skip) { tally.skipped += 1; consumed(m, end, st0, readAt, curSigs); continue; }
    if (!got.ok) {
      // 留档：事后能回答「闸挡掉了什么」
      const rd = path.join(ROOT, 'rejected');
      fs.mkdirSync(rd, { recursive: true });
      fs.writeFileSync(path.join(rd, `${crypto.randomUUID()}.json`), `${JSON.stringify({
        kind: 'handoff', agent, model: spec.model, rejectedBy: `script:${got.why}`, title: `交接：${String(got.done || '（模型没给）').slice(0, 40)}`,
        done: got.done, quote: got.bad, sourceFile: f, session: meta.session, window: [start, end], excerpt: window.slice(-3000), windowSha: windowSha(window),
      }, null, 2)}\n`, 'utf8');
      tally.dropped += 1;
      seen.add(wkey);
      consumed(m, end, st0, readAt, curSigs);
      continue;
    }
    // 发布三步：① 写 .json.htmp → ② 存交接水位 → ③ 改名成 .json（中途被杀由开头的 reconcile 收拾）
    const id = crypto.randomUUID();
    const out = path.join(pend, `${id}.json`);
    fs.writeFileSync(`${out}.htmp`, `${JSON.stringify({
      // 事件时间：这一段最后一条记录的时间；dsh 没有逐轮时间，用读的那一刻的文件修改时间（不是扫描时刻，交接点复核第二稿 J）
      id, kind: 'handoff', ts: new Date(meta.lastTs || st0.mtimeMs).toISOString(), scannedAt: new Date().toISOString(),
      agent, model: spec.model, source: path.basename(f), sourceFile: f, window: [start, end],
      ...(curSigs ? { opencodePrefixSha: sha256Hex(curSigs.slice(0, end).join('\n')) } : {}),
      session: meta.session, cwd: meta.cwd, repo: gitRootOf(meta.cwd),
      title: `交接：${(got.done || `卡住：${got.open}`).slice(0, 40)}`, done: got.done, open: got.open, next: got.next,
      quotes: got.quotes, quoteFormat: QUOTE_FORMAT, modelQuotes: got.modelQuotes, files,
      excerpt: window.slice(-EXCERPT_KEEP), windowSha: windowSha(window),
    }, null, 2)}\n`, 'utf8');
    seen.add(wkey);
    consumed(m, end, st0, readAt, curSigs);
    failpoint('handoff-after-mark');
    fs.renameSync(`${out}.htmp`, out);
    tally.made += 1;
    process.stdout.write(`  交接点 [${agent}/${spec.model}] ${(got.done || `卡住：${got.open}`).slice(0, 46)}\n`);
  }
  process.stdout.write(`handoff 完成：新交接点 ${tally.made} 条，调模型 ${tally.calls} 次，判为闲聊 ${tally.skipped} 段，引证对不上丢弃 ${tally.dropped} 段，`
    + `重放（同一段已交接过）${tally.replay} 段，太短还在等的 ${tally.short} 段。${tally.fails ? `⚠ ${tally.fails} 家模型调用失败，那些会话水位未推进，下次重来。` : ''}\n`);
}

// 已经交接过的段（agent + 会话 + 送给模型的那一段的哈希）：facts、待审、驳回留档里都算
function seenWindows(ROOT) {
  const out = new Set();
  const add = (r) => { if (r && r.kind === 'handoff' && r.windowSha) out.add(`${r.agent}\u0000${r.session}\u0000${r.windowSha}`); };
  for (const dir of ['pending', 'rejected']) {
    let names = [];
    try { names = fs.readdirSync(path.join(ROOT, dir)).filter((n) => n.endsWith('.json') || n.endsWith('.json.htmp')); } catch { continue; }
    for (const n of names) { try { add(JSON.parse(fs.readFileSync(path.join(ROOT, dir, n), 'utf8'))); } catch { /* 坏文件不算 */ } }
  }
  let names = [];
  try { names = fs.readdirSync(path.join(ROOT, 'facts')).filter((n) => n.endsWith('.jsonl')); } catch { names = []; }
  for (const n of names) {
    for (const l of fs.readFileSync(path.join(ROOT, 'facts', n), 'utf8').split('\n')) { try { add(JSON.parse(l)); } catch { /* 坏行 */ } }
  }
  return out;
}

// 待审的交接点有几条（.json 且 kind=handoff）
export function pendingHandoffs(ROOT) {
  let names = [];
  try { names = fs.readdirSync(path.join(ROOT, 'pending')).filter((n) => n.endsWith('.json')); } catch { return 0; }
  let n = 0;
  for (const f of names) { try { if (JSON.parse(fs.readFileSync(path.join(ROOT, 'pending', f), 'utf8')).kind === 'handoff') n += 1; } catch { /* 坏文件不算 */ } }
  return n;
}
// 进度：交接水位推到哪了 + 还有几条待审。计时器跑完一轮比一比，有变化就算有进展
// （原来只看「跑完还到不到期」，积压很多时每轮都在推进、也被当成没进展，6 轮后放弃 —— 交接点第三稿复核 G1）
export function handoffProgress(ROOT) {
  let ends = 0;
  try { for (const m of Object.values(loadMark(ROOT).files || {})) ends += Number.isInteger(m.end) ? m.end : 0; } catch { /* 读不了就只看待审数 */ }
  return `${ends}/${pendingHandoffs(ROOT)}`;
}

// ---------------------------------------------------------------- 到期时刻（给计时器用，见 bin/handoff-timer.mjs）
// 每个有新内容的会话文件，在「最后修改 + 2 小时」那一刻到期。没有新内容（size 和上次处理完时一样）、
// 或者这个样子已经看过（太短，checked 等于现在的修改时间）的不算。返回最早的到期时刻，没有就是 null。
// 只 stat、不读内容：计时器每隔几分钟就要算一次。
export function nextDue(ROOT) {
  let mark;
  try { mark = loadMark(ROOT); } catch { return null; }
  if (!mark.since) return null;
  const scribes = loadScribes(ROOT);
  // 还有没审完的交接点（审核失败、判不出留在 pending 的）：现在就到期。会话文件已经处理完不等于流水线做完了 ——
  // 原来只看会话文件，审核失败一次之后计时器就退出、没有新事件不会再审（交接点第三稿复核 S1）
  let due = pendingHandoffs(ROOT) > 0 ? Date.now() : null;
  for (const [, spec] of Object.entries(scribes)) {
    if (!FORMATS.has(spec.format)) continue;
    for (const f of filesOf(spec)) {
      let st;
      try { st = statSource(f); } catch { continue; }
      const m = (mark.files || {})[f];
      if (m) {
        if (st.digest) {
          if (m.digest && st.digest === m.digest) continue;
          if (m.checkedDigest && m.checkedDigest === st.digest) continue;
        } else {
          if (typeof m.size === 'number' && st.size === m.size) continue;
          if (m.checked === st.mtimeMs) continue;
        }
      } else if (!(Number.isFinite(st.birthtimeMs) && st.birthtimeMs >= mark.since)) continue;   // 上线前就有、还没登记的：下一轮登记到末尾
      const t = st.mtimeMs + SHORT_FLUSH_IDLE_MS;
      if (due === null || t < due) due = t;
    }
  }
  return due;
}
