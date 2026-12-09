// 代码修改历史的扫描与查询（lib/chain.mjs + lib/edits.mjs）：全走真实 CLI，临时 AGENTMEM_HOME，
// 来源目录用 AGENTMEM_HISTORY_SOURCES 指到临时目录里的合成会话（四家各一份，结构照本机真实记录）。
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-chain-'));
const HOME = path.join(T, 'home');
const SRC = { claude: path.join(T, 'claude'), codex: path.join(T, 'codex'), dsh: path.join(T, 'dsh'), kimi: path.join(T, 'kimi') };
for (const d of Object.values(SRC)) fs.mkdirSync(d, { recursive: true });
const ENV = { ...process.env, AGENTMEM_HOME: HOME, AGENTMEM_AGENT: 'tester', AGENTMEM_HISTORY_SOURCES: JSON.stringify(Object.fromEntries(Object.entries(SRC).map(([k, v]) => [k, [v]]))) };
const memo = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...ENV, ...extra }, encoding: 'utf8' });
  return { out: String(r.stdout), err: String(r.stderr), code: r.status };
};
const results = [];
const ok = (n, pass, detail) => { results.push({ n, pass }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${n}\n      ${detail}`); };
const jl = (recs) => recs.map((r) => `${JSON.stringify(r)}\n`).join('');
const R = 'C:\\fx\\repo';

// ---------------------------------------------------------------- 合成会话
const ts = (m) => `2026-10-20T0${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:00.000Z`;
const cu = (m, extra) => ({ type: 'user', sessionId: 'S1', uuid: `u${m}`, timestamp: ts(m), cwd: R, ...extra });
const ca = (m, blocks) => ({ type: 'assistant', sessionId: 'S1', uuid: `a${m}`, timestamp: ts(m), cwd: R, message: { role: 'assistant', content: blocks } });
const CLAUDE = path.join(SRC.claude, 'S1.jsonl');
fs.writeFileSync(CLAUDE, jl([
  cu(1, { origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: '请把 a.ts 的端口改成 3001，token=SECRETFX123' } }),
  ca(2, [{ type: 'tool_use', id: 'toolu_1', name: 'Edit', input: { file_path: `${R}\\src\\a.ts`, old_string: 'port = 3000', new_string: 'port = 3001' } }]),
  cu(3, { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false, content: 'ok' }] } }),
  ca(4, [{ type: 'tool_use', id: 'toolu_2', name: 'Write', input: { file_path: 'C:\\fx\\repo2\\b.ts', content: 'x' } }]),
  cu(5, { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', is_error: true, content: 'denied' }] } }),
  cu(6, { isCompactSummary: true, message: { role: 'user', content: '这是恢复摘要，不是请求' } }),
  ca(7, [{ type: 'tool_use', id: 'toolu_3', name: 'Edit', input: { file_path: `${R}\\src\\c.ts`, old_string: 'a', new_string: 'b' } }]),
]));

const CHILD_ID = '01aaaaaa-0000-7000-8000-000000000001';
const MAIN_ID = '01aaaaaa-0000-7000-8000-000000000002';
const CODEX_CHILD = path.join(SRC.codex, `rollout-2026-10-20T00-00-00-${CHILD_ID}.jsonl`);
const CODEX_MAIN = path.join(SRC.codex, `rollout-2026-10-20T00-00-01-${MAIN_ID}.jsonl`);
const ri = (m, payload) => ({ timestamp: ts(m), type: 'response_item', payload });
fs.writeFileSync(CODEX_CHILD, jl([
  { timestamp: ts(10), type: 'session_meta', payload: { id: CHILD_ID, cwd: R, source: { subagent: { thread_spawn: { parent_thread_id: 'P1' } } } } },
  { timestamp: ts(10), type: 'session_meta', payload: { id: 'P1', cwd: 'C:\\elsewhere', source: 'exec' } },
  ri(11, { type: 'message', role: 'user', content: [{ type: 'input_text', text: '父会话里的请求（复制来的）' }] }),
  { timestamp: ts(12), type: 'turn_context', payload: { cwd: R } },
  // 委派消息之前就发生的调用（本机没出现过，规则照样要兜住）：上下文是「复制来的」，不能把父会话的请求当成它的请求
  ri(12, { type: 'custom_tool_call', call_id: 'c0', name: 'apply_patch', input: `*** Begin Patch\n*** Add File: ${R}\\early.ts\n+x\n*** End Patch` }),
  ri(13, { type: 'agent_message', content: [{ type: 'text', text: '委派：把 d.ts 改名成 e.ts' }] }),
  ri(14, { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'const r = await tools.apply_patch("*** Begin Patch\\n*** Update File: src/d.ts\\n*** Move to: src/e.ts\\n@@\\n-a\\n+b\\n*** End Patch");\nconst x = "*** Begin Patch\\n";\nawait tools.apply_patch(x + "*** Add File: z.ts\\n*** End Patch");' }),
  ri(15, { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'text', text: 'done' }] }),
]));
fs.writeFileSync(CODEX_MAIN, jl([
  { timestamp: ts(20), type: 'session_meta', payload: { id: MAIN_ID, cwd: R, source: 'exec' } },
  ri(21, { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for C:\\fx' }] }),
  ri(22, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'please add f.ts' }] }),
  // codex 换 cwd 时会在会话中途再注入一条 <environment_context>（role 也是 user）：它不能顶掉上面那条请求
  ri(22, { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>C:\\fx\\repo</cwd></environment_context>' }] }),
  ri(23, { type: 'custom_tool_call', call_id: 'c2', name: 'apply_patch', input: `*** Begin Patch\n*** Add File: ${R}\\f.ts\n+x\n*** End Patch` }),
  ri(24, { type: 'custom_tool_call_output', call_id: 'c2', output: [{ type: 'text', text: 'Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess. Updated the following files:\nA f.ts\n' }] }),
]));

// dsh：每行一帧（真实文件就是多帧）。fork 出来的子会话 + 中途写过 end-seed {} 的恢复会话
const zst = (recs) => Buffer.concat(recs.map((r) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(r)}\n`))));
const ev = (seq, type, data) => ({ type, seq, time: Date.parse(ts(30 + seq)), data });
fs.mkdirSync(path.join(SRC.dsh, 'p', 'child'), { recursive: true });
fs.mkdirSync(path.join(SRC.dsh, 'p', 'resume'), { recursive: true });
fs.writeFileSync(path.join(SRC.dsh, 'p', 'child', 'session.v3.jsonl.zstd'), zst([
  { type: 'session', version: 3, id: 'session-child', createdAt: 1, cwd: R, isSeeded: true, delegationDepth: 1, parentSession: 'session-parent' },
  ev(0, 'user/message', { content: [{ type: 'text', text: '父会话的请求' }], source: { kind: 'user' } }),
  ev(1, 'tool/call', { callId: 'pc1', name: 'edit', arguments: JSON.stringify({ file_path: `${R}\\inherited.ts`, old_string: 'a', new_string: 'b' }) }),
  ev(2, 'tool/result', { message: { source: { kind: 'tool', callId: 'pc1' }, content: [{ type: 'tool-result', toolCallId: 'pc1', isError: false }] } }),
  ev(3, 'session/end-seed', { inherited: true }),
  ev(4, 'user/message', { content: [{ type: 'text', text: '子会话的任务' }], source: { kind: 'agent-message' } }),
  ev(5, 'tool/call', { callId: 'cc1', name: 'write', arguments: JSON.stringify({ file_path: `${R}\\child.ts`, content: 'x' }) }),
  ev(6, 'tool/result', { message: { source: { kind: 'tool', callId: 'cc1' }, content: [{ type: 'tool-result', toolCallId: 'cc1', isError: true }] } }),
]));
fs.writeFileSync(path.join(SRC.dsh, 'p', 'resume', 'session.v3.jsonl.zstd'), zst([
  { type: 'session', version: 3, id: 'session-resume', createdAt: 1, cwd: R, isSeeded: false, delegationDepth: 0 },
  ev(0, 'user/message', { content: [{ type: 'text', text: '第一轮' }], source: { kind: 'user' } }),
  ev(1, 'tool/call', { callId: 'r1', name: 'edit', arguments: JSON.stringify({ file_path: `${R}\\own1.ts`, old_string: 'a', new_string: 'b' }) }),
  ev(2, 'tool/result', { message: { source: { kind: 'tool', callId: 'r1' }, content: [{ type: 'tool-result', toolCallId: 'r1', isError: false }] } }),
  ev(3, 'session/end-seed', {}),
  ev(4, 'tool/call', { callId: 'r2', name: 'write', arguments: JSON.stringify({ file_path: 'own2.ts', content: 'x' }) }),
  ev(5, 'tool/result', { message: { source: { kind: 'tool', callId: 'r2' }, content: [{ type: 'tool-result', toolCallId: 'r2', isError: false }] } }),
]));

