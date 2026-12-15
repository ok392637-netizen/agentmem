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
import zlib from 'node:zlib';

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
  AGENTMEM_RUNNER_EXEC: JSON.stringify({
    claude: ['node', STUB, 'claude'], codex: ['node', STUB, 'codex'], deepseek: ['node', STUB, 'dsh'],
  }),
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

// ---------------------------------------------------------------- F12 会话 id 校验与 64 字符上限
// 召回子进程换成固定结果，避免模型耗时掩盖「不合格 id 是否写信号」这个判定。
const F12_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-flywheel-id-'));
const F12_PRELOAD = path.join(F12_HOME, 'fast-recall.cjs');
fs.writeFileSync(F12_PRELOAD, `
const cp = require('node:child_process');
const originalExecFileSync = cp.execFileSync;
cp.execFileSync = function (file, args, options) {
  if (Array.isArray(args) && args[1] === 'recall') {
    if (args.includes('--facts')) return '[]';
    return JSON.stringify([{
      id: ${JSON.stringify(memA.id)},
      title: ${JSON.stringify(memA.title)},
      text: ${JSON.stringify(memA.text)},
      agent: 'claude',
      ts: '2026-10-20T00:00:00.000Z',
      rr: 9.5,
    }]);
  }
  return originalExecFileSync.apply(cp, arguments);
};
`, 'utf8');
const badSessionIds = [
  'bad/session',
  'bad\\session',
  'bad session',
  'a'.repeat(65),
];
const f12BadHomes = badSessionIds.map(() => fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-flywheel-id-bad-')));
const f12Runs = badSessionIds.map((sessionId, i) => runNode(HOOK, [], envFor(f12BadHomes[i], {
  NODE_OPTIONS: `--require=${F12_PRELOAD.replace(/\\/g, '/')}`,
}), JSON.stringify({ prompt: QUERY, session_id: sessionId, cwd: PROJ }), 5000));
const f12BadAttempts = f12BadHomes.flatMap((home) => allSignals(home))
  .filter((row) => row.kind === 'inject_attempt');
const longSession = `session-${crypto.randomUUID()}`;
const f12Good = runNode(HOOK, [], envFor(F12_HOME, {
  NODE_OPTIONS: `--require=${F12_PRELOAD.replace(/\\/g, '/')}`,
}), JSON.stringify({ prompt: QUERY, session_id: longSession, cwd: PROJ }), 5000);
const f12GoodAttempts = allSignals(F12_HOME).filter((row) => row.kind === 'inject_attempt');
ok('F12 不合格会话 id（路径分隔符 / 空格 / 超 64 字）不写信号；44 字符 session-uuid 照常写',
  f12Runs.every((run) => run.status === 0)
  && f12BadAttempts.length === 0
  && longSession.length === 44 && f12Good.status === 0
  && f12GoodAttempts.length === 1 && f12GoodAttempts[0].session === longSession,
  `坏 id 退出=${JSON.stringify(f12Runs.map((run) => run.status))}；坏 id 信号=${f12BadAttempts.length}；`
  + `44 字符退出=${f12Good.status}，信号=${JSON.stringify(f12GoodAttempts)}`);

// ---------------------------------------------------------------- F8 慢盘不拖住 hook
// 只把信号路径上的写盘延迟 1 秒，召回子进程换成固定结果：这样 300ms 外部截止测到的
// 就只是「信号写入有没有挡住 stdout 和进程退出」，不会混进模型加载时间。
const F8_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-flywheel-slow-'));
const F8_PRELOAD = path.join(F8_HOME, 'slow-disk.cjs');
fs.writeFileSync(F8_PRELOAD, `
const fs = require('node:fs');
const cp = require('node:child_process');
const originalExecFileSync = cp.execFileSync;
cp.execFileSync = function (file, args, options) {
  if (Array.isArray(args) && args[1] === 'recall') {
    if (args.includes('--facts')) return '[]';
    return JSON.stringify([{
      id: ${JSON.stringify(memA.id)},
      title: ${JSON.stringify(memA.title)},
      text: ${JSON.stringify(memA.text)},
      agent: 'claude',
      ts: '2026-10-20T00:00:00.000Z',
      rr: 9.5,
    }]);
  }
  return originalExecFileSync.apply(cp, arguments);
};
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
const originalAppendFileSync = fs.appendFileSync;
fs.appendFileSync = function (file, ...rest) {
  if (String(file).includes('signals')) pause();
  return originalAppendFileSync.call(fs, file, ...rest);
};
const originalAppendFile = fs.appendFile;
fs.appendFile = function (file, ...rest) {
  if (String(file).includes('signals')) return setTimeout(() => originalAppendFile.call(fs, file, ...rest), 1000);
  return originalAppendFile.call(fs, file, ...rest);
};
`, 'utf8');
const f8 = runNode(HOOK, [], envFor(F8_HOME, {
  NODE_OPTIONS: `--require=${F8_PRELOAD.replace(/\\/g, '/')}`,
}), JSON.stringify({ prompt: QUERY, session_id: SID1, cwd: PROJ }), 300);
let f8Text = '';
try {
  const payload = JSON.parse(f8.out.trim().split('\n').pop() || '{}');
  f8Text = String(payload.hookSpecificOutput?.additionalContext || payload.systemMessage || '');
} catch { /* 输出为空或坏 JSON 时留给断言报错 */ }
ok('F8 信号写盘延迟 1 秒：300ms 内 stdout 有完整注入内容、进程退出 0',
  f8.status === 0 && f8.ms < 300 && /相关记忆/.test(f8Text)
  && f8Text.includes(memA.title) && f8Text.includes(memA.text.slice(0, 20)),
  `退出=${f8.status}；耗时=${f8.ms}ms；stdout=${JSON.stringify(f8.out.slice(0, 220))}；stderr=${JSON.stringify(f8.err.slice(0, 120))}`);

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
// 注入块时间必须和尝试批次时间同量级；用固定值避免验收跨天运行时被 120 秒窗口拒掉。
const attemptTs = '2026-10-20T03:00:00.000Z';
const date = attemptTs;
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

// 同一文件里放多段提问和注入块。每段带自己的 timestamp，供 120 秒窗口和批次配对着用。
const claudeSessionAt = (sid, injections) => {
  const rows = [];
  for (const item of injections) {
    toolSeq += 1;
    rows.push(
      { type: 'user', sessionId: sid, timestamp: item.ts, cwd: PROJ, origin: { kind: 'human' }, message: { role: 'user', content: longAsk } },
      { type: 'attachment', sessionId: item.sessionId || sid, timestamp: item.ts, cwd: PROJ,
        attachment: { type: 'hook_additional_context', hookName: 'UserPromptSubmit', hookEvent: 'UserPromptSubmit', content: [injection(item.titles)] } },
      { type: 'assistant', sessionId: sid, timestamp: item.ts, cwd: PROJ, message: { role: 'assistant', content: [
        { type: 'text', text: longReply },
        { type: 'tool_use', id: `toolu_fly_${toolSeq}`, name: 'Edit', input: { file_path: path.join(PROJ, 'src', `${sid}.ts`), old_string: 'a', new_string: 'b' } },
      ] } },
    );
  }
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
};

// codex 文件里出现两个 session_meta：注入块之前最近的那个才是它的会话。
const codexTwoMetaSession = (parent, child, injectionTs) => [
  { timestamp: '2026-10-21T03:00:00.000Z', type: 'session_meta', payload: { id: parent, cwd: PROJ, source: 'exec' } },
  { timestamp: '2026-10-21T03:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: longAsk }] } },
  { timestamp: '2026-10-21T05:00:00.000Z', type: 'session_meta', payload: { id: child, cwd: PROJ, source: 'exec' } },
  { timestamp: injectionTs, type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: injection([memA.title]) }] } },
  { timestamp: injectionTs, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'input_text', text: longReply }] } },
  { timestamp: injectionTs, type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_fly_two_meta' } },
].map((row) => JSON.stringify(row)).join('\n') + '\n';

