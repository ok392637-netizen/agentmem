// 记忆飞轮 P0 的验收：真实 hook / scribe 子进程 + 临时 AGENTMEM_HOME + 合成记忆与会话。
//
// 这个文件只验证 P0 的两类信号（inject_attempt / inject_confirmed）和只读报告，
// 不碰真实 ~/.agentmem；模型缓存只读，scribe 的模型一律用桩。
// 谁调用它：开发者手动运行（node scripts/acceptance-flywheel.mjs），不进入产品运行路径。
// 核心数据流：合成提问 -> recall-hook -> signals/*.jsonl -> scribe 读会话确认 -> memo flywheel --report。
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const HOOK = path.join(REPO, 'bin', 'recall-hook.mjs');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-flywheel-'));
const CT = path.join(HOME, 'ct');
const XT = path.join(HOME, 'xt');
const PROJ = path.join(HOME, 'proj');
const STUB = path.join(HOME, 'stub.mjs');
const SIGNALS = path.join(HOME, 'signals');
const MODEL_CACHE = process.env.AGENTMEM_MODEL_CACHE || path.join(os.homedir(), '.agentmem', 'model-cache');
for (const dir of [CT, XT, path.join(PROJ, '.git'), path.join(PROJ, 'src')]) fs.mkdirSync(dir, { recursive: true });

const results = [];
// 统一打印一条断言。detail 留下来给失败时定位，不参与通过判定。
const ok = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`);
};
const read = (f, fallback = '') => { try { return fs.readFileSync(f, 'utf8'); } catch { return fallback; } };
const nonEmpty = (text) => text.split(/\r?\n/).filter((line) => line.trim());
const median = (xs) => {
  if (!xs.length) return NaN;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
};
const envFor = (home, extra = {}) => ({
  ...process.env,
  AGENTMEM_HOME: home,
  AGENTMEM_AGENT: 'claude',
  AGENTMEM_MODEL_CACHE: MODEL_CACHE,
  AGENTMEM_HOOK_BUDGET_MS: '15000',
  ...extra,
});
// 起一次真实子进程并保留耗时。hook 的延迟抽样和 EXIT 判定都靠它。
const runNode = (script, args, env, input, timeout = 180000) => {
  const started = Date.now();
  const r = spawnSync(process.execPath, [script, ...args], {
    env, input, encoding: 'utf8', cwd: REPO, timeout, stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    status: r.status, out: String(r.stdout || ''), err: String(r.stderr || ''), ms: Date.now() - started,
  };
};
const memo = (args, extra = {}, home = HOME) => runNode(CLI, args, envFor(home, extra));
const hook = (payload, extra = {}, home = HOME) => runNode(HOOK, [], envFor(home, extra), JSON.stringify(payload));

// 读一个信号文件里所有能完整解析的记录。空行是 appendRecord 的前后换行产生的，不算记录。
const rowsOf = (file) => nonEmpty(read(file)).flatMap((line) => {
  try { return [JSON.parse(line)]; } catch { return []; }
});
const signalFiles = (home = HOME) => {
  const dir = path.join(home, 'signals');
  try {
    if (!fs.statSync(dir).isDirectory()) return [];
    return fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(dir, name));
  } catch { return []; }
};
const allSignals = (home = HOME) => signalFiles(home).flatMap((file) => rowsOf(file));
const resetSignals = () => {
  fs.rmSync(SIGNALS, { recursive: true, force: true });
  fs.mkdirSync(SIGNALS, { recursive: true });
};
// 直接写信号夹具：F4/F7 要测 scribe 和报告，不依赖 hook 是否刚好命中。
const appendSignals = (agent, rows, home = HOME) => {
  const file = path.join(home, 'signals', `${agent}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const row of rows) fs.appendFileSync(file, `\n${JSON.stringify(row)}\n`, 'utf8');
};