const KS = path.join(SRC.kimi, 'wd_x', 'session_K1');
fs.mkdirSync(path.join(KS, 'agents', 'main'), { recursive: true });
fs.writeFileSync(path.join(KS, 'state.json'), JSON.stringify({ workDir: R }));
const ke = (m, event) => ({ type: 'context.append_loop_event', event, time: Date.parse(ts(m)) });
fs.writeFileSync(path.join(KS, 'agents', 'main', 'wire.jsonl'), jl([
  { type: 'turn.prompt', input: [{ type: 'text', text: '改一下 g.ts' }], origin: { kind: 'user' }, time: Date.parse(ts(40)) },
  ke(41, { type: 'tool.call', toolCallId: 'k1', name: 'Edit', args: { path: 'g.ts', old_string: 'a', new_string: 'b' }, display: { kind: 'diff', path: `${R}\\g.ts` } }),
  ke(42, { type: 'tool.result', toolCallId: 'k1', result: { output: 'ok' } }),
  ke(43, { type: 'tool.call', toolCallId: 'k2', name: 'Write', args: { path: 'h.txt', content: 'more', mode: 'append' } }),
  ke(44, { type: 'tool.result', toolCallId: 'k2', result: { output: 'ok' } }),
  { type: 'turn.steer', input: [{ type: 'text', text: '后台任务完成' }], origin: { kind: 'background_task' }, time: Date.parse(ts(45)) },
  ke(46, { type: 'tool.call', toolCallId: 'k3', name: 'Write', args: { content: 'no path' } }),
]));

// ---------------------------------------------------------------- C1 提取与分类
const s1 = memo(['history', '--scan']);
const q = (p, ...more) => memo(['history', p, ...more]).out;
const qa = q(`${R}\\src\\a.ts`, '--diff');
const qb = q('C:\\fx\\repo2\\b.ts');
const qc = q(`${R}\\src\\c.ts`);
ok('C1a claude：成功 / 失败 / 未见结果；请求摘要已脱敏；恢复摘要不当请求、再往前的请求照实标「更早」',
  /工具报告成功/.test(qa) && /关联的请求：请把 a\.ts/.test(qa) && !qa.includes('SECRETFX123') && /\[REDACTED\]/.test(qa)
  && /旧：[\s\S]*port = 3000[\s\S]*新：[\s\S]*port = 3001/.test(qa)
  && /工具报告失败/.test(qb) && /未见工具结果/.test(qc) && /恢复摘要/.test(qc) && /再往前最近的请求（更早，未必相关）：请把 a\.ts/.test(qc),
  `扫描：${s1.out.trim()}${process.env.DEBUG ? `\n--a--\n${qa}\n--b--\n${qb}\n--c--\n${qc}` : ''}`);
const qe = q(`${R}\\src\\e.ts`);
const qearly = q(`${R}\\early.ts`);
const qf = q(`${R}\\f.ts`);
const qu = memo(['history', '--unknown']).out;
ok('C1b codex：子会话的请求只认委派消息、复制来的父消息不算；改名的新路径查得到；静态发现的标出来；拼接表达式进 --unknown；主会话注入的 AGENTS.md 不算请求',
  /patch-move .*src\\d\.ts → .*src\\e\.ts/.test(qe) && /静态发现的可能调用/.test(qe) && /委派来的任务：委派：把 d\.ts/.test(qe) && !qe.includes('父会话里的请求')
  && /结果未知（exec 里嵌套的调用）/.test(qe)
  && /从父会话复制来的上下文/.test(qearly) && !qearly.includes('父会话里的请求')
  && /工具报告成功/.test(qf) && /系统注入/.test(qf) && /再往前最近的请求（更早，未必相关）：please add f\.ts/.test(qf) && !/environment_context/.test(qf)
  && /exec/.test(qu) && /unknown/.test(qu),
  `e.ts：${qe.split('\n')[0]}；f.ts：${qf.split('\n')[0]}${process.env.DEBUG ? `\n--e--\n${qe}\n--f--\n${qf}\n--u--\n${qu}` : ''}`);