const SID4 = 'f4000000-0000-4000-8000-000000000001';
const SID4B = 'f4000000-0000-4000-8000-000000000002';
const SID4C = 'f4000000-0000-4000-8000-000000000003';
const SID4X = 'f4000000-0000-4000-8000-000000000004';
fs.writeFileSync(path.join(CT, 'f4a.jsonl'), claudeSession(SID4, injection([memA.title, memB.title])), 'utf8');
fs.writeFileSync(path.join(CT, 'f4b.jsonl'), claudeSession(SID4B, null), 'utf8');
fs.writeFileSync(path.join(CT, 'f4c.jsonl'), claudeSession(SID4C, injection([memA.title])), 'utf8');
fs.writeFileSync(path.join(XT, 'f4x.jsonl'), codexSession(SID4X, injection([memA.title]), 'x'), 'utf8');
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

// ---------------------------------------------------------------- F14 DSH 原始 v3/v4 注入确认
// 真实结构：session 头给 id；user/message.data.source.kind=agentmem-dsh-recall；
// 完整正文在 data.content，时间是顶层 epoch milliseconds。projcache 只负责 completed-turn 主读取。
const DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-flywheel-dsh-'));
const DT = path.join(DSH_HOME, 'dt');
const DRAW = path.join(DSH_HOME, 'raw');
fs.mkdirSync(DT, { recursive: true });
fs.mkdirSync(DRAW, { recursive: true });
fs.cpSync(path.join(HOME, 'log'), path.join(DSH_HOME, 'log'), { recursive: true });
fs.writeFileSync(path.join(DSH_HOME, 'scribes.json'), JSON.stringify({
  dsh: {
    model: 'stub', format: 'dsh', transcripts: [path.join(DT, '*.json').replace(/\\/g, '/')],
    injectTranscripts: [
      path.join(DRAW, '*', '*', 'session.v3.jsonl.zstd').replace(/\\/g, '/'),
      path.join(DRAW, '*', '*', 'session.v4.jsonl.zstd').replace(/\\/g, '/'),
    ],
    runner: 'deepseek',
  },
}, null, 2), 'utf8');
// 一轮已完成且有工具耗时：确认旁路跑完后，原有 completed-turn 提取仍照常走桩模型。
fs.writeFileSync(path.join(DT, 'dsh-main.json'), JSON.stringify({ record: {
  identity: { formatVersion: 4, cwd: PROJ },
  rows: {
    titleInput: { val: { first: { text: longAsk } } },
    turnBoundary: { val: { openTurnStartSeq: null } },
    sessionStats: { val: { toolMs: 1000 } },
    turnOutline: { val: { turns: [{ turn: 1, seq: 5, prompt: longAsk, response: longReply }] } },
  },
} }), 'utf8');
const dshTs = (offsetMs) => new Date(Date.parse(attemptTs) + offsetMs).toISOString();
const dshMessage = (block, ts, kind = 'agentmem-dsh-recall', seq = 10) => ({
  type: 'user/message', seq, time: Date.parse(ts),
  data: {
    content: [{ type: 'text', text: block }], source: { kind }, role: 'user', id: crypto.randomUUID(),
  },
});
const writeDshRaw = (sid, version, events, seeded = false) => {
  const rows = [
    { type: 'session', version, id: sid, createdAt: Date.parse(attemptTs) - 10000, cwd: PROJ, isSeeded: seeded },
    ...events,
  ];
  // 每行独立一帧，走和真实会话相同的多帧 zstd 读取路径。
  const frames = rows.map((row) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(row)}\n`, 'utf8')));
  const dir = path.join(DRAW, 'encoded-cwd', sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `session.v${version}.jsonl.zstd`), Buffer.concat(frames));
};
const SID14V4 = 'f1400000-0000-4000-8000-000000000001';
const SID14V3 = 'f1400000-0000-4000-8000-000000000002';
const SID14FORK = 'f1400000-0000-4000-8000-000000000003';
writeDshRaw(SID14V4, 4, [dshMessage(injection([memA.title, memB.title]), dshTs(1000))]);
writeDshRaw(SID14V3, 3, [
  // 同样的抬头和标题，但来源是普通用户：不得确认，也不得消耗这一批次的配对机会。
  dshMessage(injection([memB.title]), dshTs(1000), 'user', 10),
  dshMessage(injection([memA.title]), dshTs(2000), 'agentmem-dsh-recall', 11),
]);
const forkOwnAttempt = dshTs(60000);
writeDshRaw(SID14FORK, 4, [
  // 继承前缀里的父注入不能记到子 session；最后一条 inherited end-seed 之后才是自己的事件。
  dshMessage(injection([memB.title]), dshTs(1000), 'agentmem-dsh-recall', 10),
  { type: 'session/end-seed', seq: 11, time: Date.parse(dshTs(2000)), data: { inherited: true } },
  dshMessage(injection([memA.title]), dshTs(61000), 'agentmem-dsh-recall', 12),
], true);
appendSignals('dsh', [
  attempt(SID14V4, memA.id, 1), attempt(SID14V4, memB.id, 2),
  attempt(SID14V3, memA.id, 1), attempt(SID14V3, memB.id, 2),
  attempt(SID14FORK, memB.id, 2),
  { ...attempt(SID14FORK, memA.id, 1), ts: forkOwnAttempt },
], DSH_HOME);
const dshFirst = scribe({}, DSH_HOME);
const dshConfirmed = allSignals(DSH_HOME).filter((row) => row.kind === 'inject_confirmed');
const dshConfirmedFor = (sid) => dshConfirmed.filter((row) => row.session === sid);
ok('F14 DSH v4/v3 正常确认；同抬头普通消息不确认；seeded 父注入不记到子会话',
  dshFirst.status === 0
  && dshConfirmedFor(SID14V4).length === 2
  && dshConfirmedFor(SID14V3).length === 1 && dshConfirmedFor(SID14V3)[0].memory === memA.id
  && dshConfirmedFor(SID14FORK).length === 1 && dshConfirmedFor(SID14FORK)[0].memory === memA.id
  && dshConfirmedFor(SID14FORK)[0].attemptTs === forkOwnAttempt
  && dshConfirmed.length === 4,
  `scribe 退出 ${dshFirst.status}；v4=${JSON.stringify(dshConfirmedFor(SID14V4))}；`
  + `v3=${JSON.stringify(dshConfirmedFor(SID14V3))}；fork=${JSON.stringify(dshConfirmedFor(SID14FORK))}；`
  + `stderr=${JSON.stringify(dshFirst.err.slice(0, 240))}`);
const dshBeforeRescan = dshConfirmed.length;
const DSH_READ_LOG = path.join(DSH_HOME, 'dsh-reads.log');
const DSH_READ_PRELOAD = path.join(DSH_HOME, 'trace-dsh-reads.cjs');
fs.writeFileSync(DSH_READ_PRELOAD, `
const fs = require('node:fs');
const originalReadFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...args) {
  if (/session\.v[34]\.jsonl\.zstd$/.test(String(file))) {
    fs.appendFileSync(process.env.DSH_READ_LOG, String(file) + '\\n');
  }
  return originalReadFileSync.call(fs, file, ...args);
};
`, 'utf8');
const dshSecond = scribe({
  NODE_OPTIONS: `--require=${DSH_READ_PRELOAD.replace(/\\/g, '/')}`, DSH_READ_LOG,
}, DSH_HOME);
const dshAfterRescan = allSignals(DSH_HOME).filter((row) => row.kind === 'inject_confirmed').length;
const dshReadsAgain = nonEmpty(read(DSH_READ_LOG));
ok('F14 DSH 重扫不重复；全确认会话跳过解压，仍有未确认信号的会话保留重读',
  dshSecond.status === 0 && dshBeforeRescan === 4 && dshAfterRescan === 4
  && !dshReadsAgain.some((file) => file.includes(SID14V4))
  && dshReadsAgain.some((file) => file.includes(SID14V3))
  && dshReadsAgain.some((file) => file.includes(SID14FORK)),
  `重扫前 ${dshBeforeRescan} 条，重扫后 ${dshAfterRescan} 条；读取=${JSON.stringify(dshReadsAgain)}`);

// ---------------------------------------------------------------- F9-F11 注入块与尝试批次配对
// 每次都从注入块自己的 timestamp 找同会话、之前 120 秒内最近的批次；
// 每批只许一个块确认，标题按出现次数消费。
const MATCH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-flywheel-match-'));
const MATCH_CT = path.join(MATCH_HOME, 'ct');
const MATCH_XT = path.join(MATCH_HOME, 'xt');
fs.mkdirSync(MATCH_CT, { recursive: true });
fs.mkdirSync(MATCH_XT, { recursive: true });
fs.cpSync(path.join(HOME, 'log'), path.join(MATCH_HOME, 'log'), { recursive: true });
fs.writeFileSync(path.join(MATCH_HOME, 'scribes.json'), JSON.stringify({
  claude: { model: 'stub', format: 'claude', transcripts: [path.join(MATCH_CT, '*.jsonl').replace(/\\/g, '/')], runner: 'claude' },
  codex: { model: 'stub', format: 'codex', transcripts: [path.join(MATCH_XT, '*.jsonl').replace(/\\/g, '/')], runner: 'codex' },
}, null, 2), 'utf8');

const SID9 = 'f9000000-0000-4000-8000-000000000001';
const SID9B = 'f9000000-0000-4000-8000-000000000002';
const SID10_OLD = 'fa000000-0000-4000-8000-000000000001';
const SID10_FORK = 'fa000000-0000-4000-8000-000000000002';
const SID10_PARENT = 'fa000000-0000-4000-8000-000000000003';
const SID10_CHILD = 'fa000000-0000-4000-8000-000000000004';
const SID10_STALE = 'fa000000-0000-4000-8000-000000000005';
const SID11 = 'fb000000-0000-4000-8000-000000000001';
const batchAttempt = (session, memory, ts, rank = 1) => ({
  kind: 'inject_attempt', session, memory, rr: 4.4, rank, ts,
});

// F9：同一会话 A、B 两批各自有一个块；另一个会话只有 B 的块，不能把 B 的块配到 A。
fs.writeFileSync(path.join(MATCH_CT, 'f9-two-blocks.jsonl'), claudeSessionAt(SID9, [
  { ts: '2026-10-21T01:00:02.000Z', titles: [memA.title] },
  { ts: '2026-10-21T02:00:02.000Z', titles: [memB.title] },
]), 'utf8');
fs.writeFileSync(path.join(MATCH_CT, 'f9-only-b.jsonl'), claudeSessionAt(SID9B, [
  { ts: '2026-10-21T02:00:02.000Z', titles: [memB.title] },
]), 'utf8');

// F10：旧块晚于尝试 2 小时，必须拒绝；fork 首行是子会话，却带着更早的父块，也必须拒绝。
fs.writeFileSync(path.join(MATCH_CT, 'f10-old.jsonl'), claudeSessionAt(SID10_OLD, [
  { ts: '2026-10-21T01:00:00.000Z', titles: [memA.title] },
]), 'utf8');
fs.writeFileSync(path.join(MATCH_CT, 'f10-fork.jsonl'), claudeSessionAt(SID10_FORK, [
  { ts: '2026-10-21T01:00:00.000Z', titles: [memA.title], sessionId: SID10_FORK },
]), 'utf8');
// 尝试比块早 300 秒：严格「尝试在块之前」满足，但超过 120 秒窗口，也不能确认。
fs.writeFileSync(path.join(MATCH_CT, 'f10-stale-batch.jsonl'), claudeSessionAt(SID10_STALE, [
  { ts: '2026-10-21T04:05:00.000Z', titles: [memA.title] },
]), 'utf8');
fs.writeFileSync(path.join(MATCH_XT, 'f10-two-metas.jsonl'),
  codexTwoMetaSession(SID10_PARENT, SID10_CHILD, '2026-10-21T05:00:01.000Z'), 'utf8');

// F11：两条不同 id、同一标题进入同一批，块里只出现一次标题，只能确认一条。
const sameTitle = '同名合成记忆';
const same1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const same2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
fs.appendFileSync(path.join(MATCH_HOME, 'log', 'claude.jsonl'), [
  { id: same1, ts: '2026-10-21T00:00:00.000Z', agent: 'claude', type: 'note', title: sameTitle, text: '同名合成正文甲', tags: [] },
  { id: same2, ts: '2026-10-21T00:00:00.000Z', agent: 'claude', type: 'note', title: sameTitle, text: '同名合成正文乙', tags: [] },
].map((row) => `\n${JSON.stringify(row)}\n`).join(''), 'utf8');
fs.writeFileSync(path.join(MATCH_CT, 'f11-same-title.jsonl'), claudeSessionAt(SID11, [
  { ts: '2026-10-21T06:00:02.000Z', titles: [sameTitle] },
]), 'utf8');

appendSignals('claude', [
  batchAttempt(SID9, memA.id, '2026-10-21T01:00:00.000Z', 1),
  batchAttempt(SID9, memB.id, '2026-10-21T02:00:00.000Z', 1),
  batchAttempt(SID9B, memA.id, '2026-10-21T01:00:00.000Z', 1),
  batchAttempt(SID9B, memB.id, '2026-10-21T02:00:00.000Z', 1),
  batchAttempt(SID10_OLD, memA.id, '2026-10-21T03:00:00.000Z', 1),
  batchAttempt(SID10_FORK, memA.id, '2026-10-21T03:00:00.000Z', 1),
  batchAttempt(SID10_STALE, memA.id, '2026-10-21T04:00:00.000Z', 1),
  batchAttempt(SID11, same1, '2026-10-21T06:00:00.000Z', 1),
  batchAttempt(SID11, same2, '2026-10-21T06:00:00.000Z', 2),
], MATCH_HOME);
appendSignals('codex', [
  batchAttempt(SID10_PARENT, memA.id, '2026-10-21T05:00:00.000Z', 1),
  batchAttempt(SID10_CHILD, memA.id, '2026-10-21T05:00:00.000Z', 1),
], MATCH_HOME);

const matchScribe = scribe({}, MATCH_HOME);
const matchConfirmed = allSignals(MATCH_HOME).filter((row) => row.kind === 'inject_confirmed');
const matchFor = (sid) => matchConfirmed.filter((row) => row.session === sid);
ok('F9 同会话 A/B 两块各确认一次；只有 B 的块时只确认 B',
  matchScribe.status === 0
  && matchFor(SID9).length === 2
  && matchFor(SID9).some((row) => row.memory === memA.id && row.attemptTs === '2026-10-21T01:00:00.000Z')
  && matchFor(SID9).some((row) => row.memory === memB.id && row.attemptTs === '2026-10-21T02:00:00.000Z')
  && matchFor(SID9B).length === 1 && matchFor(SID9B)[0].memory === memB.id,
  `scribe 退出 ${matchScribe.status}；A/B=${JSON.stringify(matchFor(SID9))}；onlyB=${JSON.stringify(matchFor(SID9B))}`);
ok('F10 超过 120 秒的旧块 / 陈旧批次、fork 的父块不确认；codex 取块之前最近的 session_meta',
  matchFor(SID10_OLD).length === 0 && matchFor(SID10_FORK).length === 0
  && matchFor(SID10_STALE).length === 0
  && matchFor(SID10_PARENT).length === 0
  && matchFor(SID10_CHILD).length === 1 && matchFor(SID10_CHILD)[0].memory === memA.id,
  `旧块=${matchFor(SID10_OLD).length}；fork=${matchFor(SID10_FORK).length}；`
  + `陈旧批=${matchFor(SID10_STALE).length}；codex 父/子=${matchFor(SID10_PARENT).length}/${JSON.stringify(matchFor(SID10_CHILD))}`);
ok('F11 同批两条同名记忆、块里只出现一次：只确认一条',
  matchFor(SID11).length === 1 && [same1, same2].includes(matchFor(SID11)[0].memory),
  `确认=${JSON.stringify(matchFor(SID11))}`);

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
  inject_confirmed: ['kind', 'session', 'memory', 'attemptTs', 'ts'],
};
const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const idRe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const memoryRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const badValues = [];
for (const row of all) {
  const keys = Object.keys(row).sort();
  const want = [...(allowedKeys[row.kind] || [])].sort();
  if (keys.join(',') !== want.join(',')) badValues.push(`keys:${keys.join(',')}`);
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === 'number') continue;
    if (typeof value !== 'string') { badValues.push(`${key}:${typeof value}`); continue; }
    if (value.length > 64 || /[\\/]/.test(value)) badValues.push(`${key}:${value}`);
    if ((key === 'ts' || key === 'attemptTs') && !isoRe.test(value)) badValues.push(`${key}:${value}`);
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
  { kind: 'inject_confirmed', session: 's1', memory: r1, attemptTs: '2026-10-20T01:00:00.000Z', ts: '2026-10-20T01:01:00.000Z' },
  { kind: 'inject_confirmed', session: 's2', memory: r1, attemptTs: '2026-10-20T02:00:00.000Z', ts: '2026-10-20T02:01:00.000Z' },
  { kind: 'inject_confirmed', session: 's4', memory: r2, attemptTs: '2026-10-20T04:00:00.000Z', ts: '2026-10-20T04:01:00.000Z' },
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
  && report.topAttemptMemories?.length === 2
  && report.topAttemptMemories[0].id === r1 && report.topAttemptMemories[0].count === 3 && report.topAttemptMemories[0].muted === false
  && report.topAttemptMemories[1].id === r2 && report.topAttemptMemories[1].count === 2 && report.topAttemptMemories[1].muted === false
  && report.timeRange.from === '2026-10-20T01:00:00.000Z' && report.timeRange.to === '2026-10-20T05:00:00.000Z'
  && report.badLines?.syntax === 0 && report.badLines?.fields === 0
  && /诊断/.test(report.note || ''),
  `退出 ${rp.status}；报告=${rp.out.trim().slice(0, 700)}${rp.err ? `；stderr=${rp.err.trim()}` : ''}`);

// ---------------------------------------------------------------- F13 report 输入校验与只读
const INVALID_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-flywheel-invalid-'));
const INVALID_SIGNALS = path.join(INVALID_HOME, 'signals');
const INVALID_PRESENCE = path.join(INVALID_HOME, 'presence');
fs.mkdirSync(INVALID_SIGNALS, { recursive: true });
fs.mkdirSync(path.join(INVALID_HOME, 'log'), { recursive: true });
fs.mkdirSync(INVALID_PRESENCE, { recursive: true });
fs.writeFileSync(path.join(INVALID_PRESENCE, 'claude.json'), JSON.stringify({
  agent: 'claude', cwd: '/tmp/synthetic', task: '只读验收', ts: '2026-10-20T00:00:00.000Z', pid: 1,
}), 'utf8');
const presenceSnapshot = () => fs.readdirSync(INVALID_PRESENCE).sort().map((name) => [
  name, read(path.join(INVALID_PRESENCE, name)), fs.statSync(path.join(INVALID_PRESENCE, name)).mtimeMs,
]);
const beforePresence = presenceSnapshot();
const invalidLines = [
  '{oops',
  JSON.stringify({ kind: 'inject_attempt', session: 's1', rr: 4.1, rank: 1, ts: '2026-10-20T01:00:00.000Z' }),
  JSON.stringify({ kind: 'inject_attempt', session: 's1', memory: '/tmp/path-style', rr: 4.1, rank: 1, ts: '2026-10-20T01:00:00.000Z' }),
  JSON.stringify({ kind: 'outcome', session: 's1', memory: r1, ts: '2026-10-20T01:00:00.000Z' }),
  JSON.stringify({ kind: 'inject_attempt', session: 's1', memory: r1, rr: 4.1, rank: 1, ts: '2026-10-20T01:00:00.000Z' }),
  JSON.stringify({ kind: 'inject_attempt', session: 's2', memory: r2, rr: 4.2, rank: 1, ts: '2026-10-20T02:00:00.000Z' }),
  JSON.stringify({ kind: 'inject_confirmed', session: 's1', memory: r1, attemptTs: '2026-10-20T01:00:00.000Z', ts: '2026-10-20T01:01:00.000Z' }),
  JSON.stringify({ kind: 'inject_confirmed', session: 's1', memory: r1, attemptTs: '2026-10-20T01:00:00.000Z', ts: '2026-10-20T01:02:00.000Z' }),
  JSON.stringify({ kind: 'inject_confirmed', session: 's2', memory: r2, attemptTs: '2026-10-20T03:00:00.000Z', ts: '2026-10-20T03:01:00.000Z' }),
];
fs.writeFileSync(path.join(INVALID_SIGNALS, 'claude.jsonl'), `${invalidLines.join('\n')}\n`, 'utf8');
const invalidReportRun = memo(['flywheel', '--report', '--json'], {}, INVALID_HOME);
let invalidReport = null;
try { invalidReport = JSON.parse(invalidReportRun.out.trim().split('\n').pop()); } catch { /* 下面按失败报 */ }
const afterPresence = presenceSnapshot();
ok('F13 report 过滤坏语法 / 坏字段 / 路径 memory / 无对应尝试确认，确认率 ≤ 1，且不碰 presence',
  invalidReportRun.status === 0 && invalidReport
  && invalidReport.attempts === 2 && invalidReport.confirmed === 1
  && invalidReport.confirmationRate === 0.5
  && invalidReport.badLines?.syntax === 1 && invalidReport.badLines?.fields === 3
  && JSON.stringify(beforePresence) === JSON.stringify(afterPresence),
  `退出=${invalidReportRun.status}；报告=${JSON.stringify(invalidReport)}；`
  + `presence 未变=${JSON.stringify(beforePresence) === JSON.stringify(afterPresence)}`);

// ---------------------------------------------------------------- F14 尝试注入榜单 + 静音标记 + 保持只读
const ATTEMPT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-flywheel-attempts-'));
fs.mkdirSync(path.join(ATTEMPT_HOME, 'signals'), { recursive: true });
fs.mkdirSync(path.join(ATTEMPT_HOME, 'log'), { recursive: true });
fs.mkdirSync(path.join(ATTEMPT_HOME, 'presence'), { recursive: true });
const rNoise = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
fs.writeFileSync(path.join(ATTEMPT_HOME, 'log', 'claude.jsonl'), [
  { id: r1, ts: '2026-10-19T00:00:00.000Z', agent: 'claude', type: 'note', title: '高频确认记忆', text: '用于验证确认榜单保持不变', tags: [] },
  { id: r2, ts: '2026-10-19T00:00:00.000Z', agent: 'claude', type: 'note', title: '低频未确认记忆', text: '用于验证尝试榜单排序', tags: [] },
  { id: rNoise, ts: '2026-10-19T00:00:00.000Z', agent: 'claude', type: 'note', title: '高频误注入噪声记忆', text: '尝试次数最多但确认较少', tags: [] },
].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
appendSignals('claude', [
  { kind: 'inject_attempt', session: 'a1', memory: rNoise, rr: 4.5, rank: 1, ts: '2026-10-20T01:00:00.000Z' },
  { kind: 'inject_attempt', session: 'a2', memory: rNoise, rr: 4.4, rank: 1, ts: '2026-10-20T02:00:00.000Z' },
  { kind: 'inject_attempt', session: 'a3', memory: rNoise, rr: 4.3, rank: 1, ts: '2026-10-20T03:00:00.000Z' },
  { kind: 'inject_attempt', session: 'a4', memory: rNoise, rr: 4.2, rank: 1, ts: '2026-10-20T04:00:00.000Z' },
  { kind: 'inject_attempt', session: 'a5', memory: r1, rr: 4.1, rank: 1, ts: '2026-10-20T05:00:00.000Z' },
  { kind: 'inject_attempt', session: 'a6', memory: r1, rr: 4.0, rank: 1, ts: '2026-10-20T06:00:00.000Z' },
  { kind: 'inject_attempt', session: 'a7', memory: r1, rr: 3.9, rank: 1, ts: '2026-10-20T07:00:00.000Z' },
  { kind: 'inject_attempt', session: 'a8', memory: r2, rr: 3.8, rank: 1, ts: '2026-10-20T08:00:00.000Z' },
  { kind: 'inject_confirmed', session: 'a1', memory: rNoise, attemptTs: '2026-10-20T01:00:00.000Z', ts: '2026-10-20T01:01:00.000Z' },
  { kind: 'inject_confirmed', session: 'a5', memory: r1, attemptTs: '2026-10-20T05:00:00.000Z', ts: '2026-10-20T05:01:00.000Z' },
  { kind: 'inject_confirmed', session: 'a6', memory: r1, attemptTs: '2026-10-20T06:00:00.000Z', ts: '2026-10-20T06:01:00.000Z' },
], ATTEMPT_HOME);
const muteNoise = memo(['mute', rNoise], {}, ATTEMPT_HOME);
const snapshotTree = (dir) => {
  if (!fs.existsSync(dir)) return null;
  const entries = [];
  const walk = (cur, relBase) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        entries.push({ type: 'dir', rel });
        walk(full, rel);
      } else {
        entries.push({ type: 'file', rel, content: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(dir, '');
  return JSON.stringify(entries);
};
const snapBefore = snapshotTree(ATTEMPT_HOME);
const f14JsonRun = memo(['flywheel', '--report', '--json'], {}, ATTEMPT_HOME);
const snapAfterJson = snapshotTree(ATTEMPT_HOME);
const f14TextRun = memo(['flywheel', '--report'], {}, ATTEMPT_HOME);
const snapAfterText = snapshotTree(ATTEMPT_HOME);
let f14Json = null;
try { f14Json = JSON.parse(f14JsonRun.out.trim().split('\n').pop()); } catch { /* 下面按失败报 */ }
const f14TextLines = f14TextRun.out.split(/\r?\n/);
const confirmedHeaderIdx = f14TextLines.indexOf('确认注入最多的记忆：');
const attemptHeaderIdx = f14TextLines.indexOf('尝试注入条次最多的记忆：');
const confirmedSection = confirmedHeaderIdx >= 0 && attemptHeaderIdx > confirmedHeaderIdx
  ? f14TextLines.slice(confirmedHeaderIdx + 1, attemptHeaderIdx).filter((l) => l.trim())
  : [];
const attemptSection = attemptHeaderIdx >= 0
  ? f14TextLines.slice(attemptHeaderIdx + 1).filter((l) => l.trim())
  : [];
ok('F14 report 新增尝试注入条次最多的记忆榜单（标静音状态，不改确认榜单且保持只读）',
  muteNoise.status === 0 && f14JsonRun.status === 0 && f14TextRun.status === 0 && f14Json
  && f14Json.topMemories.length === 2
  && f14Json.topMemories[0].id === r1 && f14Json.topMemories[0].count === 2
  && f14Json.topMemories[1].id === rNoise && f14Json.topMemories[1].count === 1
  && f14Json.topAttemptMemories.length === 3
  && f14Json.topAttemptMemories[0].id === rNoise && f14Json.topAttemptMemories[0].count === 4 && f14Json.topAttemptMemories[0].muted === true
  && f14Json.topAttemptMemories[1].id === r1 && f14Json.topAttemptMemories[1].count === 3 && f14Json.topAttemptMemories[1].muted === false
  && f14Json.topAttemptMemories[2].id === r2 && f14Json.topAttemptMemories[2].count === 1 && f14Json.topAttemptMemories[2].muted === false
  && confirmedSection.length === 2
  && confirmedSection[0].startsWith(`  1. ${r1}`) && confirmedSection[0].includes('2 次')
  && confirmedSection[1].startsWith(`  2. ${rNoise}`) && confirmedSection[1].includes('1 次')
  && attemptSection.length === 3
  && attemptSection[0].startsWith(`  1. ${rNoise}`) && attemptSection[0].includes('4 次') && attemptSection[0].includes('[已静音]')
  && attemptSection[1].startsWith(`  2. ${r1}`) && attemptSection[1].includes('3 次') && !attemptSection[1].includes('[已静音]')
  && attemptSection[2].startsWith(`  3. ${r2}`) && attemptSection[2].includes('1 次') && !attemptSection[2].includes('[已静音]')
  && !fs.existsSync(path.join(ATTEMPT_HOME, 'auto.log'))
  && snapBefore === snapAfterJson && snapBefore === snapAfterText,
  `mute=${muteNoise.status} confirmed=${confirmedSection.length} attempts=${attemptSection.length} ro=${snapBefore === snapAfterJson && snapBefore === snapAfterText}`);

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
  fs.rmSync(MATCH_HOME, { recursive: true, force: true });
  fs.rmSync(INVALID_HOME, { recursive: true, force: true });
  fs.rmSync(ATTEMPT_HOME, { recursive: true, force: true });
  fs.rmSync(F8_HOME, { recursive: true, force: true });
  fs.rmSync(F12_HOME, { recursive: true, force: true });
  for (const home of f12BadHomes) fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(cmpA.home, { recursive: true, force: true });
  fs.rmSync(cmpB.home, { recursive: true, force: true });
} else {
  console.log(`测试数据目录（未删，可查看）：${HOME}`);
}
process.exit(results.every((r) => r.pass) ? 0 : 1);
