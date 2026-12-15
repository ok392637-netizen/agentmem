// 「不要自动注入」开关（mute）核心与数据边界验收，连接临时 AGENTMEM_HOME。
// 覆盖：冷启动一致性、A–G 预截断补位、时间戳归并（同 ts unmute 优先）、CLI 命令、
//       appendVerified 半行重试与失败报错、mutes/ 缺失/为文件/坏行降级与 auto.log、
//       数据边界越权拦截、reindex 保留、以及编辑/撤销编辑/恢复新 id 不继承静音。
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const HOOK = path.join(REPO, 'bin', 'recall-hook.mjs');
const MODEL_CACHE = process.env.AGENTMEM_MODEL_CACHE || path.join(os.homedir(), '.agentmem', 'model-cache');
// 防止父进程任何意外 import 落到真实 ~/.agentmem
process.env.AGENTMEM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-mute-guard-'));

const results = [];
const ok = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`);
};

const runNode = (script, args, env, input = undefined, timeout = 180_000) => {
  const r = spawnSync(process.execPath, [script, ...args], {
    env, input, encoding: 'utf8', cwd: REPO, timeout, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  return { status: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
};

const makeEnv = (home, agent = 'claude', extra = {}) => ({
  ...process.env,
  AGENTMEM_HOME: home,
  AGENTMEM_AGENT: agent,
  AGENTMEM_MODEL_CACHE: MODEL_CACHE,
  AGENTMEM_HOOK_BUDGET_MS: '15000',
  ...extra,
});

const memo = (home, args, agent = 'claude', extra = {}) => runNode(CLI, args, makeEnv(home, agent, extra));
const hook = (home, payload, agent = 'claude', extra = {}) => runNode(HOOK, [], makeEnv(home, agent, extra), JSON.stringify(payload));
const addMem = (home, title, text, agent = 'claude') => {
  const r = memo(home, ['add', '--title', title, '--text', text], agent);
  const id = (r.out.match(/已记录 ([0-9a-f-]{36})/) || [])[1];
  if (!id) throw new Error(`合成记忆写入失败：${r.out}${r.err}`);
  return id;
};
const readOr = (f, fallback = '') => { try { return fs.readFileSync(f, 'utf8'); } catch { return fallback; } };
const nonEmpty = (s) => s.split(/\r?\n/).filter((l) => l.trim());

const TEMP_HOMES = [process.env.AGENTMEM_HOME];
const newHome = (prefix = 'agentmem-mute-') => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_HOMES.push(h);
  return h;
};

try {
  // ---------------------------------------------------------------- M1: 冷启动 & 文本/JSON 协议
  const H1 = newHome('agentmem-mute-m1-');
  const PROJ1 = path.join(H1, 'proj');
  fs.mkdirSync(PROJ1, { recursive: true });
  const idA = addMem(H1, '端口冲突先检查占用进程', '部署服务前先检查端口占用；发现冲突就换空闲端口，不要直接杀掉未知进程。');
  const idB = addMem(H1, '换端口后需重跑健康检查', '部署服务前发现端口占用时改用空闲端口，换完端口务必重跑健康检查确认连通。');
  const Q1 = '部署服务前先检查端口占用，冲突时改用空闲端口，还要注意什么';

  const coldText = memo(H1, ['recall', Q1, '--limit', '5']).out;
  const coldList = memo(H1, ['mute', '--list']).out;
  ok('M1a 冷启动无静音时 recall 不带已静音标记，--list 提示为空',
    !coldText.includes('已静音') && coldList.includes('没有已静音'),
    `list=${coldList.trim()}`);

  // ---------------------------------------------------------------- M2: 不存在 id / 幽灵历史 id / 路径穿越 agent 报错且不写记录
  const badMute = memo(H1, ['mute', '00000000-0000-4000-8000-000000000000']);
  const mutesDirExistsAfterBad = fs.existsSync(path.join(H1, 'mutes'));
  // P1-3: 即使 mutes/ 里人为残留过 ghost id 的记录，memo unmute ghost 也必须拒绝且不追加
  const Hghost = newHome('agentmem-mute-ghost-');
  const ghostId = crypto.randomUUID();
  fs.mkdirSync(path.join(Hghost, 'mutes'), { recursive: true });
  const ghostFile = path.join(Hghost, 'mutes', 'claude.jsonl');
  const ghostSeed = `${JSON.stringify({ id: crypto.randomUUID(), kind: 'mute', target: ghostId, ts: '2026-10-29T00:00:00.000Z', by: 'claude' })}\n`;
  fs.writeFileSync(ghostFile, ghostSeed, 'utf8');
  const badUnmuteGhost = memo(Hghost, ['unmute', ghostId]);
  const ghostAfter = fs.readFileSync(ghostFile, 'utf8');
  // P1-2: 导出 API muteMemory/unmuteMemory 必须拒绝 ../../outside 路径穿越
  const traversalScript = `
    import { muteMemory, unmuteMemory } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'lib', 'memo.mjs')).href)};
    let muteBlocked = false; let unmuteBlocked = false;
    try { muteMemory('../../outside', ${JSON.stringify(idA)}); } catch { muteBlocked = true; }
    try { unmuteMemory('../../outside', ${JSON.stringify(idA)}); } catch { unmuteBlocked = true; }
    process.stdout.write(JSON.stringify({ muteBlocked, unmuteBlocked }));
  `;
  const travRes = spawnSync(process.execPath, ['--input-type=module', '-e', traversalScript], {
    env: makeEnv(H1, 'claude'), encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const travJson = JSON.parse(travRes.stdout.trim() || '{}');
  ok('M2 不存在 id / 幽灵残留 unmute / agent 路径穿越均报错且不写记录',
    badMute.status !== 0 && !mutesDirExistsAfterBad
    && badUnmuteGhost.status !== 0 && ghostAfter === ghostSeed
    && travRes.status === 0 && travJson.muteBlocked === true && travJson.unmuteBlocked === true,
    `badMute=${badMute.status} badUnmuteGhost=${badUnmuteGhost.status} trav=${JSON.stringify(travJson)}`);

  // ---------------------------------------------------------------- M3: 静音 A 后 recall --json / 文本 / hook / P0 信号
  const muteA = memo(H1, ['mute', idA]);
  const listAfterMute = memo(H1, ['mute', '--list', '--json']);
  const listRows = JSON.parse(listAfterMute.out.trim() || '[]');
  const recallJson = JSON.parse(memo(H1, ['recall', Q1, '--limit', '5', '--json']).out.trim().split('\n').pop() || '[]');
  const rowA = recallJson.find((r) => r.id === idA);
  const rowB = recallJson.find((r) => r.id === idB);
  const recallTextMuted = memo(H1, ['recall', Q1, '--limit', '5']).out;
  const hookMuted = hook(H1, { prompt: Q1, session_id: 'mute-s1', cwd: PROJ1 });
  const signals1 = nonEmpty(readOr(path.join(H1, 'signals', 'claude.jsonl'))).map((l) => JSON.parse(l));
  const muteRecordLines = nonEmpty(readOr(path.join(H1, 'mutes', 'claude.jsonl'))).map((l) => JSON.parse(l));
  const schemaOk = muteRecordLines.length === 1
    && muteRecordLines[0].kind === 'mute'
    && muteRecordLines[0].target === idA
    && muteRecordLines[0].by === 'claude'
    && typeof muteRecordLines[0].id === 'string'
    && !('reason' in muteRecordLines[0]);

  ok('M3 静音 A：--json 标 muted:true、文本标已静音、hook 跳过 A 且只注入 B、P0 信号无 A',
    muteA.status === 0 && schemaOk && listRows.length === 1 && listRows[0].id === idA
    && rowA?.muted === true && rowB?.muted === false
    && recallTextMuted.includes('已静音')
    && !hookMuted.out.includes('端口冲突先检查占用进程') && hookMuted.out.includes('换端口后需重跑健康检查')
    && signals1.length === 1 && signals1[0].memory === idB,
    `list=${listRows.length} rowA.muted=${rowA?.muted} signals=${JSON.stringify(signals1.map((s) => s.memory))}`);

  // ---------------------------------------------------------------- M4: unmute 恢复注入 + reindex 保留静音状态
  memo(H1, ['mute', idB]);
  const reidx = memo(H1, ['reindex']);
  const listAfterReindex = JSON.parse(memo(H1, ['mute', '--list', '--json']).out.trim() || '[]');
  const unmuteA = memo(H1, ['unmute', idA]);
  const hookAfterUnmute = hook(H1, { prompt: Q1, session_id: 'mute-s2', cwd: PROJ1 });
  ok('M4 reindex 保留静音状态，unmute 后恢复自动注入',
    reidx.status === 0 && listAfterReindex.length === 2
    && unmuteA.status === 0
    && hookAfterUnmute.out.includes('端口冲突先检查占用进程')
    && !hookAfterUnmute.out.includes('换端口后需重跑健康检查'),
    `reindexed=${reidx.out.trim()} listCount=${listAfterReindex.length}`);

  // ---------------------------------------------------------------- M5: A~G 预截断补位反例（A~E 静音，池大小=5 -> F, G 依然补位进入注入）
  const H2 = newHome('agentmem-mute-ag-');
  const PROJ2 = path.join(H2, 'proj');
  fs.mkdirSync(PROJ2, { recursive: true });
  const idsAG = [];
  const bodiesAG = [
    ['部署网关前检查端口占用规则一', '部署网关服务前先核对端口占用情况，避免与本地调试端口冲突导致启动失败。'],
    ['部署网关前检查端口占用规则二', '部署网关服务前务必检查端口是否被占用，冲突时及时改用空闲端口再启动。'],
    ['部署网关前检查端口占用规则三', '部署网关服务启动前要确认端口未占用，如果端口冲突就切换成新的空闲端口。'],
    ['部署网关前检查端口占用规则四', '部署网关服务时先排查端口占用冲突，发现占用应更换可用端口再继续部署。'],
    ['部署网关前检查端口占用规则五', '部署网关服务之前请先检查端口占用状态，确认无冲突后再启动监听进程。'],
    ['部署网关时空闲端口补位校验六', '部署网关服务检查端口占用后若改用空闲端口，需要重新执行健康检查并确认端口可达。'],
    ['部署网关时空闲端口补位校验七', '部署网关服务遇到端口占用更换空闲端口时，还要把新端口写入本地健康检查脚本验证。'],
  ];
  for (const [t, b] of bodiesAG) idsAG.push(addMem(H2, t, b));
  const QAG = '部署网关服务前先检查端口占用，冲突时改用空闲端口并做健康检查';
  for (let i = 0; i < 5; i++) {
    const r = memo(H2, ['mute', idsAG[i]]);
    if (r.status !== 0) throw new Error(`mute ${i} 失败: ${r.err}`);
  }
  const hookAG = hook(H2, { prompt: QAG, session_id: 'ag-pool5', cwd: PROJ2 }, 'claude', { AGENTMEM_RERANK_POOL: '5' });
  const agSignals = nonEmpty(readOr(path.join(H2, 'signals', 'claude.jsonl'))).map((l) => JSON.parse(l));
  const agInjectedIds = new Set(agSignals.map((s) => s.memory));
  ok('M5 预截断补位反例：A~E 静音且 RERANK_POOL=5 时，F、G 补位进入精排与注入',
    agInjectedIds.has(idsAG[5]) && agInjectedIds.has(idsAG[6])
    && idsAG.slice(0, 5).every((id) => !agInjectedIds.has(id))
    && hookAG.out.includes('校验六') && hookAG.out.includes('校验七'),
    `injected=${JSON.stringify([...agInjectedIds])} F=${idsAG[5]} G=${idsAG[6]}`);

  // ---------------------------------------------------------------- M6: 时间戳归并语义（同 ts unmute 优先）+ 写入回读确认 + 坏行容错
  const H3 = newHome('agentmem-mute-merge-');
  fs.mkdirSync(path.join(H3, 'mutes'), { recursive: true });
  const idTie1 = crypto.randomUUID();
  const idTie2 = crypto.randomUUID();
  const idOldUnmute = crypto.randomUUID();
  const idOldMute = crypto.randomUUID();
  const T_TIE = '2026-10-29T10:00:00.000Z';
  const T_OLD = '2026-10-29T08:00:00.000Z';
  const T_NEW = '2026-10-29T09:00:00.000Z';
  fs.writeFileSync(path.join(H3, 'mutes', 'claude.jsonl'), [
    JSON.stringify({ id: crypto.randomUUID(), kind: 'mute', target: idTie1, ts: T_TIE, by: 'claude' }),
    JSON.stringify({ id: crypto.randomUUID(), kind: 'unmute', target: idTie1, ts: T_TIE, by: 'claude' }),
    JSON.stringify({ id: crypto.randomUUID(), kind: 'unmute', target: idTie2, ts: T_TIE, by: 'claude' }),
    JSON.stringify({ id: crypto.randomUUID(), kind: 'mute', target: idTie2, ts: T_TIE, by: 'claude' }),
    JSON.stringify({ id: crypto.randomUUID(), kind: 'mute', target: idOldUnmute, ts: T_NEW, by: 'claude' }),
    JSON.stringify({ id: crypto.randomUUID(), kind: 'unmute', target: idOldUnmute, ts: T_OLD, by: 'claude' }),
    JSON.stringify({ id: crypto.randomUUID(), kind: 'unmute', target: idOldMute, ts: T_NEW, by: 'claude' }),
    JSON.stringify({ id: crypto.randomUUID(), kind: 'mute', target: idOldMute, ts: T_OLD, by: 'claude' }),
    // P2-5: 缺 id 或 by 的畸形事件必须计为 badLines 且不能覆盖有效静音状态
    JSON.stringify({ kind: 'unmute', target: idOldUnmute, ts: '2099-01-01T00:00:00.000Z' }),
    '{"id":"broken-half-line",',
  ].join('\n') + '\n', 'utf8');

  const memoMod = await import(`${pathToFileURL(path.join(REPO, 'lib', 'memo.mjs')).href}?h=${Date.now()}`);
  const merged = memoMod.readMutes(H3);
  ok('M6 时间戳归并（两种顺序同 ts 均 unmute 胜；旧时间戳与缺字段畸形记录不覆盖）+ readMutes 只读且跳过坏行',
    !merged.muted.has(idTie1) && !merged.muted.has(idTie2)
    && merged.muted.has(idOldUnmute) && !merged.muted.has(idOldMute)
    && merged.badLines === 2 && !fs.existsSync(path.join(H3, 'auto.log')),
    `muted=${JSON.stringify([...merged.muted])} badLines=${merged.badLines}`);

  // 写入回读确认：add-torn-once 成功（第 2 次补全）；add-torn-always 报错退出且半行不破坏其他静音状态
  const idReal1 = addMem(H3, '写入确认测试一', '回读确认第一次写半行后第二次重写应成功并保持其他静音状态。');
  const idReal2 = addMem(H3, '写入确认测试二', '连续两次写半行时命令必须报错退出且不能返回成功。');
  const tornOnce = memo(H3, ['mute', idReal1], 'claude', { AGENTMEM_FAULT: 'add-torn-once' });
  const tornAlways = memo(H3, ['mute', idReal2], 'claude', { AGENTMEM_FAULT: 'add-torn-always' });
  const afterTorn = memoMod.readMutes(H3);
  ok('M7 appendVerified 回读确认：单次半行自动重写成功；连续半行报错退出且不影响其他静音',
    tornOnce.status === 0 && tornAlways.status !== 0
    && afterTorn.muted.has(idReal1) && !afterTorn.muted.has(idReal2) && afterTorn.muted.has(idOldUnmute),
    `tornOnce=${tornOnce.status} tornAlways=${tornAlways.status} has1=${afterTorn.muted.has(idReal1)} has2=${afterTorn.muted.has(idReal2)}`);

  // ---------------------------------------------------------------- M8: mutes/ 为文件、大小写 .JSONL、readdir 并发消失或有坏行
  const H4 = newHome('agentmem-mute-degrade-');
  const idM8 = addMem(H4, '降级验证记忆', '当 mutes 异常或不存在时 recall 必须照常返回结果，输出保持一致。');
  const baseOut = memo(H4, ['recall', '降级验证记忆', '--no-rerank']).out;
  fs.writeFileSync(path.join(H4, 'mutes'), 'mutes-as-a-file\n', 'utf8');
  const fileOut = memo(H4, ['recall', '降级验证记忆', '--no-rerank']).out;
  // --exclude-muted 遇到 mutes/ 读取失败（mutes 是文件）时必须 fail-closed（不注入），防止把已静音记忆放行
  const fileExcludeOut = JSON.parse(memo(H4, ['recall', '降级验证记忆', '--no-rerank', '--exclude-muted', '--json']).out.trim().split('\n').pop() || '[]');
  const logWhenFile = nonEmpty(readOr(path.join(H4, 'auto.log')));
  fs.rmSync(path.join(H4, 'mutes'), { force: true });
  fs.mkdirSync(path.join(H4, 'mutes'), { recursive: true });
  // P1-1 (R5): Windows 下已有大写 .JSONL 文件时，memo mute 追加后 readMutes 必须识别
  fs.writeFileSync(path.join(H4, 'mutes', 'claude.JSONL'), '', 'utf8');
  const upperMuteRes = memo(H4, ['mute', idM8], 'claude');
  const upperExcluded = JSON.parse(memo(H4, ['recall', '降级验证记忆', '--no-rerank', '--exclude-muted', '--json']).out.trim().split('\n').pop() || '[]');
  // P1-2 (R5): lstatSync 确认 mutes/ 存在后 readdirSync 抛 ENOENT，必须记入 errors 并让 --exclude-muted fail-closed
  const readdirPreload = path.join(H4, 'readdir-enoent.cjs');
  fs.writeFileSync(readdirPreload, `
    const fs = require('node:fs');
    const orig = fs.readdirSync;
    fs.readdirSync = function (p, ...rest) {
      if (String(p).endsWith('mutes')) {
        const err = new Error('ENOENT injected');
        err.code = 'ENOENT';
        throw err;
      }
      return orig.call(this, p, ...rest);
    };
  `, 'utf8');
  const readdirEnoentRes = runNode(CLI, ['recall', '降级验证记忆', '--no-rerank', '--exclude-muted', '--json'],
    makeEnv(H4, 'claude', { NODE_OPTIONS: `--require ${readdirPreload}` }));
  const readdirEnoentRows = JSON.parse(readdirEnoentRes.out.trim().split('\n').pop() || '[]');
  fs.rmSync(path.join(H4, 'mutes', 'claude.JSONL'), { force: true });
  fs.writeFileSync(path.join(H4, 'mutes', 'claude.jsonl'), '{"id":"corrupt"\n', 'utf8');
  const corruptOut = memo(H4, ['recall', '降级验证记忆', '--no-rerank']).out;
  const logWhenCorrupt = nonEmpty(readOr(path.join(H4, 'auto.log')));
  ok('M8 mutes/ 异常与大小写：是文件/readdir ENOENT 时 --exclude-muted fail-closed，大写 .JSONL 正常静音，坏行跳过',
    baseOut === fileOut && baseOut === corruptOut
    && fileExcludeOut.length === 0
    && upperMuteRes.status === 0 && upperExcluded.length === 0
    && readdirEnoentRes.status === 0 && readdirEnoentRows.length === 0
    && logWhenFile.length >= 2 && logWhenCorrupt.length >= 4,
    `sameFile=${baseOut === fileOut} upperExcluded=${upperExcluded.length} readdirEnoentLen=${readdirEnoentRows.length} logLines=${logWhenCorrupt.length}`);

  // ---------------------------------------------------------------- M9: 数据边界检查（mutes/ 指向库外 symlink/junction 拒绝访问与写入）
  const H5 = newHome('agentmem-mute-boundary-');
  const OUTSIDE = newHome('agentmem-mute-outside-');
  const outsideFile = path.join(OUTSIDE, 'human.jsonl');
  fs.writeFileSync(outsideFile, '{"id":"outside","kind":"mute","target":"x","ts":"2026-10-29T00:00:00.000Z","by":"human"}\n', 'utf8');
  const idBound = addMem(H5, '数据边界越权测试', 'mutes 目录或文件若指向数据目录之外，服务端与读写均应 403 拒绝。', 'human');
  const mutesLinkDir = path.join(H5, 'mutes');
  fs.symlinkSync(OUTSIDE, mutesLinkDir, process.platform === 'win32' ? 'junction' : 'dir');
  const boundaryMod = await import(`${pathToFileURL(path.join(REPO, 'lib', 'data-boundary.mjs')).href}?b=${Date.now()}`);
  let boundaryErrStatus = 0;
  try { boundaryMod.assertDataBoundary(H5); } catch (e) { boundaryErrStatus = e.status || 0; }
  // P1-1: readMutes 自身与 memo mute --list 也必须拒绝库外链接且不泄露库外内容
  const readMutesBlockedNonUi = memoMod.readMutes(H5);
  const uiListRes = memo(H5, ['mute', '--list', '--json'], 'human', { AGENTMEM_UI: '1' });
  const uiMuteRes = memo(H5, ['mute', idBound], 'human', { AGENTMEM_UI: '1' });
  const outsideAfter = fs.readFileSync(outsideFile, 'utf8');
  // 清理目录联结后再测 mutes/sub 目录联结（验证 visit() 递归覆盖 mutes/ 内部）与 mutes/human.jsonl 文件软链接
  fs.unlinkSync(mutesLinkDir);
  fs.mkdirSync(mutesLinkDir, { recursive: true });
  const nestedLink = path.join(mutesLinkDir, 'sub');
  fs.symlinkSync(OUTSIDE, nestedLink, process.platform === 'win32' ? 'junction' : 'dir');
  let nestedBoundaryStatus = 0;
  try { boundaryMod.assertDataBoundary(H5); nestedBoundaryStatus = 200; } catch (e) { nestedBoundaryStatus = e.status || 0; }
  const uiNestedMuteRes = memo(H5, ['mute', idBound], 'human', { AGENTMEM_UI: '1' });
  fs.unlinkSync(nestedLink);

  let fileLinkTested = true;
  let fileBoundaryStatus = 403;
  let outsideFileRes = { status: 1 };
  let outsideFileAfter = outsideAfter;
  const innerLink = path.join(mutesLinkDir, 'human.jsonl');
  try {
    fs.symlinkSync(outsideFile, innerLink, 'file');
    try { boundaryMod.assertDataBoundary(H5); fileBoundaryStatus = 200; } catch (e) { fileBoundaryStatus = e.status || 0; }
    outsideFileRes = memo(H5, ['mute', idBound], 'human', { AGENTMEM_UI: '1' });
    outsideFileAfter = fs.readFileSync(outsideFile, 'utf8');
    fs.unlinkSync(innerLink);
  } catch (e) {
    if (e.code === 'EPERM') fileLinkTested = false;
    else throw e;
  }
  let hardlinkTested = true;
  let hardlinkReadRejected = false;
  let hardlinkWriteExit = 1;
  let hardlinkOutsideUnchanged = true;
  const hardlinkPath = path.join(mutesLinkDir, 'hardlink.jsonl');
  try {
    fs.linkSync(outsideFile, hardlinkPath);
    const hlRead = memoMod.readMutes(H5);
    hardlinkReadRejected = hlRead.muted.size === 0 && hlRead.boundaryBlocked === true;
    const hlWriteRes = memo(H5, ['mute', idBound], 'hardlink');
    hardlinkWriteExit = hlWriteRes.status;
    hardlinkOutsideUnchanged = fs.readFileSync(outsideFile, 'utf8') === outsideAfter;
    fs.unlinkSync(hardlinkPath);
  } catch (e) {
    if (e.code === 'EXDEV' || e.code === 'EPERM') hardlinkTested = false;
    else throw e;
  }
  ok('M9 数据边界拦截 mutes/ 库外链接与硬链接：assertDataBoundary 与 readMutes 拒绝，UI 读写 403 且库外文件未改',
    boundaryErrStatus === 403 && uiMuteRes.status !== 0
    && readMutesBlockedNonUi.muted.size === 0 && readMutesBlockedNonUi.errors.length > 0
    && uiListRes.status !== 0 && !uiListRes.out.includes('"x"')
    && nestedBoundaryStatus === 403 && uiNestedMuteRes.status !== 0
    && outsideAfter === outsideFileAfter
    && (!hardlinkTested || (hardlinkReadRejected && hardlinkWriteExit !== 0 && hardlinkOutsideUnchanged))
    && (!fileLinkTested || (fileBoundaryStatus === 403 && outsideFileRes.status !== 0)),
    `dirStatus=${boundaryErrStatus} nestedStatus=${nestedBoundaryStatus} uiListExit=${uiListRes.status} uiMuteExit=${uiMuteRes.status} hardlinkTested=${hardlinkTested} hlReadRej=${hardlinkReadRejected} hlWriteExit=${hardlinkWriteExit} fileLinkTested=${fileLinkTested}`);

  // ---------------------------------------------------------------- M10: 新 id 不继承静音（编辑 / 撤销编辑 / 恢复已忘记）
  const H6 = newHome('agentmem-mute-newid-');
  const PROJ6 = path.join(H6, 'proj');
  fs.mkdirSync(PROJ6, { recursive: true });
  const idEditOrig = addMem(H6, '新编号继承规则验证一', '编辑旧记忆生成新编号后，新编号不应继承原静音状态，必须重新参与注入。', 'human');
  const idRestoreOrig = addMem(H6, '新编号继承规则验证二', '忘记后再恢复已忘记记忆会生成新编号，新编号同样不应继承静音状态。', 'human');
  memo(H6, ['mute', idEditOrig], 'human');
  memo(H6, ['mute', idRestoreOrig], 'human');
  const m10Script = `
    import { editMemory, undoEdit, forgetRecord, restoreMemory } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'lib', 'memory-data.mjs')).href)};
    const edited = editMemory('human', ${JSON.stringify(idEditOrig)}, {
      title: '新编号继承规则验证一改',
      text: '编辑旧记忆生成新编号后，新编号不应继承原静音状态，必须重新参与注入。',
      type: 'note',
      tags: [],
    });
    const out = { editedId: edited.record.id };
    process.stdout.write(JSON.stringify(out));
  `;
  const editRes = spawnSync(process.execPath, ['--input-type=module', '-e', m10Script], {
    env: makeEnv(H6, 'human'), encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  if (editRes.status !== 0) throw new Error(`M10 editMemory 失败: ${editRes.stderr}`);
  const { editedId } = JSON.parse(editRes.stdout.trim());
  // 把编辑版也静音，再撤销编辑 -> 新生成的恢复版也不应静音；同时测试忘记后恢复
  memo(H6, ['mute', editedId], 'human');
  const m10Script2 = `
    import { undoEdit, forgetRecord, restoreMemory } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'lib', 'memory-data.mjs')).href)};
    const undone = undoEdit('human', ${JSON.stringify(editedId)}, ${JSON.stringify(idEditOrig)});
    forgetRecord('human', ${JSON.stringify(idRestoreOrig)}, '测试恢复');
    const restored = restoreMemory('human', ${JSON.stringify(idRestoreOrig)});
    process.stdout.write(JSON.stringify({ undoneId: undone.record.id, restoredId: restored.record.id }));
  `;
  const undoRestoreRes = spawnSync(process.execPath, ['--input-type=module', '-e', m10Script2], {
    env: makeEnv(H6, 'human'), encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  if (undoRestoreRes.status !== 0) throw new Error(`M10 undo/restore 失败: ${undoRestoreRes.stderr}`);
  const { undoneId, restoredId } = JSON.parse(undoRestoreRes.stdout.trim());

  const hookNewIds = hook(H6, { prompt: '新编号继承规则验证，编辑或恢复已忘记记忆后是否参与注入', session_id: 'newid-s1', cwd: PROJ6 }, 'human');
  const sigNewIds = new Set(nonEmpty(readOr(path.join(H6, 'signals', 'human.jsonl'))).map((l) => JSON.parse(l).memory));
  const mutesH6 = memoMod.readMutes(H6).muted;
  ok('M10 编辑、撤销编辑、恢复已忘记均生成未静音新 id 并可被自动注入',
    mutesH6.has(editedId)
    && !mutesH6.has(undoneId)
    && !mutesH6.has(restoredId)
    && sigNewIds.has(undoneId) && sigNewIds.has(restoredId)
    && !sigNewIds.has(idEditOrig) && !sigNewIds.has(idRestoreOrig)
    && hookNewIds.out.includes('新编号继承规则验证'),
    `undone=${undoneId} restored=${restoredId} injected=${JSON.stringify([...sigNewIds])}`);

  // ---------------------------------------------------------------- M11: flywheel --report 尝试注入最多记忆与静音标注
  const H7 = newHome('agentmem-mute-flywheel-');
  const idFlyMuted = addMem(H7, '高频噪声静音记忆', '将被静音并出现在尝试注入最多榜单中。');
  const idFlyOpen = addMem(H7, '高频正常记忆', '保持未静音并出现在尝试注入最多榜单中。');
  fs.mkdirSync(path.join(H7, 'signals'), { recursive: true });
  fs.writeFileSync(path.join(H7, 'signals', 'claude.jsonl'), [
    JSON.stringify({ kind: 'inject_attempt', session: 'mf1', memory: idFlyMuted, rr: 4.5, rank: 1, ts: '2026-10-29T01:00:00.000Z' }),
    JSON.stringify({ kind: 'inject_attempt', session: 'mf2', memory: idFlyMuted, rr: 4.4, rank: 1, ts: '2026-10-29T02:00:00.000Z' }),
    JSON.stringify({ kind: 'inject_attempt', session: 'mf3', memory: idFlyMuted, rr: 4.3, rank: 1, ts: '2026-10-29T03:00:00.000Z' }),
    JSON.stringify({ kind: 'inject_attempt', session: 'mf4', memory: idFlyOpen, rr: 4.1, rank: 1, ts: '2026-10-29T04:00:00.000Z' }),
    JSON.stringify({ kind: 'inject_attempt', session: 'mf5', memory: idFlyOpen, rr: 4.0, rank: 1, ts: '2026-10-29T05:00:00.000Z' }),
    JSON.stringify({ kind: 'inject_confirmed', session: 'mf1', memory: idFlyMuted, attemptTs: '2026-10-29T01:00:00.000Z', ts: '2026-10-29T01:01:00.000Z' }),
    JSON.stringify({ kind: 'inject_confirmed', session: 'mf4', memory: idFlyOpen, attemptTs: '2026-10-29T04:00:00.000Z', ts: '2026-10-29T04:01:00.000Z' }),
    JSON.stringify({ kind: 'inject_confirmed', session: 'mf5', memory: idFlyOpen, attemptTs: '2026-10-29T05:00:00.000Z', ts: '2026-10-29T05:01:00.000Z' }),
  ].join('\n') + '\n', 'utf8');
  memo(H7, ['mute', idFlyMuted]);
  const snapshotDir = (dir) => {
    const out = [];
    const walk = (cur, base) => {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = base ? `${base}/${ent.name}` : ent.name;
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) { out.push(['dir', rel]); walk(full, rel); }
        else out.push(['file', rel, fs.readFileSync(full, 'utf8')]);
      }
    };
    walk(dir, '');
    return JSON.stringify(out);
  };
  const h7Before = snapshotDir(H7);
  const flyJsonRes = memo(H7, ['flywheel', '--report', '--json']);
  const h7AfterJson = snapshotDir(H7);
  const flyTextRes = memo(H7, ['flywheel', '--report']);
  const h7AfterText = snapshotDir(H7);
  const flyJson = JSON.parse(flyJsonRes.out.trim().split('\n').pop() || '{}');
  const flyLines = flyTextRes.out.split(/\r?\n/);
  const flyConfHeadIdx = flyLines.indexOf('确认注入最多的记忆：');
  const flyHeadIdx = flyLines.indexOf('尝试注入条次最多的记忆：');
  const flyConfirmedLines = flyConfHeadIdx >= 0 && flyHeadIdx > flyConfHeadIdx
    ? flyLines.slice(flyConfHeadIdx + 1, flyHeadIdx).filter((l) => l.trim())
    : [];
  const flyAttemptLines = flyHeadIdx >= 0 ? flyLines.slice(flyHeadIdx + 1).filter((l) => l.trim()) : [];
  ok('M11 memo flywheel --report 展示尝试注入最多记忆及静音标记，不改确认榜单且保持只读',
    flyJsonRes.status === 0 && flyTextRes.status === 0
    && flyJson.topMemories?.length === 2
    && flyJson.topMemories[0].id === idFlyOpen && flyJson.topMemories[0].count === 2
    && flyJson.topMemories[1].id === idFlyMuted && flyJson.topMemories[1].count === 1
    && flyJson.topAttemptMemories?.length === 2
    && flyJson.topAttemptMemories[0].id === idFlyMuted && flyJson.topAttemptMemories[0].count === 3 && flyJson.topAttemptMemories[0].muted === true
    && flyJson.topAttemptMemories[1].id === idFlyOpen && flyJson.topAttemptMemories[1].count === 2 && flyJson.topAttemptMemories[1].muted === false
    && flyConfirmedLines.length === 2
    && flyConfirmedLines[0].startsWith(`  1. ${idFlyOpen}`) && flyConfirmedLines[0].includes('2 次')
    && flyConfirmedLines[1].startsWith(`  2. ${idFlyMuted}`) && flyConfirmedLines[1].includes('1 次')
    && flyAttemptLines.length === 2
    && flyAttemptLines[0].startsWith(`  1. ${idFlyMuted}`) && flyAttemptLines[0].includes('3 次') && flyAttemptLines[0].includes('[已静音]')
    && flyAttemptLines[1].startsWith(`  2. ${idFlyOpen}`) && flyAttemptLines[1].includes('2 次') && !flyAttemptLines[1].includes('[已静音]')
    && !fs.existsSync(path.join(H7, 'auto.log'))
    && h7Before === h7AfterJson && h7Before === h7AfterText,
    `topMemories=${JSON.stringify(flyJson.topMemories)} topAttempt=${JSON.stringify(flyJson.topAttemptMemories)} ro=${h7Before === h7AfterJson && h7Before === h7AfterText}`);
} finally {
  for (const h of TEMP_HOMES) {
    try { fs.rmSync(h, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
  }
}

const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed}/${results.length} 通过`);
process.exit(passed === results.length ? 0 : 1);
