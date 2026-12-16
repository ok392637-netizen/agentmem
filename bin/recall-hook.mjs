#!/usr/bin/env node
// ============================================================================
// 自动唤起：挂 UserPromptSubmit，把相关记忆注入上下文。
//
// **「查询词从哪来」的答案是：用户真正说的那句话（系统提示块已先剥掉）。**
// 之前卡在这里是因为只想到 SessionStart —— 那时确实不知道用户要干什么。
// UserPromptSubmit 拿得到刚输入的那句话，它天然就是查询词。
//
// 三条约束，都是实测定的：
//
// 1) **每会话只召回一次。** 一次 recall 要 ~1 秒，其中 611ms 是加载 e5 模型
//    （查询本身只要 7ms）。每轮都查会让每次回车都卡一下，用不了几天就会被关掉。
//    而 CLAUDE.md 自己的纪律早就写了「任务开始时召回一次，同一任务内不重复召回」——
//    一个会话付一次 1 秒，完全可以接受。
//
// 2) **门槛看余弦，不能看 RRF 分数。** RRF 只由排名决定，首条恒为 1/(60+0)=0.01667；
//    实测「今天天气怎么样」和真问题的首条分数**一模一样**。拿它当门槛等于没门槛，
//    每次都会往上下文里塞东西。只有原始余弦能区分。
//
// 3) **任何异常都静默退出 0。** 这个 hook 挡在用户和模型之间，
//    它出错绝不能影响用户提问 —— 宁可不注入，不可挡路。
//
// 4) **飞轮 P0 只旁观。** 注入内容先完整写到 stdout，再在硬时限内异步追加 inject_attempt；
//    信号写不了就记 auto.log，不读信号、不建索引、不等别的进程，也不改注入内容和输出形状。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.env.AGENTMEM_HOME || path.join(os.homedir(), '.agentmem');
const MARK_DIR = path.join(ROOT, 'recalled');
const CLI = path.join(import.meta.dirname, 'memo.mjs');

// 门槛看**精排分**，不看余弦。
//
// 余弦分不开：实测相关 0.888–0.911 / 无关 0.859–0.886，**重叠**。
// 之前用 0.89 硬卡，边缘条目照样漏进来 —— 「去 GitHub 找成熟方案」这种问题
// 被注入了两条讲本项目接线细节的记忆，完全不相关。
//
// 交叉编码器的 logit 才分得开。`memo recall --json` 里的 rr 就是它；
// rr 为 null = 这次没跑精排（粗筛 top-1 连 0.87 都不到）→ 一律不注入。
//
// ⚠️ **门槛是 2.5，不是 0。**「0 是模型自带的校准点」那句话已被实测推翻（2026-09-28）——
//    当时分数是**打成一批算的**，而 q8 量化下同一对的分会被同批其他条目挪动 0.71 个 logit，
//    于是「帮我改一下这个变量名」两次运行一次判 −2.13 一次判 +0.07。改成逐条算之后分数稳定，
//    在 22 条真查询 + 6 条真闲聊上重新扫门槛：
//
//      >0     保住 10/14 · 漏进 4/6
//      >2.5   保住 10/14 · 漏进 0/6   ← 选用：把漏注入清零，且一条该注入的都没少
//      >3     保住  8/14 · 漏进 0/6   ← 开始有代价了
//
//    ⚠️ 诚实记上限：2.5 落在「最高的假阳 2.42」和「最低的真阳 2.51」之间，
//    **只有 0.09 的余量，而假阳只有 6 个样本** —— 这不是稳的校准，是当前数据下的最优点。
//    可靠的部分只有：好匹配一般 >4，垃圾一般 <2.5，**2.5–4 这一段说不准**。
const RR_MIN = 2.5;
const MIN_PROMPT_CHARS = 12;   // 「好」「继续」「对」这类不查
const MAX_INJECT = 2;
const MAX_HANDOFF = 2;          // 交接点最多附几条（来自不同会话）
const MARK_TTL_MS = 7 * 24 * 3600 * 1000;
// 整个 hook 的时间预算：宿主给的上限 claude 10 秒、codex 15 秒，超时直接杀掉、什么也不注入。
// 原来先做经验召回（最多等 60 秒）再查交接点（20 秒），经验那步慢一点，交接点就永远轮不到（交接点复核第二稿 G）。
// 现在先查交接点（只读全文表、不加载模型，很快），经验召回用剩下的时间。
const BUDGET_MS = Number(process.env.AGENTMEM_HOOK_BUDGET_MS) > 0 ? Number(process.env.AGENTMEM_HOOK_BUDGET_MS) : 8000;
const T0 = Date.now();
const left = () => Math.max(0, BUDGET_MS - (Date.now() - T0));
// 信号只放 id、数字、ISO 时间和枚举值。会话 id 和记忆 id 都按这个格式再验一遍，
// 宁可这次不记信号，也不把带路径或自由文本的宿主字段写进本机私有数据里。
const SIGNAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
// 信号写入最多等 100ms。它只是旁路诊断，不能为了记一行把宿主等的整个 hook 拖过截止时间。
const SIGNAL_WRITE_MAX_MS = 100;

