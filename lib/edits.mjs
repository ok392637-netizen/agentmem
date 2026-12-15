// ============================================================================
// 六家（claude / codex / dsh / kimi / antigravity / opencode）会话记录里的「改文件工具调用」提取器。
// 规则见 docs/design-edit-history.md（第三稿）「各家怎么提取」—— 那里的每条规则都在本机数据上核过，
// 改这里之前先看那张表和它的实测依据。
//
// 一个提取器只管「一个会话文件、从某个位置往后的一批记录」：
//   ex.feed(obj, loc)  逐条喂进 { obj: 解析好的记录, loc: { at: 位置, hash: 那一行的 sha256 } }
//   ex.calls / ex.statuses  本批提取出的调用和结果
//   ex.state  跨批要带着走的东西（最近的上下文、codex 的身份和 cwd、等结果的调用 id）—— 存进水位
// 提取器不读文件、不写文件、不碰水位：这些归扫描那一层。
// ============================================================================

import crypto from 'node:crypto';
import path from 'node:path';
import * as acorn from 'acorn';
import { clip } from './redact.mjs';

export const PARSER = 1;              // 拆法变了就加一（见设计「解析器升级 = 整条替换」）
const SNIPPET = 200;
// 调用参数的哈希：同一个调用（同一个 key）在不同文件、或同一个文件改写前后，参数不一样就是不同的版本（第三稿复核 S1 / S7）
const argsHashOf = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v ?? null)).digest('hex').slice(0, 24);

// ---------------------------------------------------------------- 路径
const WIN_ABS = /^(?:[A-Za-z]:[\\/]|\\\\)/;
const flavorOf = (p) => (WIN_ABS.test(p) ? 'win32' : p.startsWith('/') ? 'posix' : null);

// 原样保留 raw；能按当时的 cwd 解析就给 resolved。cwd 不知道的相对路径 resolved 为 null（不拿别的 cwd 代填）。
export function pathInfo(raw, cwd, inferred = false) {
  if (typeof raw !== 'string' || !raw) return null;
  let flavor = flavorOf(raw);
  let resolved = null;
  if (flavor === 'win32') resolved = path.win32.normalize(raw);
  else if (flavor === 'posix') resolved = path.posix.normalize(raw);
  else if (typeof cwd === 'string' && cwd) {
    flavor = flavorOf(cwd);
    if (flavor === 'win32') resolved = path.win32.resolve(cwd, raw);
    else if (flavor === 'posix') resolved = path.posix.resolve(cwd, raw);
  }
  return { raw, cwd: cwd || null, resolved, flavor, ...(inferred ? { inferred: true } : {}) };
}

// ---------------------------------------------------------------- apply_patch 的补丁文本
// *** Update File: p / *** Add File: p / *** Delete File: p；Update 之后紧跟 *** Move to: q 是改名
export function parsePatch(text, cwd, nested = 0) {
  const ops = [];
  for (const line of String(text).split(/\r?\n/)) {
    let m;
    if ((m = line.match(/^\*\*\* (Update|Add|Delete) File: (.+)$/))) {
      ops.push({ op: `patch-${m[1].toLowerCase()}`, nested, path: pathInfo(m[2].trim(), cwd), moveTo: null });
    } else if ((m = line.match(/^\*\*\* Move to: (.+)$/)) && ops.length && ops[ops.length - 1].op === 'patch-update') {
      const last = ops[ops.length - 1];
      last.op = 'patch-move';
      last.moveTo = pathInfo(m[1].trim(), cwd);
    }
  }
  return ops;
}