// 桩模型只回「不值得记」。P0 的确认逻辑在预筛和模型调用之前，与模型内容无关。
fs.writeFileSync(STUB, `
import fs from 'node:fs';
const input = fs.readFileSync(0, 'utf8');
if (process.env.STUB_OUT) fs.appendFileSync(process.env.STUB_OUT, input + '\\n=====\\n', 'utf8');
process.stdout.write(JSON.stringify({ worth: false, type: '', title: '', text: '', quotes: [] }) + '\\n');
`, 'utf8');
fs.writeFileSync(path.join(HOME, 'scribes.json'), JSON.stringify({
  claude: { model: 'stub', format: 'claude', transcripts: [path.join(CT, '*.jsonl').replace(/\\/g, '/')], runner: 'claude' },
  codex: { model: 'stub', format: 'codex', transcripts: [path.join(XT, '*.jsonl').replace(/\\/g, '/')], runner: 'codex' },
}, null, 2), 'utf8');
const STUB_ENV = {
  AGENTMEM_RUNNER_EXEC: JSON.stringify({ claude: ['node', STUB, 'claude'], codex: ['node', STUB, 'codex'] }),
};

// ---------------------------------------------------------------- 合成记忆
const add = (title, text) => {
  const r = memo(['add', '--title', title, '--text', text]);
  const id = (r.out.match(/已记录 ([0-9a-f-]{36})/) || [])[1];
  if (!id) throw new Error(`合成记忆没写进去：${r.out}${r.err}`);
  return { id, title, text };
};
const memA = add('部署服务前先检查端口占用', '部署服务前先检查端口占用；发现冲突就换端口，不要直接结束别的进程。');
const memB = add('部署服务要改用空闲端口', '部署服务前先检查端口占用，冲突时改用空闲端口；换完重跑健康检查，确认新端口能连通。');
const SID1 = '11111111-1111-4111-8111-111111111111';
const QUERY = '部署服务前先检查端口占用，冲突时改用空闲端口，还要做什么';
const HEADER = '【相关记忆 —— 来自 agentmem，本会话只注入这一次】';

// ---------------------------------------------------------------- F1 注入尝试
resetSignals();
const h1 = hook({ prompt: QUERY, session_id: SID1, cwd: PROJ });
const attempts1 = allSignals().filter((r) => r.kind === 'inject_attempt');
const attemptIds = new Set(attempts1.map((r) => r.memory));
const attemptFields = attempts1.every((r) => r.session === SID1
  && typeof r.rr === 'number' && Number.isFinite(r.rr)
  && (r.rank === 1 || r.rank === 2)
  && typeof r.ts === 'string' && !Number.isNaN(Date.parse(r.ts)));
ok('F1 注入 2 条：恰好 2 行 inject_attempt，字段齐全、rank 为 1/2、memory 是那两条',
  /相关记忆/.test(h1.out) && attempts1.length === 2 && attemptFields
  && attemptIds.has(memA.id) && attemptIds.has(memB.id)
  && new Set(attempts1.map((r) => r.rank)).size === 2,
  `hook 退出 ${h1.status}；注入块=${/相关记忆/.test(h1.out)}；attempts=${JSON.stringify(attempts1)}`);

// 只附交接点：提示短到不查经验，但明确带交接意图。写入一条合成交接点后，hook 应只注入它。
fs.mkdirSync(path.join(HOME, 'facts'), { recursive: true });
const fact = {
  id: crypto.randomUUID(), kind: 'handoff', ts: new Date().toISOString(), agent: 'claude',
  session: 'handoff-only', repo: PROJ, cwd: PROJ, done: '合成交接点已完成一半', open: '还有一半', next: '继续做完', files: [], quotes: [],
};
fs.appendFileSync(path.join(HOME, 'facts', 'claude.jsonl'), `\n${JSON.stringify(fact)}\n`, 'utf8');
const beforeHandoff = allSignals().filter((r) => r.kind === 'inject_attempt').length;
const hHandoff = hook({ prompt: '继续上次的进度', session_id: '22222222-2222-4222-8222-222222222222', cwd: PROJ });
const afterHandoff = allSignals().filter((r) => r.kind === 'inject_attempt').length;
const hNothing = hook({ prompt: '好', session_id: '33333333-3333-4333-8333-333333333333', cwd: PROJ });
const afterNothing = allSignals().filter((r) => r.kind === 'inject_attempt').length;
ok('F1 只附交接点 / 什么都没注入：都不写信号',
  /最近进展/.test(hHandoff.out) && !/相关记忆/.test(hHandoff.out)
  && beforeHandoff === afterHandoff && afterHandoff === afterNothing && hNothing.status === 0,
  `交接点注入=${/最近进展/.test(hHandoff.out)}；尝试数 ${beforeHandoff}->${afterHandoff}->${afterNothing}`);

