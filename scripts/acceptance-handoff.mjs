// 仓库交接点（lib/handoff.mjs + review 里 kind=handoff 那一路 + memo recall --facts + recall-hook）的验收。
// 真实 CLI + 临时 AGENTMEM_HOME + 桩模型；修改历史的来源指到临时目录（文件清单从那里的索引来）。
import { spawnSync } from 'node:child_process';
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
const w = input.split('【会话片段】').pop() || '';
const ask = ((input.split('【这一段的第一条请求】')[1] || '').split('【')[0] || '').trim().slice(0, 30);
if (kind === 'handoff') {
  if (mode === 'skip') { process.stdout.write(JSON.stringify({ skip: true }) + '\\n'); process.exit(0); }
  process.stdout.write('想一想……\\n' + JSON.stringify({
    done: '本段处理了「' + ask + '」，改动已落盘、验收已重跑。', open: '边界情况还没测', next: '补边界情况的测试',
    quotes: mode === 'fake' ? ['这句话原文里根本没有，是编出来充当证据的一句话。'] : [w.trim().slice(0, 40)],
  }) + '\\n');
} else if (kind === 'handoff-review') {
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
  ...process.env, AGENTMEM_HOME: HOME, AGENTMEM_AGENT: 'claude', AGENTMEM_MODEL_CACHE: '~/.agentmem/model-cache',
  AGENTMEM_HISTORY_SOURCES: JSON.stringify({ claude: [CT], codex: [XT] }),
};
const memo = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...ENV, ...extra }, encoding: 'utf8', cwd: REPO });
  return { out: String(r.stdout), err: String(r.stderr), code: r.status };
};
const hook = (input) => {
  const r = spawnSync(process.execPath, [HOOK], { env: ENV, input: JSON.stringify(input), encoding: 'utf8', cwd: REPO });
  return String(r.stdout);
};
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
ok('H5 新内容太短：不写、不叫模型、水位不动', ho().length === 1 && calls().length === 0 && mark().files[CF].end === end5 && /太短还在等的 1 段/.test(h5.out), h5.out.trim());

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
  && /已做：.*修复缓存雪崩/.test(q13) && /没做完：/.test(q13) && /下一步：/.test(q13) && /动过：.*h\.ts（edit，成功）/.test(q13) && /起才有/.test(q13),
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

console.log(`\n=== ${results.filter((r) => r.pass).length}/${results.length} 通过 ===`);
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(results.every((r) => r.pass) ? 0 : 1);
