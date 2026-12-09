// 仓库交接点（lib/handoff.mjs + review 里 kind=handoff 那一路 + memo recall --facts + recall-hook）的验收。
// 真实 CLI + 临时 AGENTMEM_HOME + 桩模型；修改历史的来源指到临时目录（文件清单从那里的索引来）。
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const HOOK = path.join(REPO, 'bin', 'recall-hook.mjs');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-handoff-'));
const CT = path.join(HOME, 'ct');
const XT = path.join(HOME, 'xt');
const PROJ = path.join(HOME, 'proj');            // 假的 git 仓库：会话的 cwd 在它下面
const STUB = path.join(HOME, 'stub.mjs');
const MODE = path.join(HOME, 'mode.txt');
const CALLS = path.join(HOME, 'calls.log');
for (const d of [CT, XT, path.join(PROJ, '.git'), path.join(PROJ, 'src')]) fs.mkdirSync(d, { recursive: true });

const results = [];
const ok = (n, pass, detail) => { results.push({ n, pass }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${n}\n      ${detail}`); };

fs.writeFileSync(STUB, `
import fs from 'node:fs';
const who = process.argv[2];
const input = fs.readFileSync(0, 'utf8');
const mode = fs.readFileSync(${JSON.stringify(MODE)}, 'utf8').trim();
const kind = input.includes('【待审交接点】') ? 'handoff-review' : input.includes('你是交接记录员') ? 'handoff'
  : input.includes('【待审记忆】') ? 'review' : 'scribe';
fs.appendFileSync(${JSON.stringify(CALLS)}, who + ' ' + kind + '\\n');
fs.appendFileSync(${JSON.stringify(HOME)} + '/all-' + kind + '.txt', input + '\\n=====\\n', 'utf8');
if (kind === 'handoff' && mode === 'crash-handoff') { process.stderr.write('交接那次炸了\\n'); process.exit(1); }
if (kind === 'handoff') fs.appendFileSync(${JSON.stringify(HOME)} + '/handoff-times.txt', Date.now() + '\\n');
const w = input.split('【会话片段】').pop() || '';
const ask = ((input.split('【这一段的第一条请求】')[1] || '').split('【')[0] || '').trim().slice(0, 30);
if (kind === 'handoff') {
  if (mode === 'skip') { process.stdout.write(JSON.stringify({ skip: true }) + '\\n'); process.exit(0); }
  if (mode === 'stuck') { process.stdout.write(JSON.stringify({ done: '', open: '迁移脚本在生产库上跑不过，卡在外键约束', next: '先在副本库上复现', quotes: [w.trim().slice(0, 40)] }) + '\\n'); process.exit(0); }
  process.stdout.write('想一想……\\n' + JSON.stringify({
    done: '本段处理了「' + ask + '」，改动已落盘、验收已重跑。', open: '边界情况还没测', next: '补边界情况的测试',
    quotes: mode === 'fake' ? ['这句话原文里根本没有，是编出来充当证据的一句话。'] : [w.trim().slice(0, 40)],
  }) + '\\n');
} else if (kind === 'handoff-review') {
  if (mode === 'badverdict') { process.stdout.write('{}\\n'); process.exit(0); }
  if (mode === 'review-fail-once' && !fs.existsSync(${JSON.stringify(HOME)} + '/review-failed-once')) {
    fs.writeFileSync(${JSON.stringify(HOME)} + '/review-failed-once', ''); process.stderr.write('审核那次炸了\\n'); process.exit(7);
  }
  process.stdout.write(JSON.stringify({ accept: mode !== 'reject', reason: mode === 'reject' ? '已做里写了摘段里没有的结论' : '忠实' }) + '\\n');
} else if (kind === 'review') {
  process.stdout.write(JSON.stringify({ accept: true, reason: 'ok' }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ worth: false, type: '', title: '', text: '', quotes: [] }) + '\\n');
}
`, 'utf8');
fs.writeFileSync(MODE, 'accept', 'utf8');
process.env.AGENTMEM_RUNNER_EXEC = JSON.stringify({ claude: ['node', STUB, 'claude'], codex: ['node', STUB, 'codex'], deepseek: ['node', STUB, 'dsh'] });
fs.writeFileSync(path.join(HOME, 'scribes.json'), JSON.stringify({
  claude: { model: 'stub', format: 'claude', transcripts: [path.join(CT, '*.jsonl')], runner: 'claude' },
  codex: { model: 'stub', format: 'codex', transcripts: [path.join(XT, '*.jsonl')], runner: 'codex' },
  dsh: { model: 'stub', format: 'dsh', transcripts: [path.join(HOME, 'dt', '*.json')], runner: 'deepseek' },
}, null, 2));
const ENV = {
  ...process.env, AGENTMEM_HOME: HOME, AGENTMEM_AGENT: 'claude', AGENTMEM_MODEL_CACHE: process.env.AGENTMEM_MODEL_CACHE || path.join(os.homedir(), '.agentmem', 'model-cache'),
  AGENTMEM_HISTORY_SOURCES: JSON.stringify({ claude: [CT], codex: [XT] }),
};
const memo = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...ENV, ...extra }, encoding: 'utf8', cwd: REPO });
  return { out: String(r.stdout), err: String(r.stderr), code: r.status };
};
// 直接截获 hook 传给 memo recall 的参数：只看 recall.log 不能证明用户的字面标签真的进了检索。
// 预加载脚本对 hook 和它拉起的 CLI 都生效，所以按 argv 认准 memo.mjs recall，排除 --facts 那一路。
const QUERY_LOG = path.join(HOME, 'queries.jsonl');
const QUERY_HOOK = path.join(HOME, 'capture-query.cjs');
fs.writeFileSync(QUERY_HOOK, [
  "const fs = require('node:fs');",
  'const a = process.argv;',
  "if (a[1] && a[1].endsWith('memo.mjs') && a[2] === 'recall' && !a.includes('--facts')) {",
  "  fs.appendFileSync(process.env.AGENTMEM_QUERY_LOG, JSON.stringify(a.slice(2)) + String.fromCharCode(10), 'utf8');",
  '}',
].join('\n'), 'utf8');
const HOOK_ENV = {
  ...ENV,
  AGENTMEM_QUERY_LOG: QUERY_LOG,
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${QUERY_HOOK.replace(/\\/g, '/')}`].filter(Boolean).join(' '),
};
// 跑真实 hook 子进程；input 是宿主交给 UserPromptSubmit 的整条 payload，extra 只给个别用例补环境。
// 返回 stdout 原文。查询参数由上面的预加载脚本截获，测试不改生产 hook 的检索入口。
const hook = (input, extra = {}) => {
  const r = spawnSync(process.execPath, [HOOK], { env: { ...HOOK_ENV, ...extra }, input: JSON.stringify(input), encoding: 'utf8', cwd: REPO });
  return String(r.stdout);
};
// 每条记录是 memo.mjs 的 argv.slice(2)，[1] 才是真正传给检索的查询词。
const queries = () => { try { return fs.readFileSync(QUERY_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
// 清掉上一个用例截获的查询，避免把旧调用算进当前断言。
const resetQueries = () => fs.rmSync(QUERY_LOG, { force: true });
// 取最近一次查询；本次没有发起召回时返回空串。
const lastQuery = () => { const q = queries(); return q.length ? q[q.length - 1][1] : ''; };
const calls = () => { try { return fs.readFileSync(CALLS, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const reset = () => fs.rmSync(CALLS, { force: true });
const pend = () => { try { return fs.readdirSync(path.join(HOME, 'pending')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(HOME, 'pending', f), 'utf8'))); } catch { return []; } };
const ho = () => pend().filter((c) => c.kind === 'handoff');
const rejs = () => { try { return fs.readdirSync(path.join(HOME, 'rejected')).map((f) => JSON.parse(fs.readFileSync(path.join(HOME, 'rejected', f), 'utf8'))); } catch { return []; } };
const factsOf = (a) => { try { return fs.readFileSync(path.join(HOME, 'facts', `${a}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const mark = () => JSON.parse(fs.readFileSync(path.join(HOME, 'handoffmark.json'), 'utf8'));
const age = (f, hours) => { const t = new Date(Date.now() - hours * 3600 * 1000); fs.utimesSync(f, t, t); };
const clearPend = () => fs.rmSync(path.join(HOME, 'pending'), { recursive: true, force: true });

const FILLER = '我先复现了一下，然后逐个排查了调用链上的几个位置，确认问题不在参数解析那一层，而是在进程的输入端。'
  + '改完之后重新跑了一遍，现象消失，边界情况也一并试过了，最后重跑了整套验收，确认没有把别的地方碰坏。'
  + '顺带把相邻的两处同型写法也核对过，确认它们走的不是同一条路径，因此不受影响；另外补了一条断言把这个行为钉住，先看到它红了再改实现。';
let n = 0;
// 一轮 claude 对话：请求 + 很长的回答（超过 1000 字）+ 一次 Edit 和它的结果
const claudeTurn = (sid, ask, file, { long = true } = {}) => {
  n += 1;
  const id = `toolu_${n}`;
  const t = new Date().toISOString();
  return [
    { type: 'user', sessionId: sid, timestamp: t, cwd: PROJ, origin: { kind: 'human' }, message: { role: 'user', content: ask } },
    { type: 'assistant', sessionId: sid, timestamp: t, cwd: PROJ, message: { role: 'assistant', content: [
      { type: 'text', text: `好的。${long ? FILLER.repeat(10) : '好。'}` },
      ...(file ? [{ type: 'tool_use', id, name: 'Edit', input: { file_path: path.join(PROJ, 'src', file), old_string: 'a', new_string: 'b' } }] : [])] } },
    ...(file ? [{ type: 'user', sessionId: sid, timestamp: t, cwd: PROJ, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: false }] } }] : []),
  ].map((r) => JSON.stringify(r)).join('\n') + '\n';
};
const CF = path.join(CT, 'hs1.jsonl');

// ---- H1 第一次运行：已有的会话从当前末尾算，不回填历史
fs.writeFileSync(CF, claudeTurn('HS1', '历史上的工作：修复旧问题', 'old.ts'));
age(CF, 5);
const h1 = memo(['handoff', '--scan']);
ok('H1 第一次运行：记下上线时刻，已有会话从末尾算，一条都不回填', /第一次运行/.test(h1.out) && ho().length === 0 && mark().since > 0 && mark().files[CF].end > 0,
  h1.out.trim());

// ---- H2 会话还在动（刚追加、没停够 2 小时）：不写
fs.appendFileSync(CF, claudeTurn('HS1', '修复缓存击穿 token=SECRETHO1', 'b.ts'));
reset();
memo(['history', '--scan']);
memo(['handoff', '--scan']);
ok('H2 会话还在动：不写交接点、水位不动', ho().length === 0 && calls().length === 0, `调用 ${JSON.stringify(calls())}`);

// ---- H3 停了 3 小时：写一条；文件清单来自修改历史、结果是成功；仓库在采集时算好
age(CF, 3);
reset();
const h3 = memo(['handoff', '--scan']);
const c3 = ho()[0] || {};
ok('H3 停够 2 小时：写一条交接点；单独一次调用；引证按位置摘原文；文件清单来自修改历史（带结果）；仓库是 cwd 所在的 git 根',
  ho().length === 1 && calls().join(',') === 'claude handoff' && c3.quoteFormat === 'source-span-v4' && /修复缓存击穿/.test(c3.done)
  && (c3.files || []).some((f) => f.path.endsWith('b.ts') && f.status === 'ok') && !(c3.files || []).some((f) => f.path.endsWith('old.ts'))
  && c3.repo === PROJ && c3.session === 'HS1' && c3.open && c3.next,
  `${h3.out.trim().split('\n').pop()}；files ${JSON.stringify(c3.files)}`);

// ---- H4 再扫一遍：水位已过，不重复
reset();
memo(['handoff', '--scan']);
ok('H4 再扫一遍：不重复写', ho().length === 1 && calls().length === 0, `调用 ${JSON.stringify(calls())}`);

// ---- H5 停了但新内容太短（不到 1000 字）：不写、水位不动，等后面攒上来
const end5 = mark().files[CF].end;
fs.appendFileSync(CF, claudeTurn('HS1', '小问题', null, { long: false }));
age(CF, 3);
reset();
const h5 = memo(['handoff', '--scan']);
// 太短的这个样子看过了：计时器不能对着它反复回来（--due 不再算它）
// （H3 那条交接点还在待审，待审的也算到期 —— 先挪开再看，只看会话文件这一边）
fs.renameSync(path.join(HOME, 'pending'), path.join(HOME, 'pending.aside'));
const due5 = memo(['handoff', '--due']).out;
fs.renameSync(path.join(HOME, 'pending.aside'), path.join(HOME, 'pending'));
ok('H5 新内容太短：不写、不叫模型、水位不动；这个样子看过了，不再算到期', ho().length === 1 && calls().length === 0 && mark().files[CF].end === end5 && /太短还在等的 1 段/.test(h5.out)
  && /没有等着到期的会话/.test(due5), `${h5.out.trim()}；--due ${due5.trim()}`);

// ---- H6 --now：不等两小时
fs.appendFileSync(CF, claudeTurn('HS1', '修复日志乱码', 'c.ts'));
reset();
memo(['handoff', '--now']);
ok('H6 --now：会话还在动也立刻写', ho().length === 2 && ho().some((c) => /小问题|修复日志乱码/.test(c.done)), `pending ${ho().length}`);
clearPend();

// ---- H7 上线之后新建的会话：从头算
const CF2 = path.join(CT, 'hs2.jsonl');
fs.writeFileSync(CF2, claudeTurn('HS2', '新会话：加上重试逻辑', 'd.ts'));
age(CF2, 3);
reset();
memo(['handoff', '--scan']);
ok('H7 上线之后新建的会话：从头算，第一段就写', ho().some((c) => c.session === 'HS2' && /加上重试逻辑/.test(c.done)), `pending ${JSON.stringify(ho().map((c) => c.session))}`);
clearPend();

// ---- H8 codex：子会话跳过；主会话单独一次调用、交给 codex 那一家的模型
const MAIN = path.join(XT, 'rollout-2026-10-20T00-00-00-01cccccc-0000-7000-8000-000000000001.jsonl');
const CHILD = path.join(XT, 'rollout-2026-10-20T00-00-01-01cccccc-0000-7000-8000-000000000002.jsonl');
const cx = (id, child, ask) => [
  { timestamp: new Date().toISOString(), type: 'session_meta', payload: { id, cwd: PROJ, source: child ? { subagent: { thread_spawn: { parent_thread_id: 'P' } } } : 'exec' } },
  { timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: ask }] } },
  { timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'agent_message', content: [{ type: 'input_text', text: `明白了。${FILLER.repeat(10)}` }] } },
].map((r) => JSON.stringify(r)).join('\n') + '\n';
fs.writeFileSync(MAIN, cx('01cccccc-0000-7000-8000-000000000001', false, '复核第二十二轮'));
fs.writeFileSync(CHILD, cx('01cccccc-0000-7000-8000-000000000002', true, '子会话的委派任务'));
age(MAIN, 3); age(CHILD, 3);
reset();
memo(['handoff', '--scan']);
ok('H8 codex：子会话不写（父会话那边有交接）；主会话交给 codex 那一家的模型', ho().length === 1 && ho()[0].agent === 'codex' && calls().join(',') === 'codex handoff'
  && mark().files[CHILD].end > 0, `调用 ${JSON.stringify(calls())}`);
clearPend();

// ---- H8b dsh：会话摘要（projcache）的轮次概要被截短，门槛单独放低到 300 字；会话 id 取文件名、cwd 取摘要里记的
const DT = path.join(HOME, 'dt');
fs.mkdirSync(DT, { recursive: true });
const DSHF = path.join(DT, 'session-0dddd000-0000-4000-8000-000000000001.json');
// 真实 dsh 的回答概要大约 120 字一轮：夹具也按这个长度给，补一句和本轮相关的收尾
const turn = (i, p, r) => ({ turn: i, seq: i * 10, prompt: p, response: `${r}这一轮的改动已经提交到工作区，相关的单元测试也一并跑过、结果记在会话里。` });
fs.writeFileSync(DSHF, JSON.stringify({ version: 7, record: {
  identity: { cwd: PROJ },
  rows: {
    titleInput: { val: { first: { text: '把 dsh 的登录流程改成 OAuth，并补上回调地址的校验' } } },
    turnOutline: { val: { turns: [
      turn(1, '把 dsh 的登录流程改成 OAuth', '已改成 OAuth：新增回调路由、校验 state 参数，旧的密码登录保留为备用入口，单元测试通过。'),
      turn(2, '回调地址也校验一下', '回调地址加了白名单校验，非白名单直接拒绝；白名单从配置文件读，改配置不用重启进程。'),
      turn(3, '登录失败的提示太笼统了，改清楚', '失败提示按原因分成三种：回调地址不在白名单、state 不匹配、上游返回错误，各自带上可以照着做的下一步。'),
      turn(4, '刷新令牌呢', '刷新令牌的过期处理还没做：现在过期后会直接报未登录，要补自动刷新和刷新失败时的重新登录，下一步先写这块的测试。'),
    ] } },
    turnBoundary: { val: { openTurnStartSeq: null } },
    sessionStats: { val: { toolMs: 1200 } },
  },
} }));
age(DSHF, 3);
reset();
memo(['handoff', '--scan']);
const d8 = ho().find((c) => c.agent === 'dsh') || {};
ok('H8b dsh：概要被截短的会话（约 300 多字）照样写；会话 id 取文件名、cwd 取摘要里记的、仓库按它算', d8.session === 'session-0dddd000-0000-4000-8000-000000000001'
  && d8.repo === PROJ && calls().join(',') === 'dsh handoff', `调用 ${JSON.stringify(calls())}；session ${d8.session}`);
clearPend();

// ---- H9 模型判为闲聊：不写、水位推进
fs.writeFileSync(MODE, 'skip');
fs.appendFileSync(CF2, claudeTurn('HS2', '随便聊聊', null));
age(CF2, 3);
const end9 = mark().files[CF2].end;
const h9 = memo(['handoff', '--scan']);
ok('H9 判为闲聊：不写、水位推进', ho().length === 0 && mark().files[CF2].end > end9 && /判为闲聊 1 段/.test(h9.out), h9.out.trim());

// ---- H10 引证是编的：重问一次，还对不上就留档 script:quote、水位推进
fs.writeFileSync(MODE, 'fake');
fs.appendFileSync(CF2, claudeTurn('HS2', '换个端口', 'e.ts'));
age(CF2, 3);
reset();
memo(['handoff', '--scan']);
ok('H10 引证编造：重问一次（共 2 次调用），还对不上就留档、不发布', calls().join(',') === 'claude handoff,claude handoff' && ho().length === 0
  && rejs().some((x) => x.kind === 'handoff' && x.rejectedBy === 'script:quote'), `调用 ${JSON.stringify(calls())}`);

// ---- H11 模型挂了：水位不动；恢复后写一条
fs.writeFileSync(MODE, 'crash-handoff');
fs.appendFileSync(CF2, claudeTurn('HS2', '加超时控制', 'f.ts'));
age(CF2, 3);
const end11 = mark().files[CF2].end;
memo(['handoff', '--scan']);
const mid11 = mark().files[CF2].end;
fs.writeFileSync(MODE, 'accept');
memo(['handoff', '--scan']);
ok('H11 模型挂了：水位不动；恢复后这一段写一条', mid11 === end11 && ho().filter((c) => /加超时控制/.test(c.done)).length === 1, `失败后水位 ${mid11}/${end11}`);
clearPend();

// ---- H12 存完水位、改名之前被杀：下一轮补发布、恰好一条
fs.appendFileSync(CF2, claudeTurn('HS2', '修复死锁', 'g.ts'));
age(CF2, 3);
memo(['handoff', '--scan'], { AGENTMEM_FAILPOINT: 'handoff-after-mark' });
const staged = fs.readdirSync(path.join(HOME, 'pending')).filter((f) => f.endsWith('.json.htmp')).length;
memo(['handoff', '--scan']);
ok('H12 改名前被杀：暂存的交接点下一轮补发布、恰好一条', staged === 1 && ho().filter((c) => /修复死锁/.test(c.done)).length === 1, `暂存 ${staged}；补发布后 ${ho().length}`);
clearPend();

// ---- H13 审核：claude 的交给 codex 审；通过的进 facts/（进库时脱敏）；recall --facts 按仓库查得到，带覆盖情况
fs.appendFileSync(CF, claudeTurn('HS1', 'token=SECRETHO2 修复缓存雪崩', 'h.ts'));
age(CF, 3);
memo(['history', '--scan']);
memo(['handoff', '--scan']);
reset();
memo(['review']);
const q13 = memo(['recall', '--facts', '--repo', PROJ]).out;
const f13 = fs.readFileSync(path.join(HOME, 'facts', 'claude.jsonl'), 'utf8');
ok('H13 审核：claude 的交接点交给 codex 审，通过的进 facts/；审核时看原文、进库时脱敏；recall --facts 三栏 + 动过的文件 + 覆盖情况',
  calls().includes('codex handoff-review') && factsOf('claude').length === 1 && !f13.includes('SECRETHO2') && /\[REDACTED\]/.test(f13)
  && fs.readFileSync(path.join(HOME, 'all-handoff-review.txt'), 'utf8').includes('SECRETHO2')
  && /已做：.*修复缓存雪崩/.test(q13) && /没做完：/.test(q13) && /下一步：/.test(q13) && /动过：.*h\.ts（edit，成功）/.test(q13) && /采集从 .* 起启用/.test(q13) && /全库另有 0 条交接点在等审核/.test(q13),
  `调用 ${JSON.stringify(calls())}；查询：${q13.split('\n').slice(0, 3).join(' | ')}`);

// ---- H13b 写进 facts/ 之后、删候选之前被杀：下一轮认出已有结论、只清理，不重复写
fs.appendFileSync(CF, claudeTurn('HS1', '修复线程池耗尽', 'j.ts'));
age(CF, 3);
memo(['handoff', '--scan']);
memo(['review'], { AGENTMEM_FAILPOINT: 'review-after-commit' });
const mid13b = factsOf('claude').filter((r) => /修复线程池耗尽/.test(r.done)).length;
const r13b = memo(['review']);
ok('H13b 写进 facts/ 后、删候选前被杀：下一轮只清理、不重复写', mid13b === 1 && factsOf('claude').filter((r) => /修复线程池耗尽/.test(r.done)).length === 1
  && ho().length === 0 && /清理/.test(r13b.out), `被杀后 facts ${mid13b} 条；${r13b.out.trim().split('\n').pop()}`);

// ---- H14 驳回：按 id 留档，查不到
fs.writeFileSync(MODE, 'reject');
fs.appendFileSync(CF, claudeTurn('HS1', '修复连接泄漏', 'i.ts'));
age(CF, 3);
memo(['handoff', '--scan']);
memo(['review']);
fs.writeFileSync(MODE, 'accept');
ok('H14 审核者驳回：按 id 留档、不进 facts/', rejs().some((x) => x.kind === 'handoff' && x.rejectedBy === 'codex' && /修复连接泄漏/.test(x.done))
  && factsOf('claude').length === 2 && !/修复连接泄漏/.test(memo(['recall', '--facts', '--repo', PROJ]).out), `facts ${factsOf('claude').length}`);

// ---- H15 hook：「继续」这种短提示也附交接点；同一会话只附一次；没有交接意图的不附
const k1 = hook({ prompt: '继续', session_id: 'hook-s1', cwd: PROJ });
const k2 = hook({ prompt: '继续', session_id: 'hook-s1', cwd: PROJ });
const k3 = hook({ prompt: '帮我写一个稳定的排序函数，并给出时间复杂度', session_id: 'hook-s2', cwd: PROJ });
// 同一个会话里经验召回先用掉了它那一次，之后说「继续」照样要附交接点（两边的标记分开）
const k5 = hook({ prompt: '继续', session_id: 'hook-s2', cwd: PROJ });
ok('H15 hook：「继续」两个字也附上最近的交接点；同一会话只附一次；没有交接意图的不附；经验召回用掉的标记不占交接点的',
  /【最近进展/.test(k1) && /修复线程池耗尽/.test(k1) && !k1.includes('SECRETHO2')   // 同一会话只取最新那条
  && !/【最近进展/.test(k2) && !/【最近进展/.test(k3) && /【最近进展/.test(k5),
  `第一次 ${k1.length} 字；第二次 ${k2.length} 字；无意图 ${k3.length} 字；经验召回之后说继续 ${k5.length} 字`);

// ---- H16 forget：之后查不到、hook 也不附
memo(['forget', factsOf('claude')[0].id, '--reason', '记错了']);
const q16 = memo(['recall', '--facts', '--repo', PROJ]).out;
const k4 = hook({ prompt: '上次做到哪了', session_id: 'hook-s3', cwd: PROJ });
ok('H16 forget 之后：recall --facts 查不到、hook 也不附', !/修复缓存雪崩/.test(q16) && !/修复缓存雪崩/.test(k4), q16.split('\n')[0]);

// ======================================================================== 交接点复核第二稿之后补的
const runTimer = (extra = {}) => new Promise((resolve) => {
  const t0 = Date.now();
  const p = spawn(process.execPath, [path.join(REPO, 'bin', 'handoff-timer.mjs'), '--home', HOME], {
    env: { ...ENV, AGENTMEM_TIMER_POLL_MS: '300', AGENTMEM_TIMER_GAP_MS: '500', ...extra }, stdio: 'ignore',
  });
  const kill = setTimeout(() => p.kill(), 180000);
  p.on('exit', (code) => { clearTimeout(kill); resolve({ code, ms: Date.now() - t0 }); });
});
const almostDue = (f, secs) => { const t = new Date(Date.now() - 2 * 3600 * 1000 + secs * 1000); fs.utimesSync(f, t, t); };
const autoLog = () => { try { return fs.readFileSync(path.join(HOME, 'auto.log'), 'utf8'); } catch { return ''; } };

// ---- H17 到期计时器（复核 B）：最后一次扫描时还没停够 2 小时，之后再没有任何事件 —— 到点也要写；同一个会话停两次写两条
fs.writeFileSync(MODE, 'accept');
clearPend();
memo(['scribe', '--init']);   // auto 在 scribe 没建过水位时整轮跳过（免得回溯全部历史）；真实环境早就建过
const CF3 = path.join(CT, 'hs3.jsonl');
fs.writeFileSync(CF3, claudeTurn('HS3', '把导出功能改成流式写出', 'e.ts'));
almostDue(CF3, 3);                                   // 再过 3 秒停够 2 小时
memo(['history', '--scan']);
memo(['handoff', '--scan']);                         // 这一刻还没停够：不写
const due17 = memo(['handoff', '--due']).out;
const before17 = ho().filter((c) => c.session === 'HS3').length + factsOf('claude').filter((r) => r.session === 'HS3').length;
const t17 = await runTimer();
const first17 = factsOf('claude').filter((r) => r.session === 'HS3').length;
// 同一个会话接着干、又停了：计时器再回来写第二条
fs.appendFileSync(CF3, claudeTurn('HS3', '流式写出加上断点续传', 'f.ts'));
almostDue(CF3, 2);
const t17b = await runTimer();
const hs3 = factsOf('claude').filter((r) => r.session === 'HS3');
ok('H17 到期计时器：没有新事件也会在停够 2 小时那一刻回来写交接点（经 auto 审过进 facts）；同一个会话停两次写两条；没有要等的就退出',
  /"inMs":\d+/.test(due17) && before17 === 0 && first17 === 1 && hs3.length === 2 && /断点续传/.test(hs3[1].done) && t17.code === 0 && t17b.code === 0
  && /\[timer .*到期/.test(autoLog()) && /没有等着到期的会话了/.test(autoLog()),
  `到期 ${due17.trim()}；之前 ${before17}；第一次计时器 ${t17.ms}ms 后 facts ${first17} 条；第二次 ${t17b.ms}ms 后 ${hs3.length} 条`);

// ---- H18 审核者回的不是判定（复核 D）：算失败、到次数熔断、说出来；候选留着
fs.writeFileSync(MODE, 'accept');
for (const k of [4, 5, 6]) {
  const f = path.join(CT, `hs${k}.jsonl`);
  fs.writeFileSync(f, claudeTurn(`HS${k}`, `第 ${k} 件事：整理配置项`, `g${k}.ts`));
  age(f, 3);
}
memo(['handoff', '--scan']);
const mine18 = () => ho().filter((c) => /^HS[456]$/.test(c.session)).length;
const n18 = mine18();
fs.writeFileSync(MODE, 'badverdict');
reset();
const r18 = memo(['review']);
fs.writeFileSync(MODE, 'accept');
ok('H18 审核者回 {}：算这家的失败，连续 2 次就本轮不再叫它，stderr 说清楚，候选全部留着',
  n18 === 3 && calls().filter((c) => c === 'codex handoff-review').length === 2 && /回的不是/.test(r18.err) && /本轮不再叫它/.test(r18.err) && mine18() === 3,
  `候选 ${n18}；调用 ${JSON.stringify(calls())}；stderr ${r18.err.trim().split('\n')[0]}`);

// ---- H19 交接点不会被经验候选挤掉（复核 D）：预算只够审一条时，先审交接点
fs.writeFileSync(path.join(HOME, 'pending', '000-exp.json'), JSON.stringify({ id: 'exp-1', agent: 'claude', title: '一条经验候选', text: '排在文件名最前面' }));
reset();
memo(['review', '--limit', '1']);
ok('H19 一轮只审得了一条时先审交接点：经验候选排在文件名最前也不抢先', calls().join(',') === 'codex handoff-review'
  && fs.existsSync(path.join(HOME, 'pending', '000-exp.json')), `调用 ${JSON.stringify(calls())}`);
fs.rmSync(path.join(HOME, 'pending', '000-exp.json'), { force: true });
memo(['review']);   // 把 H18 留下的审掉

// ---- H20 dsh 的时间边界（复核 E / J）：下一段文件清单的下界是**读之前**的时刻（不是模型返回之后）；事件时间是文件修改时间，不是扫描时刻
fs.writeFileSync(path.join(HOME, 'handoff-times.txt'), '');
const dj = JSON.parse(fs.readFileSync(DSHF, 'utf8'));
dj.record.rows.turnOutline.val.turns.push(turn(5, '把刷新令牌补上', '刷新令牌补上了：过期前五分钟自动刷新，刷新失败时退回重新登录，并写了对应的单元测试，四种情况都覆盖到了。'),
  turn(6, '再看一下并发刷新', '并发刷新加了单飞锁：同一时刻只有一个请求去刷新，其余等它的结果，避免令牌被刷新两次导致前一个失效。'),
  turn(7, '刷新失败的日志太吵', '刷新失败的日志降成一行警告，连续失败才升级成错误，并附上最近一次上游返回的状态码，方便排查是网络还是凭据的问题。'),
  turn(8, '令牌存哪', '令牌存进系统凭据管理器，不再落在配置文件里；旧配置里的令牌第一次启动时迁移过去并清掉，迁移失败会提示手动处理。'));
fs.writeFileSync(DSHF, JSON.stringify(dj));
age(DSHF, 3);
const mtime20 = fs.statSync(DSHF).mtimeMs;
clearPend();
memo(['handoff', '--scan']);
const stubAt = Number(fs.readFileSync(path.join(HOME, 'handoff-times.txt'), 'utf8').split('\n').filter(Boolean)[0]);
const d20 = ho().find((c) => c.agent === 'dsh') || {};
const m20 = mark().files[DSHF] || {};
ok('H20 dsh：水位里的下界是读之前的时刻（早于模型调用）；交接点的事件时间是文件修改时间，不是扫描时刻',
  !!d20.id && m20.at > 0 && m20.at <= stubAt && Math.abs(Date.parse(d20.ts) - mtime20) < 2000,
  `下界 ${m20.at}，模型调用 ${stubAt}；事件时间 ${d20.ts}，文件修改时间 ${new Date(mtime20).toISOString()}`);
memo(['review']);

// ---- H21 墓碑读不全（复核 F）：不能当没有墓碑，已经 forget 的不许在重建后出现
const PRE = path.join(HOME, 'deny.mjs');
fs.writeFileSync(PRE, `import fs from 'node:fs';
const orig = fs.readdirSync;
fs.readdirSync = function (p, ...a) {
  if (String(p).replace(/[\\\\/]+$/, '').endsWith(process.env.DENY_DIR)) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; }
  return orig.call(this, p, ...a);
};`);
fs.rmSync(path.join(HOME, 'index.sqlite'), { force: true });
const r21 = spawnSync(process.execPath, ['--import', pathToFileURL(PRE).href, CLI, 'recall', '--facts', '--repo', PROJ], { env: { ...ENV, DENY_DIR: 'log' }, encoding: 'utf8', cwd: REPO });
const k21 = spawnSync(process.execPath, ['--import', pathToFileURL(PRE).href, HOOK], { env: { ...ENV, DENY_DIR: 'log' }, input: JSON.stringify({ prompt: '上次做到哪了', session_id: 'hook-s21', cwd: PROJ }), encoding: 'utf8', cwd: REPO });
ok('H21 墓碑目录读不了：recall --facts 非零退出、说明原因，被 forget 的不出现；hook 照样退出 0、不注入它',
  r21.status !== 0 && /读不了/.test(r21.stderr) && !/修复缓存雪崩/.test(r21.stdout) && k21.status === 0 && !/修复缓存雪崩/.test(k21.stdout),
  `退出码 ${r21.status}；stderr ${String(r21.stderr).trim().split('\n')[0]}；hook 输出 ${String(k21.stdout).length} 字`);

// ---- H22 查询的几个过滤（复核 H：仓库 / 作者 / 时间 / 大小写 / facts 里的墓碑 / 水位前缀 / 覆盖行的待审数 / 按会话去重）都要真起作用
const PROJ2 = path.join(HOME, 'proj2');
fs.mkdirSync(path.join(PROJ2, '.git'), { recursive: true });
const fact = (id, agent, repo, session, ts, done) => ({ id, kind: 'handoff', ts, agent, session, repo, cwd: repo, done, open: '', next: '', files: [], quotes: [] });
const rec22 = [fact('f-a', 'kimi', PROJ, 'S-a', '2026-10-01T00:00:00.000Z', '甲事项做完了一部分'), fact('f-b', 'kimi', PROJ2, 'S-b', '2026-10-15T00:00:00.000Z', '乙事项做完了一部分'),
  fact('f-c', 'dsh', PROJ, 'S-c', '2026-10-16T00:00:00.000Z', '丙事项做完了一部分'), fact('f-d', 'dsh', PROJ, 'S-c', '2026-10-17T00:00:00.000Z', '丁事项做完了一部分'),
  fact('f-e', 'kimi', PROJ, 'S-e', '2026-10-18T00:00:00.000Z', '戊事项做完了一部分')];
fs.writeFileSync(path.join(HOME, 'facts', 'kimi.jsonl'), `${[rec22[0], rec22[1], rec22[4]].map((r) => JSON.stringify(r)).join('\n')}\n${JSON.stringify({ forget: 'f-e', ts: '2026-10-19T00:00:00.000Z', agent: 'kimi' })}\n`);
fs.appendFileSync(path.join(HOME, 'facts', 'dsh.jsonl'), `${[rec22[2], rec22[3]].map((r) => JSON.stringify(r)).join('\n')}\n`);
// 经验日志里有个同名的 kimi.jsonl、水位已经到第 99 行：交接点的水位（facts/kimi.jsonl）不能被它顶掉
fs.rmSync(path.join(HOME, 'index.sqlite'), { force: true });
fs.mkdirSync(path.join(HOME, 'log'), { recursive: true });
fs.writeFileSync(path.join(HOME, 'log', 'kimi.jsonl'), '');
memo(['recall', '--facts', '--repo', PROJ]);   // 建库
spawnSync(process.execPath, ['--input-type=module', '-e', "import Database from 'libsql'; const db = new Database(process.argv[1]); db.prepare(\"DELETE FROM srcmark WHERE file LIKE 'facts/%'\").run(); db.prepare('DELETE FROM fact').run(); db.prepare(\"INSERT OR REPLACE INTO srcmark(file, lines) VALUES ('kimi.jsonl', 99)\").run(); db.close();", path.join(HOME, 'index.sqlite')], { cwd: REPO });
const ids = (args) => { try { return JSON.parse(memo(['recall', '--facts', ...args, '--json']).out.trim().split('\n').pop()).map((r) => r.id).filter((x) => x.startsWith('f-')).join(','); } catch { return 'ERR'; } };
const q22 = {
  repo: ids(['--repo', PROJ]), by: ids(['--repo', PROJ, '--by', 'dsh']), since: ids(['--repo', PROJ, '--since', '2026-10-10']),
  caseFlip: ids(['--repo', PROJ.replace(/[a-z]/g, (c) => c.toUpperCase())]),
};
// 按会话去重再截条数：单独一个仓库，最新两条是同一个会话
const PROJ3 = path.join(HOME, 'proj3');
fs.mkdirSync(path.join(PROJ3, '.git'), { recursive: true });
fs.appendFileSync(path.join(HOME, 'facts', 'dsh.jsonl'), `${[fact('g-1', 'dsh', PROJ3, 'S-x', '2026-10-17T00:00:00.000Z', '己事项做完了一部分'),
  fact('g-2', 'dsh', PROJ3, 'S-x', '2026-10-16T00:00:00.000Z', '庚事项做完了一部分'), fact('g-3', 'dsh', PROJ3, 'S-y', '2026-10-15T00:00:00.000Z', '辛事项做完了一部分')]
  .map((r) => JSON.stringify(r)).join('\n')}\n`);
const idsG = (args) => { try { return JSON.parse(memo(['recall', '--facts', ...args, '--json']).out.trim().split('\n').pop()).map((r) => r.id).join(','); } catch { return 'ERR'; } };
q22.distinct = idsG(['--repo', PROJ3, '--limit', '2', '--distinct-session']);
q22.plain = idsG(['--repo', PROJ3, '--limit', '2']);
fs.writeFileSync(path.join(HOME, 'pending', 'ho-x1.json'), JSON.stringify({ id: 'ho-x1', kind: 'handoff', agent: 'kimi', title: 'x' }));
fs.writeFileSync(path.join(HOME, 'pending', 'ho-x2.json'), JSON.stringify({ id: 'ho-x2', kind: 'handoff', agent: 'kimi', title: 'y' }));
const cover22 = memo(['recall', '--facts', '--repo', PROJ2]).out;
fs.rmSync(path.join(HOME, 'pending', 'ho-x1.json')); fs.rmSync(path.join(HOME, 'pending', 'ho-x2.json'));
ok('H22 查询过滤：按仓库、按作者、按时间、Windows 路径不分大小写、facts 里的墓碑、和经验同名文件的水位分开、覆盖行的全库待审数、按会话去重再截条数',
  q22.repo === 'f-d,f-c,f-a' && q22.by === 'f-d,f-c' && q22.since === 'f-d,f-c' && q22.caseFlip === q22.repo && q22.distinct === 'g-1,g-3' && q22.plain === 'g-1,g-2'
  && /乙事项/.test(cover22) && /全库另有 2 条交接点在等审核/.test(cover22),
  `${JSON.stringify(q22)}；覆盖行 ${cover22.trim().split('\n').pop()}`);

// ---- H23 dsh 的文件清单真的从修改历史来（复核 H：原来强制清单为空测试照样绿）
const DH = path.join(HOME, 'dsh-hist');
const SID23 = 'session-0eeee000-0000-4000-8000-000000000002';
fs.mkdirSync(path.join(DH, 'p', 's23'), { recursive: true });
const evT = Date.now() - 10 * 1000;
const ev23 = (seq, type, data) => ({ type, seq, time: evT + seq, data });
fs.writeFileSync(path.join(DH, 'p', 's23', 'session.v3.jsonl.zstd'), Buffer.concat([
  { type: 'session', version: 3, id: SID23, createdAt: evT, cwd: PROJ, isSeeded: false },
  ev23(0, 'user/message', { content: [{ type: 'text', text: '把限流加上' }], source: { kind: 'user' } }),
  ev23(1, 'tool/call', { callId: 'd23', name: 'edit', arguments: JSON.stringify({ file_path: path.join(PROJ, 'src', 'ratelimit.ts'), old_string: 'a', new_string: 'b' }) }),
  ev23(2, 'tool/result', { message: { source: { kind: 'tool', callId: 'd23' }, content: [{ type: 'tool-result', toolCallId: 'd23', isError: false }] } }),
].map((r) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(r)}\n`)))));
const DSHF2 = path.join(DT, `${SID23}.json`);
fs.writeFileSync(DSHF2, JSON.stringify({ version: 7, record: { identity: { cwd: PROJ }, rows: {
  titleInput: { val: { first: { text: '把限流加上' } } },
  turnOutline: { val: { turns: [turn(1, '把限流加上', '限流加上了：按用户和接口两级计数，超限返回 429 和重试时间；令牌桶参数从配置读，测试覆盖了突发和平稳两种流量。'),
    turn(2, '限流的指标也导出', '限流命中次数和当前令牌数都导出成指标了，面板上加了两张图；告警阈值还没定，下一步和运维一起定。'),
    turn(3, '白名单接口不限流', '健康检查和内部回调两类接口加进白名单，不计数；白名单按路由前缀匹配，配置里能改，改完热加载。'),
    turn(4, '限流规则要能灰度', '规则加了灰度开关：先只记录不拦截，观察命中分布一周再打开；现在默认只记录，打开的时间还要和产品确认。')] } },
  turnBoundary: { val: { openTurnStartSeq: null } }, sessionStats: { val: { toolMs: 800 } } } } }));
age(DSHF2, 3);
clearPend();
memo(['history', '--scan'], { AGENTMEM_HISTORY_SOURCES: JSON.stringify({ claude: [CT], codex: [XT], dsh: [DH] }) });
memo(['handoff', '--scan']);
const d23 = ho().find((c) => c.session === SID23) || {};
ok('H23 dsh 交接点的文件清单来自修改历史（会话 id 对得上 v3 会话头的 id）', (d23.files || []).some((f) => f.path.endsWith('ratelimit.ts') && f.status === 'ok'),
  `files ${JSON.stringify(d23.files)}`);

// ---- H17c 生产里的路径：auto 正常跑完（会话还没停够），自己起计时器，计时器到点回来写
const CF7 = path.join(CT, 'hs7.jsonl');
fs.writeFileSync(CF7, claudeTurn('HS7', '把重试改成指数退避', 'r.ts'));
almostDue(CF7, 4);
spawnSync(process.execPath, [path.join(REPO, 'bin', 'auto.mjs'), '--worker', '--via', 'test', '--home', HOME], {
  env: { ...ENV, AGENTMEM_TIMER_POLL_MS: '300', AGENTMEM_TIMER_GAP_MS: '500' }, stdio: 'ignore', windowsHide: true });
let hs7 = 0;
for (let i = 0; i < 120 && !hs7; i++) { await new Promise((r) => setTimeout(r, 500)); hs7 = factsOf('claude').filter((r) => r.session === 'HS7').length; }
ok('H17c auto 跑完时还有没停够的会话：自己起计时器，计时器到点回来写交接点', hs7 === 1 && /\[timer\] 最早 .*已起计时器/.test(autoLog()), `facts ${hs7}`);
await new Promise((r) => setTimeout(r, 1500));   // 让计时器退出

// ---- H24 文件清单的上界（复核 E）：修改历史里同一个会话、晚于这一段结尾的调用不算进这一段
const old24 = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
const late24 = new Date(Date.now() - 60 * 1000).toISOString();
const line24 = (r) => `${JSON.stringify(r)}\n`;
const CF8 = path.join(CT, 'hs8.jsonl');
fs.writeFileSync(CF8, [
  { type: 'user', sessionId: 'HS8', timestamp: old24, cwd: PROJ, origin: { kind: 'human' }, message: { role: 'user', content: '先把旧接口标成废弃' } },
  { type: 'assistant', sessionId: 'HS8', timestamp: old24, cwd: PROJ, message: { role: 'assistant', content: [{ type: 'text', text: `好的。${FILLER.repeat(10)}` },
    { type: 'tool_use', id: 'toolu_h24a', name: 'Edit', input: { file_path: path.join(PROJ, 'src', 'early.ts'), old_string: 'a', new_string: 'b' } }] } },
  { type: 'user', sessionId: 'HS8', timestamp: old24, cwd: PROJ, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_h24a', is_error: false }] } },
].map(line24).join(''));
age(CF8, 3);
// 同一个会话后来在另一个文件里又动了别的文件（时间晚于这一段的结尾）
fs.writeFileSync(path.join(CT, 'hs8-later.jsonl'), [
  { type: 'assistant', sessionId: 'HS8', timestamp: late24, cwd: PROJ, message: { role: 'assistant', content: [
    { type: 'tool_use', id: 'toolu_h24b', name: 'Edit', input: { file_path: path.join(PROJ, 'src', 'later.ts'), old_string: 'a', new_string: 'b' } }] } },
].map(line24).join(''));
age(path.join(CT, 'hs8-later.jsonl'), 3);   // 也停够了：不然它两小时后才到期，后面的计时器测试会一直等它
clearPend();
memo(['history', '--scan']);
memo(['handoff', '--scan']);
const c24 = ho().find((c) => c.session === 'HS8') || {};
ok('H24 文件清单有上界：同一个会话晚于这一段结尾的调用不算进来', (c24.files || []).some((f) => f.path.endsWith('early.ts')) && !(c24.files || []).some((f) => f.path.endsWith('later.ts')),
  `files ${JSON.stringify((c24.files || []).map((f) => path.basename(f.path)))}`);
memo(['review']);

// ---- H25 暂存的交接点元数据不像样（复核 C）：区间不合法、交接水位的 end 不是整数 —— 隔离，不发布、不删
fs.mkdirSync(path.join(HOME, 'pending'), { recursive: true });
fs.writeFileSync(path.join(HOME, 'pending', 'bad1.json.htmp'), JSON.stringify({ id: 'bad1', kind: 'handoff', sourceFile: CF, window: [null, 5], done: 'x' }));
fs.writeFileSync(path.join(HOME, 'pending', 'bad2.json.htmp'), JSON.stringify({ id: 'bad2', kind: 'handoff', sourceFile: CF, window: [3, 1], done: 'y' }));
const mk25 = mark(); mk25.files[CF2].end = 'bad';
fs.writeFileSync(path.join(HOME, 'handoffmark.json'), JSON.stringify(mk25));
fs.writeFileSync(path.join(HOME, 'pending', 'bad3.json.htmp'), JSON.stringify({ id: 'bad3', kind: 'handoff', sourceFile: CF2, window: [0, 2], done: 'z' }));
memo(['handoff', '--scan']);
const pn25 = fs.readdirSync(path.join(HOME, 'pending'));
ok('H25 区间不合法 / 交接水位坏了：原样挪成 .corrupt，不发布也不删', ['bad1', 'bad2', 'bad3'].every((b) => pn25.includes(`${b}.json.htmp.corrupt`)) && !pn25.some((n) => /^bad\d\.json$/.test(n)),
  pn25.filter((n) => n.startsWith('bad')).join(','));
const mk25b = mark(); mk25b.files[CF2].end = 0;
fs.writeFileSync(path.join(HOME, 'handoffmark.json'), JSON.stringify(mk25b));
for (const n of pn25.filter((x) => x.startsWith('bad'))) fs.rmSync(path.join(HOME, 'pending', n), { force: true });

// ---- H26 只卡住、什么也没做成的一段（复核 D）：done 可以空，open 有内容就写
fs.writeFileSync(MODE, 'stuck');
const CF9 = path.join(CT, 'hs9.jsonl');
fs.writeFileSync(CF9, claudeTurn('HS9', '跑一下生产库的迁移', null));
age(CF9, 3);
clearPend();
memo(['handoff', '--scan']);
fs.writeFileSync(MODE, 'accept');
const c26 = ho().find((c) => c.session === 'HS9') || {};
ok('H26 只卡住的一段：done 为空、open 有内容，照样写交接点（不逼模型编一个已做）', c26.done === '' && /外键约束/.test(c26.open) && /卡住/.test(c26.title), `done=${JSON.stringify(c26.done)} title=${c26.title}`);
memo(['review']);

// ---- H27 会话文件被复制（复核 D）：同一个会话、一模一样的一段已经交接过 —— 不再写第二条、不叫模型
fs.copyFileSync(path.join(CT, 'hs4.jsonl'), path.join(CT, 'hs4-copy.jsonl'));
age(path.join(CT, 'hs4-copy.jsonl'), 3);
reset();
const r27 = memo(['handoff', '--scan']);
ok('H27 复制出来的会话文件：同一段已经交接过，记为重放，不叫模型、不写第二条', !calls().includes('claude handoff') && /重放（同一段已交接过）1 段/.test(r27.out)
  && factsOf('claude').filter((r) => r.session === 'HS4').length + ho().filter((c) => c.session === 'HS4').length === 1, r27.out.trim().split('\n').pop());

// ---- H28 hook 的时间预算（复核 G）：经验召回卡住时，交接点照样在预算内注入
const t28 = Date.now();
const k28 = spawnSync(process.execPath, [HOOK], {
  env: { ...ENV, AGENTMEM_HOOK_BUDGET_MS: '3000', AGENTMEM_FAULT: `embed-wait:${path.join(HOME, 'never-open')}` },
  input: JSON.stringify({ prompt: '继续上次的导出功能改造，接着往下做', session_id: 'hook-s28', cwd: PROJ }), encoding: 'utf8', cwd: REPO });
const ms28 = Date.now() - t28;
ok('H28 经验召回卡住：hook 在预算内结束，交接点照样注入', /【最近进展/.test(k28.stdout) && ms28 < 6000 && k28.status === 0, `${ms28}ms，输出 ${String(k28.stdout).length} 字`);

// ---- H29 审核失败一次（交接点第三稿复核 S1）：会话已经处理完、交接点还在待审 —— 没有任何新事件，计时器也要回来再审，最后进 facts
clearPend();
fs.writeFileSync(MODE, 'review-fail-once');
const CF10 = path.join(CT, 'hs10.jsonl');
fs.writeFileSync(CF10, claudeTurn('HS10', '把配置加载改成按需', 'cfg.ts'));
almostDue(CF10, 2);
const t29 = await runTimer();
fs.writeFileSync(MODE, 'accept');
ok('H29 审核失败一次：没有新事件，计时器照样回来重审，最后进 facts、待审清空', fs.existsSync(path.join(HOME, 'review-failed-once'))
  && factsOf('claude').filter((r) => r.session === 'HS10').length === 1 && ho().filter((c) => c.session === 'HS10').length === 0 && t29.code === 0,
  `facts ${factsOf('claude').filter((r) => r.session === 'HS10').length}；待审 ${ho().filter((c) => c.session === 'HS10').length}；计时器 ${t29.ms}ms`);

// ---- H30 积压多、每轮都在推进（复核 G1）：不当成「连续没进展」放弃
for (let k = 11; k <= 17; k++) {
  const f = path.join(CT, `hs${k}.jsonl`);
  fs.writeFileSync(f, claudeTurn(`HS${k}`, `积压的第 ${k} 件事：清理旧日志`, `old${k}.ts`));
  age(f, 3);
}
const t30 = await runTimer({ AGENTMEM_HANDOFF_MAX: '1' });
const done30 = factsOf('claude').filter((r) => /^HS1[1-7]$/.test(r.session)).length;
ok('H30 每轮只能做一条、积压 7 条：每轮都有进展，计时器一直做完，不在第 6 轮放弃', done30 === 7 && !/连续 6 次跑完没有进展/.test(autoLog()) && t30.code === 0,
  `facts ${done30}/7；计时器 ${t30.ms}ms`);

// ---- R1–R6 hook 输入里的系统提示块：先剥掉，再做交接意图 / 长度 / SELF / 检索 / 日志判断
const RECALL_LOG = path.join(HOME, 'recall.log');
const recalled = (sid) => path.join(HOME, 'recalled', `${sid}.txt`);
// 拼出本会话的交接点标记路径；sid 是宿主会话 id，和 hook 里 claim('handoff-') 的落盘规则一致。
// 返回路径。交接点标记与经验召回标记同在 recalled/，R2 要两边都不存在。
const handoffMark = (sid) => path.join(HOME, 'recalled', `handoff-${sid.replace(/[^\w-]/g, '_')}.txt`);
const logLines = () => { try { return fs.readFileSync(RECALL_LOG, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const QA = 'synthetic-memory-alpha-quartz-scheduler';
const QB = 'synthetic-memory-beta-coral-report-export';
const QUARTZ_Q = 'What time does the quartz scheduler maintenance window start?';
const USER_LOG_TEXT = 'What time does the quartz scheduler maintenance window';
const CORAL_SYS = 'Continue resume coral report tab-separated export column order id name quantity. '
  + 'The coral report exports tab-separated columns in a fixed order: id, name, quantity. Coral report export format must not change.';
const SYSTEM_START = 'Continue resume coral report';
memo(['add', '--title', QA, '--text', 'The quartz scheduler enters its maintenance window at 02:00 every night and pauses new jobs.']);
memo(['add', '--title', QB, '--text', 'The coral report exports tab-separated columns in a fixed order: id, name, quantity.']);

const r1 = hook({ prompt: `<system-reminder>${CORAL_SYS}</system-reminder>\n${QUARTZ_Q}`, session_id: 'hook-r1', cwd: PROJ });
ok('R1 系统提示块在前：检索只用用户那句，注入石英调度器那条，不注入珊瑚报表那条',
  r1.includes(QA) && !r1.includes(QB), `注入石英=${r1.includes(QA)}；注入珊瑚=${r1.includes(QB)}`);

resetQueries();
const r2a = hook({ prompt: `<system-reminder>${CORAL_SYS}</system-reminder>`, session_id: 'hook-r2-only', cwd: PROJ });
const markOnly = fs.existsSync(recalled('hook-r2-only'));
const handoffOnly = fs.existsSync(handoffMark('hook-r2-only'));
const r2b = hook({ prompt: `<system-reminder>${CORAL_SYS}</system-reminder>\n好的`, session_id: 'hook-r2-short', cwd: PROJ });
const markShort = fs.existsSync(recalled('hook-r2-short'));
const handoffShort = fs.existsSync(handoffMark('hook-r2-short'));
const r2c = hook({ prompt: QUARTZ_Q, session_id: 'hook-r2-only', cwd: PROJ });
const r2queries = queries();
ok('R2 只有系统提示块 / 系统提示加不足 12 字：hook 输出为空、经验与交接标记都不存在；同一会话下一句正常提问照常召回',
  r2a.trim() === '' && r2b.trim() === '' && !markOnly && !markShort && !handoffOnly && !handoffShort
  && r2c.includes(QA) && fs.existsSync(recalled('hook-r2-only')) && r2queries.length === 1 && r2queries[0][1] === QUARTZ_Q,
  `输出为空=${r2a.trim() === ''}/${r2b.trim() === ''}；经验标记=${markOnly}/${markShort}；交接标记=${handoffOnly}/${handoffShort}；随后查询=${JSON.stringify(r2queries.map((q) => q[1]))}`);

const synthFact = {
  id: 'synthetic-fact-r3', kind: 'handoff', ts: new Date().toISOString(), agent: 'synthetic', session: 'synthetic-session-r3',
  repo: PROJ, cwd: PROJ, done: 'synthetic handoff: verify pine queue retry interval', open: '', next: '', files: [], quotes: [],
};
fs.mkdirSync(path.join(HOME, 'facts'), { recursive: true });
fs.appendFileSync(path.join(HOME, 'facts', 'synthetic.jsonl'), `${JSON.stringify(synthFact)}\n`, 'utf8');
const r3a = hook({ prompt: `<system-reminder>${CORAL_SYS}</system-reminder>\n${QUARTZ_Q}`, session_id: 'hook-r3-no', cwd: PROJ });
const r3b = hook({ prompt: `<system-reminder>${CORAL_SYS}</system-reminder> 继续`, session_id: 'hook-r3-yes', cwd: PROJ });
ok('R3 系统提示里的交接词不算意图；用户自己说继续才附交接点',
  !/【最近进展/.test(r3a) && /【最近进展/.test(r3b) && r3b.includes(synthFact.done),
  `无意图附交接点=${/【最近进展/.test(r3a)}；用户说继续附交接点=${/【最近进展/.test(r3b)}`);

resetQueries();
const beforeR4 = logLines().length;
const r4prompt = 'What time does <div>the quartz scheduler enter its maintenance window</div> every night?';
const r4 = hook({ prompt: r4prompt, session_id: 'hook-r4', cwd: PROJ });
const r4log = logLines().slice(beforeR4).join('\n');
const r4query = lastQuery();
ok('R4 用户自己的 <div> 原样保留并作为查询参数参与检索',
  r4.includes(QA) && r4log.includes('<div>the quartz scheduler enter its') && r4query === r4prompt,
  `注入石英=${r4.includes(QA)}；日志保留 <div>=${r4log.includes('<div>the quartz scheduler enter its')}；查询=${JSON.stringify(r4query)}`);

const R5_TAIL = 'When does the quartz scheduler maintenance window start?';
resetQueries();
const beforeR5 = logLines().length;
const r5a = hook({ prompt: `${QUARTZ_Q}\n<system-reminder>${CORAL_SYS}</system-reminder>`, session_id: 'hook-r5-after', cwd: PROJ });
const r5aQuery = lastQuery();
resetQueries();
const r5b = hook({ prompt: `<system-reminder>${CORAL_SYS}</system-reminder>\n${QUARTZ_Q}\n<system-reminder>${CORAL_SYS}</system-reminder>\n${R5_TAIL}`, session_id: 'hook-r5-both', cwd: PROJ });
const r5bQuery = lastQuery();
const r5log = logLines().slice(beforeR5);
ok('R5 系统提示块在用户那句后面、以及前后各一个且第二块后还有用户文字：都能去掉，后面的文字保留并参与检索',
  r5a.includes(QA) && !r5a.includes(QB) && r5b.includes(QA) && !r5b.includes(QB)
  && r5aQuery === QUARTZ_Q && r5bQuery.includes(QUARTZ_Q) && r5bQuery.includes(R5_TAIL)
  && !r5bQuery.includes(SYSTEM_START) && !r5bQuery.includes('<system-reminder>') && r5log.length === 2,
  `后置：石英=${r5a.includes(QA)} 珊瑚=${r5a.includes(QB)}；前后夹：石英=${r5b.includes(QA)} 珊瑚=${r5b.includes(QB)}；查询=${JSON.stringify(r5bQuery)}；日志 ${r5log.length} 行`);

const r6counts = r5log.map((l) => Number((l.match(/sysBlocks=(\d+)/) || [])[1]));
ok('R6 recall.log 只记清洗后的用户文字，并记出去掉几个系统提示块',
  r5log.length === 2 && r5log.every((l) => !l.includes(SYSTEM_START) && !l.includes('<system-reminder>') && l.includes(USER_LOG_TEXT))
  && r6counts[0] === 1 && r6counts[1] === 2,
  `块数=${JSON.stringify(r6counts)}；日志含系统提示文字=${r5log.some((l) => l.includes(SYSTEM_START))}；行数=${r5log.length}`);

// ---- R7–R11 字面标签 / 嵌套 / 未闭合 / 多块夹文字
const R7 = 'What does <system-reminder> mean in this quartz scheduler parser?';
resetQueries();
const r7 = hook({ prompt: R7, session_id: 'hook-r7', cwd: PROJ });
const r7query = lastQuery();
ok('R7 句中的字面开标签原样参与检索，照常发起召回',
  r7query === R7 && queries().length === 1,
  `注入石英=${r7.includes(QA)}；查询=${JSON.stringify(r7query)}`);

const R8 = 'Explain <system-reminder>quartz scheduler</system-reminder> parsing rules';
resetQueries();
const r8 = hook({ prompt: R8, session_id: 'hook-r8', cwd: PROJ });
const r8query = lastQuery();
ok('R8 句中的成对字面标签原样参与检索',
  r8query === R8 && queries().length === 1,
  `注入石英=${r8.includes(QA)}；查询=${JSON.stringify(r8query)}`);

const R9 = '<system-reminder>outer <system-reminder>inner</system-reminder> Continue coral report</system-reminder> quartz scheduler window';
resetQueries();
const r9 = hook({ prompt: R9, session_id: 'hook-r9', cwd: PROJ });
const r9query = lastQuery();
ok('R9 行首外层开标签的嵌套块整块删干净，只剩用户文字，不附交接点',
  r9.includes(QA) && r9query === 'quartz scheduler window' && !/【最近进展/.test(r9) && !fs.existsSync(handoffMark('hook-r9')),
  `注入石英=${r9.includes(QA)}；查询=${JSON.stringify(r9query)}；附交接点=${/【最近进展/.test(r9)}`);

const R10 = '<system-reminder>\nWhat time does the quartz scheduler maintenance window start?';
resetQueries();
const r10 = hook({ prompt: R10, session_id: 'hook-r10', cwd: PROJ });
const r10query = lastQuery();
ok('R10 行首但没闭合的开标签原样保留，照常检索',
  r10.includes(QA) && r10query === R10,
  `注入石英=${r10.includes(QA)}；查询=${JSON.stringify(r10query)}`);

const R11 = 'quartz\n<system-reminder>synthetic system prompt</system-reminder>\nscheduler';
resetQueries();
const r11 = hook({ prompt: R11, session_id: 'hook-r11', cwd: PROJ });
const r11query = lastQuery();
ok('R11 块夹在两段用户文字之间：检索词里两个词之间有空白，且不带系统提示',
  /quartz\s+scheduler/.test(r11query) && !r11query.includes('<system-reminder>'),
  `查询=${JSON.stringify(r11query)}`);

// ---- R12 性能闸：直接编译当前文件里的清洗函数，避开导入 hook 时读 stdin 的副作用。
// 两百万字符分别覆盖「大量未闭合的开标签」和「大量完整块」；只计清洗调用本身。
const hookSource = fs.readFileSync(HOOK, 'utf8');
const stripMatch = hookSource.match(/function stripSystemReminders\(input\) \{[\s\S]*?\n\}/);
let stripForTiming = null;
try { if (stripMatch) stripForTiming = new Function(`${stripMatch[0]}; return stripSystemReminders;`)(); } catch { /* 下面按失败报 */ }
const perfInput = (unit, size = 2_000_000) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
const orphanInput = perfInput('<system-reminder> orphan line without a close\n');
const completeInput = perfInput('quartz\n<system-reminder>synthetic system prompt line\n</system-reminder>\nscheduler\n');
let orphanMs = Infinity;
let completeMs = Infinity;
try {
  if (stripForTiming) {
    let t = performance.now();
    stripForTiming(orphanInput);
    orphanMs = performance.now() - t;
    t = performance.now();
    stripForTiming(completeInput);
    completeMs = performance.now() - t;
  }
} catch { /* 失败时间保留 Infinity */ }
ok('R12 两百万字符的未闭合开标签与大量完整块：清洗函数各自 < 200ms',
  orphanMs < 200 && completeMs < 200,
  `未闭合 ${orphanMs.toFixed(1)}ms；完整块 ${completeMs.toFixed(1)}ms；函数可加载=${Boolean(stripForTiming)}`);

// ---- R13 宿主粘贴整段历史：不能把超 Windows argv 上限的全文交给 memo recall。
// 真实 hook + 参数捕获同时证明：进程确实发起了召回，查询词保留用户开头的问题和末尾补充。
const R13_TAIL = 'Final user note: include the quartz scheduler maintenance window in the answer.';
const r13head = `${QUARTZ_Q}\n${'F'.repeat(40000)}`;
const r13prompt = `${r13head}\n${R13_TAIL}`;
resetQueries();
hook({ prompt: r13prompt, session_id: 'hook-r13-long-prompt', cwd: PROJ });
const r13query = lastQuery();
ok('R13 超长 prompt：召回正常执行；查询只取开头 1200 字与结尾 300 字，不传整段历史',
  queries().length === 1 && r13query === `${r13prompt.slice(0, 1200)}\n…\n${r13prompt.slice(-300)}`
  && r13query.length === 1503 && r13query.endsWith(R13_TAIL),
  `发起召回=${queries().length === 1}；原始=${r13prompt.length} 字；查询=${r13query.length} 字；保留结尾=${r13query.endsWith(R13_TAIL)}`);

console.log(`\n=== ${results.filter((r) => r.pass).length}/${results.length} 通过 ===`);
if (results.every((r) => r.pass)) fs.rmSync(HOME, { recursive: true, force: true });
else console.log(`测试数据目录（未删，可查看）：${HOME}`);
process.exit(results.every((r) => r.pass) ? 0 : 1);