// codex 的 exec：input 是 JavaScript。**只做静态分析，绝不执行**。
// 找 tools.apply_patch(参数)：参数是单个字符串字面量或无插值的模板字符串才解码；其余（拼接、变量、带插值）记 unknown。
// 解析不了整段代码 → 一个 unknown（unparsed）。静态发现 ≠ 执行过（if(false){…} 里的也会被找到），所以整条标 static。
function applyPatchCalls(js) {
  let ast;
  try {
    ast = acorn.parse(js, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
  } catch {
    return null;
  }
  const found = [];
  (function walk(node) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression') {
      const c = node.callee;
      if (c && c.type === 'MemberExpression' && !c.computed && c.property && c.property.name === 'apply_patch'
        && c.object && c.object.type === 'Identifier' && c.object.name === 'tools') found.push(node);
    }
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v.type === 'string') walk(v);
    }
  })(ast);
  return found.sort((a, b) => a.start - b.start).map((call) => {
    const a = call.arguments[0];
    if (call.arguments.length === 1 && a.type === 'Literal' && typeof a.value === 'string') return a.value;
    if (call.arguments.length === 1 && a.type === 'TemplateLiteral' && a.expressions.length === 0) return a.quasis[0].value.cooked;
    return null;   // 拼接、变量、带插值：解不出来
  });
}
// 每个嵌套调用的补丁文本（解不出来的为 null）；整段解析不了返回 null
export function execPatchTexts(js) { return String(js).includes('apply_patch') ? applyPatchCalls(js) : []; }
export function execPatches(js, cwd) {
  if (!String(js).includes('apply_patch')) return [];
  const texts = applyPatchCalls(js);
  if (texts === null) return [{ op: 'unknown', nested: 0, path: null, moveTo: null, why: 'unparsed' }];
  const ops = [];
  texts.forEach((text, k) => {
    const got = text === null ? [] : parsePatch(text, cwd, k);
    if (got.length) ops.push(...got);
    else ops.push({ op: 'unknown', nested: k, path: null, moveTo: null, why: text === null ? 'expression' : 'no-file-header' });
  });
  return ops;
}

// ---------------------------------------------------------------- 上下文
const ctxOf = (kind, at, text) => ({ kind, at, snippet: text ? clip(String(text).trim(), SNIPPET) : '' });
// 块类型各家不同：claude / dsh / kimi 是 text，codex 是 input_text / output_text —— 认「有字符串 text 字段」的块
const textOfBlocks = (c) => (Array.isArray(c) ? c.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join('\n')
  : typeof c === 'string' ? c : '');
const tsOf = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  return null;
};

// ---------------------------------------------------------------- claude
const CLAUDE_TOOLS = { Edit: 'edit', Write: 'write', NotebookEdit: 'notebook-edit', MultiEdit: 'unknown' };
function claudeContext(r, at) {
  const c = r.message && r.message.content;
  if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) return null;   // 工具回显，不看
  const text = textOfBlocks(c);
  if (r.isCompactSummary) return ctxOf('summary', at, '');
  if (r.isMeta || r.sourceToolUseID) return ctxOf('meta', at, '');
  const origin = r.origin && r.origin.kind;
  if (origin === 'task-notification') return ctxOf('notification', at, '');
  if (r.isSidechain) return ctxOf('task', at, text);
  if (origin === 'human') return ctxOf('human', at, text);
  const t = text.trimStart();
  if (t.startsWith('<command-name>') || t.startsWith('<command-message>')) return ctxOf('human', at, text);
  if (t.startsWith('<local-command-stdout>')) return ctxOf('meta', at, '');
  return ctxOf('unknown', at, text);   // 没有 origin 的旧格式：可能是人的请求，判不了
}

function claudeFeed(st, out, r, loc) {
  if (!r || typeof r !== 'object') return;
  if (r.type === 'user') {
    const c = r.message && r.message.content;
    if (Array.isArray(c)) {
      for (const b of c) {
        if (b && b.type === 'tool_result' && st.awaiting[b.tool_use_id]) {
          const w = st.awaiting[b.tool_use_id];
          out.statuses.push({ ...w, status: b.is_error ? 'error' : 'ok', resultTs: tsOf(r.timestamp), resultAt: loc.at, resultHash: loc.hash });
          delete st.awaiting[b.tool_use_id];
        }
      }
    }
    const ctx = claudeContext(r, loc.at);
    if (ctx) st.context = ctx;
    return;
  }
  if (r.type !== 'assistant') return;
  const c = r.message && r.message.content;
  if (!Array.isArray(c)) return;
  for (const b of c) {
    if (!b || b.type !== 'tool_use' || !Object.hasOwn(CLAUDE_TOOLS, b.name)) continue;
    const input = b.input || {};
    const raw = b.name === 'NotebookEdit' ? input.notebook_path : input.file_path;
    const session = r.sessionId || st.session || null;
    const sub = r.isSidechain ? (r.agentId || 'sidechain') : 'main';
    const id = { agent: 'claude', session, sub, call: b.id || null };
    out.calls.push({ ...id, ts: tsOf(r.timestamp), tool: b.name, static: false, argsHash: argsHashOf(input),
      ops: [{ op: CLAUDE_TOOLS[b.name], nested: 0, path: pathInfo(raw, r.cwd), moveTo: null }],
      context: st.context, src: loc, weakId: !b.id });
    if (b.id) st.awaiting[b.id] = id;
  }
}