const qi = q(`${R}\\inherited.ts`);
const qch = q(`${R}\\child.ts`);
const qo1 = q(`${R}\\own1.ts`);
const qo2 = q(`${R}\\own2.ts`);
ok('C1c dsh：fork 继承来的调用不记；子会话自己的照记；恢复会话写的 end-seed {} 不当继承边界',
  /没有记录/.test(qi) && /工具报告失败/.test(qch) && /委派来的任务：子会话的任务/.test(qch) && /工具报告成功/.test(qo1) && /工具报告成功/.test(qo2),
  `inherited：${qi.trim().split('\n')[0]}；own2（相对路径按会话头 cwd 解析）：${qo2.split('\n')[1] || ''}`);
const qg = q(`${R}\\g.ts`);
const qh = q(`${R}\\h.txt`);
ok('C1d kimi：display.path 优先；没有 display 按 workDir 推断；mode=append 单列；两种路径都没有的进 --unknown',
  /edit .*g\.ts/.test(qg) && /关联的请求：改一下 g\.ts/.test(qg) && /append .*h\.txt/.test(qh) && /Write/.test(qu),
  `g：${qg.split('\n')[1] || ''}；h：${qh.split('\n')[1] || ''}`);
const qdir = q(`${R}\\`);
ok('C1e 目录查询按路径分段：C:\\fx\\repo 不匹配 C:\\fx\\repo2', /a\.ts/.test(qdir) && !/repo2/.test(qdir), `目录查询命中 ${(qdir.match(/^\S.*\[/gm) || []).length} 条`);

