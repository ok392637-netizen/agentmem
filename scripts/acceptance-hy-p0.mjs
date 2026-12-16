// Hy Memory P0 Part 1 acceptance tests (isolated temp AGENTMEM_HOME and isolated model-cache copy; never writes ~/.agentmem).
// Covers:
//  H1: Optional Hy schema fields in addMemory + CLI + SQLite mem/mem_meta columns & exact values
//  H2: Auto-populate workspace (normalized git root / cwd) and branch (worktree, repo, subdir, non-git, empty cwd, edit/restore legacy no-cwd)
//  H3: Backward-compatible legacy JSONL replay without mutating raw JSONL (checked after recall & reindex)
//  H4: Graceful SQLite schema upgrade from legacy 8-column mem table (mem/mem_meta/vec integrity & legacy recall)
//  H5: search_keys independent verification across FTS5, vec embedding, reranker logit, and 2-char LIKE fallback
//  H6: lib/scribe.mjs auto-extracted candidates + review commit + UI sanitize redaction on Hy metadata
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'libsql';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const SEED_MODEL_CACHE = process.env.AGENTMEM_MODEL_CACHE || path.join(os.homedir(), '.agentmem', 'model-cache');

// Guard parent process and isolate model cache so ~/.agentmem is never written to.
process.env.AGENTMEM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-hyp0-guard-'));
const ISOLATED_MODEL_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-hyp0-mcache-'));
if (fs.existsSync(SEED_MODEL_CACHE)) {
  fs.cpSync(SEED_MODEL_CACHE, ISOLATED_MODEL_CACHE, { recursive: true, dereference: true });
}
const TEMP_DIRS = [process.env.AGENTMEM_HOME, ISOLATED_MODEL_CACHE];
const newDir = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(d);
  return d;
};