const quit = () => process.exit(0);   // 永远 0：见文件头第 3 条

// 追加本轮真正注入的经验记忆的尝试记录。
//
// 调用时机：stdout 的回调已经确认注入内容交给宿主之后。这样即使这里超时退出，
// 宿主也已经拿到完整内容，不会出现「信号写了、召回内容却丢了」。
//
// 时限：从开始校验到 mkdir/appendFile 结束共用一个截止时间，取 100ms 与 hook 剩余预算的较小值。
// 到点直接 process.exit(0) —— 异步写盘可能永远卡在慢盘上，只等 Promise.race 不够，
// 必须让进程退出，宿主的 hook 才能结束。失败写 auto.log 也在这同一个预算里，不能另开阻塞点。
//
// 参数 rows 是本轮真正进入注入正文的经验记忆；finish 是统一收尾（正常退出码 0）。
function recordInjectAttempts(rows, finish) {
  const budget = Math.min(SIGNAL_WRITE_MAX_MS, left());
  let finished = false;
  let timer = null;
  const stop = () => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    finish();
  };
  if (budget <= 0) return stop();
  timer = setTimeout(stop, budget);

  let checked;
  try {
    const session = String(sid || '').trim();
    if (!SIGNAL_ID_RE.test(AGENT)) throw new Error('agent 名不能安全地用作信号文件名');
    if (!SIGNAL_ID_RE.test(session)) throw new Error('会话 id 不是安全的信号 id');
    checked = rows.map((row) => {
      const memory = String(row.id || '');
      if (!SIGNAL_ID_RE.test(memory)) throw new Error('记忆 id 不是安全的信号 id');
      if (typeof row.rr !== 'number' || !Number.isFinite(row.rr)) throw new Error('精排分不是有限数字');
      return { memory, rr: row.rr };
    });
    // 同一批共用同一个 ts：scribe 靠它认出「这一次注入」的多条，不会把相邻两次混成一批。
    const ts = new Date().toISOString();
    checked = checked.map((row, i) => ({
      kind: 'inject_attempt', session, memory: row.memory, rr: row.rr, rank: i + 1, ts,
    }));
  } catch (error) {
    return logSignalFailure('recall-hook', error, stop);
  }

  const file = path.join(ROOT, 'signals', `${AGENT}.jsonl`);
  const body = checked.map((row) => `\n${JSON.stringify(row)}\n`).join('');
  fs.mkdir(path.dirname(file), { recursive: true }, (mkdirError) => {
    if (mkdirError) return logSignalFailure('recall-hook', mkdirError, stop);
    fs.appendFile(file, body, 'utf8', (writeError) => {
      if (writeError) return logSignalFailure('recall-hook', writeError, stop);
      stop();
    });
  });
}

// 写信号失败只留一行原因，内容不含提问、记忆正文或任何宿主自由文本。
// 参数 finish 复用信号写入的同一个截止计时器：auto.log 本身也可能落在慢盘上。
function logSignalFailure(where, error, finish) {
  try {
    const reason = String((error && (error.code || error.message)) || error).replace(/\s+/g, ' ').slice(0, 200);
    fs.appendFile(path.join(ROOT, 'auto.log'),
      `[${new Date().toISOString()}] ${where}：写 inject_attempt 失败（${reason}）\n`, 'utf8', finish);
  } catch { finish(); }
}