// ---------------------------------------------------------------- F2 信号写不了
resetSignals();
const f2Normal = hook({ prompt: QUERY, session_id: '44444444-4444-4444-8444-444444444444', cwd: PROJ });
fs.rmSync(path.join(HOME, 'auto.log'), { force: true });
fs.rmSync(SIGNALS, { recursive: true, force: true });
fs.writeFileSync(SIGNALS, 'signals is a file\n', 'utf8');
const f2Broken = hook({ prompt: QUERY, session_id: '55555555-5555-4555-8555-555555555555', cwd: PROJ });
const f2Log = read(path.join(HOME, 'auto.log'));
ok('F2 signals 是文件：hook 输出逐字节相同、退出 0、auto.log 记一行原因',
  f2Normal.out === f2Broken.out && f2Broken.status === 0 && nonEmpty(f2Log).length >= 1,
  `输出相同=${f2Normal.out === f2Broken.out}；退出=${f2Broken.status}；auto.log=${JSON.stringify(f2Log.trim())}`);

// ---------------------------------------------------------------- F3 冷启动对照
fs.rmSync(SIGNALS, { recursive: true, force: true });
const f3None = hook({ prompt: QUERY, session_id: '66666666-6666-4666-8666-666666666666', cwd: PROJ });
fs.mkdirSync(SIGNALS, { recursive: true });
appendSignals('claude', [{
  kind: 'inject_attempt', session: 'stale-session', memory: memA.id, rr: 9.5, rank: 1, ts: '2026-10-20T00:00:00.000Z',
}]);
const f3Old = hook({ prompt: QUERY, session_id: '77777777-7777-4777-8777-777777777777', cwd: PROJ });
ok('F3 无 signals 目录 / 有旧信号：hook 输出逐字节相同',
  f3None.out === f3Old.out && f3None.status === 0 && f3Old.status === 0,
  `无目录 ${f3None.out.length} 字节，有旧信号 ${f3Old.out.length} 字节，相同=${f3None.out === f3Old.out}`);

// ---------------------------------------------------------------- F4 / F5 会话确认
const date = new Date().toISOString();
const injection = (titles) => [
  HEADER,
  ...titles.map((title) => `· [claude 2026-10-20] ${title}\n  合成正文，只用于验收。`),
  '（这些是过去踩过的坑/做过的决定，不一定适用当前任务。）',
].join('\n');
const longAsk = '排查端口冲突的时候先看监听表和最近启动的服务，再决定换端口还是停掉重复进程。'.repeat(8);
const longReply = '已经按步骤检查完端口占用，换了空闲端口并重新跑过健康检查，结果正常。'.repeat(8);
let toolSeq = 0;
// 造一段 claude 会话：注入块放在用户消息和助手消息之间，助手消息带 Edit 让预筛放行。
const claudeSession = (sid, block) => {
  toolSeq += 1;
  const rows = [
    { type: 'user', sessionId: sid, timestamp: date, cwd: PROJ, origin: { kind: 'human' }, message: { role: 'user', content: longAsk } },
    ...(block ? [{ type: 'attachment', sessionId: sid, timestamp: date, cwd: PROJ,
      attachment: { type: 'hook_additional_context', hookName: 'UserPromptSubmit', hookEvent: 'UserPromptSubmit', content: [block] } }] : []),
    { type: 'assistant', sessionId: sid, timestamp: date, cwd: PROJ, message: { role: 'assistant', content: [
      { type: 'text', text: longReply },
      { type: 'tool_use', id: `toolu_fly_${toolSeq}`, name: 'Edit', input: { file_path: path.join(PROJ, 'src', `${sid}.ts`), old_string: 'a', new_string: 'b' } },
    ] } },
  ];
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
};
// codex 的注入块是 developer 消息；同样带一个 apply_patch，避免被预筛成纯阅读窗口。
const codexSession = (sid, block, stamp) => [
  { timestamp: date, type: 'session_meta', payload: { id: sid, cwd: PROJ, source: 'exec' } },
  { timestamp: date, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: longAsk }] } },
  ...(block ? [{ timestamp: date, type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: block }] } }] : []),
  { timestamp: date, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'input_text', text: longReply }] } },
  { timestamp: date, type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: `call_fly_${stamp}` } },
].map((row) => JSON.stringify(row)).join('\n') + '\n';