// ---------------------------------------------------------------- C2 增量
fs.appendFileSync(CLAUDE, jl([
  ca(8, [{ type: 'tool_use', id: 'toolu_4', name: 'Edit', input: { file_path: `${R}\\src\\new.ts`, old_string: 'a', new_string: 'b' } }]),
  cu(9, { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_4', is_error: false }] } }),
  cu(9, { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_3', is_error: false }] } }),
]));
const s2 = memo(['history', '--scan']).out;
const s3 = memo(['history', '--scan']).out;
ok('C2 增量：追加一次调用只多记一条；晚到的结果补上；再扫一遍不重复',
  /新记调用 1 条、结果 2 条/.test(s2) && /新记调用 0 条、结果 0 条、副本位置 0 条/.test(s3) && /工具报告成功/.test(q(`${R}\\src\\c.ts`)),
  `第一次：${s2.trim()}；第二次：${s3.trim()}`);

// ---------------------------------------------------------------- C3 重放到另一个文件 + 原文件删掉后回源用副本
const COPY = path.join(SRC.claude, 'S1-replay.jsonl');
fs.copyFileSync(CLAUDE, COPY);
const s4 = memo(['history', '--scan']).out;
fs.rmSync(CLAUDE);
const qa2 = q(`${R}\\src\\a.ts`, '--diff');
ok('C3 同一调用重放到另一个文件：不多记、只记副本位置；原文件没了，--diff 用活着的副本', /新记调用 0 条/.test(s4) && /副本位置 [1-9]/.test(s4)
  && /port = 3001/.test(qa2) && /另有 1 份内容相同的副本/.test(qa2), `扫描：${s4.trim()}`);

// ---------------------------------------------------------------- C4 副本也被改过 → 内容不可得
fs.writeFileSync(COPY, fs.readFileSync(COPY, 'utf8').replace('port = 3001', 'port = 3002'));
const qa3 = q(`${R}\\src\\a.ts`, '--diff');
ok('C4 原记录被改过：哈希对不上，--diff 说内容已不可得、不显示改过的内容', /内容已不可得/.test(qa3) && !qa3.includes('3002'), qa3.split('\n').find((l) => /不可得/.test(l)) || '');

// ---------------------------------------------------------------- C5 中间等长改写：快速检查看不见，24 小时一次的全量重扫补上
const BIG = path.join(SRC.claude, 'S2.jsonl');
const pad = (m) => ({ type: 'user', sessionId: 'S2', uuid: `p${m}`, timestamp: ts(m), cwd: R, origin: { kind: 'human' }, message: { role: 'user', content: 'x'.repeat(2000) } });
const recs = Array.from({ length: 12 }, (_, i) => pad(i));
fs.writeFileSync(BIG, jl(recs));
memo(['history', '--scan']);
const lines = fs.readFileSync(BIG, 'utf8').split('\n');
const target = Buffer.byteLength(lines[5]);
const ins = { type: 'assistant', sessionId: 'S2', uuid: 'ins', timestamp: ts(5), cwd: R, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_mid', name: 'Edit', input: { file_path: `${R}\\mid.ts`, old_string: 'a', new_string: 'b' } }] }, pad: '' };
ins.pad = 'y'.repeat(target - Buffer.byteLength(JSON.stringify(ins)));
lines[5] = JSON.stringify(ins);
fs.writeFileSync(BIG, lines.join('\n'));
const s5 = memo(['history', '--scan']).out;
const mark = JSON.parse(fs.readFileSync(path.join(HOME, 'chainmark.json'), 'utf8'));
mark.fullAt = 0;
fs.writeFileSync(path.join(HOME, 'chainmark.json'), JSON.stringify(mark));
const s6 = memo(['history', '--scan']).out;
ok('C5 中间等长改写：增量扫描看不见（已知边界），全量重扫补上', Buffer.byteLength(lines[5]) === target && /新记调用 0 条/.test(s5) && /新记调用 1 条/.test(s6)
  && /mid\.ts/.test(q(`${R}\\mid.ts`)), `增量：${s5.trim()}；全量：${s6.trim()}`);

// ---------------------------------------------------------------- C6 解析器升级：旧版本记过、新版本不再产出的调用被盖掉
const CF = path.join(HOME, 'chain', 'claude.jsonl');
fs.appendFileSync(CF, `${JSON.stringify({ kind: 'call', key: 'K-OLD', parser: 0, id: 'old-0', agent: 'claude', session: 'S2', sub: 'main', call: 'gone', ts: ts(1), tool: 'Edit',
  ops: [{ op: 'edit', nested: 0, path: { raw: `${R}\\old.ts`, resolved: `${R}\\old.ts`, flavor: 'win32' }, moveTo: null }], src: { file: BIG, at: 0, hash: 'x' } })}\n`);
const before6 = q(`${R}\\old.ts`);
const m6 = JSON.parse(fs.readFileSync(path.join(HOME, 'chainmark.json'), 'utf8'));
m6.parser = 0;   // 模拟换了新版本的解析器：水位里记的解析器版本对不上 → 马上开一遍全量重扫，做完才盖
fs.writeFileSync(path.join(HOME, 'chainmark.json'), JSON.stringify(m6));
memo(['history', '--scan']);
const after6 = q(`${R}\\old.ts`);
ok('C6 解析器升级后重扫：旧版本有、新版本没产出的调用补空记录盖掉；其余照常', /old\.ts/.test(before6) && /没有记录/.test(after6) && /mid\.ts/.test(q(`${R}\\mid.ts`)),
  `升级前：${before6.split('\n')[0]}；升级后：${after6.trim()}`);

// ---------------------------------------------------------------- C7 写完行、存水位之前被杀：下次重扫不重复
const nBefore = fs.readFileSync(CF, 'utf8').split('\n').filter(Boolean).length;
fs.rmSync(path.join(HOME, 'chainmark.json'));
const s7 = memo(['history', '--scan']).out;
const nAfter = fs.readFileSync(CF, 'utf8').split('\n').filter(Boolean).length;
ok('C7 水位丢了（相当于写完行、存水位前被杀）：从头重扫，一条都不重复', nAfter === nBefore && /新记调用 0 条、结果 0 条/.test(s7), `${nBefore} → ${nAfter} 行；${s7.trim()}`);

// ---------------------------------------------------------------- C8 时间预算极小：每轮至少做一个文件、轮转推进，几轮之后全部扫到
const HOME2 = path.join(T, 'home2');
const nFiles = 8;
for (let i = 0; i < 9; i++) memo(['history', '--scan'], { AGENTMEM_HOME: HOME2, AGENTMEM_HISTORY_BUDGET_MS: '1' });
const mk2 = JSON.parse(fs.readFileSync(path.join(HOME2, 'chainmark.json'), 'utf8'));
ok('C8 预算极小：不饿死，轮转几轮后每个文件都扫到', Object.keys(mk2.files).length >= nFiles - 1
  && /工具报告成功/.test(memo(['history', `${R}\\g.ts`], { AGENTMEM_HOME: HOME2 }).out), `扫到 ${Object.keys(mk2.files).length} 个文件`);

// ---------------------------------------------------------------- C9 chain 文件尾有半截行：先隔离再追加，新行完整
fs.appendFileSync(CF, '{"kind":"call","ke');
fs.appendFileSync(COPY, jl([ca(50, [{ type: 'tool_use', id: 'toolu_9', name: 'Write', input: { file_path: `${R}\\tail.ts`, content: 'x' } }])]));
memo(['history', '--scan']);
const tailLines = fs.readFileSync(CF, 'utf8').split('\n').filter(Boolean);
const parsed = tailLines.filter((l) => { try { JSON.parse(l); return true; } catch { return false; } });
ok('C9 chain 尾部有半截行：隔离开、新记录完整可查', tailLines.length - parsed.length === 1 && /tail\.ts/.test(q(`${R}\\tail.ts`)), `${tailLines.length} 行里坏的 ${tailLines.length - parsed.length} 行`);

// ---------------------------------------------------------------- C10 --redact 清掉一条摘要
const g = fs.readFileSync(path.join(HOME, 'chain', 'kimi.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.kind === 'call' && r.call === 'k1');
memo(['history', '--redact', g.id]);
const qg2 = q(`${R}\\g.ts`);
ok('C10 --redact：那一条的上下文摘要被清掉', /\[已清除\]/.test(qg2) && !qg2.includes('改一下 g.ts'), qg2.split('\n')[2] || '');

// ================================================================ 第三稿复核的反例（S1–S7 及一般项）
// 每个用例自己一套来源目录和库：互不干扰
const box = (name) => {
  const base = path.join(T, `box-${name}`);
  const src = { claude: path.join(base, 'claude'), codex: path.join(base, 'codex'), dsh: path.join(base, 'dsh'), kimi: path.join(base, 'kimi') };
  for (const d of Object.values(src)) fs.mkdirSync(d, { recursive: true });
  const env = { AGENTMEM_HOME: path.join(base, 'home'), AGENTMEM_HISTORY_SOURCES: JSON.stringify(Object.fromEntries(Object.entries(src).map(([k, v]) => [k, [v]]))) };
  const run = (args, extra = {}) => memo(args, { ...env, ...extra });
  const mark = () => JSON.parse(fs.readFileSync(path.join(env.AGENTMEM_HOME, 'chainmark.json'), 'utf8'));
  const setMark = (fn) => { const m = mark(); fn(m); fs.writeFileSync(path.join(env.AGENTMEM_HOME, 'chainmark.json'), JSON.stringify(m)); };
  return { base, src, env, run, mark, setMark };
};
const editCall = (sid, id, file, extra = {}) => ({ type: 'assistant', sessionId: sid, uuid: `a-${id}`, timestamp: ts(5), cwd: R,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: file, old_string: 'a', new_string: 'b', ...extra } }] } });
const humanSay = (sid, text, m = 1) => ({ type: 'user', sessionId: sid, uuid: `u-${m}-${sid}`, timestamp: ts(m), cwd: R, origin: { kind: 'human' }, message: { role: 'user', content: text } });

// ---- C11（S5）8 字节的残尾 + 一个正常文件 + 到期的全量重扫：不在残尾上原地打转，全量重扫照样做完
{
  const b = box('s5');
  fs.writeFileSync(path.join(b.src.claude, 'a-torn.jsonl'), `${jl([humanSay('T1', '第一条')])}{"type":`);
  fs.writeFileSync(path.join(b.src.claude, 'b-ok.jsonl'), jl([humanSay('T2', '正常'), editCall('T2', 'tu-s5', `${R}\\s5.ts`)]));
  b.run(['history', '--scan']);
  b.setMark((m) => { m.fullAt = 1; });
  const times = [];
  for (let i = 0; i < 3; i++) { const t0 = Date.now(); b.run(['history', '--scan'], { AGENTMEM_HISTORY_BUDGET_MS: '4000' }); times.push(Date.now() - t0); }
  const m = b.mark();
  ok('C11（S5）残尾不让扫描原地打转（每轮远低于 4 秒预算）；到期的全量重扫照样做完', times.every((t) => t < 3000) && !m.full && m.lastFull && m.lastFull.at > 0,
    `三轮耗时 ${times.join(' / ')} ms；全量重扫${m.full ? '还没做完' : '已做完'}`);
}

// ---- C12（S2）同一个调用在 A、B 两个文件里：A 被改写、不再有它，B 还在 —— 全量重扫之后不能被盖掉；两个都没了才盖
{
  const b = box('s2');
  const rec = jl([humanSay('S2S', '改 copy.ts'), editCall('S2S', 'tu-copy', `${R}\\copy.ts`)]);
  fs.writeFileSync(path.join(b.src.claude, 'a.jsonl'), rec);
  fs.writeFileSync(path.join(b.src.claude, 'b.jsonl'), rec);
  b.run(['history', '--scan']);
  fs.writeFileSync(path.join(b.src.claude, 'a.jsonl'), jl([humanSay('S2S', '别的事', 9)]));   // A 改写：调用没了
  b.setMark((m) => { m.parser = 0; });                                                    // 再叠上一次解析器升级
  b.run(['history', '--scan']);
  const still = /copy\.ts/.test(b.run(['history', `${R}\\copy.ts`]).out);
  fs.writeFileSync(path.join(b.src.claude, 'b.jsonl'), jl([humanSay('S2S', '也没了', 10)]));
  b.setMark((m) => { m.fullAt = 1; });
  b.run(['history', '--scan']);
  const gone = /没有记录/.test(b.run(['history', `${R}\\copy.ts`]).out);
  // C12b：来源文件被删了（不是改写）：方案 A 接受「原会话删除后只剩索引」—— 全量重扫不能把它盖掉
  fs.writeFileSync(path.join(b.src.claude, 'd.jsonl'), jl([humanSay('S2D', '改 kept.ts'), editCall('S2D', 'tu-kept', `${R}\\kept.ts`)]));
  b.run(['history', '--scan']);
  fs.rmSync(path.join(b.src.claude, 'd.jsonl'));
  b.setMark((m) => { m.fullAt = 1; });
  b.run(['history', '--scan']);
  const kept = /kept\.ts/.test(b.run(['history', `${R}\\kept.ts`]).out);
  ok('C12（S2）还有一个来源里有它：全量重扫后不盖；所有来源都没了才盖；来源文件被删的不盖（只剩索引）', still && gone && kept,
    `B 还在时查得到=${still}；都没了之后查不到=${gone}；来源删了之后照样查得到=${kept}`);
}

// ---- C13（S1）同一个调用在原地被改写（中间等长改写，路径 aa.ts → bb.ts）：全量重扫之后显示新版本，并报「有几个版本」
{
  const b = box('s1');
  const pad = (i) => humanSay('S1S', 'x'.repeat(2000), i);
  const lines = [pad(1), pad(2), pad(3), editCall('S1S', 'tu-rw', `${R}\\aa.ts`), pad(4), pad(5), pad(6)].map((r) => JSON.stringify(r));
  const F = path.join(b.src.claude, 'rw.jsonl');
  fs.writeFileSync(F, `${lines.join('\n')}\n`);
  b.run(['history', '--scan']);
  lines[3] = lines[3].replace('aa.ts', 'bb.ts');
  fs.writeFileSync(F, `${lines.join('\n')}\n`);
  b.run(['history', '--scan']);
  const before = b.run(['history', `${R}\\bb.ts`]).out;
  b.setMark((m) => { m.fullAt = 1; });
  b.run(['history', '--scan']);
  const qb = b.run(['history', `${R}\\bb.ts`]).out;
  const qa = b.run(['history', `${R}\\aa.ts`]).out;
  ok('C13（S1）原地改写：增量看不见（已知边界），全量重扫后显示新版本、旧路径不再算它，并报出有 2 个版本', /没有记录/.test(before)
    && /bb\.ts/.test(qb) && /2 个不同版本/.test(qb) && /没有记录/.test(qa), `改写后增量：${before.trim().split('\n')[0]}；全量后：${qb.split('\n')[0]}`);
}

// ---- C14（S7）同一个调用 id、两个文件内容不一样：报冲突；原文件挪走后，查旧路径不能拿另一份内容来显示
{
  const b = box('s7');
  fs.writeFileSync(path.join(b.src.claude, 'p.jsonl'), jl([editCall('S7S', 'tu-same', `${R}\\old-file.ts`, { new_string: 'ORIGINAL_CONTENT' })]));
  b.run(['history', '--scan']);
  fs.writeFileSync(path.join(b.src.claude, 'q.jsonl'), jl([editCall('S7S', 'tu-same', `${R}\\new-file.ts`, { new_string: 'DIFFERENT_CONTENT' })]));
  b.run(['history', '--scan']);
  const qn = b.run(['history', `${R}\\new-file.ts`]).out;
  fs.renameSync(path.join(b.src.claude, 'p.jsonl'), path.join(b.base, 'p-moved.jsonl'));
  const qo = b.run(['history', `${R}\\old-file.ts`, '--diff']).out;
  // 最新版本自己的来源也没了，另一处只剩旧版本的副本：回源只认同一版本的副本，说不可得，不拿旧版本的内容来顶
  fs.writeFileSync(path.join(b.src.claude, 'p2.jsonl'), jl([editCall('S7S', 'tu-same', `${R}\\old-file.ts`, { new_string: 'ORIGINAL_CONTENT' })]));
  b.run(['history', '--scan']);
  fs.rmSync(path.join(b.src.claude, 'q.jsonl'));
  const qd = b.run(['history', `${R}\\new-file.ts`, '--diff']).out;
  ok('C14（S7）不同内容的「副本」：报出有 2 个版本；查旧路径不拿另一份内容来显示；最新版本的来源没了，也不拿旧版本的副本来顶',
    /2 个不同版本/.test(qn) && !qo.includes('DIFFERENT_CONTENT') && /内容已不可得/.test(qd) && !qd.includes('ORIGINAL_CONTENT'),
    `新路径：${qn.split('\n')[0]}；旧路径：${qo.trim().split('\n')[0]}；来源没了：${(qd.split('\n').find((l) => /不可得|CONTENT/.test(l)) || '').trim()}`);
}

// ---- C15（S3）dsh 嵌套 fork：种子里有两条继承标记（父会话自己 fork 时那条、子会话这条），中间夹着父会话的调用 —— 只记子会话自己的
{
  const b = box('s3');
  fs.mkdirSync(path.join(b.src.dsh, 'p', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(b.src.dsh, 'p', 'nested', 'session.v3.jsonl.zstd'), zst([
    { type: 'session', version: 3, id: 'session-nested', createdAt: 1, cwd: R, isSeeded: true, delegationDepth: 2, parentSession: 'session-mid' },
    ev(0, 'user/message', { content: [{ type: 'text', text: '祖父会话的请求' }], source: { kind: 'user' } }),
    ev(1, 'session/end-seed', { inherited: true }),
    ev(2, 'tool/call', { callId: 'mid1', name: 'edit', arguments: JSON.stringify({ file_path: `${R}\\inherited-parent.ts`, old_string: 'a', new_string: 'b' }) }),
    ev(3, 'tool/result', { message: { source: { kind: 'tool', callId: 'mid1' }, content: [{ type: 'tool-result', toolCallId: 'mid1', isError: false }] } }),
    ev(4, 'session/end-seed', { inherited: true }),
    ev(5, 'tool/call', { callId: 'own1', name: 'write', arguments: JSON.stringify({ file_path: `${R}\\own-child.ts`, content: 'x' }) }),
    ev(6, 'tool/result', { message: { source: { kind: 'tool', callId: 'own1' }, content: [{ type: 'tool-result', toolCallId: 'own1', isError: false }] } }),
  ]));
  b.run(['history', '--scan']);
  const qi = b.run(['history', `${R}\\inherited-parent.ts`]).out;
  const qo = b.run(['history', `${R}\\own-child.ts`]).out;
  ok('C15（S3）嵌套 fork：按最后一条继承标记切，父会话的调用不记到子会话', /没有记录/.test(qi) && /own-child\.ts/.test(qo), `父会话的：${qi.trim()}；子会话的：${qo.split('\n')[1] || ''}`);
}

// ---- C16（S6）--redact：调用的上下文是恢复摘要、「再往前的请求」里有那段话 —— 清掉之后查询、水位、后来的调用、重扫都不再出现
{
  const b = box('s6');
  const F = path.join(b.src.claude, 'rd.jsonl');
  fs.writeFileSync(F, jl([
    humanSay('S6S', '请改 r1.ts，顺便记一下 ZZTOPSECRET42'),
    editCall('S6S', 'tu-r1', `${R}\\r1.ts`),
    { type: 'user', sessionId: 'S6S', uuid: 'u-sum', timestamp: ts(6), cwd: R, isCompactSummary: true, message: { role: 'user', content: '恢复摘要' } },
    editCall('S6S', 'tu-r2', `${R}\\r2.ts`),
  ]));
  b.run(['history', '--scan']);
  const id2 = (b.run(['history', `${R}\\r2.ts`]).out.match(/id ([0-9a-f]{12})/) || [])[1];
  b.run(['history', '--redact', id2 || 'none']);
  fs.appendFileSync(F, jl([editCall('S6S', 'tu-r3', `${R}\\r3.ts`)]));   // 后来的调用：水位里还带着那段请求
  b.run(['history', '--scan']);
  // 再来一次升级重扫：已有的行改成旧解析器写的，新解析器重扫时每次调用都重新产出、从原会话重新读到那段话
  const CF6 = path.join(b.env.AGENTMEM_HOME, 'chain', 'claude.jsonl');
  const rows6 = fs.readFileSync(CF6, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .map((r) => (r.kind === 'call' ? { ...r, parser: 0, id: `old-${r.id}` } : r));
  fs.writeFileSync(CF6, `${rows6.map((r) => JSON.stringify(r)).join('\n')}\n`);
  b.setMark((m) => { m.parser = 0; });
  b.run(['history', '--scan']);
  const outs = ['r1.ts', 'r2.ts', 'r3.ts'].map((f) => b.run(['history', `${R}\\${f}`]).out).join('\n');
  const chainText = fs.readFileSync(path.join(b.env.AGENTMEM_HOME, 'chain', 'claude.jsonl'), 'utf8') + fs.readFileSync(path.join(b.env.AGENTMEM_HOME, 'chainmark.json'), 'utf8');
  ok('C16（S6）--redact 之后：三次调用的查询、chain、水位里都不再有那段话；后来的调用、升级重扫也不把它带回来', !!id2 && !outs.includes('ZZTOPSECRET42')
    && !chainText.includes('ZZTOPSECRET42') && /\[已清除\]/.test(outs), `id ${id2}；查询里还有=${outs.includes('ZZTOPSECRET42')}；chain/水位里还有=${chainText.includes('ZZTOPSECRET42')}`);
}

// ---- C19 全量重扫要能做完：一个永远等不到种子标记的 dsh 会话（fork 时进程死了）不能让 fullComplete() 永远为假
{
  const b = box('wait');
  fs.mkdirSync(path.join(b.src.dsh, 'p', 'waiting'), { recursive: true });
  fs.writeFileSync(path.join(b.src.dsh, 'p', 'waiting', 'session.v3.jsonl.zstd'), zst([
    { type: 'session', version: 3, id: 'session-waiting', createdAt: 1, cwd: R, isSeeded: true, delegationDepth: 1, parentSession: 'p0' },
    ev(0, 'user/message', { content: [{ type: 'text', text: '父会话的请求' }], source: { kind: 'user' } }),
  ]));
  fs.writeFileSync(path.join(b.src.claude, 'w.jsonl'), jl([editCall('WS', 'tu-w', `${R}\\w.ts`)]));
  b.run(['history', '--scan']);
  b.setMark((m) => { m.fullAt = 1; });   // 让下一轮开一遍全量重扫
  b.run(['history', '--scan']);
  b.run(['history', '--scan']);
  const pr = b.run(['history', '--probe']).out;
  ok('C19 等不到种子标记的 dsh 会话不卡住全量重扫：几轮之后这一遍做完', /最近一次完整的全量重扫：\d/.test(pr) && !/当前有一遍正在进行/.test(pr),
    pr.split('\n').filter((l) => /全量重扫/.test(l)).join(' | '));
}
// ---- C20 --probe 的粗规则：同一条调用在会话里写了好几遍、codex 的 event_msg 镜像、工具输出里的 apply_patch 字样都不算漏记；
//      真从索引里删掉一次调用，还是报得出来
{
  const b = box('probe');
  const dup = editCall('PB', 'tu-dup', `${R}\\dup.ts`);
  fs.writeFileSync(path.join(b.src.claude, 'dup.jsonl'), jl([dup, dup, editCall('PB', 'tu-two', `${R}\\two.ts`)]));
  const CX = path.join(b.src.codex, 'rollout-2026-10-20T00-00-00-01ffffff-0000-7000-8000-000000000002.jsonl');
  const patch = '*** Begin Patch\n*** Add File: p.ts\n+x\n*** End Patch';
  fs.writeFileSync(CX, jl([
    { timestamp: ts(1), type: 'session_meta', payload: { id: '01ffffff-0000-7000-8000-000000000002', cwd: R, source: 'exec' } },
    { timestamp: ts(2), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'pb1', name: 'apply_patch', input: patch } },
    { timestamp: ts(2), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'custom_tool_call', call_id: 'pb1', name: 'apply_patch', input: patch } } },
    { timestamp: ts(3), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'pb2', output: 'lib/edits.mjs: tools.apply_patch( 和 "name":"apply_patch" 都只是源码里的字' } },
  ]));
  b.run(['history', '--scan']);
  const pr1 = b.run(['history', '--probe']).out;
  // 从索引里删掉 tu-two 这一次调用，模拟漏记
  const CF = path.join(b.env.AGENTMEM_HOME, 'chain', 'claude.jsonl');
  fs.writeFileSync(CF, fs.readFileSync(CF, 'utf8').split('\n').filter((l) => !l.includes('"call":"tu-two"')).join('\n'));
  const pr2 = b.run(['history', '--probe']).out;
  ok('C20 --probe 不把重复写的同一次调用、event_msg 镜像、输出里的字样当漏记；真漏了一次照样报出', !/候选多于索引/.test(pr1) && /dup\.jsonl：原始行里 2 处候选，索引里 1 次调用/.test(pr2),
    `删之前：${pr1.split('\n').filter((l) => /^(claude|codex)/.test(l)).join(' | ')}；删之后：${pr2.split('\n').filter((l) => /dup\.jsonl/.test(l)).join(' | ')}`);
}

// ---- C21 清除的持久性（第四稿复核 F1 / F2 / F4）：保存清除记录那一步失败后重试，清除照样有效、重建后不复活；
//      水位整个丢了、从头重扫时不把清掉的摘要存回水位；清除记录的结构不对就不扫
{
  const b = box('redact2');
  const F = path.join(b.src.claude, 'r2.jsonl');
  fs.writeFileSync(F, jl([humanSay('RD2', '请改 q.ts，顺便记下 QQSECRET77'), editCall('RD2', 'tu-q1', `${R}\\q.ts`)]));
  b.run(['history', '--scan']);
  const idq = (b.run(['history', `${R}\\q.ts`]).out.match(/id ([0-9a-f]{12})/) || [])[1];
  const PRE = path.join(b.base, 'fail-redactions.mjs');
  fs.writeFileSync(PRE, "import fs from 'node:fs';\nconst orig = fs.writeFileSync;\n"
    + "fs.writeFileSync = function (p, ...a) { if (String(p).endsWith('redactions.json.tmp')) { const e = new Error('EIO: injected'); e.code = 'EIO'; throw e; } return orig.call(this, p, ...a); };\n");
  const r1 = b.run(['history', '--redact', idq || 'none'], { NODE_OPTIONS: `--import=${pathToFileURL(PRE).href}` });
  const r2 = b.run(['history', '--redact', idq || 'none']);
  const nHash = (() => { try { return JSON.parse(fs.readFileSync(path.join(b.env.AGENTMEM_HOME, 'chain', 'redactions.json'), 'utf8')).hashes.length; } catch { return -1; } })();
  fs.rmSync(path.join(b.env.AGENTMEM_HOME, 'chainmark.json'), { force: true });   // 水位整个丢了
  b.run(['history', '--scan']);
  const markText = fs.readFileSync(path.join(b.env.AGENTMEM_HOME, 'chainmark.json'), 'utf8');
  fs.rmSync(path.join(b.env.AGENTMEM_HOME, 'chain', 'claude.jsonl'), { force: true });   // chain 和水位都删掉重建
  fs.rmSync(path.join(b.env.AGENTMEM_HOME, 'chainmark.json'), { force: true });
  b.run(['history', '--scan']);
  const chainText = fs.readFileSync(path.join(b.env.AGENTMEM_HOME, 'chain', 'claude.jsonl'), 'utf8');
  fs.writeFileSync(path.join(b.env.AGENTMEM_HOME, 'chain', 'redactions.json'), '{}');
  const r4 = b.run(['history', '--scan']);
  ok('C21 清除记录保存失败后重试照样有效、重建不复活；水位从头重建不存回清掉的摘要；清除记录结构不对就不扫',
    !!idq && r1.code !== 0 && r2.code === 0 && nHash >= 1 && !markText.includes('QQSECRET77') && !chainText.includes('QQSECRET77') && r4.code !== 0 && /结构不对/.test(r4.err),
    `id ${idq}；第一次 ${r1.code}、重试 ${r2.code}；哈希 ${nHash} 个；水位里还有=${markText.includes('QQSECRET77')}；重建的 chain 里还有=${chainText.includes('QQSECRET77')}；{} 时扫描 ${r4.code}`);
}

// 和 lib/chain.mjs 同一套拼接和哈希（只给 C18 构造「旧版本写的行」用）
const lpT = (...xs) => xs.map((x) => { const s = typeof x === 'string' ? x : JSON.stringify(x ?? null); return `${Buffer.byteLength(s)}:${s}`; }).join('|');
const shaT = (s) => crypto.createHash('sha256').update(s).digest('hex');
// ---- C18 结果的重新解释：旧解析器把一个结果判成成功（合成的旧行），新解析器重扫判成失败 —— 新的要能记下来、查询取版本高的
{
  const b = box('status');
  const F = path.join(b.src.claude, 'st.jsonl');
  fs.writeFileSync(F, jl([editCall('STS', 'tu-st', `${R}\\st.ts`),
    { type: 'user', sessionId: 'STS', uuid: 'u-res', timestamp: ts(7), cwd: R, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-st', is_error: true }] } }]));
  b.run(['history', '--scan']);
  // 把它的结果改写成「旧解析器判的成功」：模拟旧版判错了
  const CF2 = path.join(b.env.AGENTMEM_HOME, 'chain', 'claude.jsonl');
  const rows = fs.readFileSync(CF2, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    // 旧解析器写的行：call 的 id 按旧版本算；status 的 id 按 2096382 那一版的算法（不含解析器版本）算 ——
    // 新代码的 status id 含解析器版本，才不会把新版本的重新解释当成「已经记过」丢掉
    .map((r) => (r.kind === 'status' ? { ...r, parser: 0, status: 'ok', id: shaT(lpT(r.key, r.resultHash)) } : r.kind === 'call' ? { ...r, parser: 0, id: `old-${r.id}` } : r));
  fs.writeFileSync(CF2, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const before = b.run(['history', `${R}\\st.ts`]).out;
  b.setMark((m) => { m.parser = 0; });
  b.run(['history', '--scan']);
  const after = b.run(['history', `${R}\\st.ts`]).out;
  ok('C18 新解析器重新解释同一个结果（旧版判成功、新版判失败）：新的记下来，查询显示新的', /工具报告成功/.test(before) && /工具报告失败/.test(after),
    `升级前：${before.split('\n')[0]}；升级后：${after.split('\n')[0]}`);
}

// ---- C17 一般项：posix 路径查得到；--grep 能搜到「再往前的请求」；超过上限的行停住并在 --probe 里报出；exec 的 --diff 只显示补丁
{
  const b = box('misc');
  fs.writeFileSync(path.join(b.src.claude, 'posix.jsonl'), jl([
    humanSay('PX', '迁移脚本那件事'),
    { type: 'user', sessionId: 'PX', uuid: 'u-n', timestamp: ts(2), cwd: '/srv/app', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>完成</task-notification>' } },
    { ...editCall('PX', 'tu-px', '/srv/app/x.ts'), cwd: '/srv/app' },
  ]));
  const long = JSON.stringify(humanSay('LG', 'y'.repeat(3000)));
  fs.writeFileSync(path.join(b.src.claude, 'long.jsonl'), `${long}\n${JSON.stringify(editCall('LG', 'tu-after-long', `${R}\\after-long.ts`))}\n`);
  const CX = path.join(b.src.codex, 'rollout-2026-10-20T00-00-00-01eeeeee-0000-7000-8000-000000000001.jsonl');
  fs.writeFileSync(CX, jl([
    { timestamp: ts(1), type: 'session_meta', payload: { id: '01eeeeee-0000-7000-8000-000000000001', cwd: R, source: 'exec' } },
    { timestamp: ts(2), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'cx2', name: 'exec',
      input: 'await tools.apply_patch("*** Begin Patch\\n*** Add File: first.ts\\n+FIRST_CONTENT\\n*** End Patch");\nawait tools.apply_patch("*** Begin Patch\\n*** Add File: second.ts\\n+SECOND_CONTENT\\n*** End Patch");' } },
  ]));
  // dsh 那边同样有单行上限（原来没有）：超长的一行停住，它后面的调用这一轮不记，--probe 按文件报出
  fs.mkdirSync(path.join(b.src.dsh, 'p', 'long'), { recursive: true });
  fs.writeFileSync(path.join(b.src.dsh, 'p', 'long', 'session.v3.jsonl.zstd'), zst([
    { type: 'session', version: 3, id: 'session-long', createdAt: 1, cwd: R, isSeeded: false },
    ev(0, 'user/message', { content: [{ type: 'text', text: 'v'.repeat(3000) }], source: { kind: 'user' } }),
    ev(1, 'tool/call', { callId: 'lg1', name: 'write', arguments: JSON.stringify({ file_path: `${R}\\after-dsh-long.ts`, content: 'x' }) }),
  ]));
  b.run(['history', '--scan'], { AGENTMEM_HISTORY_MAX_LINE: '2000' });
  const qdl = b.run(['history', `${R}\\after-dsh-long.ts`]).out;
  const qp = b.run(['history', '/srv/app/x.ts']).out;
  const qg = b.run(['history', `${R}\\`, '--grep', '迁移脚本']).out + b.run(['history', '/srv/app/', '--grep', '迁移脚本']).out;
  const ql = b.run(['history', `${R}\\after-long.ts`]).out;
  const pr = b.run(['history', '--probe']).out;
  const qd = b.run(['history', `${R}\\second.ts`, '--diff']).out;
  ok('C17 posix 路径查得到；--grep 搜得到再往前的请求；超长行停住、--probe 报出；exec 的 --diff 只显示那几段补丁，不显示整段 JavaScript',
    /x\.ts/.test(qp) && /迁移脚本/.test(qg) && /没有记录/.test(ql) && /超过上限/.test(pr)
    && /没有记录/.test(qdl) && /session\.v3\.jsonl\.zstd：第 \d+ 字节起的一行超过上限/.test(pr)
    && /第 2 段补丁/.test(qd) && /SECOND_CONTENT/.test(qd) && !qd.includes('tools.apply_patch'),
    `posix：${qp.split('\n')[0]}；超长：${ql.trim()}；diff：${qd.split('\n').slice(0, 2).join(' | ')}`);
}

// ---- C22 DSH 0.2.x 新会话使用 v4 文件名；只收已核对过 schema 的 v3/v4，遇到未来版本不猜。
{
  const b = box('dsh-v4');
  fs.mkdirSync(path.join(b.src.dsh, 'p', 'v4'), { recursive: true });
  fs.writeFileSync(path.join(b.src.dsh, 'p', 'v4', 'session.v4.jsonl.zstd'), zst([
    { type: 'session', version: 4, id: 'session-v4', createdAt: 1, cwd: R, isSeeded: false },
    ev(0, 'user/message', { content: [{ type: 'text', text: '修改 v4 专属文件' }], source: { kind: 'user' } }),
    ev(1, 'tool/call', { callId: 'v4-write', name: 'write', arguments: JSON.stringify({ file_path: `${R}\\v4-only.ts`, content: 'x' }) }),
  ]));
  fs.mkdirSync(path.join(b.src.dsh, 'p', 'future'), { recursive: true });
  fs.writeFileSync(path.join(b.src.dsh, 'p', 'future', 'session.v5.jsonl.zstd'), zst([
    { type: 'session', version: 5, id: 'session-v5', createdAt: 1, cwd: R, isSeeded: false },
    ev(0, 'tool/call', { callId: 'v5-write', name: 'write', arguments: JSON.stringify({ file_path: `${R}\\v5-unknown.ts`, content: 'x' }) }),
  ]));
  b.run(['history', '--scan']);
  const out = b.run(['history', `${R}\\v4-only.ts`]).out;
  const future = b.run(['history', `${R}\\v5-unknown.ts`]).out;
  ok('C22 DSH session.v4.jsonl.zstd 被扫描；未知 v5 不按旧 schema 猜解',
    /v4-only\.ts/.test(out) && /\[dsh\]/.test(out) && !/没有记录/.test(out) && /没有记录/.test(future),
    `v4：${out.trim().split('\n').slice(0, 2).join(' | ')}；v5：${future.trim()}`);
}

console.log(`\n=== ${results.filter((r) => r.pass).length}/${results.length} 通过 ===`);
if (process.env.KEEP) console.log(T); else fs.rmSync(T, { recursive: true, force: true });
process.exit(results.every((r) => r.pass) ? 0 : 1);
