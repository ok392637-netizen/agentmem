// OpenCode v2 (`opencode.db` SQLite WAL) 接入全链路验收：
// 覆盖修改历史（edit/write/apply_patch + --diff 回源 + 增量重扫 + --probe）、
// 自动经验提取与异族审核（只读会话跳过 + 写会话提取）、仓库交接点（含子代理过滤与 nextDue）。
// 全程使用临时 SQLite 库 + 临时 AGENTMEM_HOME + 桩模型，绝不触碰真实数据。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  listOpencodeSessions, statOpencodeSource, readOpencodeSnapshot, readOpencodeLines, readOpencodeLineAt,
  formatOpencodeSource, countOpencodeRawTools,
} from '../lib/opencode-db.mjs';
import { nextDue } from '../lib/handoff.mjs';
import { SHORT_FLUSH_IDLE_MS } from '../lib/scribe.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const MODEL_CACHE = process.env.AGENTMEM_MODEL_CACHE || path.join(os.homedir(), '.agentmem', 'model-cache');

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-oc-'));
const HOME = path.join(T, 'home');
const OC_DIR = path.join(T, 'opencode');
const DB_PATH = path.join(OC_DIR, 'opencode.db');
const PROJ = path.join(T, 'proj');
const STUB = path.join(T, 'stub.mjs');
const CALLS = path.join(T, 'calls.jsonl');
for (const d of [HOME, OC_DIR, path.join(PROJ, '.git'), path.join(PROJ, 'src')]) fs.mkdirSync(d, { recursive: true });

const results = [];
const ok = (n, pass, detail) => {
  results.push({ n, pass: !!pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${n}\n      ${detail}`);
};

// 初始化 OpenCode v2 真实表结构（WAL 模式）
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    parent_id TEXT,
    slug TEXT NOT NULL,
    directory TEXT NOT NULL,
    title TEXT,
    version TEXT NOT NULL,
    agent TEXT,
    model TEXT,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    time_archived INTEGER
  );
  CREATE TABLE session_message (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    type TEXT NOT NULL,
    seq INTEGER NOT NULL,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE TABLE session_part (
    message_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    type TEXT NOT NULL,
    call_id TEXT,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (message_id, ordinal)
  );
`);

const NOW = Date.now();
const OLD_IDLE = NOW - (3 * 60 * 60 * 1000); // 3 小时前，已满足空闲刷出阈值

// 1) 主会话（有 edit + write + 足够长正文）
db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
  'ses_main01', 'proj1', null, 'main-fix', PROJ, 'Fix OpenCode WAL parser', '2.2.7',
  'build', '{"id":"gemini-4-carbon"}', OLD_IDLE - 60000, OLD_IDLE, null,
);
db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
  'msg_u1', 'ses_main01', 'user', 1, OLD_IDLE - 50000, OLD_IDLE - 50000,
  JSON.stringify({ text: '排查 OpenCode SQLite WAL 模式下的跨进程只读读取问题，修复 src/app.js 里的超时逻辑并补充配置文件，同时验证为什么默认打开会被锁住。' }),
);
db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
  'msg_a1', 'ses_main01', 'assistant', 2, OLD_IDLE - 40000, OLD_IDLE - 20000,
  JSON.stringify({ agent: 'build' }),
);
// reasoning 块应被忽略
db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
  'msg_a1', 'ses_main01', 0, 'reasoning', null, OLD_IDLE - 39000, OLD_IDLE - 39000,
  JSON.stringify({ type: 'reasoning', text: 'internal thoughts should never leak' }),
);
// edit 工具调用（相对路径，应按 session_v2.directory 解析）
db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
  'msg_a1', 'ses_main01', 1, 'tool', 'call_edit_1', OLD_IDLE - 35000, OLD_IDLE - 34000,
  JSON.stringify({
    type: 'tool', id: 'call_edit_1', name: 'edit',
    state: {
      status: 'completed',
      input: { path: 'src/app.js', oldString: 'const timeout = 0;', newString: 'const timeout = 3000;' },
      content: [{ type: 'text', text: 'Edited src/app.js' }],
    },
    time: { created: OLD_IDLE - 35000, completed: OLD_IDLE - 34000 },
  }),
);
// write 工具调用（失败状态测试）
db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
  'msg_a1', 'ses_main01', 2, 'tool', 'call_write_fail', OLD_IDLE - 30000, OLD_IDLE - 29000,
  JSON.stringify({
    type: 'tool', id: 'call_write_fail', name: 'write',
    state: {
      status: 'error',
      input: { path: path.join(PROJ, 'src', 'cfg.json'), content: '{"busyTimeout":3000}\n' },
    },
    time: { created: OLD_IDLE - 30000, completed: OLD_IDLE - 29000 },
  }),
);
// 助手长回复（供 scribe & handoff 提取与引证核对）
const MAIN_REPLY = '已查明根因：OpenCode v2 在 WAL 模式下并发写入时，只读打开若不设 PRAGMA busy_timeout=3000 会偶发 SQLITE_BUSY。已在 src/app.js 将 timeout 从 0 改为 3000 并打开 query_only=ON 彻底解决锁冲突；src/cfg.json 写入遇权限报错待后续重试。';
db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
  'msg_a1', 'ses_main01', 3, 'text', null, OLD_IDLE - 25000, OLD_IDLE - 20000,
  JSON.stringify({ type: 'text', text: MAIN_REPLY }),
);

// 2) 纯只读会话（reviewer，无写工具）→ scribe 必须 0 模型调用直接跳过
db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
  'ses_readonly', 'proj1', null, 'ro-review', PROJ, 'Read-only audit', '2.2.7',
  'reviewer', '{"id":"gemini-4-carbon"}', OLD_IDLE - 60000, OLD_IDLE, OLD_IDLE,
);
db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
  'msg_ru1', 'ses_readonly', 'user', 1, OLD_IDLE - 50000, OLD_IDLE - 50000,
  JSON.stringify({ text: '只读审查一下 src/app.js 有没有明显问题，不要修改任何文件，并给出详细阅读笔记以便后续参考和核对。' }),
);
db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
  'msg_ra1', 'ses_readonly', 'assistant', 2, OLD_IDLE - 40000, OLD_IDLE - 30000,
  JSON.stringify({ agent: 'reviewer' }),
);
db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
  'msg_ra1', 'ses_readonly', 0, 'tool', 'call_read_1', OLD_IDLE - 38000, OLD_IDLE - 37000,
  JSON.stringify({ type: 'tool', id: 'call_read_1', name: 'read', state: { status: 'completed', input: { path: 'src/app.js' } } }),
);
db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
  'msg_ra1', 'ses_readonly', 1, 'text', null, OLD_IDLE - 35000, OLD_IDLE - 30000,
  JSON.stringify({ type: 'text', text: '已完成只读审查，未发现阻塞性安全缺陷，整体结构清晰，没有对任何代码文件执行写入或编辑操作。'.repeat(4) }),
);