const results = [];
const ok = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`);
};

const sha256File = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const readJsonl = (f) => fs.readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

const makeEnv = (home, agent = 'claude', extra = {}) => ({
  ...process.env,
  AGENTMEM_HOME: home,
  AGENTMEM_AGENT: agent,
  AGENTMEM_MODEL_CACHE: ISOLATED_MODEL_CACHE,
  ...extra,
});

const runCli = (home, args, { agent = 'claude', cwd = REPO, extra = {} } = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env: makeEnv(home, agent, extra),
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return { status: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
};

const normWin = (p) => {
  const r = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' || /^[A-Za-z]:\//.test(r) ? r.toLowerCase() : r;
};

const eqArr = (a, b) => Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);

try {
  // ---------------------------------------------------------------- H1: Optional Hy schema fields & SQLite columns
  const H1 = newDir('agentmem-hyp0-h1-');
  const addH1Full = runCli(H1, [
    'add',
    '--title', 'pnpm 更新后 DSH 插件失效处理',
    '--text', '每次执行 pnpm install 后检查插件链接是否被清理，必要时重装扩展目录。',
    '--type', 'pitfall',
    '--scene', 'coding',
    '--scope', 'repo',
    '--supersedes', 'legacy-id-001',
    '--search-keys', 'DSH 不召回,plugin 被 pnpm 清掉',
    '--applies-when', 'Windows,DSH desktop profile',
  ]);
  const idH1 = (addH1Full.out.match(/已记录 ([0-9a-f-]{36})/) || [])[1];

  const addH1MinScript = `
    import { addMemory } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'lib', 'memo.mjs')).href)};
    const { record } = addMemory('claude', {
      title: '带来源最小字段测试',
      text: '验证省略可选参数时的默认值与 sources 落盘。',
      sources: [{ agent: 'claude', session: 's-1', file: 'sess.jsonl', range: [1, 5], hash: 'abc' }],
    });
    process.stdout.write(JSON.stringify(record));
  `;
  const addH1MinRes = spawnSync(process.execPath, ['--input-type=module', '-e', addH1MinScript], {
    env: makeEnv(H1, 'claude'), cwd: REPO, encoding: 'utf8', windowsHide: true,
  });
  const recH1Min = JSON.parse(addH1MinRes.stdout.trim() || '{}');

  const recallH1 = runCli(H1, ['recall', 'pnpm install', '--no-rerank', '--json']);
  const logH1 = readJsonl(path.join(H1, 'log', 'claude.jsonl'));
  const recH1 = logH1.find((r) => r.id === idH1);

  const db1 = new Database(path.join(H1, 'index.sqlite'));
  const memCols1 = db1.prepare('PRAGMA table_info(mem)').all().map((c) => c.name);
  const metaCols1 = db1.prepare('PRAGMA table_info(mem_meta)').all().map((c) => c.name);
  const memRow1 = db1.prepare('SELECT id, search_keys FROM mem WHERE id=?').get(idH1);
  const metaRow1 = db1.prepare('SELECT * FROM mem_meta WHERE id=?').get(idH1);
  const metaRowMin = db1.prepare('SELECT * FROM mem_meta WHERE id=?').get(recH1Min.id);
  db1.close();

  const expectedMetaCols = ['id', 'schema', 'scene', 'scope', 'workspace', 'branch', 'status', 'supersedes', 'search_keys', 'applies_when', 'sources'];
  ok('H1 可选 Hy 字段完整落盘 JSONL 与 SQLite mem/mem_meta，缺省字段默认安全',
    addH1Full.status === 0 && addH1MinRes.status === 0 && recallH1.status === 0 && Boolean(recH1)
    && recH1.schema === 'hy-p0' && recH1.scene === 'coding' && recH1.scope === 'repo' && recH1.status === 'active'
    && recH1.supersedes === 'legacy-id-001'
    && eqArr(recH1.search_keys, ['DSH 不召回', 'plugin 被 pnpm 清掉'])
    && eqArr(recH1.applies_when, ['Windows', 'DSH desktop profile'])
    && recH1Min.sources?.[0]?.hash === 'abc' && !('scene' in recH1Min) && !('search_keys' in recH1Min)
    && memCols1.includes('search_keys')
    && memRow1?.search_keys === 'DSH 不召回\nplugin 被 pnpm 清掉'
    && expectedMetaCols.every((c) => metaCols1.includes(c))
    && metaRow1?.schema === 'hy-p0' && metaRow1?.scene === 'coding' && metaRow1?.scope === 'repo'
    && metaRow1?.status === 'active' && metaRow1?.supersedes === 'legacy-id-001'
    && eqArr(JSON.parse(metaRow1?.search_keys || '[]'), ['DSH 不召回', 'plugin 被 pnpm 清掉'])
    && eqArr(JSON.parse(metaRow1?.applies_when || '[]'), ['Windows', 'DSH desktop profile'])
    && metaRowMin?.scene === '' && metaRowMin?.scope === '' && metaRowMin?.status === 'active'
    && JSON.parse(metaRowMin?.sources || '[]')[0]?.session === 's-1',
    `memCols=${memCols1.join(',')} metaCols=${metaCols1.join(',')} memKeys=${JSON.stringify(memRow1?.search_keys)}`);

  // ---------------------------------------------------------------- H2: Auto workspace & branch + legacy edit/restore guard
  const H2 = newDir('agentmem-hyp0-h2-');
  const fakeRepo = newDir('agentmem-hyp0-git-');
  execFileSync('git', ['init', '-b', 'feat/hy-test'], { cwd: fakeRepo, stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'], {
    cwd: fakeRepo, stdio: 'pipe', windowsHide: true,
  });
  const fakeSub = path.join(fakeRepo, 'nested', 'dir');
  fs.mkdirSync(fakeSub, { recursive: true });
  const gitSubRun = runCli(H2, ['add', '--title', '仓库子目录测试', '--text', '验证子目录自动解析为归一化 git 根路径与当前分支。'], {
    cwd: fakeSub,
  });
  const idGitSub = (gitSubRun.out.match(/已记录 ([0-9a-f-]{36})/) || [])[1];

  // Isolated git worktree
  const wtDir = path.join(newDir('agentmem-hyp0-wt-'), 'wt-leaf');
  execFileSync('git', ['worktree', 'add', '-b', 'wt/hy-branch', wtDir], { cwd: fakeRepo, stdio: 'pipe', windowsHide: true });
  const wtSub = path.join(wtDir, 'pkg');
  fs.mkdirSync(wtSub, { recursive: true });
  const wtRun = runCli(H2, ['add', '--title', '独立 worktree 测试', '--text', '验证 git worktree 下归属到 worktree 根与 worktree 分支。'], {
    cwd: wtSub,
  });
  const idWt = (wtRun.out.match(/已记录 ([0-9a-f-]{36})/) || [])[1];

  // Plain non-git directory
  const plainDir = newDir('agentmem-hyp0-plain-');
  const plainRun = runCli(H2, ['add', '--title', '非仓库目录测试', '--text', '非 git 目录时 workspace 退回归一化 cwd，branch 为空。'], {
    cwd: plainDir,
  });
  const idPlain = (plainRun.out.match(/已记录 ([0-9a-f-]{36})/) || [])[1];

  // Legacy edit/restore without cwd (both missing cwd and empty cwd) inside a git repo must NOT backfill process.cwd()
  const H2Legacy = newDir('agentmem-hyp0-h2legacy-');
  fs.mkdirSync(path.join(H2Legacy, 'log'), { recursive: true });
  const legMissingId = crypto.randomUUID();
  const legEmptyId = crypto.randomUUID();
  const legForgottenId = crypto.randomUUID();
  fs.writeFileSync(path.join(H2Legacy, 'log', 'claude.jsonl'), [
    JSON.stringify({ id: legMissingId, ts: '2026-09-20T00:00:00.000Z', agent: 'claude', type: 'note', title: '无cwd字段', text: '旧记录缺少cwd字段' }),
    JSON.stringify({ id: legEmptyId, ts: '2026-09-20T00:01:00.000Z', agent: 'claude', cwd: '', type: 'note', title: '空cwd字段', text: '旧记录cwd为空字符串' }),
    JSON.stringify({ id: legForgottenId, ts: '2026-09-20T00:02:00.000Z', agent: 'claude', type: 'note', title: '待恢复无cwd', text: '被忘记的缺cwd旧记录' }),
    JSON.stringify({ id: crypto.randomUUID(), ts: '2026-09-20T00:03:00.000Z', agent: 'claude', forget: legForgottenId, reason: 'test' }),
  ].join('\n') + '\n', 'utf8');

  const legacyEditRestoreScript = `
    import { editMemory, restoreMemory } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'lib', 'memory-data.mjs')).href)};
    const e1 = editMemory('claude', ${JSON.stringify(legMissingId)}, { title: '改后无cwd', text: '编辑后仍不盲填归属', type: 'note', tags: [] });
    const e2 = editMemory('claude', ${JSON.stringify(legEmptyId)}, { title: '改后空cwd', text: '编辑后仍不盲填归属', type: 'note', tags: [] });
    const r1 = restoreMemory('claude', ${JSON.stringify(legForgottenId)});
    process.stdout.write(JSON.stringify({ e1: e1.record, e2: e2.record, r1: r1.record }));
  `;
  const legRes = spawnSync(process.execPath, ['--input-type=module', '-e', legacyEditRestoreScript], {
    env: makeEnv(H2Legacy, 'claude'), cwd: REPO, encoding: 'utf8', windowsHide: true,
  });
  const legJson = JSON.parse(legRes.stdout.trim() || '{}');

  const logH2 = new Map(readJsonl(path.join(H2, 'log', 'claude.jsonl')).map((r) => [r.id, r]));
  const rGit = logH2.get(idGitSub);
  const rWt = logH2.get(idWt);
  const rPlain = logH2.get(idPlain);

  // Clean up worktree before removing temp dirs
  try { execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: fakeRepo, stdio: 'pipe', windowsHide: true }); } catch {}

  ok('H2 自动填充 workspace 与 branch（子目录/worktree/非 git），编辑或恢复无 cwd 旧记录绝不盲填',
    gitSubRun.status === 0 && wtRun.status === 0 && plainRun.status === 0 && legRes.status === 0
    && rGit?.workspace === normWin(fakeRepo) && rGit?.branch === 'feat/hy-test'
    && rWt?.workspace === normWin(wtDir) && rWt?.branch === 'wt/hy-branch'
    && rPlain?.workspace === normWin(plainDir) && rPlain?.branch === ''
    && legJson.e1?.workspace === '' && legJson.e1?.branch === ''
    && legJson.e2?.workspace === '' && legJson.e2?.branch === ''
    && legJson.r1?.workspace === '' && legJson.r1?.branch === '',
    `git=(${rGit?.workspace}, ${rGit?.branch}) wt=(${rWt?.workspace}, ${rWt?.branch}) plain=(${rPlain?.workspace}, ${JSON.stringify(rPlain?.branch)}) legEdit=${JSON.stringify([legJson.e1?.workspace, legJson.e2?.workspace, legJson.r1?.workspace])}`);

  // ---------------------------------------------------------------- H3: Legacy JSONL replay without mutating raw JSONL
  const H3 = newDir('agentmem-hyp0-h3-');
  fs.mkdirSync(path.join(H3, 'log'), { recursive: true });
  const legacyId = crypto.randomUUID();
  const legacyNoCwdId = crypto.randomUUID();
  const legacyLogPath = path.join(H3, 'log', 'claude.jsonl');
  fs.writeFileSync(legacyLogPath, [
    JSON.stringify({
      id: legacyId,
      ts: '2026-09-20T08:00:00.000Z',
      agent: 'claude',
      cwd: 'C:\\legacy\\proj',
      type: 'pitfall',
      title: '旧日志兼容性验证记忆',
      text: '历史 JSONL 没有 workspace/branch/status/search_keys 字段时应原样重放且不改原文件。',
      tags: ['legacy'],
    }),
    JSON.stringify({
      id: legacyNoCwdId,
      ts: '2026-09-21T08:00:00.000Z',
      agent: 'claude',
      cwd: '',
      type: 'solution',
      title: '历史无目录记录不盲填归属',
      text: '历史自动提取记忆 cwd 为空时，重放后 workspace 和 branch 保持空串。',
      tags: ['auto'],
    }),
  ].join('\n') + '\n', 'utf8');
  const hashBeforeH3 = sha256File(legacyLogPath);

  const recallH3 = runCli(H3, ['recall', '旧日志兼容性验证', '--no-rerank', '--json']);
  const hashAfterRecallH3 = sha256File(legacyLogPath);
  const reindexH3 = runCli(H3, ['reindex']);
  const hashAfterReindexH3 = sha256File(legacyLogPath);
  const hitsH3 = JSON.parse(recallH3.out.trim().split('\n').pop() || '[]');

  const db3 = new Database(path.join(H3, 'index.sqlite'));
  const metaLegacy1 = db3.prepare('SELECT * FROM mem_meta WHERE id=?').get(legacyId);
  const metaLegacy2 = db3.prepare('SELECT * FROM mem_meta WHERE id=?').get(legacyNoCwdId);
  db3.close();

  const checkLegacyDefaults = (m) => m && m.schema === '' && m.scene === '' && m.scope === ''
    && m.workspace === '' && m.branch === '' && m.status === 'active' && m.supersedes === ''
    && m.search_keys === '[]' && m.applies_when === '[]' && m.sources === '[]';

  ok('H3 旧版 JSONL 重放兼容（recall 与 reindex 均不改原始 JSONL，且双记录默认字段一致）',
    recallH3.status === 0 && reindexH3.status === 0
    && hashBeforeH3 === hashAfterRecallH3 && hashBeforeH3 === hashAfterReindexH3
    && hitsH3.some((r) => r.id === legacyId)
    && checkLegacyDefaults(metaLegacy1)
    && checkLegacyDefaults(metaLegacy2),
    `hashAfterRecall=${hashBeforeH3 === hashAfterRecallH3} hashAfterReindex=${hashBeforeH3 === hashAfterReindexH3} hits=${hitsH3.length}`);

  // ---------------------------------------------------------------- H4: Graceful SQLite schema upgrade from legacy 8-column mem
  const H4 = newDir('agentmem-hyp0-h4-');
  fs.mkdirSync(path.join(H4, 'log'), { recursive: true });
  const h4LegacyId = crypto.randomUUID();
  const h4NewId = crypto.randomUUID();
  const h4LogPath = path.join(H4, 'log', 'claude.jsonl');
  fs.writeFileSync(h4LogPath, [
    JSON.stringify({
      id: h4LegacyId,
      ts: '2026-09-22T08:00:00.000Z',
      agent: 'claude',
      cwd: '',
      type: 'note',
      title: '升级前已索引的旧记忆紫微星',
      text: '模拟旧版 8 列 mem 表里已经存在的水位记录，升级后仍应完整留在新索引并可召回。',
      tags: [],
    }),
    JSON.stringify({
      id: h4NewId,
      ts: '2026-12-16T01:00:00.000Z',
      agent: 'claude',
      cwd: REPO,
      type: 'solution',
      title: 'SQLite 并发锁等待超时配置',
      text: '多进程并发检索时配置 busy_timeout=5000 避免立即报错。',
      tags: ['sqlite'],
      search_keys: ['数据库锁死升级修复验证词'],
    }),
  ].join('\n') + '\n', 'utf8');
  const hashBeforeH4 = sha256File(h4LogPath);

  const db4Legacy = new Database(path.join(H4, 'index.sqlite'));
  db4Legacy.exec(`
    CREATE VIRTUAL TABLE mem USING fts5(id UNINDEXED, agent UNINDEXED, ts UNINDEXED, cwd UNINDEXED, type UNINDEXED, tags, title, text, tokenize='trigram');
    CREATE TABLE srcmark(file TEXT PRIMARY KEY, lines INTEGER NOT NULL);
    CREATE TABLE vec(id TEXT PRIMARY KEY, v BLOB NOT NULL);
    CREATE TABLE forgotten(id TEXT PRIMARY KEY);
    CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
  `);
  db4Legacy.prepare('INSERT INTO mem(id,agent,ts,cwd,type,tags,title,text) VALUES (?,?,?,?,?,?,?,?)')
    .run(h4LegacyId, 'claude', '2026-09-22T08:00:00.000Z', '', 'note', '', '升级前已索引的旧记忆紫微星', '模拟旧版 8 列 mem 表里已经存在的水位记录。');
  db4Legacy.prepare('INSERT INTO srcmark(file, lines) VALUES (?, ?)').run('claude.jsonl', 1);
  db4Legacy.prepare('INSERT INTO vec(id, v) VALUES (?, ?)').run(h4LegacyId, Buffer.alloc(384 * 4));
  db4Legacy.prepare("INSERT INTO meta(k, v) VALUES ('forgotten-backfill', '1')").run();
  db4Legacy.close();

  const recallH4New = runCli(H4, ['recall', '数据库锁死升级修复验证词', '--no-rerank', '--json']);
  const recallH4Old = runCli(H4, ['recall', '升级前已索引的旧记忆紫微星', '--no-rerank', '--json']);
  const hashAfterH4 = sha256File(h4LogPath);
  const hitsH4New = JSON.parse(recallH4New.out.trim().split('\n').pop() || '[]');
  const hitsH4Old = JSON.parse(recallH4Old.out.trim().split('\n').pop() || '[]');

  const db4Upgraded = new Database(path.join(H4, 'index.sqlite'));
  const memCols4 = db4Upgraded.prepare('PRAGMA table_info(mem)').all().map((c) => c.name);
  const memOldRow = db4Upgraded.prepare('SELECT id, title FROM mem WHERE id=?').get(h4LegacyId);
  const memNewRow = db4Upgraded.prepare('SELECT id, search_keys FROM mem WHERE id=?').get(h4NewId);
  const metaOldRow = db4Upgraded.prepare('SELECT id, status FROM mem_meta WHERE id=?').get(h4LegacyId);
  const metaNewRow = db4Upgraded.prepare('SELECT id, search_keys FROM mem_meta WHERE id=?').get(h4NewId);
  const vecOldRow = db4Upgraded.prepare('SELECT id, v FROM vec WHERE id=?').get(h4LegacyId);
  const vecNewRow = db4Upgraded.prepare('SELECT id, v FROM vec WHERE id=?').get(h4NewId);
  db4Upgraded.close();

  const vecValid = (blob) => {
    if (!blob) return false;
    const bytes = blob instanceof ArrayBuffer ? new Uint8Array(blob) : new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
    if (bytes.byteLength !== 384 * 4) return false;
    const owned = new Uint8Array(bytes);
    const f32 = new Float32Array(owned.buffer);
    let normSq = 0;
    for (let i = 0; i < f32.length; i++) {
      if (!Number.isFinite(f32[i])) return false;
      normSq += f32[i] * f32[i];
    }
    return normSq > 0.5;
  };

  ok('H4 旧版 8 列 index.sqlite 平滑升级：新旧记录均完整入 mem/mem_meta/vec 且可召回，原 JSONL 未改动',
    recallH4New.status === 0 && recallH4Old.status === 0 && hashBeforeH4 === hashAfterH4
    && memCols4.includes('search_keys')
    && memOldRow?.title === '升级前已索引的旧记忆紫微星' && memNewRow?.search_keys === '数据库锁死升级修复验证词'
    && metaOldRow?.status === 'active' && JSON.parse(metaNewRow?.search_keys || '[]').includes('数据库锁死升级修复验证词')
    && vecValid(vecOldRow?.v) && vecValid(vecNewRow?.v)
    && hitsH4New.some((r) => r.id === h4NewId) && hitsH4Old.some((r) => r.id === h4LegacyId),
    `oldMem=${Boolean(memOldRow)} newMem=${Boolean(memNewRow)} oldVecValid=${vecValid(vecOldRow?.v)} newVecValid=${vecValid(vecNewRow?.v)}`);

  // ---------------------------------------------------------------- H5: search_keys independent channel verification
  const H5 = newDir('agentmem-hyp0-h5-');
  const sharedTitle = 'EPERM 文件句柄锁占用排查';
  const sharedText = 'Windows 进程持有索引句柄时 rmSync 失败，必须先结束占用进程再执行重建。';
  const addWithKeys = runCli(H5, [
    'add',
    '--title', sharedTitle,
    '--text', sharedText,
    '--type', 'pitfall',
    '--search-keys', '为什么升级后软链接校验报错,锁死',
  ]);
  const idWithKeys = (addWithKeys.out.match(/已记录 ([0-9a-f-]{36})/) || [])[1];

  // Paired control record with identical title & text, WITHOUT search_keys
  const addWithoutKeys = runCli(H5, [
    'add',
    '--title', sharedTitle,
    '--text', sharedText,
    '--type', 'pitfall',
  ]);
  const idWithoutKeys = (addWithoutKeys.out.match(/已记录 ([0-9a-f-]{36})/) || [])[1];

  // Add distractors so limit=1/limit=5 proves ranking differentiation
  runCli(H5, ['add', '--title', '前端打包缓存目录配置', '--text', 'Vite 构建产物放在 dist 目录，清理缓存后重新执行 build。']);
  runCli(H5, ['add', '--title', '数据库迁移脚本幂等规则', '--text', 'SQL 迁移前检查列是否存在，避免重复 ALTER 报错。']);

  const paraphraseQuery = '为什么升级后软链接校验报错';
  // 5a: --no-rerank --limit 1 verifies FTS5 + embedding cosine ranking without cross-encoder
  const noRerankRun = runCli(H5, ['recall', paraphraseQuery, '--no-rerank', '--limit', '5', '--json']);
  const noRerankHits = JSON.parse(noRerankRun.out.trim().split('\n').pop() || '[]');
  const nrWith = noRerankHits.find((r) => r.id === idWithKeys);
  const nrWithout = noRerankHits.find((r) => r.id === idWithoutKeys);

  // 5b: full rerank verifies cross-encoder receives search_keys and boosts rr logit over identical control
  const rerankRun = runCli(H5, ['recall', paraphraseQuery, '--limit', '5', '--json']);
  const rerankHits = JSON.parse(rerankRun.out.trim().split('\n').pop() || '[]');
  const rrWith = rerankHits.find((r) => r.id === idWithKeys);
  const rrWithout = rerankHits.find((r) => r.id === idWithoutKeys);

  // 5c: Direct SQLite FTS5 & vec check + 2-char CJK LIKE verification
  const db5 = new Database(path.join(H5, 'index.sqlite'));
  const ftsHits = db5.prepare('SELECT id FROM mem WHERE mem MATCH ?').all('"为什么"').map((r) => r.id);
  const fts2CharHits = db5.prepare('SELECT id FROM mem WHERE mem MATCH ?').all('"锁死"').map((r) => r.id);
  const vecWith = db5.prepare('SELECT v FROM vec WHERE id=?').get(idWithKeys)?.v;
  const vecWithout = db5.prepare('SELECT v FROM vec WHERE id=?').get(idWithoutKeys)?.v;
  db5.close();
  const toBuf = (b) => {
    if (!b) return null;
    const bytes = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    return Buffer.from(bytes);
  };
  const bufWith = toBuf(vecWith);
  const bufWithout = toBuf(vecWithout);
  const vecPairValid = Boolean(bufWith && bufWithout && bufWith.byteLength === 384 * 4 && bufWithout.byteLength === 384 * 4 && !bufWith.equals(bufWithout));

  // 5d: 2-char CJK LIKE path (bypassed by FTS5 trigram)
  const like2Char = runCli(H5, ['recall', '锁死', '--limit', '5', '--no-rerank', '--json']);
  const likeHits = JSON.parse(like2Char.out.trim().split('\n').pop() || '[]');
  const likeWith = likeHits.find((r) => r.id === idWithKeys);
  const likeWithout = likeHits.find((r) => r.id === idWithoutKeys);

  ok('H5 search_keys 独立验证 FTS5、向量余弦、精排 logit 与两字 LIKE 兜底（同文对照均显著区分）',
    addWithKeys.status === 0 && addWithoutKeys.status === 0
    && Boolean(idWithKeys) && Boolean(idWithoutKeys) && idWithKeys !== idWithoutKeys
    && noRerankRun.status === 0 && rerankRun.status === 0 && like2Char.status === 0
    && ftsHits.includes(idWithKeys) && !ftsHits.includes(idWithoutKeys)
    && vecPairValid
    && noRerankHits[0]?.id === idWithKeys
    && typeof nrWith?.sim === 'number' && Number.isFinite(nrWith.sim)
    && typeof nrWithout?.sim === 'number' && Number.isFinite(nrWithout.sim)
    && nrWith.sim > nrWithout.sim
    && rerankHits[0]?.id === idWithKeys
    && typeof rrWith?.rr === 'number' && Number.isFinite(rrWith.rr)
    && typeof rrWithout?.rr === 'number' && Number.isFinite(rrWithout.rr)
    && rrWith.rr > rrWithout.rr
    && fts2CharHits.length === 0 && Boolean(likeWith) && likeWith.via.includes('字面') && !likeWithout?.via?.includes('字面'),
    `sim(${nrWith?.sim?.toFixed(4)} vs ${nrWithout?.sim?.toFixed(4)}) rr(${rrWith?.rr?.toFixed(2)} vs ${rrWithout?.rr?.toFixed(2)}) fts2=${fts2CharHits.length} like=${JSON.stringify(likeWith?.via)}`);

  // ---------------------------------------------------------------- H6: scribe + review causality & UI sanitize redaction
  const H6 = newDir('agentmem-hyp0-h6-');
  const ctDir = path.join(H6, 'ct');
  const xtDir = path.join(H6, 'xt');
  const stubFile = path.join(H6, 'stub.mjs');
  fs.mkdirSync(ctDir, { recursive: true });
  fs.mkdirSync(xtDir, { recursive: true });

  const scribeRepo = newDir('agentmem-hyp0-srepo-');
  execFileSync('git', ['init', '-b', 'scribe-branch-42'], { cwd: scribeRepo, stdio: 'pipe', windowsHide: true });
  const scribeSub = path.join(scribeRepo, 'packages', 'core');
  fs.mkdirSync(scribeSub, { recursive: true });

  fs.writeFileSync(stubFile, `
    import fs from 'node:fs';
    const input = fs.readFileSync(0, 'utf8');
    if (input.includes('【待审记忆】')) {
      process.stdout.write(JSON.stringify({ accept: true, reason: 'ok' }) + '\\n');
      process.exit(0);
    }
    const win = input.split('【会话片段】')[1] || '';
    const slice = win.trim().slice(0, 120);
    process.stdout.write(JSON.stringify({
      worth: true,
      type: 'pitfall',
      title: '自动提取工作区测试记忆',
      text: '验证 scribe 候选从会话记录读取 scribeSub 目录并归属到 scribe-branch-42。',
      quotes: [slice],
    }) + '\\n');
  `, 'utf8');

  fs.writeFileSync(path.join(H6, 'scribes.json'), JSON.stringify({
    claude: { model: 'stub', format: 'claude', transcripts: [path.join(ctDir, '*.jsonl')], runner: 'claude' },
    codex: { model: 'stub', format: 'codex', transcripts: [path.join(xtDir, '*.jsonl')], runner: 'codex' },
  }, null, 2), 'utf8');

  const FILLER = '我先复现了一下，然后逐个排查了调用链上的几个位置，确认问题不在参数解析那一层，'
    + '而是在进程的输入端。改完之后重新跑了一遍，现象彻底消失，边界情况也一并试过了。'
    + '顺带把相邻的两处同型写法也一并核对过，确认它们走的不是同一条路径，因此不受影响。'
    + '另外补了一条断言把这个行为钉住，先看到它是红的，再改实现让它变绿，避免写完就绿等于没断言到任何东西。'
    + '最后重跑了整套验收，确认没有把别的地方碰坏。';
  fs.writeFileSync(path.join(ctDir, 'sess.jsonl'), [
    JSON.stringify({ type: 'user', sessionId: 'sess-h6-1', timestamp: new Date().toISOString(), cwd: scribeSub, message: { role: 'user', content: '修一下 scribe 工作区归属' } }),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-h6-1',
      timestamp: new Date().toISOString(),
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: `好的，处理 scribeSub 目录的问题。${FILLER}` },
          { type: 'tool_use', name: 'Edit', input: {} },
        ],
      },
    }),
  ].join('\n') + '\n', 'utf8');

  const runnerEnv = {
    AGENTMEM_RUNNER_EXEC: JSON.stringify({
      claude: ['node', stubFile],
      codex: ['node', stubFile],
    }),
  };
  const scribeRun = runCli(H6, ['scribe'], { agent: 'claude', extra: runnerEnv });
  const logExistsBeforeReview = fs.existsSync(path.join(H6, 'log', 'claude.jsonl'));
  const pendingFilesBefore = fs.readdirSync(path.join(H6, 'pending')).filter((f) => f.endsWith('.json'));
  const pendingCand = pendingFilesBefore.length ? JSON.parse(fs.readFileSync(path.join(H6, 'pending', pendingFilesBefore[0]), 'utf8')) : null;
  const reviewRun = runCli(H6, ['review'], { agent: 'codex', extra: runnerEnv });
  const pendingFilesAfter = fs.readdirSync(path.join(H6, 'pending')).filter((f) => f.endsWith('.json'));
  const committedLines = fs.existsSync(path.join(H6, 'log', 'claude.jsonl'))
    ? readJsonl(path.join(H6, 'log', 'claude.jsonl'))
    : [];
  const committedRec = committedLines[0];

  // H6b: UI reviewCandidate sanitization must redact/allow-list ALL Hy fields (including schema/status/sources extra keys)
  // AND must NEVER probe out-of-store `.git` / `gitdir:` paths from untrusted candidate cwd.
  const H6UI = newDir('agentmem-hyp0-h6ui-');
  const outsideTrap = newDir('agentmem-hyp0-outside-');
  const outsideGitDir = path.join(outsideTrap, 'real-git');
  fs.mkdirSync(outsideGitDir, { recursive: true });
  fs.writeFileSync(path.join(outsideGitDir, 'HEAD'), 'ref: refs/heads/leaked-outside-branch\n', 'utf8');
  const fakeCwd = path.join(outsideTrap, 'fake-cwd');
  fs.mkdirSync(fakeCwd, { recursive: true });
  fs.writeFileSync(path.join(fakeCwd, '.git'), `gitdir: ${outsideGitDir}\n`, 'utf8');

  fs.mkdirSync(path.join(H6UI, 'pending'), { recursive: true });
  const sec = ['ghp', 'SecretToken1234567890123456'].join('_');
  const plainPass = 'unprefixed-plaintext-secret-999';
  const uiCandId = crypto.randomUUID();
  fs.writeFileSync(path.join(H6UI, 'pending', `${uiCandId}.json`), JSON.stringify({
    id: uiCandId,
    ts: new Date().toISOString(),
    agent: 'claude',
    model: 'stub',
    cwd: fakeCwd,
    workspace: `c:/proj/${sec}`,
    schema: `hy-${sec}`,
    status: `evil-${sec}`,
    scene: `coding-${sec}`,
    scope: `repo-${sec}`,
    supersedes: `old-${sec}`,
    search_keys: [`key-${sec}`],
    applies_when: [`env-${sec}`],
    sources: [{ agent: 'claude', session: `sess-${sec}`, file: `log-${sec}.jsonl`, password: plainPass, [sec]: 'key-leak-val' }],
    type: 'pitfall',
    title: `标题 ${sec}`,
    text: `正文 ${sec}`,
  }), 'utf8');

  const uiReviewScript = `
    import { gitRootOf, gitBranchOf } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'lib', 'workspace.mjs')).href)};
    import { reviewCandidate } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'lib', 'scribe.mjs')).href)};
    const uncBlocked = ['\\\\\\\\srv\\\\share\\\\repo', '//srv/share/repo', '/\\\\srv\\\\share\\\\repo', '\\\\/srv/share/repo']
      .every((p) => gitRootOf(p) === null && gitBranchOf(p) === '');
    const res = await reviewCandidate(${JSON.stringify(H6UI)}, ${JSON.stringify(uiCandId)}, 'approve');
    process.stdout.write(JSON.stringify({ record: res.record, uncBlocked }));
  `;
  const uiReviewRes = spawnSync(process.execPath, ['--input-type=module', '-e', uiReviewScript], {
    env: makeEnv(H6UI, 'human'), cwd: REPO, encoding: 'utf8', windowsHide: true,
  });
  const uiReviewOut = uiReviewRes.status === 0 ? JSON.parse(String(uiReviewRes.stdout || '{}')) : {};
  const uiLogPath = path.join(H6UI, 'log', 'claude.jsonl');
  const uiLogRaw = fs.existsSync(uiLogPath) ? fs.readFileSync(uiLogPath, 'utf8') : '';
  const uiPersisted = fs.existsSync(uiLogPath) ? readJsonl(uiLogPath).find((r) => r.id === uiCandId) : null;
  const uiRedactedAll = Boolean(uiPersisted)
    && uiReviewOut.uncBlocked === true
    && uiPersisted.schema === 'hy-p0'
    && uiPersisted.status === 'active'
    && uiPersisted.branch === ''
    && String(uiPersisted.workspace || '').includes('[REDACTED]')
    && String(uiPersisted.scene || '').includes('[REDACTED]')
    && String(uiPersisted.scope || '').includes('[REDACTED]')
    && String(uiPersisted.supersedes || '').includes('[REDACTED]')
    && String(uiPersisted.search_keys?.[0] || '').includes('[REDACTED]')
    && String(uiPersisted.applies_when?.[0] || '').includes('[REDACTED]')
    && String(uiPersisted.sources?.[0]?.session || '').includes('[REDACTED]')
    && String(uiPersisted.sources?.[0]?.file || '').includes('[REDACTED]')
    && uiPersisted.sources?.[0]?.password === undefined
    && uiPersisted.sources?.[0]?.[sec] === undefined
    && String(uiPersisted.title || '').includes('[REDACTED]')
    && String(uiPersisted.text || '').includes('[REDACTED]')
    && !uiLogRaw.toLowerCase().includes(sec.toLowerCase())
    && !uiLogRaw.includes(plainPass)
    && !uiLogRaw.includes('leaked-outside-branch');

  ok('H6 scribe 暂存 + review 消费入库因果闭环，且 UI 审核对新增 Hy 元数据完整脱敏',
    scribeRun.status === 0 && reviewRun.status === 0 && uiReviewRes.status === 0
    && !logExistsBeforeReview && pendingFilesBefore.length === 1 && pendingFilesAfter.length === 0
    && Boolean(pendingCand) && Boolean(committedRec)
    && committedRec.id === pendingCand.id
    && pendingCand.cwd === scribeSub && pendingCand.workspace === normWin(scribeRepo) && pendingCand.branch === 'scribe-branch-42'
    && committedRec.cwd === scribeSub && committedRec.workspace === normWin(scribeRepo) && committedRec.branch === 'scribe-branch-42'
    && committedRec.sources?.[0]?.session === 'sess-h6-1'
    && uiRedactedAll,
    `logBefore=${logExistsBeforeReview} pendBefore=${pendingFilesBefore.length} pendAfter=${pendingFilesAfter.length} idMatch=${committedRec?.id === pendingCand?.id} uiRedactedAll=${uiRedactedAll}`);
} finally {
  for (const d of TEMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