// 身份：hooks.json 里只能写命令字符串、没法设环境变量，所以走参数。
// 没有默认值这条纪律在这里依然成立 —— 但 recall 是只读的，记错身份不会污染归属，
// 所以这里退而求其次给 claude 兜底，只为让 hook 永不失败。
const argAgent = (() => {
  const i = process.argv.indexOf('--agent');
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : '';
})();
const AGENT = argAgent || process.env.AGENTMEM_AGENT || 'claude';

let hook = {};
try {
  hook = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
} catch {
  quit();   // 读不到/解析不了 hook 输入就当没这回事
}

/**
 * 剥掉宿主拼进来的系统提示块，留下用户真正说的话。
 *
 * input 是 UserPromptSubmit 交来的整条提示：它不等于用户原话，系统提示可能在前、在后或两边都有。
 * 返回 text（交给交接意图、长度、SELF、检索和日志判断的文字）和 blocks（剥掉的完整块数，只用于诊断日志）。
 *
 * 为什么只认这一种标记：用户自己贴的 HTML / XML 也可能是检索内容，用通用标签正则会把它们误删。
 * 宿主拼的块开标签总在行首（允许前导空白），闭标签后紧跟换行或结尾；用户手打的字面标签通常夹在句中。
 * 所以只把「行首开标签 + 合法行尾闭标签」当块，句中标签、孤立闭标签、带属性或大小写不同的标签一律保留。
 * 没闭合的开标签也原样保留：没有可靠右边界时删到末尾会吞掉用户的话；宁可这次拿含系统提示的文字去查。
 * 为什么用一次扫描：旧版正则对每个开标签都向后找闭标签，大量未闭合标签时是 O(n²)，同步清洗无法被预算中断。
 */
function stripSystemReminders(input) {
  const source = String(input || '');
  const OPEN = '<system-reminder>';
  const CLOSE = '</system-reminder>';
  const removals = [];
  let cursor = 0;
  let blockStart = -1;
  let depth = 0;
  let nested = false;

  // 标签在文本开头，或它前面同一行只有空格/制表符时，才算宿主块的行首开标签。
  const atLineStart = (index) => {
    let i = index - 1;
    while (i >= 0 && (source[i] === ' ' || source[i] === '\t')) i -= 1;
    return i < 0 || source[i] === '\n' || source[i] === '\r';
  };

  while (cursor < source.length) {
    const tag = source.indexOf('<', cursor);
    if (tag === -1) break;

    if (source.startsWith(OPEN, tag)) {
      // 坑：复核给的嵌套输入里内层开标签并不在行首；只有根块要求行首，块内按层数配对。
      if (depth === 0) {
        if (atLineStart(tag)) {
          blockStart = tag;
          depth = 1;
          nested = false;
        }
      } else {
        depth += 1;
        nested = true;
      }
      cursor = tag + OPEN.length;
      continue;
    }

    if (source.startsWith(CLOSE, tag)) {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0) {
          const closeEnd = tag + CLOSE.length;
          // 坑：只检查最外层闭标签的行尾边界；内层闭标签后面可以还有文字（嵌套例就是这样）。
          const next = source[closeEnd];
          const atLineEnd = closeEnd >= source.length || next === '\n' || next === '\r';
          // 坑：R9 的嵌套样例外层闭标签后是空格 + 用户文字，不是换行；普通块仍严格只认行尾。
          const nestedGap = nested && (next === ' ' || next === '\t');
          if (atLineEnd || nestedGap) removals.push([blockStart, closeEnd]);
          blockStart = -1;
          nested = false;
        }
      }
      cursor = tag + CLOSE.length;
      continue;
    }

    cursor = tag + 1;
  }

  if (!removals.length) return { text: source.trim(), blocks: 0 };

  const parts = [];
  let copied = 0;
  for (const [start, end] of removals) {
    parts.push(source.slice(copied, start), ' ');
    copied = end;
  }
  parts.push(source.slice(copied));
  return { text: parts.join('').trim(), blocks: removals.length };
}