const SID4 = 'f4000000-0000-4000-8000-000000000001';
const SID4B = 'f4000000-0000-4000-8000-000000000002';
const SID4C = 'f4000000-0000-4000-8000-000000000003';
const SID4X = 'f4000000-0000-4000-8000-000000000004';
fs.writeFileSync(path.join(CT, 'f4a.jsonl'), claudeSession(SID4, injection([memA.title, memB.title])), 'utf8');
fs.writeFileSync(path.join(CT, 'f4b.jsonl'), claudeSession(SID4B, null), 'utf8');
fs.writeFileSync(path.join(CT, 'f4c.jsonl'), claudeSession(SID4C, injection([memA.title])), 'utf8');
fs.writeFileSync(path.join(XT, 'f4x.jsonl'), codexSession(SID4X, injection([memA.title]), 'x'), 'utf8');
const attemptTs = '2026-10-20T03:00:00.000Z';
const attempt = (session, memory, rank) => ({ kind: 'inject_attempt', session, memory, rr: 4.5, rank, ts: attemptTs });
appendSignals('claude', [
  attempt(SID4, memA.id, 1), attempt(SID4, memB.id, 2),
  attempt(SID4B, memA.id, 1), attempt(SID4B, memB.id, 2),
  attempt(SID4C, memA.id, 1), attempt(SID4C, memB.id, 2),
]);
appendSignals('codex', [attempt(SID4X, memA.id, 1)]);

const scribe = (extra = {}, home = HOME) => runNode(CLI, ['scribe'], envFor(home, { ...STUB_ENV, ...extra }));
const firstScribe = scribe();
const confirmed = allSignals().filter((r) => r.kind === 'inject_confirmed');
const confirmedFor = (sid) => confirmed.filter((r) => r.session === sid).map((r) => r.memory);
const codexConfirmed = rowsOf(path.join(SIGNALS, 'codex.jsonl')).filter((r) => r.kind === 'inject_confirmed');
ok('F4 claude 有注入块确认两条 / 无块不写 / 只有一条标题只确认一条；codex developer 消息也确认',
  confirmedFor(SID4).length === 2 && confirmedFor(SID4).includes(memA.id) && confirmedFor(SID4).includes(memB.id)
  && confirmedFor(SID4B).length === 0
  && confirmedFor(SID4C).length === 1 && confirmedFor(SID4C)[0] === memA.id
  && codexConfirmed.length === 1 && codexConfirmed[0].memory === memA.id,
  `scribe 退出 ${firstScribe.status}；claude 三段=${JSON.stringify([confirmedFor(SID4), confirmedFor(SID4B), confirmedFor(SID4C)])}；codex=${JSON.stringify(codexConfirmed)}`);
const confirmedBeforeRescan = allSignals().filter((r) => r.kind === 'inject_confirmed').length;
scribe();
const confirmedAfterRescan = allSignals().filter((r) => r.kind === 'inject_confirmed').length;
ok('F4 同一会话重扫两次：inject_confirmed 不重复',
  confirmedBeforeRescan === confirmedAfterRescan && confirmedAfterRescan === 4,
  `重扫前 ${confirmedBeforeRescan} 条，重扫后 ${confirmedAfterRescan} 条`);

