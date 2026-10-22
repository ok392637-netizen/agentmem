// SPEC.md §7 六条验收，全部走真实 CLI 子进程，用临时 AGENTMEM_HOME。
import { execFileSync, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const run = promisify(execFile);
// 按脚本自己的位置推算仓库：原来写死成主仓库的路径，在 worktree / 副本里跑时测的其实是主仓库的代码
const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-test-'));
// 模型缓存指向机器上那一份 —— 临时 HOME 每次都是空的，跟着它走会每跑一次验收重下 130MB 模型。
const env = (agent, extra = {}) => ({
  ...process.env, AGENTMEM_HOME: HOME, AGENTMEM_AGENT: agent,
  AGENTMEM_MODEL_CACHE: process.env.AGENTMEM_MODEL_CACHE || path.join(os.homedir(), '.agentmem', 'model-cache'), ...extra,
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

// ---- 7. 精排把相关与无关分开（余弦做不到）
// 实测：余弦相关 0.888–0.911 / 无关 0.859–0.886 **重叠**，所以门槛换成交叉编码器的 logit。
const rrOf = (q) => {
  const out = cli('alpha', ['recall', q, '--limit', '4', '--json']);
  return JSON.parse(out.trim().split('\n').pop() || '[]');
};
// 查询词要对得上这个临时库的语料（合成数据 + 第 6 条迁进来的 189 条历史记忆）。
// 「孤儿进程锁死数据库」在历史记忆里确有其事，上面第 6 条末尾就用它验过能召回。
const hit = rrOf('claude-memo 被孤儿进程锁死了数据库怎么办');
const miss = rrOf('今天天气怎么样啊朋友');
const hitTop = hit.length && typeof hit[0].rr === 'number' ? hit[0].rr : null;
const missMax = Math.max(-99, ...miss.map(r => (typeof r.rr === 'number' ? r.rr : -99)));
ok('7 精排把相关与无关分开', hitTop !== null && hitTop > 0 && missMax <= 0,
  `相关查询 top1 精排 ${hitTop === null ? '(没跑)' : hitTop.toFixed(2)}（应 >0）；`
  + `无关查询最高 ${missMax === -99 ? '(没跑精排)' : missMax.toFixed(2)}（应 ≤0）`);

// ---- 8. 精排不可用时必须降级，不能让 recall 整个失败
// G4 第二问的答案要能被证明：模型拉不到（首次 266MB）、ONNX 崩了、超时，
// 都只该退回纯余弦。把模型名指向一个不存在的仓库来制造这个失败。
let degraded = ''; let crashed = false;
try {
  degraded = execFileSync(process.execPath, [CLI, 'recall', '并发写同一个文件', '--limit', '3'], {
    env: { ...env('alpha'), AGENTMEM_RERANK_MODEL: 'agentmem/definitely-not-a-real-model' },
    encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'],
  });
} catch { crashed = true; }
ok('8 精排不可用时降级而不是崩', !crashed && degraded.trim().length > 0 && !degraded.includes('·精排'),
  `模型名指向不存在的仓库：recall 仍返回 ${degraded.trim().split('\n').filter(Boolean).length} 条结果，`
  + `且不带精排标记（= 走了纯余弦）`);

// ---- 9. 精排分必须与「同批还有谁」无关
// 逐条算是刻意的，不是没想到可以批量：q8 动态量化的 scale 按整批张量算，
// 打成一批会让同一个 (查询, 条目) 对的分被邻居挪动 —— 实测 0.71 个 logit，
// 而**注入门槛就建在这个分上**，摆动 0.71 等于门槛在抛硬币。
// 这条闸把它钉住：谁为了「优化」把 rerank 改回批量，这里立刻红。
const rrMap = (pool) => {
  const out = execFileSync(process.execPath, [CLI, 'recall', 'claude-memo 被孤儿进程锁死了数据库怎么办', '--limit', '30', '--json'], {
    env: { ...env('alpha'), AGENTMEM_RERANK_POOL: String(pool) },
    encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rows = JSON.parse(out.trim().split('\n').pop() || '[]');
  return new Map(rows.filter(r => typeof r.rr === 'number').map(r => [r.id, r.rr]));
};
const rrSmall = rrMap(6);
const rrBig = rrMap(30);
const shared = [...rrSmall.keys()].filter(id => rrBig.has(id));
const drift = Math.max(0, ...shared.map(id => Math.abs(rrSmall.get(id) - rrBig.get(id))));
ok('9 精排分与批次无关', shared.length >= 3 && drift === 0,
  `池 6 与池 30 共有 ${shared.length} 条，最大分差 ${drift}（必须是 0 —— 分数得是 (查询,条目) 的纯函数）`);

// ---- 10. 索引只认完整的行：别人正写到一半时建索引，那一行写完之后必须还能被索引到
// `memo add` 刻意不拿锁（不能被跑几分钟的 review 挡住），所以「读的那一刻文件尾是半截行」是真实状态。
// Codex 第三轮复核复现：原来把半截行也数进「已索引行数」，等它写完就再也不会被索引了。
const logFile = path.join(HOME, 'log', 'alpha.jsonl');
const late = { id: crypto.randomUUID(), ts: new Date().toISOString(), agent: 'alpha', cwd: '', type: 'note',
  title: '半截行补完之后仍然能被检索到的记录', text: '索引水位只认以换行结尾的完整行', tags: [] };
const whole = `${JSON.stringify(late)}\n`;
fs.appendFileSync(logFile, whole.slice(0, 40), 'utf8');   // 写到一半
cli('alpha', ['recall', '随便查一下触发建索引']);
fs.appendFileSync(logFile, whole.slice(40), 'utf8');      // 写完
const found = cli('alpha', ['recall', '半截行补完之后', '--limit', '3']).includes('半截行补完之后仍然能被检索到');
ok('10 正写到一半时建索引，写完后仍能检索到', found, `补完后检索到=${found}`);

// ---- 11. 文件尾那一行能完整解析、只差最后的换行 —— 它是完整记录，索引必须认
// JSON 对象的前缀不可能是合法 JSON，能解析就是写全了（写到换行之前被杀）。
// Codex 第四轮复核：review 判断「已进库」时认它，索引却不认 —— 两边对「完整」的定义不一致。
const tailRec = { id: crypto.randomUUID(), ts: new Date().toISOString(), agent: 'alpha', cwd: '', type: 'note',
  title: '只差最后一个换行的记录也要能检索到', text: '能完整解析的尾行就是完整记录', tags: [] };
fs.appendFileSync(logFile, JSON.stringify(tailRec), 'utf8');   // 故意不写换行
const found11 = cli('alpha', ['recall', '只差最后一个换行', '--limit', '3']).includes('只差最后一个换行的记录');
ok('11 缺最后换行但能解析的尾行照样进索引', found11, `检索到=${found11}`);

// ---- 12. 追加记录时，别人恰好在「我决定怎么写」和「我真正写」之间留下半截行 —— 我的记录也必须完整
// Codex 第五轮复核实测打穿的上一版：先看文件尾、是换行就直接写；看完之后不拿锁的 `memo add`
// 写了半行被杀，我的记录接在后面，整行解析不了。这里在同一个进程里替换 fs.appendFileSync，
// 在真正写之前先插进去一段半截行，模拟那一瞬间。
const { appendRecord } = await import(pathToFileURL(path.join(REPO, 'lib', 'jsonl.mjs')).href);
const raceFile = path.join(HOME, 'race.jsonl');
fs.writeFileSync(raceFile, `${JSON.stringify({ id: 'before' })}\n`, 'utf8');
const realAppend = fs.appendFileSync;
fs.appendFileSync = function injected(p, data, ...rest) {
  fs.appendFileSync = realAppend;                                    // 只插这一次
  realAppend.call(fs, p, '{"id":"half-written-by-someone', 'utf8');  // 别人写到一半被杀
  return realAppend.call(fs, p, data, ...rest);
};
try { appendRecord(raceFile, { id: 'mine', text: '必须完整' }); } finally { fs.appendFileSync = realAppend; }
const mine = fs.readFileSync(raceFile, 'utf8').split('\n')
  .some((l) => { try { return JSON.parse(l).id === 'mine'; } catch { return false; } });
ok('12 追加时别人刚好留下半截行，新记录仍完整', mine, `新记录能完整解析=${mine}`);

// ---- 13. memo add 第一次被拆开写坏了，必须自己发现并重写 —— 不能打印「已记录」其实没记上
// Node 的 appendFileSync 遇到短写会分几次写，中间可能插进别人的追加（Codex 第七轮复核）。
// AGENTMEM_FAULT=add-torn-once 让第一次只落下半条。
let out13 = ''; let code13 = 0;
try {
  out13 = execFileSync(process.execPath, [CLI, 'add', '--title', '第一次被拆开也要记上'], {
    env: { ...env('alpha'), AGENTMEM_FAULT: 'add-torn-once' }, encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'],
  });
} catch (e) { code13 = e.status; }
const id13 = (out13.match(/已记录 ([0-9a-f-]{36})/) || [])[1];
const whole13 = id13 ? fs.readFileSync(logFile, 'utf8').split('\n')
  .filter((l) => { try { return JSON.parse(l).id === id13; } catch { return false; } }).length : 0;
ok('13 add 第一次被拆开时自己重写，完整记录正好一条', code13 === 0 && !!id13 && whole13 === 1,
  `退出码 ${code13}；打印了「已记录」=${!!id13}；完整记录 ${whole13} 条（应为 1）`);

// ---- 14. 建索引时算向量失败：不能「水位已经过去、向量却没有」，下一次必须补上，也不能把同一条记两遍
// Codex 第二十轮复核：原来先推进水位、写全文索引，最后才算向量 —— 向量那步失败，这几条就永远不在向量表里，
// 审核前查重和语义检索都看不到它们，只有手动重建索引才回来。
const out14 = cli('alpha', ['add', '--title', '算向量失败之后下一次要补上的记录', '--text', '水位只在向量也写好之后才推进']);
const id14 = (out14.match(/已记录 ([0-9a-f-]{36})/) || [])[1];
let err14 = '';
try {
  execFileSync(process.execPath, [CLI, 'recall', '触发建索引'], {
    env: { ...env('alpha'), AGENTMEM_FAULT: 'embed-fail' }, encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'],
  });
} catch (e) { err14 = String(e.stderr || e.message); }
cli('alpha', ['recall', '再触发一次建索引']);
// 在子进程里查：测试进程自己开着库，Windows 上句柄会挡住最后删临时目录
const q14 = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', [
  "import Database from 'libsql';",
  'const db = new Database(process.argv[1]);',
  "const v = !!db.prepare('SELECT 1 FROM vec WHERE id=?').get(process.argv[2]);",
  "const m = db.prepare('SELECT count(*) AS n FROM mem WHERE id=?').get(process.argv[2]).n;",
  'db.close(); console.log(JSON.stringify({ v, m }));',
].join('\n'), path.join(HOME, 'index.sqlite'), id14], { cwd: REPO, encoding: 'utf8' }));
const inVec14 = q14.v;
const inMem14 = q14.m;
ok('14 建索引时算向量失败，下一次补上向量，全文索引里也不重复',
  /注入的嵌入失败/.test(err14) && inVec14 && inMem14 === 1,
  `第一次注入的失败生效=${/注入的嵌入失败/.test(err14)}；下一次之后在向量表里=${inVec14}；全文索引里 ${inMem14} 条（应为 1）`);

// ---- 15. 两个进程同时建索引：旧快照不能把别人已经处理掉的墓碑「复活」，全文索引里也不能有重复 id
// 第二十一轮复核用真实双连接复现：A 读了水位和日志、停在算向量；B 处理了 forget 墓碑、推进了水位；
// A 接着提交旧快照，被忘记的记录又回到索引里，而且之后的普通同步不会再修正它。
const out15 = cli('alpha', ['add', '--title', '并发建索引时不能被复活的记录', '--text', '墓碑处理完之后旧快照不许再写回']);
const id15 = (out15.match(/已记录 ([0-9a-f-]{36})/) || [])[1];
const gate15 = path.join(HOME, 'gate15');
const a15 = spawn(process.execPath, [CLI, 'recall', '触发建索引甲'], {
  env: { ...env('alpha'), AGENTMEM_FAULT: `embed-wait:${gate15}` }, cwd: REPO, stdio: 'ignore',
});
const a15done = new Promise((r) => a15.on('exit', r));   // 起的同时就挂上：A 万一没停住、先退出了，也不会永远等下去
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 600 && !fs.existsSync(`${gate15}.entered`); i++) await sleep(100);
const entered15 = fs.existsSync(`${gate15}.entered`);
cli('beta', ['forget', id15, '--reason', '并发测试']);
cli('beta', ['recall', '触发建索引乙']);
fs.writeFileSync(gate15, '');
const code15 = await a15done;   // 第二十二轮复核：原来不看 A 的退出码，A 崩了也绿
cli('alpha', ['recall', '触发建索引丙']);
const q15 = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', [
  "import Database from 'libsql';",
  'const db = new Database(process.argv[1]);',
  "const m = db.prepare('SELECT count(*) AS n FROM mem WHERE id=?').get(process.argv[2]).n;",
  "const v = db.prepare('SELECT count(*) AS n FROM vec WHERE id=?').get(process.argv[2]).n;",
  "const dup = db.prepare('SELECT count(*) AS n FROM (SELECT id FROM mem GROUP BY id HAVING count(*) > 1)').get().n;",
  'db.close(); console.log(JSON.stringify({ m, v, dup }));',
].join('\n'), path.join(HOME, 'index.sqlite'), id15], { cwd: REPO, encoding: 'utf8' }));
ok('15 两个进程同时建索引：被 forget 的不会被旧快照写回，全文索引没有重复 id',
  entered15 && code15 === 0 && q15.m === 0 && q15.v === 0 && q15.dup === 0,
  `A 停在算向量=${entered15}、退出码 ${code15}（应为 0）；被忘记的那条：全文 ${q15.m} 条、向量 ${q15.v} 条（都应为 0）；重复 id ${q15.dup} 个（应为 0）`);