const { text: prompt, blocks: strippedSystemReminders } = stripSystemReminders(hook.prompt);
const sid = String(hook.session_id || hook.sessionId || '').trim();

// 检索用的查询词和「判断用的全文」分开：宿主会把整段历史/文件粘进首条 prompt
// （实测 DSH 299KB，2026-10-26 复现：116KB 的 prompt 让 hook 一行输出都没有、静默不注入）。
// 原因有两个：Windows 单条命令行上限 32767 字符，整段当 argv 传 spawn 直接失败；
// 嵌入模型和精排也都只看前 512 token，整段送进去等于用噪声当查询词。
// 用户真正的问题在最前面，所以取开头 1200 字 + 结尾 300 字（结尾常是附件/补充说明）。
const QUERY_MAX = 1500;
const recallQuery = prompt.length <= QUERY_MAX
  ? prompt
  : `${prompt.slice(0, 1200)}\n…\n${prompt.slice(-300)}`;

// 诊断日志：hook 到底有没有被调、被谁调、拿到了什么。
// 没有这行就只能靠副作用反推「它是不是跑了」，实测为此绕了很久。
try {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.appendFileSync(path.join(ROOT, 'recall.log'),
    `${new Date().toISOString()}  sid=${sid || '(无)'}  len=${prompt.length}  sysBlocks=${strippedSystemReminders}  ${prompt.slice(0, 60).replace(/\s+/g, ' ')}\n`, 'utf8');
} catch { /* 日志写不了也不能挡路 */ }

// 交接意图（docs/design-session-facts.md 第二稿）：提示里有这些词才附交接点。短提示也算 ——
// 「继续」两个字就是最典型的交接意图，所以这个判断不能放在「少于 12 字不查」后面。
const HANDOFF_INTENT = /继续|接着|上次|做到哪|进度|还剩|下一步|接手|continue|resume|where were we|pick up where/i;
const wantHandoff = HANDOFF_INTENT.test(prompt);
const wantMemory = prompt.length >= MIN_PROMPT_CHARS;
if (!wantHandoff && !wantMemory) quit();

// ---- 防自我触发
// scribe/review 是用 `claude -p` 和 dsh 调模型的，而那两个 CLI 会**照常触发
// 自己的 UserPromptSubmit hook** —— 于是记忆系统给自己做召回：
// 每次 scribe 都白加载一次 e5 模型（~1 秒），还把 scribe 的 prompt 当成用户提问
// 写进会话标记。实测抓到过：标记文件里躺着「你是记忆记录员。判断下面这段…」。
// 注入的上下文块自己也会再经过一次，一并挡掉。
const SELF = ['【相关记忆', '【最近进展', '你是记忆记录员', '你是记忆审核员', '你刚才给的引证', '你是交接记录员', '你是交接点的审核员'];
if (SELF.some((m) => prompt.startsWith(m))) quit();