// F5 用两个独立 HOME，内容只差那一段注入块。窗口正文、候选数、水位都必须一致。
const makeCompareHome = (tag, withBlock) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `agentmem-flywheel-${tag}-`));
  const ct = path.join(home, 'ct');
  fs.mkdirSync(ct, { recursive: true });
  fs.cpSync(path.join(HOME, 'log'), path.join(home, 'log'), { recursive: true });
  fs.writeFileSync(path.join(home, 'scribes.json'), JSON.stringify({
    claude: { model: 'stub', format: 'claude', transcripts: [path.join(ct, '*.jsonl').replace(/\\/g, '/')], runner: 'claude' },
  }, null, 2), 'utf8');
  const sid = `f5000000-0000-4000-8000-00000000000${withBlock ? '1' : '2'}`;
  const file = path.join(ct, 'compare.jsonl');
  fs.writeFileSync(file, claudeSession(sid, withBlock ? injection([memA.title, memB.title]) : null), 'utf8');
  appendSignals('claude', [attempt(sid, memA.id, 1)], home);
  return { home, file, sid, out: path.join(home, 'stub-in.txt') };
};
const cmpA = makeCompareHome('with', true);
const cmpB = makeCompareHome('without', false);
const sa = scribe({ STUB_OUT: cmpA.out }, cmpA.home);
const sb = scribe({ STUB_OUT: cmpB.out }, cmpB.home);
const promptA = read(cmpA.out);
const promptB = read(cmpB.out);
const markA = (() => { try { return JSON.parse(read(path.join(cmpA.home, 'scribemark.json'), '{}'))[cmpA.file]; } catch { return null; } })();
const markB = (() => { try { return JSON.parse(read(path.join(cmpB.home, 'scribemark.json'), '{}'))[cmpB.file]; } catch { return null; } })();
const linesA = nonEmpty(read(cmpA.file)).length;
const linesB = nonEmpty(read(cmpB.file)).length;
const pendCount = (home) => { try { return fs.readdirSync(path.join(home, 'pending')).filter((f) => f.endsWith('.json')).length; } catch { return 0; } };
ok('F5 有无注入块：提取给模型的窗口完全相同，候选数与水位推进不变',
  sa.status === 0 && sb.status === 0 && promptA.length > 0 && promptA === promptB
  && markA === linesA && markB === linesB && pendCount(cmpA.home) === pendCount(cmpB.home),
  `窗口相同=${promptA === promptB}（${promptA.length}/${promptB.length} 字）；水位 ${markA}/${linesA} vs ${markB}/${linesB}；候选 ${pendCount(cmpA.home)}/${pendCount(cmpB.home)}`);

// ---------------------------------------------------------------- F6 隐私扫描
const all = allSignals();
const allowedKeys = {
  inject_attempt: ['kind', 'session', 'memory', 'rr', 'rank', 'ts'],
  inject_confirmed: ['kind', 'session', 'memory', 'ts'],
};
const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const idRe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/;
const memoryRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const badValues = [];
for (const row of all) {
  const keys = Object.keys(row).sort();
  const want = [...(allowedKeys[row.kind] || [])].sort();
  if (keys.join(',') !== want.join(',')) badValues.push(`keys:${keys.join(',')}`);
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === 'number') continue;
    if (typeof value !== 'string') { badValues.push(`${key}:${typeof value}`); continue; }
    if (value.length > 40 || /[\\/]/.test(value)) badValues.push(`${key}:${value}`);
    if (key === 'ts' && !isoRe.test(value)) badValues.push(`ts:${value}`);
    if (key === 'session' && !idRe.test(value)) badValues.push(`session:${value}`);
    if (key === 'memory' && !memoryRe.test(value)) badValues.push(`memory:${value}`);
    if (key === 'kind' && !allowedKeys[value]) badValues.push(`kind:${value}`);
  }
}
ok('F6 隐私扫描：只含 id / 数字 / ISO 时间 / 枚举，无长字符串、无路径分隔符',
  all.length > 0 && badValues.length === 0,
  `扫描 ${all.length} 条；违规=${JSON.stringify(badValues.slice(0, 8))}`);