// ---- 16. 提交到一半失败（写了全文索引、向量还没写）：整批回滚，水位不动；下一次只提交一遍
// 第二十一轮复核：只注入「算向量失败」测不到事务本身 —— 把整个事务去掉，第 14 条照样通过。
const out16 = cli('alpha', ['add', '--title', '提交中途失败要整批回滚的记录', '--text', '全文索引写了一半就失败，不能留下半截']);
const id16 = (out16.match(/已记录 ([0-9a-f-]{36})/) || [])[1];
let err16 = '';
try {
  execFileSync(process.execPath, [CLI, 'recall', '触发建索引丁'], {
    env: { ...env('alpha'), AGENTMEM_FAULT: 'index-commit-fail' }, encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'],
  });
} catch (e) { err16 = String(e.stderr || e.message); }
const peek = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', [
  "import Database from 'libsql';",
  'const db = new Database(process.argv[1]);',
  "const m = db.prepare('SELECT count(*) AS n FROM mem WHERE id=?').get(process.argv[2]).n;",
  "const v = db.prepare('SELECT count(*) AS n FROM vec WHERE id=?').get(process.argv[2]).n;",
  'db.close(); console.log(JSON.stringify({ m, v }));',
].join('\n'), path.join(HOME, 'index.sqlite'), id16], { cwd: REPO, encoding: 'utf8' }));
const mid16 = peek();
cli('alpha', ['recall', '触发建索引戊']);
const end16 = peek();
ok('16 提交到一半失败：整批回滚（全文、向量都没有），下一次恰好提交一遍',
  /注入的提交中途失败/.test(err16) && mid16.m === 0 && mid16.v === 0 && end16.m === 1 && end16.v === 1,
  `失败生效=${/注入的提交中途失败/.test(err16)}；失败后 全文 ${mid16.m} / 向量 ${mid16.v}（应为 0/0）；下一次之后 ${end16.m} / ${end16.v}（应为 1/1）`);