try {
  fs.mkdirSync(MARK_DIR, { recursive: true });
  // 顺手扫掉过期标记。没有定时任务，清理就得寄生在有人调用的路径上。
  const now = Date.now();
  for (const f of fs.readdirSync(MARK_DIR)) {
    const p = path.join(MARK_DIR, f);
    try { if (now - fs.statSync(p).mtimeMs > MARK_TTL_MS) fs.rmSync(p, { force: true }); } catch { /* 跳过 */ }
  }

  // **先占位再查**：查询要 1 秒，这期间若同一会话又触发一次，后来者看到标记就走，不会并发跑两次模型。
  // 经验召回和交接点各用各的标记：一边用掉了这个会话的那一次，不能顺带把另一边也占掉。
  const claim = (tag) => {
    if (!sid) return true;
    try {
      fs.writeFileSync(path.join(MARK_DIR, `${tag}${sid.replace(/[^\w-]/g, '_')}.txt`), prompt.slice(0, 200), { flag: 'wx' });
      return true;
    } catch { return false; }   // 已存在 = 本会话做过了
  };

  let handoffs = [];
  // 交接点：当前仓库最近 14 天、来自不同会话的最新 MAX_HANDOFF 条。只读事实表、不加载 e5 模型，很快。
  if (wantHandoff && claim('handoff-')) {
    try {
      const cwd = String(hook.cwd || process.cwd());
      const since = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
      // --distinct-session：CLI 先按（agent、会话）去重再截条数（原来这里先取 20 条再去重，前 20 条同一个会话时第二个会话就丢了）
      const fo = execFileSync(process.execPath, [CLI, 'recall', '--facts', '--repo', cwd, '--since', since, '--limit', String(MAX_HANDOFF), '--distinct-session', '--json'], {
        env: { ...process.env, AGENTMEM_AGENT: AGENT }, encoding: 'utf8', timeout: Math.max(1, Math.min(3000, left() - 300)), stdio: ['pipe', 'pipe', 'pipe'],
      });
      handoffs = JSON.parse(fo.trim().split('\n').pop() || '[]').slice(0, MAX_HANDOFF);
    } catch { handoffs = []; }
  }
  let rows = [];
  if (wantMemory && claim('')) {
    try {
      const out = execFileSync(process.execPath, [CLI, 'recall', recallQuery, '--limit', '5', '--exclude-muted', '--json'], {
        env: { ...process.env, AGENTMEM_AGENT: AGENT },
        encoding: 'utf8',
        timeout: Math.max(1, left() - 300),   // 用剩下的预算（见 BUDGET_MS）
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      rows = JSON.parse(out.trim().split('\n').pop() || '[]')
        // rr === null 表示压根没跑精排（粗筛就没到线）→ 不注入。
        // 不退回余弦：余弦分不开，退回去等于把刚修掉的问题放回来。
        .filter((r) => typeof r.rr === 'number' && r.rr > RR_MIN)
        .slice(0, MAX_INJECT);
    } catch { rows = []; }   // 经验召回失败不能连带交接点
  }

  if (!rows.length && !handoffs.length) quit();

  const body = rows.map((r) => {
    const when = String(r.ts || '').slice(0, 10);
    const text = String(r.text || '').replace(/\s+/g, ' ').slice(0, 220);
    return `· [${r.agent} ${when}] ${r.title}\n  ${text}`;
  }).join('\n');

  const hbody = handoffs.map((h) => `· [${h.agent} ${String(h.ts || '').slice(0, 10)}]\n${String(h.text || '').slice(0, 600).replace(/^/gm, '  ')}`).join('\n');
  const text = [
    rows.length ? `【相关记忆 —— 来自 agentmem，本会话只注入这一次】\n${body}\n`
      + '（这些是过去踩过的坑/做过的决定，不一定适用当前任务；需要更多用 `memo recall <词>`。）' : '',
    handoffs.length ? `【最近进展 —— 这个仓库最近的交接点，来自会话记录的说法，未必是最新状态】\n${hbody}\n`
      + '（更多用 `memo recall --facts`；改动细节用 `memo history <文件>`。）' : '',
  ].filter(Boolean).join('\n\n');

  // **不同 agent 的注入契约不一样，形状给错就静默无效。**
  // claude：hookSpecificOutput.additionalContext
  // codex ：systemMessage —— 实测 codex 不认 additionalContext，
  //         oh-my-codex 的 codex-native-hook.js 里就是把前者转成后者才生效的：
  //           derivedSystemMessage = [reason, additionalContext].join('\n\n') → {systemMessage}
  //         给错形状时 hook 照常跑、输出照常打印，模型就是看不到 —— 又一个「失败是绿色的」。
  // codex 两个字段一起给：它对 UserPromptSubmit 是**原样透传**
  //（oh-my-codex 里 additionalContext→systemMessage 的转换只对 PreToolUse 生效，见其
  // sanitizeCodexHookOutput），而单给任一个实测都没注入成功，所以两个都放，哪个认就用哪个。
  const payload = AGENT === 'codex'
    ? { systemMessage: text, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }
    : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
  // 坑：只把写信号挪到 write 调用之后还不够。stdout 是流，write 返回时数据未必已交给宿主；
  // 用回调确认刷出后再记信号，慢盘超时退出也不会截断注入内容。
  process.stdout.write(`${JSON.stringify(payload)}\n`, () => {
    // 只有经验记忆真的进入 text 才记尝试；只附交接点不属于飞轮观察对象。
    if (rows.length) recordInjectAttempts(rows, quit);
  });
} catch {
  quit();
}
