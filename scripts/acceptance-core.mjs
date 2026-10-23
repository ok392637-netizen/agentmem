// 核心记忆层验收，由开发者直接运行；真实 CLI 子进程连接临时 AGENTMEM_HOME。
// 数据流：合成旧库（或 AGENTMEM_LEGACY_DB 指定的只读源库）→ 迁移日志 → 检索与精排断言；不输出记忆内容。
import { execFileSync, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import Database from 'libsql';

const run = promisify(execFile);
// 按脚本自己的位置推算仓库：原来写死成主仓库的路径，在 worktree / 副本里跑时测的其实是主仓库的代码
const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-test-'));
// 模型缓存指向机器上那一份 —— 临时 HOME 每次都是空的，跟着它走会每跑一次验收重下 130MB 模型。
// agent 是本次命令的记忆归属，extra 是故障或模型配置覆盖；返回始终使用临时数据目录的子进程环境。
const env = (agent, extra = {}) => ({
  ...process.env, AGENTMEM_HOME: HOME, AGENTMEM_AGENT: agent,
  AGENTMEM_MODEL_CACHE: process.env.AGENTMEM_MODEL_CACHE || path.join(os.homedir(), '.agentmem', 'model-cache'), ...extra,
});

const results = [];
// 记录单条验收；n 是验收编号和名称，pass 是断言结果，detail 仅放诊断数字或状态；无返回值，保留失败后继续验收。
const ok = (n, pass, detail) => { results.push({ n, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${n}\n      ${detail}`); };

// 调用真实 CLI；agent 决定归属，args 是命令参数，opts 可指定报到目录；返回标准输出，失败交给验收捕获。
function cli(agent, args, opts = {}) {
  return execFileSync(process.execPath, [CLI, ...args], {
    env: env(agent), encoding: 'utf8', cwd: opts.cwd || REPO, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

// 构造迁移器实际读取的旧版表；file 是本轮临时源库位置，返回写入的精确行数。
// 固定语料包含锁故障、相近但不同的技术问题与跨主题干扰项，既验证迁移也保留精排分离和批次稳定性的压力。
// 天气寒暄条目描述界面而非气象答案，让无关查询进入粗筛后实际接受精排，避免只测到跳过精排的分支。
function createLegacyFixture(file) {
  const rows = [
    ['claude-memo 的孤儿进程占用数据库锁',
      '合成故障：父进程退出后，claude-memo 的后台孤儿进程仍持有 SQLite 连接，写入报 database is locked。先查出占用数据库的进程及其父进程，确认是遗留任务后结束该孤儿进程，等待连接释放，再重新打开数据库并重试迁移。'],
    ['SQLite 查询计划使用索引', '用 EXPLAIN QUERY PLAN 查看查询计划；给经常过滤的字段建立索引，再比较扫描行数。'],
    ['数据库备份完整性检查', '复制数据库前使用备份接口创建一致快照；恢复到临时目录后执行完整性检查。'],
    ['事务边界与失败回滚', '把同一业务操作的多次写入放进一个事务，注入中途失败后验证没有部分提交。'],
    ['子进程退出码的传播', '批处理工具应等待子进程结束并检查退出码，不能仅靠输出中的成功字样判断完成。'],
    ['终端输出按行缓冲', '标准输出分块到达时先保留不完整尾行，下一个数据块抵达后拼接，最后才解析 JSON。'],
    ['连接池容量与排队', '服务端连接池应设置容量和等待超时，用并发请求测量排队耗时，避免无限扩容。'],
    ['定时任务的互斥', '同一任务再次触发时先判断前一次是否结束；用进程间互斥机制避免两个任务同时执行。'],
    ['面包发酵时间', '面团发酵用体积和手指按压后的回弹判断，室温变化时不要只看计时器。'],
    ['水彩纸吸水差异', '棉浆纸适合多层罩染，先在边角测试含水量，再绘制大面积渐变。'],
    ['陶杯釉色试片', '每种新釉先制作编号试片，记录烧成温度和保温时间，再用于正式作品。'],
    ['吉他换弦后的调音', '新弦安装后轻拉伸并多次调音，等张力稳定后再检查琴桥和音准。'],
    ['素描明暗分组', '先把物体分成亮部和暗部两组，再细化边缘，避免一开始就追逐局部细节。'],
    ['棋盘残局练习', '练习王和兵的残局时先判断关键格，再计算双方轮流行棋后的局面。'],
    ['盆栽换盆排水', '换盆时检查底孔是否通畅，基质保持疏松，浇水后观察多余水分能否排出。'],
    ['布料裁剪方向', '先确认经纬和图案方向，再排版裁剪；同一批衣片保持纹理一致。'],
    ['摄影手动对焦', '近摄时放大取景画面检查焦点，使用固定支架减少轻微移动造成的失焦。'],
    ['书籍装订留白', '排版时为装订侧预留额外空白，双页预览后确认正文没有靠近书脊。'],
    ['天文望远镜校准', '先用低倍率目镜找到目标，再提高倍率，定期检查寻星镜与主镜指向是否一致。'],
    ['咖啡手冲研磨', '控制水量和注水节奏后，每次只改变一个研磨变量，用相同杯子比较萃取结果。'],
    ['CSS 网格布局', '给卡片容器设置自适应列宽，缩窄窗口后检查长标题是否撑破布局。'],
    ['字体子集与字形', '导出字体子集前收集所用字符，检查标点和数字字形，避免正文出现空白方框。'],
    ['动画关键帧节奏', '在动作转折处增加停顿，先检查整体轮廓，再调整局部缓入缓出曲线。'],
    ['音频剪辑交叉淡化', '拼接两段录音时保留短暂重叠并使用交叉淡化，防止剪切点出现爆音。'],
    ['图标像素对齐', '小尺寸图标的直线应对齐像素网格，在实际展示大小下检查边缘清晰度。'],
    ['纸模型折痕顺序', '先压出主要折痕再粘接，封闭结构前确认内侧支撑片已经固定。'],
    ['容器构建缓存', '把变化少的依赖安装层放在源码复制层之前，减少每次构建重复下载。'],
    ['HTTP 条件请求', '资源响应附带实体标签，后续请求带上条件头，未变化时复用缓存内容。'],
    ['无障碍键盘导航', '交互控件保持清晰的焦点样式，用键盘检查进入和退出弹窗的顺序。'],
    ['多语言日期显示', '存储统一时间值，展示时按用户的语言和时区格式化，测试跨日边界。'],
    ['地图符号图例', '给不同类别使用可区分的形状和颜色，缩小地图后检查图例仍能对应。'],
    ['曲线拟合留出验证', '拟合模型前留出验证样本，用未参与拟合的数据检查曲线是否过度贴合。'],
    ['烘焙模具容量', '更换模具时先按底面积估算面糊量，再检查成品中心熟度和表面颜色。'],
    ['毛线样片密度', '正式编织前制作样片并清洗晾干，再按实际针数和行数计算成品尺寸。'],
    ['拼图边框分类', '先分离边缘拼块，再按色块和纹理分类，最后处理大面积相似图案。'],
    ['磁盘文件校验', '复制归档后计算文件哈希并逐个比较，不能只靠文件名和大小确认内容相同。'],
    ['版本发布标签', '发布前核对版本号、变更说明和构建产物，再创建与该版本对应的标签。'],
    ['搜索框输入防抖', '输入停止一段时间后再发搜索请求，同时取消过时请求以避免旧结果覆盖新结果。'],
    ['表格打印重复表头', '跨页打印时重复表头，检查分页预览中的列宽和页边距。'],
    ['视频字幕时间轴', '字幕按完整语义分句，校准起止时间，快速播放时检查是否遮挡关键画面。'],
    ['聊天界面的天气寒暄提示词', '聊天应用的欢迎语可以写成问候朋友，客户端只展示固定文本，不提供天气查询服务。'],
  ];
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE memories (
      id INTEGER PRIMARY KEY, scope TEXT, type TEXT, title TEXT, content TEXT,
      summary TEXT, tags TEXT, pinned INTEGER, created_at TEXT
    )`);
    const insert = db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    rows.forEach(([title, content], i) => insert.run(i + 1, 'synthetic', 'solution', title, content,
      '虚构验收语料', i % 2 ? 'fixture,synthetic' : '["fixture","synthetic"]', i === 0 ? 1 : 0, '2024-01-02 03:04:05'));
  } finally { db.close(); }
  return rows.length;
}

// ---- 1. 两个 agent 并发各写 50 条，文件完整无交叉污染
const writes = [];
for (let i = 0; i < 50; i++) {
  writes.push(run(process.execPath, [CLI, 'add', '--title', `甲方记录第${i}条 语义检索`], { env: env('alpha'), cwd: REPO }));
  writes.push(run(process.execPath, [CLI, 'add', '--title', `乙方记录第${i}条 部署流程`], { env: env('beta'), cwd: REPO }));
}
await Promise.all(writes);
// f 是待核对归属的日志文件名，返回完整记录行数；直接读真相源，避免索引把并发写入缺陷遮住。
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
const externalLegacy = process.env.AGENTMEM_LEGACY_DB;
const SRC = externalLegacy || path.join(HOME, 'synthetic-legacy.sqlite');
const syntheticCount = externalLegacy ? null : createLegacyFixture(SRC);
const m1 = execFileSync(process.execPath, [MIG, '--db', SRC], { env: env('x'), encoding: 'utf8', cwd: REPO });
const legacyFile = path.join(HOME, 'log', 'legacy_claude-memo.jsonl');
const n1 = fs.readFileSync(legacyFile, 'utf8').split('\n').filter(Boolean).length;
const m2 = execFileSync(process.execPath, [MIG, '--db', SRC], { env: env('x'), encoding: 'utf8', cwd: REPO });
const n2 = fs.readFileSync(legacyFile, 'utf8').split('\n').filter(Boolean).length;
ok('6 迁移幂等', n1 === n2 && (externalLegacy ? n1 > 0 : n1 === syntheticCount),
  `第一次 ${n1} 条，第二次仍 ${n2} 条；${externalLegacy ? '外部只读源库，要求 >0' : `合成源库 ${syntheticCount} 条，要求精确相等`}`);

// ---- 迁移后整体检索
cli('alpha', ['reindex']);
const legacyHit = JSON.parse(cli('alpha', ['recall', '孤儿进程', '--json']).trim().split('\n').pop() || '[]');
console.log(`\n迁移后检索：${legacyHit.length} 条，是否命中=${legacyHit.length > 0}`);

// ---- 7. 精排把相关与无关分开（余弦做不到）
// 实测：余弦相关 0.888–0.911 / 无关 0.859–0.886 **重叠**，所以门槛换成交叉编码器的 logit。
// q 是相关性查询，返回带精排分的检索行；只解析输出末行，兼容 CLI 的前置状态信息。
const rrOf = (q) => {
  const out = cli('alpha', ['recall', q, '--limit', '4', '--json']);
  return JSON.parse(out.trim().split('\n').pop() || '[]');
};
// 两种源库都应覆盖同一故障语义；合成语料提供故障处理和多种无关主题，不复制私人记忆。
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
// pool 是候选池大小，返回记忆 id 到精排分的映射；按 id 对齐共同候选，避免结果顺序干扰批次比较。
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
// 注入一次并发尾行；p 是目标日志，data 是当前待追加记录，rest 保留原写入选项；返回原调用结果。
// 先还原写入函数再造半截行，模拟真实竞争而不让故障注入递归调用自己。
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
// ms 是下一次屏障采样前等待的毫秒数；返回等待承诺，给子进程推进机会而不忙轮询。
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
// 无参数；返回目标记录在全文和向量索引中的数量，用独立进程读盘，防止复用连接掩盖未提交事务。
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
// id 是待检查的迟到记录，返回它在两个索引中的行数；独立连接确保看到落盘状态。
const peekId = (id) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', [
  "import Database from 'libsql';",
  'const db = new Database(process.argv[1]);',
  "const m = db.prepare('SELECT count(*) AS n FROM mem WHERE id=?').get(process.argv[2]).n;",
  "const v = db.prepare('SELECT count(*) AS n FROM vec WHERE id=?').get(process.argv[2]).n;",
  'db.close(); console.log(JSON.stringify({ m, v }));',
].join('\n'), path.join(HOME, 'index.sqlite'), id], { cwd: REPO, encoding: 'utf8' }));
// out 是 CLI 的新增记录回执，返回可供后续忘记和索引查询使用的 id；不依赖回执之外的内部状态。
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
// 无参数；返回造旧索引子进程的输出，重置迁移标记并放回复活记录，让下一轮必须重新补墓碑。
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