// 3) 子代理会话（parent_id 非空）→ handoff 应识别为 child 跳过
db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
  'ses_child01', 'proj1', 'ses_main01', 'sub-task', PROJ, 'Child task', '2.2.7',
  'explore', '{"id":"gemini-4-hydrogen"}', OLD_IDLE - 45000, OLD_IDLE - 10000, null,
);
db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
  'msg_cu1', 'ses_child01', 'user', 1, OLD_IDLE - 44000, OLD_IDLE - 44000,
  JSON.stringify({ text: '子任务探索代码结构并汇报结果。'.repeat(12) }),
);
db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
  'msg_ca1', 'ses_child01', 'assistant', 2, OLD_IDLE - 40000, OLD_IDLE - 10000,
  JSON.stringify({ agent: 'explore' }),
);
db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
  'msg_ca1', 'ses_child01', 0, 'text', null, OLD_IDLE - 35000, OLD_IDLE - 10000,
  JSON.stringify({ type: 'text', text: '子任务探索完成，结果已返回父会话。'.repeat(15) }),
);
db.close();

// 桩模型脚本
fs.writeFileSync(STUB, `
import fs from 'node:fs';
const who = process.argv[2];
const input = fs.readFileSync(0, 'utf8');
const kind = input.includes('【待审交接点】') ? 'handoff-review'
  : input.includes('你是交接记录员') ? 'handoff'
  : input.includes('【待审记忆】') ? 'review'
  : 'scribe';
fs.appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify({ who, kind, inputLen: input.length, hasReasoning: input.includes('internal thoughts'), hasSecret: input.includes('sk-opencode-secret-leak-guard-88888') }) + '\\n', 'utf8');
const win = input.split('【会话片段】').pop() || '';
const line = win.split(/\\r?\\n/).find((l) => l.includes('助手：')) || win.trim();
const quote = line.trim().slice(0, 70);
if (kind === 'scribe') {
  const echoSecret = input.includes('FORCE_MODEL_ECHO_SECRET');
  process.stdout.write(JSON.stringify({
    worth: true,
    type: 'pitfall',
    title: echoSecret ? '含密钥标题 sk-model-echo-secret-77777' : 'OpenCode WAL 只读需设 busy_timeout',
    text: echoSecret
      ? '模型复述了敏感凭据 api_key=sk-model-echo-secret-77777，最终落盘前必须被强制脱敏。'
      : 'OpenCode v2 使用 SQLite WAL 并发写入，只读访问需设 PRAGMA busy_timeout=3000 与 query_only=ON 防止 SQLITE_BUSY。',
    quotes: [quote],
  }) + '\\n');
} else if (kind === 'handoff') {
  process.stdout.write(JSON.stringify({
    done: '已查明 OpenCode WAL 锁根因并在 src/app.js 将 timeout 改为 3000。',
    open: 'src/cfg.json 写入权限报错待重试',
    next: '修复权限后补跑测试',
    quotes: [quote],
  }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ accept: true, reason: '引证属实且可复用' }) + '\\n');
}
`, 'utf8');

// 准备 scribes.json（opencode -> dsh 异族环）
fs.writeFileSync(path.join(HOME, 'scribes.json'), JSON.stringify({
  opencode: { model: 'gpt-6-luna', format: 'opencode', transcripts: [DB_PATH], runner: 'codex' },
  dsh: { model: 'deepseek-flash', format: 'dsh', transcripts: [path.join(T, 'empty-dsh', '*.json')], runner: 'deepseek' },
}, null, 2), 'utf8');

const env = {
  ...process.env,
  AGENTMEM_HOME: HOME,
  AGENTMEM_MODEL_CACHE: MODEL_CACHE,
  AGENTMEM_HISTORY_SOURCES: JSON.stringify({ opencode: [OC_DIR] }),
  AGENTMEM_RUNNER_EXEC: JSON.stringify({
    codex: [process.execPath, STUB, 'codex'],
    deepseek: [process.execPath, STUB, 'deepseek'],
  }),
};

const runMemo = (args) => spawnSync(process.execPath, [CLI, ...args, '--agent', 'opencode'], {
  env, encoding: 'utf8', windowsHide: true, timeout: 60000,
});

