// scribe / review 的验收。全部走真实 CLI 子进程 + 临时 AGENTMEM_HOME。
//
// 模型一律用桩（stub.mjs），三个理由：
//   1. 不烧额度；2. 结果确定，测的是管道不是模型；
//   3. 能测「模型崩了」「模型吐垃圾」这些真模型不肯配合演的失败。
//
// 但**桩会掩盖一类错误**：我的解析器和我的假数据可能一起错。
// 所以第 9 条拿磁盘上真实的 transcript 跑提取器，不用假数据。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = '~/dev/agentmem';
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-scribe-'));
const CT = path.join(HOME, 'ct');   // 假 claude transcript 目录
const XT = path.join(HOME, 'xt');   // 假 codex   transcript 目录
const STUB = path.join(HOME, 'stub.mjs');
const MODE = path.join(HOME, 'stub-mode.txt');
const CALLS = path.join(HOME, 'stub-calls.log');

fs.mkdirSync(CT, { recursive: true });
fs.mkdirSync(XT, { recursive: true });

const results = [];
const ok = (n, pass, detail) => {
  results.push({ n, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${n}\n      ${detail}`);
};

// ---------------------------------------------------------------- 桩模型
// argv[2] = 被当成哪个 agent 的模型调的（用来验「审核者 ≠ 作者」）。
// 每次调用都记一行，于是「有没有叫模型」「叫了谁」都可断言。
fs.writeFileSync(STUB, `
import fs from 'node:fs';
const who = process.argv[2];
fs.appendFileSync(${JSON.stringify(CALLS)}, who + '\\n');
const mode = fs.readFileSync(${JSON.stringify(MODE)}, 'utf8').trim();
const input = fs.readFileSync(0, 'utf8');
const isReview = input.includes('【待审记忆】');
// 把两种调用各自收到的 prompt 落盘，供「审核者看到的源 == scribe 看到的窗口」那条断言比对
fs.writeFileSync(${JSON.stringify(HOME)} + (isReview ? '/last-review.txt' : '/last-scribe.txt'), input, 'utf8');
if (mode === 'crash') { process.stderr.write('模型炸了\\n'); process.exit(1); }
if (mode === 'garbage') { process.stdout.write('我觉得吧，这个不太好说……没有 JSON。\\n'); process.exit(0); }
if (mode === 'worthless' && !isReview) {
  process.stdout.write(JSON.stringify({ worth: false, type: '', title: '', text: '', quotes: [] }) + '\\n');
  process.exit(0);
}
if (isReview) {
  // slow-review：拖慢审核，把「读候选 → 叫模型 → 写 log」之间的窗口撑开，
  // 好让并发测试真的撞上去。不拖的话两个进程很可能前后脚跑完，测不到竞态。
  if (mode === 'slow-review') { const t = Date.now(); while (Date.now() - t < 1500); }
  const verdict = mode === 'reject'
    ? { accept: false, reason: '只是流水账，没有可复用的判据' }
    : { accept: true, reason: '忠实于源片段且给了具体判据' };
  process.stdout.write('先想一想……\\n' + JSON.stringify(verdict) + '\\n');
} else if (mode === 'dup') {
  // 故意吐一条和库里已有记忆逐字相同的，用来验①层去重闸。
  // 引证也要给真的 —— 否则会先被引证闸拦下，根本走不到去重那一步。
  const w = input.split('【会话片段】')[1] || '';
  process.stdout.write(JSON.stringify({ worth: true, type: 'pitfall',
      title: '坑：memo add 卡住了一直不返回',
      text: '现象出在 memo add 卡住了一直不返回；判据 readFileSync(0) 在永不关闭的管道上一直等，改 --stdin。',
      quotes: [w.trim().slice(0, 120)] }) + '\\n');
} else {
  // 候选必须**跟着输入变**，否则每条候选都一样，去重闸会把后面的全挡掉，
  // 「驳回」「检索不到」这些分支就永远测不到。
  const m = input.split('【会话片段】')[1] || '';
  const key = (m.match(/用户：(.+)/) || [,'未知'])[1].trim().slice(0, 30);
  // 正常情况下逐字抄一段原文当引证；fabricate 两次都编，fabricate-once 只第一次编。
  // 「是不是重问」直接看 prompt 里有没有纠正语，这样连重试用的 prompt 也一起测到了。
  const isRetry = input.includes('你刚才给的引证');
  const fake = mode === 'fabricate' || (mode === 'fabricate-once' && !isRetry);
  // 两段引证：一段真、一段按 mode 决定真假 —— 顺带验「有一段假就整条作废」
  const quotes = fake
    ? [m.trim().slice(0, 60), '这段话在原文里根本不存在，是我自己编出来充当证据的一句话。']
    : [m.trim().slice(0, 60), m.trim().slice(60, 180)];
  process.stdout.write('让我分析一下这段对话。\\n嗯，确实有个坑。\\n'
    + JSON.stringify({ worth: true, type: 'pitfall',
        title: '坑：' + key,
        text: '现象出在 ' + key + '；判据 readFileSync(0) 在永不关闭的管道上一直等，改 --stdin。',
        quotes }) + '\\n');
}
`, 'utf8');
fs.writeFileSync(MODE, 'accept', 'utf8');

// ---------------------------------------------------------------- 配置
// 桩也必须带上「不落盘」开关 —— runModel 对它是硬拦截，不带就不许调。
// 桩本身不认这个参数，但它就该在这里：测试用的命令行和真实的必须同构，
// 否则「真实配置漏了开关」这件事测试根本碰不到。
const NO_PERSIST = { claude: '--no-session-persistence', codex: '--ephemeral' };
const runOf = (who) => ['node', STUB, who, NO_PERSIST[who]];
fs.writeFileSync(path.join(HOME, 'scribes.json'), JSON.stringify({
  claude: { model: 'stub', format: 'claude', transcripts: [path.join(CT, '*.jsonl')], run: runOf('claude') },
  codex: { model: 'stub', format: 'codex', transcripts: [path.join(XT, '*.jsonl')], run: runOf('codex') },
}, null, 2), 'utf8');

// ---------------------------------------------------------------- 夹具
// 助手那段要够长：scribe 有 200 字的窗口下限（太短的窗口没有可记的东西），
// 而真实会话的一轮远不止一句话。夹具短于真实值会把测试变成假绿。
const FILLER = '我先复现了一下，然后逐个排查了调用链上的几个位置，确认问题不在参数解析那一层，'
  + '而是在进程的输入端。改完之后重新跑了一遍，现象消失，边界情况也一并试过了。'
  + '顺带把相邻的两处同型写法也一并核对过，确认它们走的不是同一条路径，因此不受影响。'
  + '另外补了一条断言把这个行为钉住，先看到它是红的，再改实现让它变绿，避免写完就绿等于没断言到任何东西。'
  + '最后重跑了整套验收，确认没有把别的地方碰坏。';

const claudeTurn = (text, tools = []) => [
  JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), cwd: 'C:\\x', message: { role: 'user', content: text } }),
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text: `好的，我看一下。${FILLER}` },
      ...tools.map(name => ({ type: 'tool_use', name, input: {} }))] },
  }),
].join('\n') + '\n';

const codexTurn = (text, tool) => [
  JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }),
  JSON.stringify({ type: 'response_item', payload: { type: 'agent_message', content: [{ type: 'input_text', text: `明白了。${FILLER}` }] } }),
  ...(tool ? [JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: tool, input: 'x' } })] : []),
].join('\n') + '\n';

const CT_FILE = path.join(CT, 'sess1.jsonl');
const XT_FILE = path.join(XT, 'rollout-a.jsonl');

function memo(args, agent = 'claude') {
  return execFileSync(process.execPath, [CLI, ...args], {
    // 模型缓存指向机器上那一份：临时 HOME 每次都是空的，跟着它走会每跑一次验收重下 130MB
    env: {
      ...process.env,
      AGENTMEM_HOME: HOME,
      AGENTMEM_AGENT: agent,
      AGENTMEM_MODEL_CACHE: '~/.agentmem/model-cache',
    },
    encoding: 'utf8', cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'],
  });
}
const countDir = (d) => { try { return fs.readdirSync(path.join(HOME, d)).length; } catch { return 0; } };
const countLog = (a) => { try { return fs.readFileSync(path.join(HOME, 'log', `${a}.jsonl`), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
const calls = () => { try { return fs.readFileSync(CALLS, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const resetCalls = () => fs.rmSync(CALLS, { force: true });

// ---- 1. 冷启动不回溯：历史里有一堆可记的东西，--init 后必须一条都不产
fs.writeFileSync(CT_FILE, claudeTurn('历史上的坑一', ['Edit']) + claudeTurn('历史上的坑二', ['Write']), 'utf8');
memo(['scribe', '--init']);
resetCalls();
const out1 = memo(['scribe']);
ok('1 冷启动不回溯历史', countDir('pending') === 0 && calls().length === 0,
  `--init 后水位=文件末尾；再跑 scribe 产出 ${countDir('pending')} 条、调模型 ${calls().length} 次。${out1.trim().split('\n')[0] || ''}`);

// ---- 2. 窗口内没有写操作 → 根本不叫模型（①层预筛，零成本）
fs.appendFileSync(CT_FILE, claudeTurn('帮我看看这个文件写了啥', ['Read']), 'utf8');
resetCalls();
memo(['scribe']);
ok('2 无写操作的窗口不叫模型', calls().length === 0 && countDir('pending') === 0,
  `只含 Read 的窗口：调模型 ${calls().length} 次、产出 ${countDir('pending')} 条`);

// ---- 3. 有写操作 → 叫模型并产出候选；且模型输出前面有废话也要能解析出来
// 两家各喂一段**内容不同**的会话：内容相同的话第二条会被去重闸挡掉，测不到环形。
fs.appendFileSync(CT_FILE, claudeTurn('memo add 卡住了一直不返回', ['Edit', 'Bash']), 'utf8');
fs.writeFileSync(XT_FILE, codexTurn('libsql 的 all 返回裸 ArrayBuffer 导致向量全零', 'apply_patch'), 'utf8');
resetCalls();
memo(['scribe']);
const pend1 = countDir('pending');
ok('3 两家都产出候选 + 容错解析', calls().sort().join() === 'claude,codex' && pend1 === 2,
  `调模型 ${calls().length} 次（${calls().sort().join('/')}）；桩在 JSON 前吐了两行废话，仍解析出 ${pend1} 条候选`);

// ---- 4. 环形两个方向都必须是**异族**：claude 的归 codex 审，codex 的归 claude 审
const authorOf = {};
for (const f of fs.readdirSync(path.join(HOME, 'pending'))) {
  const c = JSON.parse(fs.readFileSync(path.join(HOME, 'pending', f), 'utf8'));
  authorOf[c.agent] = c.title;
}
resetCalls();
const revOut = memo(['review']);
const reviewers = calls().sort().join();
const arrows = [...revOut.matchAll(/\[(\w+)→(\w+)\]/g)].map(m => `${m[1]}→${m[2]}`).sort();
ok('4 环形两个方向都是异族审核',
  reviewers === 'claude,codex' && arrows.join() === 'claude→codex,codex→claude'
  && arrows.every(a => a.split('→')[0] !== a.split('→')[1]),
  `作者=${Object.keys(authorOf).sort().join('/')}；实际走向 ${arrows.join('  ') || '无'}；无人审自己`);

// ---- 5. 通过则各自进**自己**的 log（归属是作者不是审核者），且能被 recall 检索到
const recalled = memo(['recall', '管道 stdin 阻塞']);
ok('5 通过后按作者归属进 log 且可检索',
  countLog('claude') === 1 && countLog('codex') === 1 && countDir('pending') === 0 && recalled.includes('memo add'),
  `log/claude ${countLog('claude')} 条、log/codex ${countLog('codex')} 条，pending 清空；`
  + `recall 命中：${recalled.trim().split('\n')[0].slice(0, 46)}`);

// ---- 6. 驳回：不进 log，进 rejected，recall 查不到
// 这条同时是**去重闸不过度触发**的证据：桩的两条候选共享一半样板（实测余弦 0.9506），
// 讲的却是不同的事。它必须活着走到审核那一步，而不是在①层就被当成重复吃掉。
fs.writeFileSync(MODE, 'reject', 'utf8');
fs.appendFileSync(CT_FILE, claudeTurn('把 README 端口 3000 改成 3001', ['Edit']), 'utf8');
memo(['scribe']);
memo(['review']);
const rejOut = memo(['recall', '端口 3001']);
ok('6 驳回不进 log 且检索不到', countLog('claude') === 1 && countDir('rejected') === 1 && !rejOut.includes('3001'),
  `log 仍 ${countLog('claude')} 条，rejected ${countDir('rejected')} 条，recall「端口 3001」未命中被驳回的那条`);

// ---- 7. fail-closed：审核者崩了，候选必须留在 pending，绝不默认放行
fs.writeFileSync(MODE, 'accept', 'utf8');
fs.appendFileSync(CT_FILE, claudeTurn('FTS5 trigram 分词器三字符才命中', ['Edit']), 'utf8');
memo(['scribe']);
const beforeLog = countLog('claude');
fs.writeFileSync(MODE, 'crash', 'utf8');
memo(['review']);
ok('7 审核者不可用时 fail-closed', countDir('pending') === 1 && countLog('claude') === beforeLog,
  `审核模型退出码非 0：候选留在 pending ${countDir('pending')} 条，log 未增加（仍 ${countLog('claude')} 条）`);

// ---- 8. 模型吐垃圾（无 JSON）→ 丢弃该候选，不重试、不崩
fs.writeFileSync(MODE, 'garbage', 'utf8');
fs.appendFileSync(CT_FILE, claudeTurn('又一个坑', ['Write']), 'utf8');
resetCalls();
let crashed = false;
try { memo(['scribe']); } catch { crashed = true; }
ok('8 模型输出无 JSON 时丢弃且不崩', !crashed && calls().length === 1,
  `scribe 正常退出=${!crashed}，且只调了 ${calls().length} 次（不重试）`);

// ---- 9. ①层去重闸：模型吐出一条和库里逐字相同的，必须在叫审核之前就被挡掉
fs.writeFileSync(MODE, 'dup', 'utf8');
fs.appendFileSync(CT_FILE, claudeTurn('再说一次那个卡住的事', ['Edit']), 'utf8');
const pendBefore = countDir('pending');
const dupOut = memo(['scribe']);
ok('9 已记过的内容被①层去重挡掉', countDir('pending') === pendBefore && dupOut.includes('已记过'),
  `pending 未增加（仍 ${countDir('pending')} 条），输出：${(dupOut.match(/已记过.*/) || ['无'])[0].slice(0, 46)}`);

// ---- 10. 拿磁盘上**真实**的 transcript 跑提取器
// 前九条全用假数据，而假数据可能和我的解析器**一起错**。
// 所以这条把配置临时换成真实路径（默认配置），只跑提取不叫模型。
fs.writeFileSync(MODE, 'accept', 'utf8');
const SCFG = path.join(HOME, 'scribes.json');
const savedCfg = fs.readFileSync(SCFG, 'utf8');
fs.rmSync(SCFG);                       // 删掉 → 下次运行会写回内置默认配置（真实路径）
const probe = memo(['scribe', '--probe']);
fs.writeFileSync(SCFG, savedCfg, 'utf8');
const mClaude = probe.match(/claude\s+(\d+)\s*字/);
const mCodex = probe.match(/codex\s+(\d+)\s*字/);
ok('10 真实 transcript 能被提取出正文',
  !!mClaude && Number(mClaude[1]) > 500 && !!mCodex && Number(mCodex[1]) > 500,
  `从真实文件提取：claude ${mClaude ? mClaude[1] : '?'} 字 / codex ${mCodex ? mCodex[1] : '?'} 字（阈值 500）`);

// ---- 11. 编造的引证必须被①层脚本挡掉（变异测试：把引证换成原文里没有的话）
// 这条替代了「审核者能不能看出编造」—— 实测便宜模型在一万多字的源里找证据会漏，
// 把 13 次出现的词判成「源片段未提及」，于是**真实的记忆被系统性误驳**。
// 所以「引证是否出自原文」下沉成字符串比对，归脚本、零信任，不再问模型。
const rejEntries = () => {
  try {
    return fs.readdirSync(path.join(HOME, 'rejected')).map(f =>
      JSON.parse(fs.readFileSync(path.join(HOME, 'rejected', f), 'utf8')));
  } catch { return []; }
};
fs.rmSync(path.join(HOME, 'pending'), { recursive: true, force: true });  // 清掉第 7 条留下的
fs.writeFileSync(MODE, 'fabricate', 'utf8');
fs.appendFileSync(CT_FILE, claudeTurn('WAL 模式没开导致并发写 sqlite 直接锁死', ['Write']), 'utf8');
resetCalls();
memo(['scribe']);
const byScript = rejEntries().filter(r => r.rejectedBy === 'script:quote');
ok('11 两次都编造 → ①层脚本挡掉并留档', countDir('pending') === 0 && calls().length === 2 && byScript.length === 1,
  `重问了一次（共调 ${calls().length} 次）仍对不上 → pending ${countDir('pending')} 条，`
  + `rejected 里留下 ${byScript.length} 条 script:quote 记录`);

// ---- 12. 第一次编造、重问后照抄 → 必须救回来
// 实测同一个 haiku 对同一份输入时而照抄时而转述。没有这次重试，真记忆会被不定期误杀，
// 而水位已推进、那一条就永久丢了。
fs.writeFileSync(MODE, 'fabricate-once', 'utf8');
fs.appendFileSync(CT_FILE, claudeTurn('presence 的 TTL 定成 15 分钟而不是定时清理', ['Write']), 'utf8');
resetCalls();
memo(['scribe']);
ok('12 重问一次后引证对上 → 候选救回', countDir('pending') === 1 && calls().length === 2,
  `第一次编造被拒、第二次照抄通过（共调 ${calls().length} 次）→ pending ${countDir('pending')} 条`);

// ---- 13. 「不值得记」不触发重试 —— 否则每个无聊窗口都要烧两次额度
fs.writeFileSync(MODE, 'accept', 'utf8');
fs.rmSync(path.join(HOME, 'pending'), { recursive: true, force: true });
fs.appendFileSync(XT_FILE, codexTurn('顺手把变量名 tmp 改成 buf', 'apply_patch'), 'utf8');
fs.writeFileSync(MODE, 'worthless', 'utf8');
resetCalls();
memo(['scribe']);
ok('13 判定「不值得记」时不重试', calls().length === 1 && countDir('pending') === 0,
  `模型答 worth=false → 只调 ${calls().length} 次，没有第二次`);

// ---- 14. run 里缺「不落盘」开关时必须拒绝调用（回归：这个坑真的踩了）
// 少了它，scribe 每问一次就在用户的会话列表里留一条「你是记忆记录员…」，
// 而且那些会话落在 ~/.claude/projects/ 下 —— 正是 scribe 自己要扫的目录，会回流。
// 实测两天开发就塞进去 27 条 claude 会话 + 23 个 codex rollout。
// 污染是**静默**的：不报错、不变慢，等被发现时已经几十条了，所以做成硬拦截而不是警告。
const cfgPath = path.join(HOME, 'scribes.json');
const goodCfg = fs.readFileSync(cfgPath, 'utf8');
const broken = JSON.parse(goodCfg);
broken.claude.run = ['node', STUB, 'claude'];          // 故意拿掉开关
fs.writeFileSync(cfgPath, JSON.stringify(broken, null, 2), 'utf8');
fs.rmSync(path.join(HOME, 'pending'), { recursive: true, force: true });
fs.appendFileSync(CT_FILE, claudeTurn('索引坏了直接删掉重建而不是增量修复', ['Write']), 'utf8');
let guardMsg = '';
try { guardMsg = memo(['scribe']); } catch (e) { guardMsg = String(e.stdout || '') + String(e.stderr || ''); }
const blocked = countDir('pending') === 0 && /no-session-persistence/.test(guardMsg);
fs.writeFileSync(cfgPath, goodCfg, 'utf8');            // 复原
ok('14 缺「不落盘」开关时拒绝调模型', blocked,
  `拿掉 --no-session-persistence → 不产出候选且报出缺失项；`
  + `提示：${(guardMsg.match(/缺 --[a-z-]+/) || ['无'])[0]}`);

// ---- 15. 两个 review 同时跑，同一个候选只能进库一次（回归：真的重复了）
// 原先流程是「读 pending → 叫模型（30 秒）→ 写 log → 删文件」，那 30 秒里
// 另一个进程会读到同一个候选。实测 auto.mjs 有两次运行相隔 1 秒，
// 结果三条记忆各被写了两遍、id 完全相同。
// 修法：先用原子改名把候选抢到手（rename 抢不到就抛 ENOENT），再叫模型。
fs.writeFileSync(MODE, 'accept', 'utf8');
fs.rmSync(path.join(HOME, 'pending'), { recursive: true, force: true });
fs.appendFileSync(CT_FILE, claudeTurn('presence 用读时 TTL 过滤而不是定时清理任务', ['Write']), 'utf8');
memo(['scribe']);
const before15 = countLog('claude');
fs.writeFileSync(MODE, 'slow-review', 'utf8');
const { execFile } = await import('node:child_process');
const { promisify } = await import('node:util');
const pExec = promisify(execFile);
const oneReview = () => pExec(process.execPath, [CLI, 'review'], {
  env: {
    ...process.env, AGENTMEM_HOME: HOME, AGENTMEM_AGENT: 'claude',
    AGENTMEM_MODEL_CACHE: '~/.agentmem/model-cache',
  },
  cwd: REPO,
}).catch(e => e);
await Promise.all([oneReview(), oneReview()]);
const gained = countLog('claude') - before15;
const leftover = fs.existsSync(path.join(HOME, 'pending'))
  ? fs.readdirSync(path.join(HOME, 'pending')).length : 0;
ok('15 并发审核同一候选只进库一次', gained === 1 && leftover === 0,
  `两个 review 进程同抢一个候选：log 增加 ${gained} 条（必须是 1），pending 残留 ${leftover} 个`);

// ---- 16. forget：记错的能撤回，且原始日志只追加不改写
// 2026-09-23 实测发现：**系统会忠实记下我说错的话**。我把一个路径分隔符引起的误判
// 当成结论说了出来，scribe 照抄，引证闸逐字核对**通过**（那句话我确实说了），
// 异族审核也放行（它判不了被引用的那句话本身是错的）。于是假记忆进库，
// 而当时整套系统没有任何撤回手段 —— 这条测的就是补上的那个口子。
const logPath = path.join(HOME, 'log', 'claude.jsonl');
const readLines = () => fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
const beforeLines = readLines().length;
const victim = JSON.parse(readLines()[0]);
memo(['forget', victim.id, '--reason', '前提是错的']);
memo(['reindex']);
const afterLines = readLines().length;
const gone = !memo(['recall', victim.title.slice(0, 12), '--limit', '8']).includes(victim.title);
ok('16 forget 撤回记错的记忆，日志只追加不改写',
  gone && afterLines === beforeLines + 1,
  `recall 已查不到「${victim.title.slice(0, 18)}」=${gone}；`
  + `日志 ${beforeLines} → ${afterLines} 行（+1 条墓碑，原记录留着）`);

console.log(`\n=== ${results.filter(r => r.pass).length}/${results.length} 通过 ===`);
console.log(`测试数据目录（未删，可查看）：${HOME}`);
process.exit(results.every(r => r.pass) ? 0 : 1);