// ---------------------------------------------------------------- codex
const CODEX_INJECTED = ['# AGENTS.md instructions', '<environment_context>', '<user_instructions>'];
function codexFeed(st, out, r, loc) {
  if (!r || typeof r !== 'object') return;
  const p = r.payload || {};
  if (r.type === 'session_meta') {
    if (!st.self) {
      st.self = p.id || null;
      st.isChild = !!(p.source && typeof p.source === 'object' && p.source.subagent);
      st.parent = st.isChild ? (p.source.subagent.thread_spawn && p.source.subagent.thread_spawn.parent_thread_id) || null : null;
      if (p.cwd) st.cwd = p.cwd;
      if (st.fileId && st.self && st.fileId !== st.self) st.anomaly = `文件名里的 id ${st.fileId} 和第一条 session_meta 的 ${st.self} 不一致`;
    }
    // 之后 id 不同的 session_meta 是复制来的父会话头：不覆盖身份，也不改 cwd
    return;
  }
  if (r.type === 'turn_context') { if (p.cwd) st.cwd = p.cwd; return; }
  if (r.type !== 'response_item') return;
  if (p.type === 'message' && p.role === 'user') {
    const text = textOfBlocks(p.content);
    if (st.isChild) st.context = ctxOf('inherited', loc.at, '');
    else if (CODEX_INJECTED.some((x) => text.trimStart().startsWith(x))) st.context = ctxOf('meta', loc.at, '');
    else st.context = ctxOf('human', loc.at, text);
    return;
  }
  if (p.type === 'agent_message') {
    if (st.isChild) st.context = ctxOf('task', loc.at, textOfBlocks(p.content));
    return;   // 主会话里的 agent_message 是子 agent 的汇报，不是请求
  }
  if (p.type === 'custom_tool_call' && (p.name === 'apply_patch' || p.name === 'exec')) {
    const ops = p.name === 'apply_patch' ? parsePatch(p.input || '', st.cwd) : execPatches(p.input || '', st.cwd);
    if (!ops.length) return;
    const id = { agent: 'codex', session: st.self, sub: 'main', call: p.call_id || null };
    out.calls.push({ ...id, ts: tsOf(r.timestamp), tool: p.name, static: p.name === 'exec', parent: st.parent || undefined, argsHash: argsHashOf(p.input || ''),
      ops, context: st.context, src: loc, weakId: !p.call_id });
    if (p.call_id) st.awaiting[p.call_id] = { ...id, exec: p.name === 'exec' };
    return;
  }
  if (p.type === 'function_call' && p.name === 'apply_patch') {
    // 本机没有样本，参数格式未证实：只记位置
    const id = { agent: 'codex', session: st.self, sub: 'main', call: p.call_id || null };
    out.calls.push({ ...id, ts: tsOf(r.timestamp), tool: 'function_call:apply_patch', static: false, argsHash: argsHashOf(p.arguments || ''),
      ops: [{ op: 'unknown', nested: 0, path: null, moveTo: null, why: 'unsupported-shape' }], context: st.context, src: loc, weakId: !p.call_id });
    return;
  }
  if ((p.type === 'custom_tool_call_output' || p.type === 'function_call_output') && st.awaiting[p.call_id]) {
    const w = st.awaiting[p.call_id];
    const text = Array.isArray(p.output) ? p.output.map((o) => (o && o.text) || '').join('') : String(p.output || '');
    let status = 'unknown';
    // 直接 apply_patch 的输出开头是「Exit code: N」，然后才是「Success. Updated the following files:」（本机实测）
    if (!w.exec) {
      const code = text.match(/^Exit code: (-?\d+)/m);
      if (code) status = code[1] === '0' ? 'ok' : 'error';
      else status = /^\s*Success\b/m.test(text) ? 'ok' : /^\s*(error|apply_patch verification failed)/im.test(text) ? 'error' : 'unknown';
    }
    const { exec, ...id } = w;
    out.statuses.push({ ...id, status, resultTs: tsOf(r.timestamp), resultAt: loc.at, resultHash: loc.hash });
    delete st.awaiting[p.call_id];
  }
}