// ---------------------------------------------------------------- F7 flywheel 报告
const REPORT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-flywheel-report-'));
fs.mkdirSync(path.join(REPORT_HOME, 'signals'), { recursive: true });
fs.mkdirSync(path.join(REPORT_HOME, 'log'), { recursive: true });
const r1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const r2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const logRows = [
  { id: r1, ts: '2026-10-19T00:00:00.000Z', agent: 'claude', type: 'note', title: '合成报告记忆甲', text: '只用于验收报告', tags: [] },
  { id: r2, ts: '2026-10-19T00:00:00.000Z', agent: 'claude', type: 'note', title: '合成报告记忆乙', text: '只用于验收报告', tags: [] },
];
fs.writeFileSync(path.join(REPORT_HOME, 'log', 'claude.jsonl'), logRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
const reportRows = [
  { kind: 'inject_attempt', session: 's1', memory: r1, rr: 4.1, rank: 1, ts: '2026-10-20T01:00:00.000Z' },
  { kind: 'inject_attempt', session: 's2', memory: r1, rr: 4.2, rank: 1, ts: '2026-10-20T02:00:00.000Z' },
  { kind: 'inject_attempt', session: 's3', memory: r1, rr: 4.3, rank: 1, ts: '2026-10-20T03:00:00.000Z' },
  { kind: 'inject_attempt', session: 's4', memory: r2, rr: 3.9, rank: 1, ts: '2026-10-20T04:00:00.000Z' },
  { kind: 'inject_attempt', session: 's5', memory: r2, rr: 4.0, rank: 1, ts: '2026-10-20T05:00:00.000Z' },
  { kind: 'inject_confirmed', session: 's1', memory: r1, ts: '2026-10-20T01:01:00.000Z' },
  { kind: 'inject_confirmed', session: 's2', memory: r1, ts: '2026-10-20T02:01:00.000Z' },
  { kind: 'inject_confirmed', session: 's4', memory: r2, ts: '2026-10-20T04:01:00.000Z' },
];
appendSignals('claude', reportRows.filter((r) => r.kind === 'inject_attempt'), REPORT_HOME);
appendSignals('codex', reportRows.filter((r) => r.kind === 'inject_confirmed'), REPORT_HOME);
const rp = memo(['flywheel', '--report', '--json'], {}, REPORT_HOME);
let report = null;
try { report = JSON.parse(rp.out.trim().split('\n').pop()); } catch { /* 下面按失败报 */ }
ok('F7 memo flywheel --report --json：尝试/确认/确认率/前十/覆盖/时间范围正确',
  rp.status === 0 && report && report.attempts === 5 && report.confirmed === 3
  && report.confirmationRate === 0.6 && report.distinctMemories === 2
  && report.topMemories.length === 2 && report.topMemories[0].id === r1 && report.topMemories[0].count === 2
  && report.topMemories[0].title === '合成报告记忆甲'
  && report.timeRange.from === '2026-10-20T01:00:00.000Z' && report.timeRange.to === '2026-10-20T05:00:00.000Z'
  && /诊断/.test(report.note || ''),
  `退出 ${rp.status}；报告=${rp.out.trim().slice(0, 700)}${rp.err ? `；stderr=${rp.err.trim()}` : ''}`);

// ---------------------------------------------------------------- 延迟实测（只报数，不做闸）
// 每次换一个会话，避免「每会话一次」的标记；提示和记忆不变，差异只来自信号写入。
fs.rmSync(SIGNALS, { recursive: true, force: true });
fs.mkdirSync(SIGNALS, { recursive: true });
const times = [];
for (let i = 0; i < 20; i++) {
  const sid = `9${String(i).padStart(7, '0')}-9999-4999-8999-999999999999`;
  times.push(hook({ prompt: QUERY, session_id: sid, cwd: PROJ }).ms);
}
console.log(`LATENCY 20 次 hook 中位数 ${median(times)}ms；样本 ${JSON.stringify(times)}`);

console.log(`\n=== ${results.filter((r) => r.pass).length}/${results.length} 通过 ===`);
if (results.every((r) => r.pass)) {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(REPORT_HOME, { recursive: true, force: true });
  fs.rmSync(cmpA.home, { recursive: true, force: true });
  fs.rmSync(cmpB.home, { recursive: true, force: true });
} else {
  console.log(`测试数据目录（未删，可查看）：${HOME}`);
}
process.exit(results.every((r) => r.pass) ? 0 : 1);