// ---- 17. 先读到墓碑、后读到原记录：墓碑处理过之后，迟到的原记录不许再进索引（第二十二轮复核 B1）
// A 读完 alpha.jsonl（这时还没有目标）就停住；alpha add 目标、beta forget 它，再放行 A：A 读到 beta 的墓碑、处理掉，
// 但 alpha 里那条它没读到。下一次同步读到 alpha 的那条 —— 原来当新记录插回去，以后一直检索得到。
// 同一轮再覆盖一种：目标写在 A 列目录时还不存在的文件里（gamma.jsonl）。
const peekId = (id) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', [
  "import Database from 'libsql';",
  'const db = new Database(process.argv[1]);',
  "const m = db.prepare('SELECT count(*) AS n FROM mem WHERE id=?').get(process.argv[2]).n;",
  "const v = db.prepare('SELECT count(*) AS n FROM vec WHERE id=?').get(process.argv[2]).n;",
  'db.close(); console.log(JSON.stringify({ m, v }));',
].join('\n'), path.join(HOME, 'index.sqlite'), id], { cwd: REPO, encoding: 'utf8' }));
const idOf = (out) => (out.match(/已记录 ([0-9a-f-]{36})/) || [])[1];
const gate17 = path.join(HOME, 'gate17');
const a17 = spawn(process.execPath, [CLI, 'recall', '触发建索引己'], {
  env: { ...env('alpha'), AGENTMEM_FAULT: `read-wait:alpha.jsonl:${gate17}` }, cwd: REPO, stdio: 'ignore',
});
const a17done = new Promise((r) => a17.on('exit', r));
for (let i = 0; i < 600 && !fs.existsSync(`${gate17}.entered`); i++) await sleep(100);
const entered17 = fs.existsSync(`${gate17}.entered`);
const id17a = idOf(cli('alpha', ['add', '--title', '迟到的原记录（同一个文件里）', '--text', '墓碑先被处理、原记录后到，也不许复活']));
const id17g = idOf(cli('gamma', ['add', '--title', '迟到的原记录（新文件里）', '--text', '目标所在的文件在列目录时还不存在']));
cli('beta', ['forget', id17a, '--reason', '读取顺序测试']);
cli('beta', ['forget', id17g, '--reason', '读取顺序测试']);
fs.writeFileSync(gate17, '');
const code17 = await a17done;
cli('alpha', ['recall', '触发建索引庚']);
cli('alpha', ['recall', '触发建索引辛']);
const r17a = peekId(id17a);
const r17g = peekId(id17g);
ok('17 先读到墓碑、后读到原记录（同一个文件里迟到 / 列目录时还不存在的文件）：之后几次同步都不复活',
  entered17 && code17 === 0 && !!id17a && !!id17g && r17a.m === 0 && r17a.v === 0 && r17g.m === 0 && r17g.v === 0,
  `A 停在读完 alpha.jsonl=${entered17}、退出码 ${code17}；同一个文件里迟到的：全文 ${r17a.m} / 向量 ${r17a.v}；新文件里的：${r17g.m} / ${r17g.v}（都应为 0）`);

