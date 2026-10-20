// 代码修改历史的扫描与查询（lib/chain.mjs + lib/edits.mjs）：全走真实 CLI，临时 AGENTMEM_HOME，
// 来源目录用 AGENTMEM_HISTORY_SOURCES 指到临时目录里的合成会话（四家各一份，结构照本机真实记录）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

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
  && /port = 3001/.test(qa2) && /另有 1 份副本/.test(qa2), `扫描：${s4.trim()}`);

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
m6.files[BIG].parser = 0;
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

console.log(`\n=== ${results.filter((r) => r.pass).length}/${results.length} 通过 ===`);
if (process.env.KEEP) console.log(T); else fs.rmSync(T, { recursive: true, force: true });
process.exit(results.every((r) => r.pass) ? 0 : 1);
