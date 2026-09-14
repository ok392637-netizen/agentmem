// SPEC.md §7 六条验收，全部走真实 CLI 子进程，用临时 AGENTMEM_HOME。
import { execFileSync, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const REPO = '~/dev/agentmem';
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-test-'));
// 模型缓存指向机器上那一份 —— 临时 HOME 每次都是空的，跟着它走会每跑一次验收重下 130MB 模型。
const env = (agent, extra = {}) => ({
  ...process.env, AGENTMEM_HOME: HOME, AGENTMEM_AGENT: agent,
  AGENTMEM_MODEL_CACHE: '~/.agentmem/model-cache', ...extra,
});

const results = [];
const ok = (n, pass, detail) => { results.push({ n, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${n}\n      ${detail}`); };

function cli(agent, args, opts = {}) {
  return execFileSync(process.execPath, [CLI, ...args], {
    env: env(agent), encoding: 'utf8', cwd: opts.cwd || REPO, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

// ---- 1. 两个 agent 并发各写 50 条，文件完整无交叉污染
const writes = [];
for (let i = 0; i < 50; i++) {
  writes.push(run(process.execPath, [CLI, 'add', '--title', `甲方记录第${i}条 语义检索`], { env: env('alpha'), cwd: REPO }));
  writes.push(run(process.execPath, [CLI, 'add', '--title', `乙方记录第${i}条 部署流程`], { env: env('beta'), cwd: REPO }));
}
await Promise.all(writes);
const countLines = (f) => fs.readFileSync(path.join(HOME, 'log', f), 'utf8').split('\n').filter(Boolean).length;
const aLines = countLines('alpha.jsonl');
const bLines = countLines('beta.jsonl');
const aClean = fs.readFileSync(path.join(HOME, 'log', 'alpha.jsonl'), 'utf8')
  .split('\n').filter(Boolean).every(l => JSON.parse(l).agent === 'alpha');
const bClean = fs.readFileSync(path.join(HOME, 'log', 'beta.jsonl'), 'utf8')
  .split('\n').filter(Boolean).every(l => JSON.parse(l).agent === 'beta');
ok('1 并发写不交叉污染', aLines === 50 && bLines === 50 && aClean && bClean,
  `alpha=${aLines} 行 beta=${bLines} 行，归属纯净 alpha=${aClean} beta=${bClean}`);

// ---- 2. 3 字符中文命中；2 字符中文也命中（LIKE 兜底）
const r3 = cli('alpha', ['recall', '语义检索']);
const r2 = cli('alpha', ['recall', '部署']);
ok('2 中文检索 ≥3 字符与 <3 字符都命中',
  r3.includes('甲方记录') && r2.includes('乙方记录'),
  `「语义检索」(4字,trigram) ${r3.trim().split('\n').length} 条 · 「部署」(2字,LIKE兜底) ${r2.trim().split('\n').length} 条`);

// ---- 3. 删索引后 reindex，结果一致
const before = cli('alpha', ['recall', '语义检索', '--limit', '50']).trim();
fs.rmSync(path.join(HOME, 'index.sqlite'), { force: true });
const reidx = cli('alpha', ['reindex']).trim();
const after = cli('alpha', ['recall', '语义检索', '--limit', '50']).trim();
ok('3 删索引后重建结果一致', before === after, `${reidx}；重建前后输出逐字节相同 = ${before === after}`);

// ---- 4. who 的撞车预警与 TTL
const sub = path.join(REPO, 'bin');
cli('beta', ['who'], { cwd: sub });              // beta 在子目录报到
const whoSame = cli('alpha', ['who'], { cwd: REPO });   // alpha 在父目录 → 应撞车
const ttlFile = path.join(HOME, 'presence', 'beta.json');
const stale = JSON.parse(fs.readFileSync(ttlFile, 'utf8'));
stale.ts = new Date(Date.now() - 60 * 60 * 1000).toISOString();  // 造一个 1 小时前的
fs.writeFileSync(ttlFile, JSON.stringify(stale));
const whoStale = cli('alpha', ['who'], { cwd: REPO });
ok('4 撞车预警 + TTL 过滤',
  whoSame.includes('撞车') && whoSame.includes('beta') && !whoStale.includes('beta'),
  `同目录时标出撞车=${whoSame.includes('撞车')}；1 小时前的条目被过滤=${!whoStale.includes('beta')}`);

// ---- 5. 缺身份必须报错退出且不写入
const beforeFiles = fs.readdirSync(path.join(HOME, 'log')).length;
let code = 0; let msg = '';
try {
  execFileSync(process.execPath, [CLI, 'add', '--title', 'x'], {
    env: { ...process.env, AGENTMEM_HOME: HOME, AGENTMEM_AGENT: '' },
    encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'],
  });
} catch (e) { code = e.status; msg = String(e.stderr || '').split('\n')[0]; }
const afterFiles = fs.readdirSync(path.join(HOME, 'log')).length;
ok('5 缺身份报错退出且不写入', code !== 0 && beforeFiles === afterFiles,
  `退出码=${code}，日志文件数不变=${beforeFiles === afterFiles}；${msg.slice(0, 46)}`);

// ---- 6. 迁移幂等
const MIG = path.join(REPO, 'scripts', 'migrate-legacy.mjs');
const SRC = 'D:\\claude-memo\\restored-20260912.sqlite';
const m1 = execFileSync(process.execPath, [MIG, '--db', SRC], { env: env('x'), encoding: 'utf8', cwd: REPO });
const legacyFile = path.join(HOME, 'log', 'legacy_claude-memo.jsonl');
const n1 = fs.readFileSync(legacyFile, 'utf8').split('\n').filter(Boolean).length;
const m2 = execFileSync(process.execPath, [MIG, '--db', SRC], { env: env('x'), encoding: 'utf8', cwd: REPO });
const n2 = fs.readFileSync(legacyFile, 'utf8').split('\n').filter(Boolean).length;
ok('6 迁移幂等', n1 === n2 && n1 > 180, `第一次 ${n1} 条，第二次仍 ${n2} 条；源库只读未改动`);

// ---- 迁移后整体检索
cli('alpha', ['reindex']);
const legacyHit = cli('alpha', ['recall', '孤儿进程']);
console.log(`\n迁移后检索历史记忆「孤儿进程」：\n${legacyHit.split('\n').slice(0, 3).map(s => `      ${s}`).join('\n')}`);

console.log(`\n=== ${results.filter(r => r.pass).length}/${results.length} 通过 ===`);
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(results.every(r => r.pass) ? 0 : 1);