try {
  // O1: opencode-db.mjs 单元测试
  const sessions = listOpencodeSessions(DB_PATH);
  const mainSrc = formatOpencodeSource(DB_PATH, 'ses_main01');
  const st = statOpencodeSource(mainSrc);
  const lines = readOpencodeLines(mainSrc);
  const atEdit = readOpencodeLineAt(mainSrc, { seq: 2, ordinal: 1 });
  const emptyDb = path.join(T, 'legacy.db');
  const ldb = new DatabaseSync(emptyDb);
  ldb.exec('CREATE TABLE session (id TEXT PRIMARY KEY);');
  ldb.close();
  ok('O1 opencode-db 只读 WAL 解析与缺失表降级',
    sessions.length === 3
    && st.cwd === PROJ && st.parentId === null && st.size > 0
    && lines.length === 4 // user + edit + write + text（reasoning 已剥离）
    && !lines.some((l) => l.includes('internal thoughts'))
    && atEdit && JSON.parse(atEdit.toString('utf8')).call_id === 'call_edit_1'
    && listOpencodeSessions(emptyDb).length === 0,
    `sessions=${sessions.length} lines=${lines.length} size=${st.size}`);

  // O2 & O3: memo history --scan + 查询 + --diff 回源
  const scan1 = runMemo(['history', '--scan']);
  const histApp = runMemo(['history', path.join(PROJ, 'src', 'app.js'), '--diff']);
  const histCfg = runMemo(['history', path.join(PROJ, 'src', 'cfg.json'), '--diff']);
  ok('O2 history --scan 解析相对/绝对路径及成功/失败状态',
    scan1.status === 0
    && histApp.stdout.includes('[opencode] edit') && histApp.stdout.includes('成功')
    && histCfg.stdout.includes('[opencode] write') && histCfg.stdout.includes('失败'),
    `scan=${scan1.stdout.trim()}`);
  ok('O3 history --diff 从 SQLite 精确回源旧/新内容',
    histApp.stdout.includes('const timeout = 0;') && histApp.stdout.includes('const timeout = 3000;')
    && histCfg.stdout.includes('{"busyTimeout":3000}'),
    histApp.stdout.trim().slice(0, 180));

  // O4: 增量追加 1 条 edit 后重扫无重复 + --probe 一致
  const db2 = new DatabaseSync(DB_PATH);
  db2.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'msg_a1', 'ses_main01', 4, 'tool', 'call_edit_2', OLD_IDLE - 15000, OLD_IDLE - 14000,
    JSON.stringify({
      type: 'tool', id: 'call_edit_2', name: 'edit',
      state: { status: 'completed', input: { path: 'src/app.js', oldString: '3000', newString: '5000' } },
      time: { created: OLD_IDLE - 15000, completed: OLD_IDLE - 14000 },
    }),
  );
  db2.prepare('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(OLD_IDLE + 5000, 'ses_main01');
  db2.close();

  const scan2 = runMemo(['history', '--scan']);
  const histApp2 = runMemo(['history', path.join(PROJ, 'src', 'app.js')]);
  const probe = runMemo(['history', '--probe']);
  const editMatches = (histApp2.stdout.match(/\[opencode\] edit/g) || []).length;
  ok('O4 增量重扫不重复且 --probe 对账零缺漏',
    scan2.status === 0 && editMatches === 2 && probe.status === 0
    && probe.stdout.includes('opencode') && !probe.stdout.includes('候选多于索引'),
    `editMatches=${editMatches} scan2=${scan2.stdout.trim()} probe=${probe.stdout.trim().replace(/\s+/g, ' ').slice(0, 140)}`);

  // O5: memo scribe + memo review（只读会话跳过、写会话提取、不泄 reasoning、异族审核入库）
  const sc = runMemo(['scribe']);
  const rv = runMemo(['review']);
  const calls = fs.existsSync(CALLS)
    ? fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const scribeCalls = calls.filter((c) => c.kind === 'scribe');
  const reviewCalls = calls.filter((c) => c.kind === 'review');
  const ocLog = fs.existsSync(path.join(HOME, 'log', 'opencode.jsonl'))
    ? fs.readFileSync(path.join(HOME, 'log', 'opencode.jsonl'), 'utf8')
    : '';
  ok('O5 scribe 跳过只读会话、剥离 reasoning 并经异族审核入库',
    sc.status === 0 && rv.status === 0
    && scribeCalls.length === 1 && !scribeCalls[0].hasReasoning
    && reviewCalls.length === 1 && reviewCalls[0].who === 'deepseek'
    && ocLog.includes('OpenCode WAL 只读需设 busy_timeout'),
    `scribeCalls=${scribeCalls.length} reviewCalls=${reviewCalls.length} sc=${sc.stdout.trim()}`);

  // O6 & O7: handoff（首跑建基线 -> 写入新消息与编辑 -> --now 产交接点含文件清单、跳过子代理 + nextDue 精确计算）
  const hInit = runMemo(['handoff', '--scan']);
  // 在 ses_main01 新增一轮对话（正文 >= 1000 字）并推进 time_updated，模拟上线后产生的新进展
  const T_NEW = NOW - (2.5 * 60 * 60 * 1000);
  const LONG_REPLY = MAIN_REPLY + ' ' + '本轮进一步验证了 SQLite WAL 只读增量读取、原地状态更新去重与仓库交接点提取全链路稳定性，所有回归用例全部通过。'.repeat(22);
  const db3 = new DatabaseSync(DB_PATH);
  db3.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
    'msg_u2', 'ses_main01', 'user', 3, T_NEW - 10000, T_NEW - 10000,
    JSON.stringify({ text: '继续验证 OpenCode WAL 交接点生成逻辑，确认修改文件清单和仓库路径都能自动挂上。' }),
  );
  db3.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
    'msg_a2', 'ses_main01', 'assistant', 4, T_NEW - 5000, T_NEW,
    JSON.stringify({ agent: 'build' }),
  );
  db3.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'msg_a2', 'ses_main01', 0, 'tool', 'call_edit_3', T_NEW - 4000, T_NEW - 3500,
    JSON.stringify({
      type: 'tool', id: 'call_edit_3', name: 'edit',
      state: { status: 'completed', input: { path: 'src/app.js', oldString: '5000', newString: '6000' } },
      time: { created: T_NEW - 4000, completed: T_NEW - 3500 },
    }),
  );
  db3.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'msg_a2', 'ses_main01', 1, 'text', null, T_NEW - 3000, T_NEW,
    JSON.stringify({ type: 'text', text: LONG_REPLY }),
  );
  db3.prepare('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(T_NEW, 'ses_main01');
  // 同时给子会话加消息（正文同样 >= 1000 字），确认它被识别为 child 而不产出交接点
  db3.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'msg_ca1', 'ses_child01', 1, 'text', null, T_NEW - 2000, T_NEW,
    JSON.stringify({ type: 'text', text: '子代理补充输出，不应独立生成仓库交接点。'.repeat(65) }),
  );
  db3.prepare('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(T_NEW, 'ses_child01');
  db3.close();

  const dueBefore = nextDue(HOME);
  const scan3 = runMemo(['history', '--scan']);
  const hNow = runMemo(['handoff', '--now']);
  const hRev = runMemo(['review']);
  const factsFile = path.join(HOME, 'facts', 'opencode.jsonl');
  const facts = fs.existsSync(factsFile)
    ? fs.readFileSync(factsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const hasAppFile = Array.isArray(facts[0]?.files)
    && facts[0].files.some((f) => path.resolve(f.path || '') === path.resolve(PROJ, 'src', 'app.js'));
  ok('O6 handoff 为主会话生成带仓库与文件清单的交接点，并过滤 child 子会话',
    hInit.status === 0 && scan3.status === 0 && hNow.status === 0 && hRev.status === 0
    && facts.length === 1 && facts[0].session === 'ses_main01'
    && path.resolve(facts[0].repo || '') === path.resolve(PROJ)
    && hasAppFile,
    `facts=${facts.length} repo=${facts[0]?.repo} files=${facts[0]?.files?.length || 0} hNow=${hNow.stdout.trim()}`);

  ok('O7 nextDue 正确识别 OpenCode 虚拟源到期时刻',
    dueBefore === T_NEW + SHORT_FLUSH_IDLE_MS,
    `dueBefore=${dueBefore} expected=${T_NEW + SHORT_FLUSH_IDLE_MS}`);

  // O8: 工具执行中原地更新（running -> completed）：不重复记调用、状态平滑补齐且 --diff 哈希不失效
  const LIVE_FILE = path.join(PROJ, 'src', 'live.js');
  const T_LIVE1 = NOW - 60000;
  const T_LIVE2 = NOW - 55000;
  const db4 = new DatabaseSync(DB_PATH);
  db4.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'msg_a2', 'ses_main01', 2, 'tool', 'call_live_1', T_LIVE1, T_LIVE1,
    JSON.stringify({
      type: 'tool', id: 'call_live_1', name: 'write',
      state: { status: 'running', input: { path: 'src/live.js', content: 'export const live = 1;\n' } },
      time: { created: T_LIVE1 },
    }),
  );
  db4.prepare('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(T_LIVE1, 'ses_main01');
  db4.close();

  const scanLive1 = runMemo(['history', '--scan']);
  const histLive1 = runMemo(['history', LIVE_FILE, '--diff']);
  // 原地 UPDATE 该 session_part 的 status 为 completed（recs.length 不变，仅 mtime/size 变化）
  const db5 = new DatabaseSync(DB_PATH);
  db5.prepare('UPDATE session_part SET time_updated = ?, data = ? WHERE message_id = ? AND ordinal = ?').run(
    T_LIVE2,
    JSON.stringify({
      type: 'tool', id: 'call_live_1', name: 'write',
      state: { status: 'completed', input: { path: 'src/live.js', content: 'export const live = 1;\n' } },
      time: { created: T_LIVE1, completed: T_LIVE2 },
    }),
    'msg_a2', 2,
  );
  db5.prepare('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(T_LIVE2, 'ses_main01');
  db5.close();

  const scanLive2 = runMemo(['history', '--scan']);
  const histLive2 = runMemo(['history', LIVE_FILE, '--diff']);
  const liveCount = (histLive2.stdout.match(/\[opencode\] write/g) || []).length;
  ok('O8 工具原地状态更新（running -> completed）平滑补齐且不破坏 --diff 回源',
    scanLive1.status === 0 && scanLive2.status === 0
    && histLive1.stdout.includes('未见工具结果') && histLive1.stdout.includes('export const live = 1;')
    && liveCount === 1 && histLive2.stdout.includes('工具报告成功') && histLive2.stdout.includes('export const live = 1;'),
    `liveCount=${liveCount} before=${histLive1.stdout.trim().split('\n')[0]} | after=${histLive2.stdout.trim().split('\n')[0]}`);

  // O9 (G3 P0-1): 损坏 JSON 在全量重扫中绝不能误 tombstone 已有调用，且 --probe 必须报告损坏行
  const dbBad = new DatabaseSync(DB_PATH);
  dbBad.prepare('UPDATE session_part SET data = ? WHERE message_id = ? AND ordinal = ?').run(
    '{corrupt_json_trunc', 'msg_a2', 2,
  );
  dbBad.close();
  // 强制触发一次全量重扫（把 chainmark.json 里的 fullAt 置 0）
  const cmPath = path.join(HOME, 'chainmark.json');
  const cm = JSON.parse(fs.readFileSync(cmPath, 'utf8'));
  cm.fullAt = 0;
  fs.writeFileSync(cmPath, JSON.stringify(cm), 'utf8');
  const scanFullBad = runMemo(['history', '--scan']);
  const scanFullBad2 = runMemo(['history', '--scan']);
  const histLiveAfterBad = runMemo(['history', LIVE_FILE]);
  const probeBad = runMemo(['history', '--probe']);
  ok('O9 (P0-1) 损坏 JSON 不触发错误 tombstone，且 --probe 独立报出损坏记录',
    scanFullBad.status === 0 && scanFullBad2.status === 0
    && histLiveAfterBad.stdout.includes('[opencode] write')
    && probeBad.stdout.includes('损坏 tool JSON'),
    `livePreserved=${histLiveAfterBad.stdout.includes('[opencode] write')} probeHasBad=${probeBad.stdout.includes('损坏 tool JSON')}`);
  // 恢复 msg_a2 ordinal=2 为正常 JSON 以便后续用例继续
  const dbFix = new DatabaseSync(DB_PATH);
  dbFix.prepare('UPDATE session_part SET data = ? WHERE message_id = ? AND ordinal = ?').run(
    JSON.stringify({
      type: 'tool', id: 'call_live_1', name: 'write',
      state: { status: 'completed', input: { path: 'src/live.js', content: 'export const live = 1;\n' } },
      time: { created: T_LIVE1, completed: T_LIVE2 },
    }),
    'msg_a2', 2,
  );
  dbFix.close();

  // O10 (G3 P0-2 & P1-1 & P1-2): 流式原地扩写、旧消息前插写工具、等长原地修改（不改 MAX mtime）全部被捕获
  const LATE_FILE = path.join(PROJ, 'src', 'late.js');
  const dbMut = new DatabaseSync(DB_PATH);
  // 1) 在早期消息 msg_a1 前插一个 write tool（ordinal=5），检验 chain 增量扫不漏前插、scribe 回退到首个变化点重扫
  dbMut.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'msg_a1', 'ses_main01', 5, 'tool', 'call_late_1', OLD_IDLE - 12000, OLD_IDLE - 11000,
    JSON.stringify({
      type: 'tool', id: 'call_late_1', name: 'write',
      state: { status: 'completed', input: { path: 'src/late.js', content: 'export const late = true;\n' } },
      time: { created: OLD_IDLE - 12000, completed: OLD_IDLE - 11000 },
    }),
  );
  // 2) 对 ses_readonly 末尾 text 做等长原地修改且不增大 mtime，验证 nextDue 靠 digest 识别变更
  dbMut.prepare('UPDATE session_part SET data = ? WHERE message_id = ? AND ordinal = ?').run(
    JSON.stringify({ type: 'text', text: '已完成只读复查，未发现阻塞性安全缺陷，整体结构清晰，没有对任何代码文件执行写入或编辑操作。'.repeat(4) }),
    'msg_ra1', 1,
  );
  dbMut.close();
  const scanLate = runMemo(['history', '--scan']);
  const histLate = runMemo(['history', LATE_FILE, '--diff']);
  // scribe 此时应当检测到 sigs 变化并回退消费（之前调用 1 次 scribe）
  const callsBeforeMut = fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).length;
  const scAfterMut = runMemo(['scribe']);
  const callsAfterMut = fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).length;
  const dueEqLen = nextDue(HOME);
  ok('O10 (P0-2/P1-1/P1-2) 前插写工具与等长原地修改均被 chain / scribe / nextDue 捕获',
    scanLate.status === 0 && histLate.stdout.includes('[opencode] write') && histLate.stdout.includes('export const late = true;')
    && scAfterMut.status === 0 && callsAfterMut > callsBeforeMut
    && dueEqLen !== null,
    `lateFound=${histLate.stdout.includes('[opencode] write')} calls=${callsBeforeMut}->${callsAfterMut} dueEqLen=${dueEqLen}`);

  // O11 (G3 P0-3): 数据库不可读/schema 不兼容时，scribe --init 必须中止且不落盘空水位
  const T_INIT = path.join(T, 'bad-init-home');
  const BAD_DB = path.join(T, 'bad-schema.db');
  fs.mkdirSync(T_INIT, { recursive: true });
  const bdb = new DatabaseSync(BAD_DB);
  bdb.exec('CREATE TABLE random_unrelated (x INT);');
  bdb.close();
  fs.writeFileSync(path.join(T_INIT, 'scribes.json'), JSON.stringify({
    opencode: { model: 'gpt-6-luna', format: 'opencode', transcripts: [BAD_DB], runner: 'codex' },
    dsh: { model: 'deepseek-flash', format: 'dsh', transcripts: [path.join(T, 'empty-dsh', '*.json')], runner: 'deepseek' },
  }, null, 2), 'utf8');
  const badInitRes = spawnSync(process.execPath, [CLI, 'scribe', '--init', '--agent', 'opencode'], {
    env: { ...env, AGENTMEM_HOME: T_INIT }, encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  ok('O11 (P0-3) 数据库 schema 异常时 scribe --init 中止且不落盘空水位',
    badInitRes.status !== 0 && !fs.existsSync(path.join(T_INIT, 'scribemark.json')),
    `status=${badInitRes.status} markExists=${fs.existsSync(path.join(T_INIT, 'scribemark.json'))} err=${badInitRes.stderr.trim().slice(0, 100)}`);

  // O12 (G3 P1-4 & P1-7): ts 补齐不破坏 --diff 哈希；apply_patch(patchText) 与 multiedit(edits[]) 均能解析与回源
  const PATCH_FILE = path.join(PROJ, 'src', 'patched.js');
  const MULTI_FILE = path.join(PROJ, 'src', 'multi.js');
  const dbP17 = new DatabaseSync(DB_PATH);
  dbP17.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'msg_a2', 'ses_main01', 3, 'tool', 'call_ap_1', T_LIVE2 + 1000, T_LIVE2 + 1000,
    JSON.stringify({
      type: 'tool', id: 'call_ap_1', name: 'apply_patch',
      state: {
        status: 'completed',
        input: { patchText: '*** Begin Patch\n*** Add File: src/patched.js\n+export const p = 42;\n*** End Patch\n' },
      },
      time: { completed: T_LIVE2 + 1000 }, // 初始缺 created
    }),
  );
  dbP17.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'msg_a2', 'ses_main01', 4, 'tool', 'call_me_1', T_LIVE2 + 2000, T_LIVE2 + 2000,
    JSON.stringify({
      type: 'tool', id: 'call_me_1', name: 'multiedit',
      state: {
        status: 'completed',
        input: {
          filePath: 'src/multi.js',
          edits: [
            { oldString: 'const a = 1;', newString: 'const a = 2;' },
            { oldString: 'const b = 3;', newString: 'const b = 4;' },
          ],
        },
      },
      time: { created: T_LIVE2 + 2000, completed: T_LIVE2 + 2000 },
    }),
  );
  dbP17.close();
  const scanP17a = runMemo(['history', '--scan']);
  // 现在补齐 call_ap_1 的 time.created，验证旧 src.hash 仍能通过 --diff 校验
  const dbP17b = new DatabaseSync(DB_PATH);
  dbP17b.prepare('UPDATE session_part SET data = ? WHERE message_id = ? AND ordinal = ?').run(
    JSON.stringify({
      type: 'tool', id: 'call_ap_1', name: 'apply_patch',
      state: {
        status: 'completed',
        input: { patchText: '*** Begin Patch\n*** Add File: src/patched.js\n+export const p = 42;\n*** End Patch\n' },
      },
      time: { created: T_LIVE2 + 900, completed: T_LIVE2 + 1000 },
    }),
    'msg_a2', 3,
  );
  dbP17b.close();
  const scanP17b = runMemo(['history', '--scan']);
  const histPatch = runMemo(['history', PATCH_FILE, '--diff']);
  const histMulti = runMemo(['history', MULTI_FILE, '--diff']);
  ok('O12 (P1-4/P1-7) ts 补齐不破坏 --diff；apply_patch(patchText) 与 multiedit(edits[]) 正确索引与回源',
    scanP17a.status === 0 && scanP17b.status === 0
    && histPatch.stdout.includes('[opencode] apply_patch') && histPatch.stdout.includes('export const p = 42;')
    && histMulti.stdout.includes('[opencode] multiedit') && histMulti.stdout.includes('const a = 2;') && histMulti.stdout.includes('const b = 4;'),
    `patchOk=${histPatch.stdout.includes('export const p = 42;')} multiOk=${histMulti.stdout.includes('const b = 4;')}`);

  // O13 (G3 P1-6) & O14 (P2 活跃 WAL 并发读): 正文密钥在进模型前脱敏 + 活跃写连接未关闭时并发读取零锁冲突
  const WAL_FILE = path.join(PROJ, 'src', 'wal_live.js');
  const SECRET_VAL = 'sk-opencode-secret-leak-guard-88888';
  const dbOpenWriter = new DatabaseSync(DB_PATH);
  try {
    dbOpenWriter.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'ses_wal_live', 'proj1', null, 'wal-live', PROJ, 'Live WAL concurrent test', '2.2.7',
      'build', '{"id":"gemini-4-carbon"}', OLD_IDLE - 20000, OLD_IDLE - 5000, null,
    );
    dbOpenWriter.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
      'msg_wu1', 'ses_wal_live', 'user', 1, OLD_IDLE - 19000, OLD_IDLE - 19000,
      JSON.stringify({ text: `调试密钥 api_key=${SECRET_VAL} 时触发了配置校验错误，修复 src/wal_live.js 并记录排查结论。` }),
    );
    dbOpenWriter.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
      'msg_wa1', 'ses_wal_live', 'assistant', 2, OLD_IDLE - 18000, OLD_IDLE - 5000,
      JSON.stringify({ agent: 'build' }),
    );
    dbOpenWriter.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
      'msg_wa1', 'ses_wal_live', 0, 'tool', 'call_wal_1', OLD_IDLE - 17000, OLD_IDLE - 16000,
      JSON.stringify({
        type: 'tool', id: 'call_wal_1', name: 'write',
        state: { status: 'completed', input: { path: 'src/wal_live.js', content: 'export const wal = 1;\n' } },
        time: { created: OLD_IDLE - 17000, completed: OLD_IDLE - 16000 },
      }),
    );
    dbOpenWriter.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
      'msg_wa1', 'ses_wal_live', 1, 'text', null, OLD_IDLE - 15000, OLD_IDLE - 5000,
      JSON.stringify({ type: 'text', text: `已确认 api_key=${SECRET_VAL} 不能硬编码在配置里，现已改用环境变量并验证 src/wal_live.js 在活跃 WAL 写入下仍可安全并发只读。`.repeat(3) }),
    );
    // 故意保持 dbOpenWriter 打开（不 close），模拟 OpenCode 进程存活期间并发写入 WAL！
    const scanWal = runMemo(['history', '--scan']);
    const histWal = runMemo(['history', WAL_FILE, '--diff']);
    // 检查 scribe 提示与待审文件是否已脱敏（直接检查 opencodeUnit 经由 scribe 写入的 pending/log/rejected）
    const scWal = runMemo(['scribe']);
    const pendDir = path.join(HOME, 'pending');
    const pendText = fs.existsSync(pendDir)
      ? fs.readdirSync(pendDir).map((f) => fs.readFileSync(path.join(pendDir, f), 'utf8')).join('\n')
      : '';
    const allCalls = fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const promptLeaked = allCalls.some((c) => c.hasSecret);
    ok('O13/O14 (P1-6 & WAL并发) 活跃写连接下并发只读零锁冲突，且敏感密钥在进模型前已脱敏',
      scanWal.status === 0 && scWal.status === 0
      && histWal.stdout.includes('[opencode] write') && histWal.stdout.includes('export const wal = 1;')
      && !histWal.stdout.includes(SECRET_VAL)
      && !pendText.includes(SECRET_VAL)
      && !promptLeaked,
      `walOk=${histWal.stdout.includes('export const wal = 1;')} promptLeaked=${promptLeaked} secretClean=${!histWal.stdout.includes(SECRET_VAL) && !pendText.includes(SECRET_VAL)}`);
  } finally {
    dbOpenWriter.close();
  }

  // O15 (G3 R2/R3 P0-A): 空白 tool data、纯空白工具名 {"name":"   "} 与孤立 tool part 均计为损坏（snapshot 与 probe 一致），禁止错误 tombstone
  const dbBlank = new DatabaseSync(DB_PATH);
  dbBlank.prepare('UPDATE session_part SET data = ? WHERE message_id = ? AND ordinal = ?').run('{"name":"   "}', 'msg_wa1', 0);
  dbBlank.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'msg_orphan_missing', 'ses_wal_live', 0, 'tool', 'call_orphan_1', OLD_IDLE - 1000, OLD_IDLE - 1000,
    JSON.stringify({ type: 'tool', id: 'call_orphan_1', name: 'write', state: { status: 'completed', input: { path: 'src/x.js', content: 'x' } } }),
  );
  dbBlank.close();
  const walSrc = formatOpencodeSource(DB_PATH, 'ses_wal_live');
  const snapBlank = readOpencodeSnapshot(walSrc);
  const rawBlank = countOpencodeRawTools(walSrc);
  const cmBlank = JSON.parse(fs.readFileSync(cmPath, 'utf8'));
  cmBlank.fullAt = 0;
  fs.writeFileSync(cmPath, JSON.stringify(cmBlank), 'utf8');
  runMemo(['history', '--scan']);
  runMemo(['history', '--scan']);
  const histWalStill = runMemo(['history', WAL_FILE]);
  ok('O15 (R2/R3 P0-A) 纯空白工具名与孤立 tool part 在 snapshot 与 probe 均判为损坏且禁止错误 tombstone',
    snapBlank.stat.badJson >= 2 && !snapBlank.stat.complete
    && rawBlank.badJson >= 2 && rawBlank.raw === 0
    && histWalStill.stdout.includes('[opencode] write'),
    `snapBad=${snapBlank.stat.badJson} rawBad=${rawBlank.badJson} raw=${rawBlank.raw} preserved=${histWalStill.stdout.includes('[opencode] write')}`);
  // 恢复 ses_wal_live 干净状态
  const dbRestoreWal = new DatabaseSync(DB_PATH);
  dbRestoreWal.prepare('DELETE FROM session_part WHERE message_id = ?').run('msg_orphan_missing');
  dbRestoreWal.prepare('UPDATE session_part SET data = ? WHERE message_id = ? AND ordinal = ?').run(
    JSON.stringify({
      type: 'tool', id: 'call_wal_1', name: 'write',
      state: { status: 'completed', input: { path: 'src/wal_live.js', content: 'export const wal = 1;\n' } },
      time: { created: OLD_IDLE - 17000, completed: OLD_IDLE - 16000 },
    }),
    'msg_wa1', 0,
  );
  dbRestoreWal.close();

  // O16 (G3 R2 P0-B): 纯流式原地扩写末尾 text（无新增任何工具）→ 回退到所属轮次起点，保留 wrote=true 资格，不丢正文
  const T_STREAM = path.join(T, 'stream-home');
  const STREAM_DB = path.join(T, 'stream.db');
  const STREAM_CALLS = path.join(T, 'stream-calls.jsonl');
  fs.mkdirSync(T_STREAM, { recursive: true });
  const sdb = new DatabaseSync(STREAM_DB);
  sdb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT, directory TEXT, title TEXT, version TEXT, agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY (message_id, ordinal));
  `);
  sdb.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'ses_stream', 'p1', null, 'stream', PROJ, 'Stream test', '2.2.7', 'build', '{}', OLD_IDLE - 50000, OLD_IDLE - 10000, null,
  );
  sdb.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
    'm_su1', 'ses_stream', 'user', 1, OLD_IDLE - 40000, OLD_IDLE - 40000,
    JSON.stringify({ text: '排查流式输出补全场景下 scribe 回退逻辑并记录结论。'.repeat(4) }),
  );
  sdb.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
    'm_sa1', 'ses_stream', 'assistant', 2, OLD_IDLE - 30000, OLD_IDLE - 10000, JSON.stringify({ agent: 'build' }),
  );
  sdb.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'm_sa1', 'ses_stream', 0, 'tool', 'c_sw1', OLD_IDLE - 25000, OLD_IDLE - 24000,
    JSON.stringify({ type: 'tool', id: 'c_sw1', name: 'write', state: { status: 'completed', input: { path: 'src/s.js', content: '1' } } }),
  );
  sdb.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
    'm_sa1', 'ses_stream', 1, 'text', null, OLD_IDLE - 20000, OLD_IDLE - 10000,
    JSON.stringify({ type: 'text', text: '正在分析流式正文前半段内容，稍后补全最终根因与验证方案。'.repeat(6) }),
  );
  sdb.close();
  fs.writeFileSync(path.join(T_STREAM, 'scribes.json'), JSON.stringify({
    opencode: { model: 'gpt-6-luna', format: 'opencode', transcripts: [STREAM_DB], runner: 'codex' },
    dsh: { model: 'deepseek-flash', format: 'dsh', transcripts: [path.join(T, 'empty-dsh', '*.json')], runner: 'deepseek' },
  }, null, 2), 'utf8');
  const streamEnv = { ...env, AGENTMEM_HOME: T_STREAM };
  const scStream1 = spawnSync(process.execPath, [CLI, 'scribe', '--agent', 'opencode'], { env: streamEnv, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const callsS1 = fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).length;
  // 仅原地扩写末尾 text part（无新增工具、lines.length 仍为 3）
  const sdb2 = new DatabaseSync(STREAM_DB);
  sdb2.prepare('UPDATE session_part SET time_updated = ?, data = ? WHERE message_id = ? AND ordinal = ?').run(
    OLD_IDLE - 5000,
    JSON.stringify({ type: 'text', text: '流式正文补全完成：确认 OpenCode WAL 原地更新必须回退至所属用户轮次起点，才能保留前置 write 工具的提取资格。'.repeat(5) }),
    'm_sa1', 1,
  );
  sdb2.close();
  const scStream2 = spawnSync(process.execPath, [CLI, 'scribe', '--agent', 'opencode'], { env: streamEnv, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const callsS2 = fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).length;
  ok('O16 (R2 P0-B) 纯流式原地扩写末尾正文（无新增工具）正确回退轮次并重新提取',
    scStream1.status === 0 && scStream2.status === 0 && callsS2 > callsS1,
    `calls=${callsS1}->${callsS2} sc2=${scStream2.stdout.trim()}`);

  // O17 (G3 R2 P0-C): legacy session 表与残缺 v2 表共存时，必须拒绝初始化且不保存空水位
  const T_PARTIAL = path.join(T, 'partial-v2-home');
  const PARTIAL_DB = path.join(T, 'partial-v2.db');
  fs.mkdirSync(T_PARTIAL, { recursive: true });
  const pdb = new DatabaseSync(PARTIAL_DB);
  pdb.exec('CREATE TABLE session (id TEXT PRIMARY KEY); CREATE TABLE session_v2 (id TEXT PRIMARY KEY); CREATE TABLE session_message (id TEXT PRIMARY KEY);');
  pdb.close();
  fs.writeFileSync(path.join(T_PARTIAL, 'scribes.json'), JSON.stringify({
    opencode: { model: 'gpt-6-luna', format: 'opencode', transcripts: [PARTIAL_DB], runner: 'codex' },
    dsh: { model: 'deepseek-flash', format: 'dsh', transcripts: [path.join(T, 'empty-dsh', '*.json')], runner: 'deepseek' },
  }, null, 2), 'utf8');
  const partialInit = spawnSync(process.execPath, [CLI, 'scribe', '--init', '--agent', 'opencode'], {
    env: { ...env, AGENTMEM_HOME: T_PARTIAL }, encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  ok('O17 (R2 P0-C) legacy 表与残缺 v2 表共存时拒绝降级并中止 --init',
    partialInit.status !== 0 && !fs.existsSync(path.join(T_PARTIAL, 'scribemark.json')),
    `status=${partialInit.status} markExists=${fs.existsSync(path.join(T_PARTIAL, 'scribemark.json'))}`);

  // O18 (G3 R2 P1-A): handoff 冷启动遇到损坏 OpenCode 会话时中止且不落盘 handoffmark.json
  const T_HO_BAD = path.join(T, 'ho-bad-home');
  const HO_BAD_DB = path.join(T, 'ho-bad.db');
  fs.mkdirSync(T_HO_BAD, { recursive: true });
  const hdb = new DatabaseSync(HO_BAD_DB);
  hdb.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT, directory TEXT, title TEXT, version TEXT, agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY (message_id, ordinal));
  `);
  hdb.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('ses_bad_ho', 'p1', null, 'b', PROJ, 'bad', '2.2.7', 'build', '{}', OLD_IDLE, OLD_IDLE, null);
  hdb.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run('mb1', 'ses_bad_ho', 'assistant', 1, OLD_IDLE, OLD_IDLE, '{}');
  hdb.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run('mb1', 'ses_bad_ho', 0, 'tool', 'c1', OLD_IDLE, OLD_IDLE, '{broken');
  hdb.close();
  fs.writeFileSync(path.join(T_HO_BAD, 'scribes.json'), JSON.stringify({
    opencode: { model: 'gpt-6-luna', format: 'opencode', transcripts: [HO_BAD_DB], runner: 'codex' },
    dsh: { model: 'deepseek-flash', format: 'dsh', transcripts: [path.join(T, 'empty-dsh', '*.json')], runner: 'deepseek' },
  }, null, 2), 'utf8');
  const badHoInit = spawnSync(process.execPath, [CLI, 'handoff', '--scan', '--agent', 'opencode'], {
    env: { ...env, AGENTMEM_HOME: T_HO_BAD }, encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  ok('O18 (R2 P1-A) handoff 冷启动遇到损坏 OpenCode 会话时中止且不保存 handoffmark.json',
    badHoInit.status !== 0 && !fs.existsSync(path.join(T_HO_BAD, 'handoffmark.json')),
    `status=${badHoInit.status} markExists=${fs.existsSync(path.join(T_HO_BAD, 'handoffmark.json'))}`);

  // O19 (G3 R2/R3 P1-B & P1-C): 固定时间戳下 A(completed) -> B(error) -> A(completed) 切回后正文与成功状态均恢复，且旧 src.hash 自动迁移修复
  const FLIP_FILE = path.join(PROJ, 'src', 'flip.js');
  const T_FIXED = T_LIVE2 + 3000;
  const writeFlip = (content, status) => {
    const d = new DatabaseSync(DB_PATH);
    d.prepare('INSERT OR REPLACE INTO session_part VALUES (?,?,?,?,?,?,?,?)').run(
      'msg_a2', 'ses_main01', 5, 'tool', 'call_flip_1', T_FIXED, T_FIXED,
      JSON.stringify({
        type: 'tool', id: 'call_flip_1', name: 'write',
        state: { status, input: { path: 'src/flip.js', content } },
        time: { created: T_FIXED, completed: T_FIXED },
      }),
    );
    d.close();
  };
  writeFlip('export const v = "A";\n', 'completed');
  runMemo(['history', '--scan']);
  writeFlip('export const v = "B";\n', 'error');
  runMemo(['history', '--scan']);
  writeFlip('export const v = "A";\n', 'completed');
  runMemo(['history', '--scan']);
  const histFlip = runMemo(['history', FLIP_FILE, '--diff']);
  // 再模拟旧版索引中存在过时的 src.hash，重扫后应自动补写新哈希恢复 --diff
  const ocChainPath = path.join(HOME, 'chain', 'opencode.jsonl');
  const origLines = fs.readFileSync(ocChainPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const mutatedLines = origLines.map((r) => (r.kind === 'call' && r.call === 'call_flip_1'
    ? { ...r, src: { ...r.src, hash: '0'.repeat(64) } }
    : r));
  fs.writeFileSync(ocChainPath, `${mutatedLines.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  const cmMig = JSON.parse(fs.readFileSync(cmPath, 'utf8'));
  cmMig.files[formatOpencodeSource(DB_PATH, 'ses_main01')].digest = 'legacy-digest';
  fs.writeFileSync(cmPath, JSON.stringify(cmMig), 'utf8');
  runMemo(['history', '--scan']);
  const histFlipMigrated = runMemo(['history', FLIP_FILE, '--diff']);
  ok('O19 (R2/R3 P1-B/P1-C) 固定时间戳 A(ok)->B(err)->A(ok) 恢复内容与状态，且旧 src.hash 自动修复',
    histFlip.status === 0
    && histFlip.stdout.includes('工具报告成功') && histFlip.stdout.includes('export const v = "A";')
    && !histFlip.stdout.includes('内容已不可得')
    && histFlipMigrated.stdout.includes('export const v = "A";') && !histFlipMigrated.stdout.includes('内容已不可得'),
    `flipOk=${histFlip.stdout.includes('工具报告成功')} migratedDiff=${histFlipMigrated.stdout.includes('export const v = "A";')}`);

  // O20 (G3 R2/R3 P1-D): 使用自定义 OpenCode 别名 "oc-work"，模型输出敏感凭据时自动审核最终落盘仍强制脱敏
  const T_REDACT = path.join(T, 'redact-home');
  const REDACT_DB = path.join(T, 'redact.db');
  fs.mkdirSync(T_REDACT, { recursive: true });
  const rdb = new DatabaseSync(REDACT_DB);
  rdb.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT, directory TEXT, title TEXT, version TEXT, agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY (message_id, ordinal));
  `);
  rdb.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('ses_red', 'p1', null, 'r', PROJ, 'red', '2.2.7', 'build', '{}', OLD_IDLE - 20000, OLD_IDLE - 5000, null);
  rdb.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run('mr_u1', 'ses_red', 'user', 1, OLD_IDLE - 15000, OLD_IDLE - 15000, JSON.stringify({ text: '验证 FORCE_MODEL_ECHO_SECRET 模型输出强制脱敏边界。'.repeat(4) }));
  rdb.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run('mr_a1', 'ses_red', 'assistant', 2, OLD_IDLE - 10000, OLD_IDLE - 5000, JSON.stringify({ agent: 'build' }));
  rdb.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run('mr_a1', 'ses_red', 0, 'tool', 'c_r1', OLD_IDLE - 9000, OLD_IDLE - 8000, JSON.stringify({ type: 'tool', id: 'c_r1', name: 'write', state: { status: 'completed', input: { path: 'src/r.js', content: '1' } } }));
  rdb.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run('mr_a1', 'ses_red', 1, 'text', null, OLD_IDLE - 7000, OLD_IDLE - 5000, JSON.stringify({ type: 'text', text: 'FORCE_MODEL_ECHO_SECRET 触发桩模型在 title 与 text 中输出合成密钥，核验最终 log 落盘脱敏。'.repeat(4) }));
  rdb.close();
  fs.writeFileSync(path.join(T_REDACT, 'scribes.json'), JSON.stringify({
    'oc-work': { model: 'gpt-6-luna', format: 'opencode', transcripts: [REDACT_DB], runner: 'codex' },
    dsh: { model: 'deepseek-flash', format: 'dsh', transcripts: [path.join(T, 'empty-dsh', '*.json')], runner: 'deepseek' },
  }, null, 2), 'utf8');
  const redEnv = { ...env, AGENTMEM_HOME: T_REDACT };
  const scRed = spawnSync(process.execPath, [CLI, 'scribe', '--agent', 'oc-work'], { env: redEnv, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const rvRed = spawnSync(process.execPath, [CLI, 'review', '--agent', 'oc-work'], { env: redEnv, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const redLog = fs.existsSync(path.join(T_REDACT, 'log', 'oc-work.jsonl'))
    ? fs.readFileSync(path.join(T_REDACT, 'log', 'oc-work.jsonl'), 'utf8')
    : '';
  ok('O20 (R2/R3 P1-D) 自定义别名 oc-work 自动审核最终落盘对模型输出敏感密钥强制脱敏',
    scRed.status === 0 && rvRed.status === 0 && redLog.length > 0 && !redLog.includes('sk-model-echo-secret-77777'),
    `logLen=${redLog.length} secretClean=${!redLog.includes('sk-model-echo-secret-77777')}`);
} finally {
  fs.rmSync(T, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.pass);
console.log(`\n汇总：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