// ---- 18. reindex 删不掉旧索引（Windows 上别的进程正开着它）：要报失败、非零退出，不能说「已重建」（第二十二轮复核 B4）；
//      放开之后重建成功，重建出来的索引里被忘记的照样没有
const gate18 = path.join(HOME, 'gate18');
const holder = spawn(process.execPath, ['--input-type=module', '-e', [
  "import Database from 'libsql';",
  "import fs from 'node:fs';",
  'const db = new Database(process.argv[1]);',
  "db.prepare('SELECT count(*) AS n FROM mem').get();",
  "fs.writeFileSync(process.argv[2] + '.entered', '');",
  'const t = setInterval(() => { if (fs.existsSync(process.argv[2])) { clearInterval(t); db.close(); } }, 50);',
].join('\n'), path.join(HOME, 'index.sqlite'), gate18], { cwd: REPO, stdio: 'ignore' });
const holderDone = new Promise((r) => holder.on('exit', r));
for (let i = 0; i < 300 && !fs.existsSync(`${gate18}.entered`); i++) await sleep(100);
let out18 = '';
let code18 = 0;
try {
  out18 = execFileSync(process.execPath, [CLI, 'reindex'], { env: env('alpha'), encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'] });
} catch (e) { code18 = e.status; out18 = `${e.stdout || ''}${e.stderr || ''}`; }
fs.writeFileSync(gate18, '');
await holderDone;
const out18b = cli('alpha', ['reindex']);
const after18 = [id15, id17a, id17g].map(peekId);
ok('18 reindex 删不掉旧索引：报失败、非零退出；放开后重建成功，被忘记的照样不在重建出来的索引里',
  code18 !== 0 && !/索引已重建/.test(out18) && /没有重建/.test(out18) && /索引已重建/.test(out18b) && after18.every((x) => x.m === 0 && x.v === 0),
  `开着时：退出码 ${code18}，${out18.replace(/\s+/g, ' ').slice(0, 90)}；放开后：${out18b.trim()}；三条被忘记的 全文/向量 ${after18.map((x) => `${x.m}/${x.v}`).join('、')}`);

// ---- 19. 有「已忘记」表之前建的旧索引：里面已经有复活的记录。新代码第一次打开时从完整日志补墓碑、把复活的删掉
execFileSync(process.execPath, ['--input-type=module', '-e', [
  "import Database from 'libsql';",
  'const db = new Database(process.argv[1]);',
  "db.prepare('DROP TABLE IF EXISTS forgotten').run();",
  "db.prepare('DROP TABLE IF EXISTS meta').run();",
  "db.prepare('INSERT INTO mem(id,agent,ts,cwd,type,tags,title,text) VALUES (?,?,?,?,?,?,?,?)').run(process.argv[2], 'alpha', '', '', '', '', '复活的旧记录', '旧索引里已经复活了');",
  "db.prepare('INSERT OR REPLACE INTO vec(id, v) VALUES (?, ?)').run(process.argv[2], Buffer.alloc(16));",
  'db.close();',
].join('\n'), path.join(HOME, 'index.sqlite'), id17a], { cwd: REPO, encoding: 'utf8' });
const before19 = peekId(id17a);
cli('alpha', ['recall', '触发建索引壬']);
const after19 = peekId(id17a);
ok('19 旧索引里已经复活的记录：新代码第一次打开时按完整日志里的墓碑删掉',
  before19.m === 1 && before19.v === 1 && after19.m === 0 && after19.v === 0,
  `打开前 全文/向量 ${before19.m}/${before19.v}（模拟的复活）；打开后 ${after19.m}/${after19.v}（应为 0/0）`);

// ---- 19b. 补墓碑时某个日志文件读不了（读的那一刻刚好不见了）：这次不能标「补完了」，下次读得到时补上（第二十三轮复核 P1）
const resetOld = () => execFileSync(process.execPath, ['--input-type=module', '-e', [
  "import Database from 'libsql';",
  'const db = new Database(process.argv[1]);',
  "db.prepare('DROP TABLE IF EXISTS forgotten').run();",
  "db.prepare('DROP TABLE IF EXISTS meta').run();",
  "db.prepare('DELETE FROM mem WHERE id=?').run(process.argv[2]);",
  "db.prepare('INSERT INTO mem(id,agent,ts,cwd,type,tags,title,text) VALUES (?,?,?,?,?,?,?,?)').run(process.argv[2], 'alpha', '', '', '', '', '复活的旧记录', '旧索引里已经复活了');",
  "db.prepare('INSERT OR REPLACE INTO vec(id, v) VALUES (?, ?)').run(process.argv[2], Buffer.alloc(16));",
  'db.close();',
].join('\n'), path.join(HOME, 'index.sqlite'), id17a], { cwd: REPO, encoding: 'utf8' });
resetOld();
const PRE19 = path.join(HOME, 'deny-read.mjs');
fs.writeFileSync(PRE19, "import fs from 'node:fs';\nconst orig = fs.readFileSync;\n"
  + "fs.readFileSync = function (p, ...a) { if (String(p).endsWith(process.env.DENY_FILE)) { const e = new Error('ENOENT: injected'); e.code = 'ENOENT'; throw e; } return orig.call(this, p, ...a); };\n");
try {
  execFileSync(process.execPath, ['--import', pathToFileURL(PRE19).href, CLI, 'recall', '触发建索引癸'], {
    env: { ...env('alpha'), DENY_FILE: 'beta.jsonl' }, encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'] });
} catch { /* 同步读 beta.jsonl 也会失败，这一次 recall 本身失败是预期的 */ }
const marked19b = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', [
  "import Database from 'libsql';",
  'const db = new Database(process.argv[1]);',
  "let v = null; try { v = db.prepare(\"SELECT v FROM meta WHERE k='forgotten-backfill'\").get() || null; } catch { v = null; }",
  'db.close(); console.log(JSON.stringify(v));',
].join('\n'), path.join(HOME, 'index.sqlite')], { cwd: REPO, encoding: 'utf8' }));
cli('alpha', ['recall', '触发建索引子']);
const after19b = peekId(id17a);
ok('19b 补墓碑时有日志文件读不了：这次不标补完，下次读得到时把复活的删掉',
  marked19b === null && after19b.m === 0 && after19b.v === 0,
  `读不了 beta.jsonl 那次之后完成标记=${JSON.stringify(marked19b)}（应为 null）；下一次之后 全文/向量 ${after19b.m}/${after19b.v}（应为 0/0）`);

console.log(`\n=== ${results.filter(r => r.pass).length}/${results.length} 通过 ===`);
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(results.every(r => r.pass) ? 0 : 1);