// ---------------------------------------------------------------- dsh
function dshFeed(st, out, r, loc) {
  if (!r || typeof r !== 'object') return;
  if (r.type === 'session') {
    st.session = r.id || null;
    st.cwd = r.cwd || null;
    st.parent = r.parentSession || null;
    st.seeded = r.isSeeded === true;
    st.inheritedDone = !st.seeded;
    return;
  }
  if (r.type === 'session/end-seed') {
    // 继承边界由扫描层判定：isSeeded 的会话里**最后一条** data.inherited 的 end-seed（见 lib/chain.mjs 的 markInherited）。
    // 嵌套 fork 时种子里还带着父会话自己的那一条，取第一条会把父会话的调用记到子会话（第三稿复核 S3，装机 decoder 也是取最后一条）。
    // 恢复会话写的 end-seed {} 不是继承边界。
    if (r.__lastInherited) st.inheritedDone = true;
    return;
  }
  const d = r.data || {};
  if (!st.inheritedDone || r.__inherited) {
    if (r.type === 'user/message') st.context = ctxOf('inherited', loc.at, '');
    return;   // 继承来的前缀：不提取调用、不配结果
  }
  if (r.type === 'user/message') {
    const kind = d.source && d.source.kind;
    const text = textOfBlocks(d.content);
    st.context = kind === 'user' ? ctxOf('human', loc.at, text)
      : kind === 'agent-instructions' || kind === 'agent-message' ? ctxOf('task', loc.at, text) : ctxOf('meta', loc.at, '');
    return;
  }
  if (r.type === 'tool/call' && (d.name === 'edit' || d.name === 'write')) {
    let args = {};
    try { args = JSON.parse(d.arguments || '{}'); } catch { /* 参数解析不了：路径 unknown */ }
    const id = { agent: 'dsh', session: st.session, sub: 'main', call: d.callId || null };
    out.calls.push({ ...id, ts: tsOf(r.time), tool: d.name, static: false, parent: st.parent || undefined, argsHash: argsHashOf(d.arguments || ''),
      ops: [{ op: d.name, nested: 0, path: pathInfo(args.file_path || args.path, st.cwd), moveTo: null }],
      context: st.context, src: loc, weakId: !d.callId });
    if (d.callId) st.awaiting[d.callId] = id;
    return;
  }
  if (r.type === 'tool/result') {
    const m = d.message || {};
    const blocks = Array.isArray(m.content) ? m.content : [];
    const ids = new Set([m.source && m.source.callId, ...blocks.map((b) => b && b.toolCallId)].filter(Boolean));
    for (const cid of ids) {
      if (!st.awaiting[cid]) continue;
      const err = !!d.error || blocks.some((b) => b && b.toolCallId === cid && b.isError === true);
      out.statuses.push({ ...st.awaiting[cid], status: err ? 'error' : 'ok', resultTs: tsOf(r.time), resultAt: loc.at, resultHash: loc.hash });
      delete st.awaiting[cid];
    }
  }
}

// ---------------------------------------------------------------- kimi
function kimiFeed(st, out, r, loc) {
  if (!r || typeof r !== 'object') return;
  if (r.type === 'turn.prompt') {
    const k = r.origin && r.origin.kind;
    const text = textOfBlocks(r.input);
    st.context = k === 'user' ? ctxOf('human', loc.at, text) : k === 'system_trigger' || k === 'retry' ? ctxOf('task', loc.at, text) : ctxOf('unknown', loc.at, text);
    return;
  }
  if (r.type === 'turn.steer') { st.context = ctxOf('notification', loc.at, ''); return; }
  if (r.type !== 'context.append_loop_event' || !r.event) return;
  const e = r.event;
  if (e.type === 'tool.call' && (e.name === 'Edit' || e.name === 'Write')) {
    const args = e.args || {};
    let p = null;
    if (e.display && typeof e.display.path === 'string' && e.display.path) p = pathInfo(e.display.path, st.cwd);
    else if (typeof args.path === 'string' && args.path) p = pathInfo(args.path, st.cwd, true);   // 没有 display：按 workDir 推断
    if (p && e.display && e.display.path && typeof args.path === 'string') p.raw = args.path;     // 保留 args.path 原值
    const op = e.name === 'Edit' ? 'edit' : args.mode === 'append' ? 'append' : 'write';
    const id = { agent: 'kimi', session: st.session, sub: st.sub, call: e.toolCallId || null };
    out.calls.push({ ...id, ts: tsOf(r.time), tool: e.name, static: false, argsHash: argsHashOf(args), ops: [{ op, nested: 0, path: p, moveTo: null }],
      context: st.context, src: loc, weakId: !e.toolCallId });
    if (e.toolCallId) st.awaiting[e.toolCallId] = id;
    return;
  }
  if (e.type === 'tool.result' && st.awaiting[e.toolCallId]) {
    const res = e.result || {};
    out.statuses.push({ ...st.awaiting[e.toolCallId], status: res.isError === true ? 'error' : 'ok', resultTs: tsOf(r.time), resultAt: loc.at, resultHash: loc.hash });
    delete st.awaiting[e.toolCallId];
  }
}

// kimi 的显示路径要按「resolved 优先」：display.path 本身是绝对路径，pathInfo 已经把它放进 resolved；
// raw 改回 args.path 原值只是留档。

// ---------------------------------------------------------------- antigravity
// Antigravity 的会话记录是 ~/.gemini/antigravity*/brain/<convId>/.system_generated/logs/transcript_full.jsonl
// （只读 transcript_full.jsonl：同目录的 transcript.jsonl 会截断长参数并二次转义字符串）。
// USER_INPUT 的 content 外层包着 <USER_REQUEST>…</USER_REQUEST> 与 <ADDITIONAL_METADATA> 等系统块，
// 这里只剥最外层信封，保留用户在正文里自己写的任何 XML/HTML 字面标签。
export function unwrapAntigravityUserInput(raw) {
  const s = String(raw || '').trim();
  const OPEN = '<USER_REQUEST>';
  const CLOSE = '</USER_REQUEST>';
  if (!s.startsWith(OPEN)) return s;
  let idx = s.length;
  while ((idx = s.lastIndexOf(CLOSE, idx - 1)) >= OPEN.length) {
    const tail = s.slice(idx + CLOSE.length).trim();
    // 真正的外层闭标签后面要么到尾，要么只剩宿主拼的 <ADDITIONAL_METADATA> / <USER_SETTINGS_CHANGE> 等大写块
    if (!tail || /^(?:<[A-Z][A-Z0-9_]*>[\s\S]*<\/[A-Z][A-Z0-9_]*>\s*)+$/.test(tail)) {
      return s.slice(OPEN.length, idx).trim();
    }
  }
  return s;
}

const ANTIGRAVITY_TOOLS = {
  write_file: (a) => (a && a.Append === true ? 'append' : 'write'),
  write_to_file: (a) => (a && a.Append === true ? 'append' : 'write'),
  edit_file: () => 'edit',
  replace_file_content: () => 'edit',
  multi_replace_file_content: () => 'edit',
};
const ANTIGRAVITY_PREINV_MARK = 'The following system message was injected by a PreInvocation hook:';

function antigravityResultStatus(r) {
  if (r.status === 'ERROR' || r.status === 'CANCELED' || r.error) return 'error';
  const body = String(r.content || '').replace(/^Created At:[^\n]*\nCompleted At:[^\n]*\n/, '').trim();
  if (/^(?:Error|Failed|Cannot|Unable|Invalid|Permission denied|File already exists|Target not found|No edits applied)\b/i.test(body)) return 'error';
  if (/^(?:Applied|Created|Updated|Appended|Wrote|Edited|Modified|Replaced|Successfully)\b/i.test(body)) return 'ok';
  return 'unknown';
}

function antigravityFeed(st, out, r, loc) {
  if (!r || typeof r !== 'object') return;
  if (r.type === 'USER_INPUT') {
    st.pending = [];   // 上一轮没等到 GENERIC 回显的调用到此为止，不拿后一轮的回显凑数
    const text = unwrapAntigravityUserInput(r.content);
    st.context = r.source === 'USER_EXPLICIT' ? ctxOf('human', loc.at, text) : ctxOf('task', loc.at, text);
    return;
  }
  if (r.type === 'SYSTEM_MESSAGE') {
    const text = String(r.content || '');
    // PreInvocation 钩子注入块紧跟在 USER_INPUT 后面，属于当次提问的附加记忆，不能把刚记下的关联请求冲成「系统注入」
    if (text.includes(ANTIGRAVITY_PREINV_MARK)) return;
    if (text.includes('[Message]') && text.includes('sender=')) st.context = ctxOf('notification', loc.at, '');
    return;
  }
  if (r.type === 'PLANNER_RESPONSE') {
    st.pending = [];
    if (!Array.isArray(r.tool_calls)) return;
    const hasStep = Number.isInteger(r.step_index);
    for (const [j, tc] of r.tool_calls.entries()) {
      if (!tc || !Object.hasOwn(ANTIGRAVITY_TOOLS, tc.name)) {
        st.pending.push(null);   // 非改文件工具也要占住位置：后面的 GENERIC 回显按 tool_calls 下标一一对应
        continue;
      }
      const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
      const raw = args.Path ?? args.TargetFile;
      const call = hasStep ? `${r.step_index}:${j}` : null;
      const id = { agent: 'antigravity', session: st.session || null, sub: st.sub || 'main', call };
      out.calls.push({
        ...id, ts: tsOf(r.created_at), tool: tc.name, static: false, parent: st.parent || undefined,
        argsHash: argsHashOf(args),
        ops: [{ op: ANTIGRAVITY_TOOLS[tc.name](args), nested: 0, path: pathInfo(raw, st.cwd), moveTo: null }],
        context: st.context, src: loc, weakId: !call,
      });
      st.pending.push(call ? id : null);
    }
    return;
  }
  if (r.type === 'GENERIC' && Array.isArray(st.pending) && st.pending.length > 0) {
    const target = st.pending.shift();
    if (!target) return;
    out.statuses.push({
      ...target, status: antigravityResultStatus(r),
      resultTs: tsOf(r.created_at), resultAt: loc.at, resultHash: loc.hash,
    });
  }
}

// ---------------------------------------------------------------- opencode
// OpenCode v2 会话来自 ~/.local/share/opencode/opencode.db（见 lib/opencode-db.mjs），
// 已规范化为 { kind: 'user'|'text'|'tool', session, cwd, seq, ordinal, call_id, name, status, input, ts, result_ts }。
const OPENCODE_TOOLS = {
  edit: () => 'edit',
  write: () => 'write',
  multiedit: () => 'edit',
  apply_patch: () => 'patch',
};

function opencodeStatusOf(status) {
  if (status === 'completed' || status === 'ok') return 'ok';
  if (status === 'error' || status === 'failed' || status === 'cancelled' || status === 'canceled') return 'error';
  return 'unknown';
}

function opencodeFeed(st, out, r, loc) {
  if (!r || typeof r !== 'object') return;
  if (r.cwd && !st.cwd) st.cwd = r.cwd;
  if (r.session && !st.session) st.session = r.session;
  if (r.kind === 'user') {
    const text = typeof r.text === 'string' ? r.text.trim() : '';
    if (text) st.context = ctxOf('human', loc.at, text);
    return;
  }
  if (r.kind !== 'tool' || !Object.hasOwn(OPENCODE_TOOLS, r.name)) return;
  const input = r.input && typeof r.input === 'object' ? r.input : {};
  const cwd = r.cwd || st.cwd;
  const call = r.call_id ? String(r.call_id) : (Number.isInteger(r.seq) && Number.isInteger(r.ordinal) ? `${r.seq}:${r.ordinal}` : null);
  const id = { agent: 'opencode', session: r.session || st.session || null, sub: st.sub || 'main', call };
  let ops;
  if (r.name === 'apply_patch') {
    const patchText = input.patch ?? input.patchText ?? input.patch_text ?? input.input ?? '';
    ops = typeof patchText === 'string' && patchText ? parsePatch(patchText, cwd) : [];
    if (!ops.length) {
      const fallbackPath = input.path ?? input.filePath ?? input.file_path;
      ops = [{ op: fallbackPath ? 'patch' : 'unknown', nested: 0, path: pathInfo(fallbackPath, cwd), moveTo: null }];
    }
  } else if (r.name === 'multiedit') {
    const topPath = input.path ?? input.filePath ?? input.file_path;
    if (Array.isArray(input.edits) && input.edits.length > 0) {
      const seenPaths = new Set();
      ops = [];
      for (const ed of input.edits) {
        const raw = (ed && typeof ed === 'object' ? (ed.path ?? ed.filePath ?? ed.file_path) : null) ?? topPath;
        const pinfo = pathInfo(raw, cwd);
        const key = pinfo ? (pinfo.resolved || pinfo.raw || '') : '';
        if (key && seenPaths.has(key)) continue;
        if (key) seenPaths.add(key);
        ops.push({ op: 'edit', nested: 0, path: pinfo, moveTo: null });
      }
      if (!ops.length) ops = [{ op: 'unknown', nested: 0, path: pathInfo(topPath, cwd), moveTo: null }];
    } else {
      ops = [{ op: topPath ? 'edit' : 'unknown', nested: 0, path: pathInfo(topPath, cwd), moveTo: null }];
    }
  } else {
    const raw = input.path ?? input.filePath ?? input.file_path;
    ops = [{ op: OPENCODE_TOOLS[r.name](input), nested: 0, path: pathInfo(raw, cwd), moveTo: null }];
  }
  out.calls.push({
    ...id, ts: tsOf(r.ts), tool: r.name, static: false, parent: st.parent || undefined,
    argsHash: argsHashOf(input),
    ops,
    context: st.context, src: loc, weakId: !call,
  });
  const stVal = opencodeStatusOf(r.status);
  if (call && stVal !== 'unknown') {
    out.statuses.push({
      ...id, status: stVal,
      resultTs: tsOf(r.result_ts || r.ts), resultAt: loc.at, resultHash: loc.resultHash || loc.hash,
    });
  }
}

const FEEDS = { claude: claudeFeed, codex: codexFeed, dsh: dshFeed, kimi: kimiFeed, antigravity: antigravityFeed, opencode: opencodeFeed };

// state 是上一批留下的（第一次为 {}）；seed 是扫描层给的、从文件位置得来的身份（kimi 的会话 / agent id、codex 文件名里的 id、dsh 的 cwd）
export function makeExtractor(agent, state = {}, seed = {}) {
  const feed = FEEDS[agent];
  if (!feed) throw new Error(`不认识的 agent：${agent}`);
  const st = { awaiting: {}, context: null, ...seed, ...state };
  const out = { calls: [], statuses: [] };
  const atKey = (c) => (c ? JSON.stringify(c.at) : null);
  return {
    // 每条调用记两样：context = 调用前最近的有效上下文（可能是后台通知、恢复摘要）；
    // request = 再往前最近的一条人的请求 / 委派任务（和 context 是同一条时不重复记）。后者更早，未必相关，显示时照实说。
    feed(obj, loc) {
      const n = out.calls.length;
      feed(st, out, obj, loc);
      if (st.context && (st.context.kind === 'human' || st.context.kind === 'task')) st.request = st.context;
      for (let i = n; i < out.calls.length; i++) {
        const c = out.calls[i];
        if (st.request && atKey(st.request) !== atKey(c.context)) c.request = st.request;
      }
    },
    get calls() { return out.calls; },
    get statuses() { return out.statuses; },
    get state() { return st; },
  };
}
