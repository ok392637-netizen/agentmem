// ============================================================================
// agentmem —— 五个 agent（claude / codex / kimi / dsh / gemini）共享的本地记忆。
//
// 为什么是 CLI 而不是 MCP：实测本机 MCP 只覆盖 5 个里的 4 个（dsh 未确认），
// 而 5 个都能跑 shell。地基不能压在只覆盖 4/5 的通道上。
//
// 为什么真相源是每 agent 一个 append-only JSONL，而不是一个 SQLite：
// 本机前科 —— claude-memo 曾被 25 个孤儿进程锁死数据库，那时还只有 1 个 agent。
// 每个 agent 只写自己的文件，写冲突在物理上不存在；SQLite 降级成派生索引，
// 坏了删掉重建即可。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'libsql';
import { statusText } from './handoff.mjs';
import { normalizeWorkspace, gitRootOf, gitBranchOf, resolveWorkspaceMeta, normalizeHyFields } from './workspace.mjs';
import { appendTextSafe, appendVerified, completeLines, readSafeFileInRoot } from './jsonl.mjs';
import { assertUIDataBoundary, insideHome, validUIModel } from './data-boundary.mjs';

const ROOT = process.env.AGENTMEM_HOME || path.join(os.homedir(), '.agentmem');
const LOG_DIR = path.join(ROOT, 'log');
const PRESENCE_DIR = path.join(ROOT, 'presence');
const MUTES_DIR = path.join(ROOT, 'mutes');
const INDEX_PATH = path.join(ROOT, 'index.sqlite');
// 在线判定 15 分钟。读时按 ts 过滤而不是定时清理 —— 没有人会去维护清理任务，
// 而「过期即失效」是不需要维护的形态。
const PRESENCE_TTL_MS = 15 * 60 * 1000;

function die(msg) { throw new Error(msg); }

function ensureDirs() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.mkdirSync(PRESENCE_DIR, { recursive: true });
}

// ---------------------------------------------------------------- presence
// 任何一次调用都刷新在线状态：agent 不会记得单独「报到」，
// 所以让 presence 成为「用了记忆」的副产品，不依赖自律。
function touchPresence(agent, task) {
  const file = path.join(PRESENCE_DIR, `${agent}.json`);
  const rec = {
    agent,
    cwd: process.cwd(),
    task: task || '',
    ts: new Date().toISOString(),
    pid: process.pid,
  };
  try {
    fs.writeFileSync(file, JSON.stringify(rec), 'utf8');
  } catch {
    // 状态写不进去不该让主命令失败：它是辅助信息，不是数据。
  }
}

function readPresence(selfAgent) {
  const now = Date.now();
  const out = [];
  let names;
  try { names = fs.readdirSync(PRESENCE_DIR); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(PRESENCE_DIR, n), 'utf8'));
    } catch {
      // 单个状态文件损坏时当这个 agent 不在线，不能让它拖垮整条查询。
      continue;
    }
    if (!rec || rec.agent === selfAgent) continue;
    if (now - Date.parse(rec.ts || 0) > PRESENCE_TTL_MS) continue;
    out.push(rec);
  }
  return out.sort((a, b) => (a.ts < b.ts ? 1 : -1));
}

// Windows 上大小写和分隔符都可能不一致，比较前先归一。
function normPath(p) {
  return path.resolve(p || '').replace(/\\/g, '/').toLowerCase();
}

// 冲突判据：同一目录，或一方是另一方的祖先。
// 这才是「并行看见对方」的有用形态 —— 五个 agent 的动态流会淹死人，
// 真正要的是「你正要动的目录，别人刚动过」。
function overlaps(a, b) {
  const x = normPath(a); const y = normPath(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

// ---------------------------------------------------------------- 索引
const CREATE_INDEX_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS mem USING fts5(
  id UNINDEXED, agent UNINDEXED, ts UNINDEXED, cwd UNINDEXED,
  type UNINDEXED, tags, title, text, search_keys, tokenize='trigram'
)`;
const MEM_META_COLUMNS = [
  ['schema', "TEXT NOT NULL DEFAULT ''"],
  ['scene', "TEXT NOT NULL DEFAULT ''"],
  ['scope', "TEXT NOT NULL DEFAULT ''"],
  ['workspace', "TEXT NOT NULL DEFAULT ''"],
  ['branch', "TEXT NOT NULL DEFAULT ''"],
  ['status', "TEXT NOT NULL DEFAULT 'active'"],
  ['supersedes', "TEXT NOT NULL DEFAULT ''"],
  ['search_keys', "TEXT NOT NULL DEFAULT '[]'"],
  ['applies_when', "TEXT NOT NULL DEFAULT '[]'"],
  ['sources', "TEXT NOT NULL DEFAULT '[]'"],
];
const CREATE_MEM_META_SQL = `CREATE TABLE IF NOT EXISTS mem_meta(
  id TEXT PRIMARY KEY,
  ${MEM_META_COLUMNS.map(([col, def]) => `${col} ${def}`).join(',\n  ')}
)`;
const CREATE_MEM_META_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_mem_meta_workspace ON mem_meta(workspace)',
  'CREATE INDEX IF NOT EXISTS idx_mem_meta_status ON mem_meta(status)',
  'CREATE INDEX IF NOT EXISTS idx_mem_meta_scene ON mem_meta(scene)',
];

// 水位表：记住每个日志文件已经索引到第几行。
// 日志是 append-only，所以「已索引行数」就是可靠水位，不需要比对内容。
const CREATE_MARK_SQL = 'CREATE TABLE IF NOT EXISTS srcmark(file TEXT PRIMARY KEY, lines INTEGER NOT NULL)';
const CREATE_VEC_SQL = 'CREATE TABLE IF NOT EXISTS vec(id TEXT PRIMARY KEY, v BLOB NOT NULL)';
// 仓库交接点：和经验分开的一张全文表，按仓库和时间查，不算向量
const CREATE_FACT_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS fact USING fts5(
  id UNINDEXED, agent UNINDEXED, ts UNINDEXED, repo UNINDEXED, cwd UNINDEXED, session UNINDEXED, files, text, tokenize='trigram'
)`;
// 处理过的墓碑：遗忘对同一个 id 永久生效。只靠「这一批里的墓碑过滤这一批的记录」不够 ——
// 第二十二轮复核实测：先读到墓碑（处理掉、水位越过），原记录后到（同一个文件里迟到，或者在列目录之后才建出来的文件里），
// 下一批就把它当新记录插回去，以后一直检索得到。
const CREATE_FORGOT_SQL = 'CREATE TABLE IF NOT EXISTS forgotten(id TEXT PRIMARY KEY)';
const CREATE_META_SQL = 'CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)';

function ensureMemSchema(db) {
  const memCols = db.prepare('PRAGMA table_info(mem)').all().map((c) => c.name);
  if (!memCols.includes('search_keys')) {
    // FTS5 虚表不支持 ALTER TABLE ADD COLUMN：旧索引缺 search_keys 时重建派生索引并清零 log 水位，
    // 让下一次 syncIndex 从原始 JSONL 无损重放（绝不修改任何 JSONL 真相源）。
    db.transaction(() => {
      db.prepare('DROP TABLE IF EXISTS mem').run();
      db.prepare(CREATE_INDEX_SQL).run();
      db.prepare('DROP TABLE IF EXISTS mem_meta').run();
      db.prepare(CREATE_MEM_META_SQL).run();
      for (const idxSql of CREATE_MEM_META_INDEXES) db.prepare(idxSql).run();
      db.prepare("DELETE FROM srcmark WHERE file NOT LIKE 'facts/%'").run();
      db.prepare('DELETE FROM vec').run();
    }).immediate();
    return;
  }
  const metaCols = new Set(db.prepare('PRAGMA table_info(mem_meta)').all().map((c) => c.name));
  for (const [col, def] of MEM_META_COLUMNS) {
    if (!metaCols.has(col)) db.prepare(`ALTER TABLE mem_meta ADD COLUMN ${col} ${def}`).run();
  }
  for (const idxSql of CREATE_MEM_META_INDEXES) db.prepare(idxSql).run();
}

function openIndex() {
  const db = new Database(INDEX_PATH);
  // 别的进程正在提交时等一会儿，不要一碰锁就报 database is locked（第二十一轮复核实测并发 recall 直接失败）
  db.prepare('PRAGMA busy_timeout = 5000').run();
  db.prepare(CREATE_INDEX_SQL).run();
  db.prepare(CREATE_MEM_META_SQL).run();
  db.prepare(CREATE_MARK_SQL).run();
  db.prepare(CREATE_VEC_SQL).run();
  db.prepare(CREATE_FACT_SQL).run();
  db.prepare(CREATE_FORGOT_SQL).run();
  db.prepare(CREATE_META_SQL).run();
  ensureMemSchema(db);
  backfillForgotten(db);
  return db;
}

// 有 forgotten 表之前建的索引：早先处理过的墓碑没记下来，可能已经有复活的。第一次打开时从完整日志补一遍、顺手删掉复活的；
// 读日志失败就不标记完成，下次再补
function backfillForgotten(db) {
  if (db.prepare("SELECT v FROM meta WHERE k='forgotten-backfill'").get()) return;
  const ids = [];
  // 只有「日志目录不存在」算没有墓碑；列出来的文件读不了（哪怕是读的时候刚好不见了）就这次不标完成，下次再补
  // （第二十三轮复核 P1：原来任何 ENOENT 都当没事、照样标完成，漏读的那个文件里的墓碑就永远补不上了）
  let names;
  try { names = fs.readdirSync(LOG_DIR); } catch (e) { if (e.code !== 'ENOENT') return; names = []; }
  try {
    for (const f of names) {
      if (!f.endsWith('.jsonl')) continue;
      for (const line of completeLines(fs.readFileSync(path.join(LOG_DIR, f), 'utf8'))) {
        try { const r = JSON.parse(line); if (r && r.forget) ids.push(String(r.forget)); } catch { /* 坏行跳过 */ }
      }
    }
  } catch { return; }
  db.transaction(() => {
    for (const id of ids) {
      db.prepare('INSERT OR IGNORE INTO forgotten(id) VALUES (?)').run(id);
      db.prepare('DELETE FROM mem WHERE id=?').run(id);
      db.prepare('DELETE FROM mem_meta WHERE id=?').run(id);
      db.prepare('DELETE FROM vec WHERE id=?').run(id);
    }
    db.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES ('forgotten-backfill', '1')").run();
  }).immediate();
}

// ---------------------------------------------------------------- 向量
// 为什么敢加回来：实测加载模型 574ms、算一个查询向量 6ms、常驻 491MB。
// 之前担心「五个 agent 各 570MB = 2.8GB」，那是**常驻进程**才成立的账；
// memo 是短命 CLI，跑完就退出，内存立刻还回去。所以不需要守护进程。
//
// add 仍然不碰模型：只有 recall / reindex 才加载。写入永远是毫秒级。
let cachedPipe = null;
async function embedder() {
  if (cachedPipe) return cachedPipe;
  const { pipeline, env } = await import('@huggingface/transformers');
  assertUIDataBoundary(ROOT);
  // 模型缓存放数据目录，不放 node_modules —— npm install 会清空后者。
  // 但**允许单独指定**：测试每次用一个临时 AGENTMEM_HOME，跟着它走的话
  // 每跑一次验收就要重下 130MB 模型（实测会直接 fetch failed）。缓存是机器级的，不是库级的。
  env.cacheDir = process.env.AGENTMEM_MODEL_CACHE || path.join(ROOT, 'model-cache');
  if (process.env.AGENTMEM_UI === '1') env.localModelPath = path.resolve(ROOT, 'models');
  cachedPipe = await pipeline('feature-extraction', 'Xenova/multilingual-e5-small', { dtype: 'q8' });
  return cachedPipe;
}

// e5 模型要求查询句加 "query: "、被检索的文档加 "passage: " 前缀。
async function embedMany(texts, prefix) {
  // 验收用：模拟嵌入模型挂了（下载不到、加载失败）。review 的逐字查重必须不靠它（第二十轮复核）
  if (process.env.AGENTMEM_FAULT === 'embed-fail') throw Object.assign(new Error('注入的嵌入失败'), { code: 'EMBED_FAIL' });
  // 验收用屏障：停在「已经读了水位和日志、还没提交」这一步，等测试放行 —— 复现两个进程同时建索引的交错（第二十一轮复核）
  const fault = process.env.AGENTMEM_FAULT || '';
  if (fault.startsWith('embed-wait:')) waitGate(fault.slice('embed-wait:'.length));
  const pipe = await embedder();
  assertUIDataBoundary(ROOT);
  const out = [];
  for (const t of texts) {
    const r = await pipe(prefix + String(t).slice(0, 2000), { pooling: 'mean', normalize: true });
    out.push(Float32Array.from(r.data));
  }
  return out;
}

function vecToBlob(v) {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

// 坑（在上一个项目里踩过，代价是「语义检索看起来正常但排序完全随机」）：
// libsql 取 BLOB 的类型**随取法而变** —— get() 给 Buffer，all() 给裸 ArrayBuffer，
// 而 ArrayBuffer 既不可迭代也没有 length，Uint8Array.from() 对它静默返回空数组。
// 于是每条向量都解码成长度 0，cosine 全返回 0，排序退化成插入序，且毫无报错。
// 三种形态都必须兜住。
function blobToVec(b) {
  const bytes = b instanceof ArrayBuffer
    ? new Uint8Array(b)
    : ArrayBuffer.isView(b)
      ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
      : Uint8Array.from(b);
  const owned = new Uint8Array(bytes);  // 复制一份：独占内存且起点对齐
  return new Float32Array(owned.buffer);
}

// ---------------------------------------------------------------- 精排（交叉编码器）
//
// 为什么要第二段：**双编码器的余弦分不开相关与无关**。实测在本机真实库上 ——
//   相关 0.888–0.911 / 无关 0.859–0.886，**重叠**。
// 零成本的统计替代也试过，都重叠：z 分数（相关 2.17–3.71 / 无关 1.90–2.62）、
// top1−top5 落差（0.006–0.018 / 0.002–0.010）。
// 这不是调参能解决的：双编码器把 query 和 doc **分开编码**，两者没有交互。
//
// 交叉编码器把 query+doc 拼在一起过一遍 attention，于是能判出
// 「no kernel image ↔ Volta/sm_70」这种要领域知识的关联。
// 2026-09-28 在 22 条真查询 + 6 条真闲聊上重测（分数已改成逐条算，稳定可比）：
//   该命中的 2.51 ~ 6.63（另有 4 条拿负分，见下）/ 不该注入的 0.11 ~ 2.42。
// **门槛不在 0，在 2.5**，写在 recall-hook.mjs 里（那是唯一做注入决策的地方）。
//
// ⚠️ 必须喂**标题 + 正文**。只喂标题时那条最关键的（GPU→Volta）得分比无关的还低，
//    我差点据此判定「reranker 不行」—— 判据大多在正文里，只喂标题等于把证据藏起来。
// ⚠️ 必须取**原始 logit**：text-classification pipeline 的 score 过了 sigmoid，
//    八对全部饱和成 1.00000。
//
// ⚠️ **必须逐条算，不能打成一批。**（2026-09-28 实测，推翻了上一版「0 是模型自带的
//    校准点」那句话。）同一个 (查询, 条目) 对，单独算 −2.64、混在 30 条批次里算 −1.93，
//    换一批陪跑的又变 −2.20 / −2.14 —— **摆动 0.71 个 logit**。
//    补齐长度不是原因：强行定长到 512 之后三组批算的值一个没变，组间仍差 0.27。
//    是 **q8 动态量化的 scale 按整批张量算**，别的行的数值大小会挪动本行的量化误差。
//    代价是真实发生过的：同一条闲聊 prompt 两次运行一次判 −2.13 一次判 +0.07，
//    也就是**注入与否在抛硬币**，而我当时把它当成「阈值定得准」汇报了。
//    逐条算之后分数是 (查询, 条目) 的纯函数（重算逐字节一致），
//    而且**反而快 3.5 倍**：30 条逐条 555ms vs 打成一批 1977ms ——
//    批处理要把每行补齐到最长那行（~512 token），短文档全在陪跑空算。
//    （所以上一版「q8 分离度比 fp32 好 5.49 vs 4.22」那个数也是在批次里测的，不可信。）
//
// 模型名与阈值**绑在一起写**：换模型阈值就变，分开放迟早对不上。
// 允许用环境变量覆盖模型名。两个理由：
//   ① 模型名会腐烂 —— HF 上的镜像改名/下线时，不用改代码就能换掉；
//   ② 可测 —— 验收里把它指向一个不存在的模型，来证明「精排挂了 recall 仍然工作」。
//      没有这个口子，那条降级路径就只能靠嘴说，测不到。
const RERANK_MODEL = process.env.AGENTMEM_RERANK_MODEL || 'Xenova/bge-reranker-base';
const RERANK_DTYPE = 'q8';        // 实测 q8 分离度比 fp32 还好（5.49 vs 4.22），且快一倍
// 粗筛交给精排的候选数。**这个数要明显大于最终返回的 limit** ——
// 两段式的意义是「粗筛放宽、精排收紧」，候选池太小等于没做第二段。
// 逐条 19ms（不是原来算的 77ms —— 那是批算被补齐拖慢后的数），所以池子便宜了：
// 30 条 ≈ 0.6s，一个会话付一次，换来正确记忆排在第 5/第 9 时也能被捞出来。
// 允许环境变量覆盖，为的是**能测批次无关性**：同一条目在池 8 和池 30 下必须同分。
// 没有这个口子，「逐条算所以分数稳定」就只能靠嘴说。
const RERANK_POOL = Number(process.env.AGENTMEM_RERANK_POOL) || 30;
const RERANK_SIM_FLOOR = 0.87;    // 粗筛都没到这个线，就别为它加载 266MB 模型

let cachedRanker = null;
async function reranker() {
  if (cachedRanker) return cachedRanker;
  const { AutoTokenizer, AutoModelForSequenceClassification, env } = await import('@huggingface/transformers');
  assertUIDataBoundary(ROOT);
  if (process.env.AGENTMEM_UI === '1' && !validUIModel(RERANK_MODEL)) throw new Error('UI 模型必须是 Hugging Face 模型标识符');
  env.cacheDir = process.env.AGENTMEM_MODEL_CACHE || path.join(ROOT, 'model-cache');
  if (process.env.AGENTMEM_UI === '1') env.localModelPath = path.resolve(ROOT, 'models');
  const tokenizer = await AutoTokenizer.from_pretrained(RERANK_MODEL);
  assertUIDataBoundary(ROOT);
  const model = await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL, { dtype: RERANK_DTYPE });
  cachedRanker = { tokenizer, model };
  return cachedRanker;
}

// 给候选打精排分。**任何失败都返回 null 让调用方退回余弦** ——
// 精排是增强不是依赖：模型拉不到（首次要下 266MB）、ONNX 崩了、超时，
// 都不该让整个 recall 失败。降级要静默且可见（走 stderr，不污染 stdout）。
async function rerank(query, rows) {
  try {
    const { tokenizer, model } = await reranker();
    const out = [];
    // **逐条算，不打成一批。** 见上面「逐条」那段：批算的分数会被同批其他条目挪动，
    // 而且还更慢。
    for (const r of rows) {
      const keysText = Array.isArray(r.search_keys) && r.search_keys.length ? r.search_keys.join(' ') : '';
      const doc = keysText
        ? `${r.title || ''}。${(r.text || '').slice(0, 700)}。${keysText.slice(0, 200)}`
        : `${r.title || ''}。${(r.text || '').slice(0, 800)}`;
      const inputs = await tokenizer([query], { text_pair: [doc], truncation: true });
      const { logits } = await model(inputs);
      out.push(logits.tolist()[0][0]);
    }
    return out;
  } catch (e) {
    process.stderr.write(`memo: 精排不可用，退回纯余弦（${String(e && e.message).split('\n')[0].slice(0, 70)}）\n`);
    return null;
  }
}

// ---------------------------------------------------------------- 字面路的词项切分
//
// ⚠️ 原来这里把**整句当短语**查（`"dsh 的会话记录存在哪里"`）。trigram 分词器下
//    短语 = 连续子串，于是**任何真实查询都恒返回 0 条** —— 字面路一直是死的，
//    混合检索实际退化成纯语义。而 `·字面` 标记从没在输出里出现过，光看结果看不出来。
//    实测同一查询：整句短语 0 条 / 隐式 AND 0 条 / 按词项 OR **5 条且正确的全在里面**。
//
// 为什么不引入中文分词器：**trigram 索引本身就是分词器**。把查询切成 3 字窗口逐个 OR，
// bm25 的 IDF 会自动压低「怎么办」「的问题」这类到处都有的窗口、抬高「会话记」这种罕见的。
// 这是 R13 那条「优先选不需要枚举形态的设计」—— 停用词表要跟着新说法永远赛跑，IDF 不用维护。
const MAX_LEX_TERMS = 40;   // 自动唤起拿整句 prompt 当查询，不封顶会切出上百个窗口

// 字面路只取前 12 条，比语义路少得多。**这不是随手调的参数，是 RRF 的算术决定的**：
// 两条路权重相同、融合后的池子封顶 RERANK_POOL，于是 top-30 ≈ 各路 top-15。
// 第一版字面路也取 30 条，实测把语义路第 16–30 名整段挤掉了 ——
// 基准里「第一次跑自动记录把所有历史会话都翻了一遍」原本在语义第 28 名，
// 改完直接掉出候选池，**修召回反而弄丢了一条**。
// 12 这个数的依据是字面路的职责：它是来捞**罕见字面串**的（标识符、报错原文、版本号），
// 这类东西 IDF 高、必然落在 bm25 最前面；第 12 名之后就只是共享了某个常见三字窗口的噪声。
const LEX_LIMIT = 12;

function lexTerms(query) {
  const fts = []; const like = [];
  // 拉丁/数字串走第一分支，其余文字（中日韩等）走第二分支；标点和空白都是分隔符。
  for (const run of String(query).match(/[A-Za-z0-9_.-]+|[\p{L}\p{N}]+/gu) || []) {
    if (/^[A-Za-z0-9_.-]+$/.test(run)) {
      if (run.length >= 3) fts.push(run.toLowerCase());   // 1–2 字符的拉丁串是噪声
      continue;
    }
    const cs = [...run];
    // 两字中文 trigram 索引不到（「额度」命中 0，「额度耗」命中），只能走 LIKE；
    // 单字不查 —— 一个汉字能 LIKE 中半个库。
    if (cs.length < 3) { if (cs.length === 2) like.push(run); continue; }
    for (let i = 0; i + 3 <= cs.length; i++) fts.push(cs.slice(i, i + 3).join(''));
  }
  return {
    fts: [...new Set(fts)].slice(0, MAX_LEX_TERMS),
    like: [...new Set(like)].slice(0, 4),
  };
}

// 向量已归一化，点积即余弦。长度对不上一律返回 0（当作不相似）。
function cosine(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

// 把日志里还没进索引的行补进去。
//
// 为什么不在 add 里写索引：索引是**所有 agent 共用的一个 SQLite**，
// 在 add 里写等于把「写冲突」从 JSONL 请回到索引上 —— 实测 100 个并发 add
// 会互相撞锁，600 秒没跑完。add 现在只做纯文件追加（无锁、无 SQLite），
// 补索引推迟到 recall，反正只有检索才需要它。
//
// 并发：recall / review / reindex 可能在几个进程里同时同步（add 不拿锁，review 的 writer 锁不管 recall）。
// 第二十一轮复核用真实双连接复现：A 读了水位和日志、停在算向量；B 处理了一条 forget 墓碑、推进了水位；
// A 再提交旧快照 —— 被忘记的记录回到索引里，之后的普通同步也不会再修正它。
// 所以提交时**先在写锁里核对水位表还是读的那一刻的样子**，变了就整批作废、从头再来（最多 3 次）；
// 三次都被别人抢先就这一次不提交（检索用稍旧的索引，比写回旧快照好）。全文表按 id 幂等，重复提交也不会多一行。
const STALE = Symbol('stale');
// 验收用屏障：写下 <gate>.entered，等测试建出 <gate> 再往下走（最多 60 秒）
function waitGate(gate) {
  fs.writeFileSync(`${gate}.entered`, '');
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 1200 && !fs.existsSync(gate); i++) Atomics.wait(nap, 0, 0, 50);
}
async function syncIndex(db, opts = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    assertUIDataBoundary(ROOT);
    const n = await syncOnce(db, opts);
    if (n !== STALE) return n;
  }
  return 0;
}
// 只核对经验日志的水位：交接点的水位（facts/ 开头）也在这张表里，交接点一同步就把正在进行的经验同步判成「旧快照」、白白重来
const markSnapshot = (db) => JSON.stringify(db.prepare("SELECT file, lines FROM srcmark WHERE file NOT LIKE 'facts/%' ORDER BY file").all().map((x) => [x.file, x.lines]));
async function syncOnce(db, { quiet = true } = {}) {
  let files;
  try { files = fs.readdirSync(LOG_DIR); } catch { return 0; }
  const snap = markSnapshot(db);
  const getMark = db.prepare('SELECT lines FROM srcmark WHERE file=?');
  const setMark = db.prepare('INSERT INTO srcmark(file,lines) VALUES (?,?) '
    + 'ON CONFLICT(file) DO UPDATE SET lines=excluded.lines');
  const putVec = db.prepare('INSERT OR REPLACE INTO vec(id,v) VALUES (?,?)');

  // 先把待办全收集起来，再统一算向量：算向量是这里唯一慢的一步，
  // 批量做才好给进度，也避免在事务里干耗。
  const pending = [];
  const marks = [];
  // 验收用屏障：读完某个日志文件、读下一个之前停住（第二十二轮复核 B1 的读取顺序）
  const readWait = (process.env.AGENTMEM_FAULT || '').match(/^read-wait:([^:]+):(.+)$/);
  for (const f of files) {
    if (!f.endsWith('.jsonl')) continue;
    // 只认完整的行：add 不加锁，读的这一刻可能有人正写到一半（见 lib/jsonl.mjs 的 completeLines）。
    const lines = completeLines(fs.readFileSync(path.join(LOG_DIR, f), 'utf8'));
    if (readWait && readWait[1] === f) waitGate(readWait[2]);
    const done = getMark.get(f)?.lines ?? 0;
    if (lines.length <= done) continue;
    for (const line of lines.slice(done)) {
      try { pending.push(JSON.parse(line)); } catch { /* 坏行跳过，不让一行毁掉索引 */ }
    }
    marks.push([f, lines.length]);
  }
  if (!marks.length) return 0;

  // 墓碑：`memo forget <id>` 往日志里追加一条 {forget: 目标id}，这里据此把它从索引里删掉。
  //
  // 为什么需要：**系统会忠实记下我说错的话。** 2026-09-23 实测 ——
  // 我在会话里把一个路径分隔符引起的误判当成结论说了出来，scribe 照抄，
  // 引证闸逐字核对**通过**（那句话我确实说了），异族审核也放行（它判不了被引用的话本身是错的）。
  // 于是假记忆进库。日志是 append-only 真相源不能改，所以用墓碑：
  // 原记录留着（「当时确实这么认为」也是事实），但不再被检索到。
  const graves = pending.filter((r) => r && r.forget).map((r) => String(r.forget));
  const live = pending.filter((r) => r && !r.forget && !graves.includes(String(r.id)));

  // 先算向量，再把墓碑、全文索引、向量、水位放进同一个事务一起提交。
  // Codex 第二十轮复核：原来先推进水位、写全文索引，最后才算向量 —— 向量那步失败，
  // 这几条就「水位已过、向量没有」，以后再也补不上，审核前查重和语义检索都看不到它们。
  // 现在向量失败就什么都不提交，下一次从旧水位重来（全文索引没写过，不会重复）。
  if (!quiet && live.length) process.stderr.write(`  正在为 ${live.length} 条算向量…\n`);
  const embeddingText = (rec) => {
    const hy = normalizeHyFields(rec);
    return hy.search_keys.length
      ? `${rec.title || ''}\n${rec.text || ''}\n${hy.search_keys.join('\n')}`
      : `${rec.title || ''}\n${rec.text || ''}`;
  };
  const vectors = live.length
    ? await embedMany(live.map(embeddingText), 'passage: ')
    : [];
  assertUIDataBoundary(ROOT);
  const delMem = db.prepare('DELETE FROM mem WHERE id=?');
  const delMemMeta = db.prepare('DELETE FROM mem_meta WHERE id=?');
  const delVec = db.prepare('DELETE FROM vec WHERE id=?');
  const addForgot = db.prepare('INSERT OR IGNORE INTO forgotten(id) VALUES (?)');
  const isForgot = db.prepare('SELECT 1 FROM forgotten WHERE id=?');
  // immediate：一开始就拿写锁，核对和写入之间别人插不进来
  const commit = db.transaction(() => {
    if (markSnapshot(db) !== snap) return STALE;   // 读完之后有人同步过：这批是旧快照，作废
    for (const g of graves) { addForgot.run(g); delMem.run(g); delMemMeta.run(g); delVec.run(g); }
    let n = 0;
    live.forEach((r, i) => {
      if (isForgot.get(String(r.id))) return;      // 墓碑早先处理过、原记录现在才读到：不插回去
      indexOne(db, r);
      if (n === 0 && process.env.AGENTMEM_FAULT === 'index-commit-fail') throw Object.assign(new Error('注入的提交中途失败'), { code: 'INDEX_FAIL' });
      putVec.run(r.id, vecToBlob(vectors[i]));
      n += 1;
    });
    for (const [f, n2] of marks) setMark.run(f, n2);
    return n;
  });
  return commit.immediate();
}

function indexOne(db, rec) {
  const hy = normalizeHyFields(rec);
  db.prepare('DELETE FROM mem WHERE id=?').run(rec.id);   // FTS 表没有主键：先删再插，同一条提交两次也只有一行
  db.prepare('INSERT INTO mem(id,agent,ts,cwd,type,tags,title,text,search_keys) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(rec.id, rec.agent, rec.ts, rec.cwd || '', rec.type || '',
      (rec.tags || []).join(' '), rec.title || '', rec.text || '', hy.search_keys.join('\n'));
  db.prepare(
    `INSERT OR REPLACE INTO mem_meta
     (id, schema, scene, scope, workspace, branch, status, supersedes, search_keys, applies_when, sources)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    rec.id,
    hy.schema,
    hy.scene,
    hy.scope,
    hy.workspace,
    hy.branch,
    hy.status,
    hy.supersedes,
    JSON.stringify(hy.search_keys),
    JSON.stringify(hy.applies_when),
    JSON.stringify(hy.sources)
  );
}

// ---------------------------------------------------------------- 命令
function cmdAdd(agent, args) {
  const title = typeof args.title === 'string' ? args.title : '';
  let text = '';

  // 读 stdin 必须是**显式**的。
  // 坑：早先写成「--text 缺失就读 stdin」，结果被 execFile 之类以管道方式起的调用
  // 永久阻塞 —— 那种 stdin 是个永不关闭的管道，readFileSync(0) 会一直等。
  // agent 调这个 CLI 基本都走管道，所以这是必然踩的，不是边缘情况。
  if (typeof args.text === 'string') {
    text = args.text;
  } else if (args.stdin === true) {
    try { text = fs.readFileSync(0, 'utf8'); } catch { text = ''; }
  }

  if (!title && !text.trim()) die('add 需要 --title，或正文（--text "…" / 管道进来加 --stdin）。');

  const { record: rec, tries } = addMemory(agent, { ...args, title, text });
  if (tries > 1) process.stderr.write('memo: 第一次没写完整（可能撞上了并发写入），已重写一次\n');
  process.stdout.write(`已记录 ${rec.id}  [${rec.agent}] ${rec.title || rec.text.slice(0, 40)}\n`);
}

// 撤回一条记错的记忆。日志是 append-only 真相源，所以不删行，追加墓碑。
// 原记录留着 —— 「当时确实这么认为」本身也是事实，抹掉它就没法回答「闸为什么放行」。
function cmdForget(agent, args) {
  const target = String(args._[0] || '').trim();
  if (!target) die('forget 需要目标 id：memo forget <id> [--reason "…"]');
  const rec = forgetMemory(agent, target, args.reason);
  process.stdout.write(`已墓碑 ${target}${rec.reason ? `（${rec.reason}）` : ''}
`);
}

function cmdMute(agent, args) {
  if (args.list) {
    if (fs.existsSync(ROOT)) assertUIDataBoundary(ROOT);
    const { muted, states, badLines, errors } = readMutes(ROOT);
    if (errors.length || badLines) {
      const parts = [...errors, ...(badLines ? [`坏行 ${badLines} 行`] : [])];
      process.stderr.write(`memo: 读 mutes/ 时跳过了异常内容（${parts.join('；')}）\n`);
    }
    const titles = flywheelTitles();
    const items = [...muted]
      .map((id) => {
        const s = states.get(id);
        return { id, title: titles.get(id) || '', ts: s.ts, by: s.by };
      })
      .sort((a, b) => String(b.ts).localeCompare(String(a.ts)) || a.id.localeCompare(b.id));
    if (args.json) {
      process.stdout.write(`${JSON.stringify(items)}\n`);
      return;
    }
    if (!items.length) {
      process.stdout.write('没有已静音的记忆。\n');
      return;
    }
    for (const item of items) {
      process.stdout.write(`${localTs(item.ts)}  ${item.id}  [${item.by || '?'}] ${item.title || '(标题未知)'}\n`);
    }
    return;
  }
  const target = String(args._[0] || '').trim();
  if (!target) die('mute 需要目标 id（或传 --list）：memo mute <id> | memo mute --list');
  const { tries } = muteMemory(agent, target);
  if (tries > 1) process.stderr.write('memo: 第一次没写完整（可能撞上了并发写入），已重写一次\n');
  process.stdout.write(`已静音 ${target}（不再自动注入）\n`);
}

function cmdUnmute(agent, args) {
  const target = String(args._[0] || '').trim();
  if (!target) die('unmute 需要目标 id：memo unmute <id>');
  const { tries } = unmuteMemory(agent, target);
  if (tries > 1) process.stderr.write('memo: 第一次没写完整（可能撞上了并发写入），已重写一次\n');
  process.stdout.write(`已恢复自动注入 ${target}\n`);
}

// ---------------------------------------------------------------- 仓库交接点（docs/design-session-facts.md 第二稿）
// facts/<agent>.jsonl 是真相源（review 审过才写进去），fact 表从它派生、删了能重建（reindex 之后下一次查询就补回来）。
// 被 forget 的：墓碑可能写在 log/（memo forget 写在执行者自己的 log 里）也可能写在 facts/，两处都认；
// 每次同步都对整张表重新执行一遍删除 —— 墓碑先到、交接点后进表的顺序也挡得住。
// 墓碑读不全就**不往下查**：原来目录读不了（EACCES / EIO）一律当没有墓碑，已经 forget 的交接点在重建后又出现、退出码 0
// （交接点复核第二稿 F）。只有目录不存在算「没有」；其余错误抛出去，查询明说失败，hook 那边接住、不注入。
export function forgottenIds(records) {
  const out = new Set();
  const take = (r) => { if (r && r.forget) out.add(String(r.forget)); };
  if (records) { for (const r of records) take(r); return out; }
  for (const dir of [LOG_DIR, path.join(ROOT, 'facts')]) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw new Error(`读不了 ${path.basename(dir)}/（${e.code || e.message}），判断不了哪些交接点已经被 forget，不查`);
    }
    for (const f of names) {
      for (const l of completeLines(fs.readFileSync(path.join(dir, f), 'utf8'))) {
        try { take(JSON.parse(l)); } catch { /* 坏行 */ }
      }
    }
  }
  return out;
}
// 交接点的三栏拼成一段正文进全文表（查询、注入都用它）
const handoffText = (r) => [r.done ? `已做：${r.done}` : '', r.open ? `没做完：${r.open}` : '', r.next ? `下一步：${r.next}` : ''].filter(Boolean).join('\n');
function syncFacts(db) {
  const dir = path.join(ROOT, 'facts');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { files = []; }
  const getMark = db.prepare('SELECT lines FROM srcmark WHERE file=?');
  const setMark = db.prepare('INSERT INTO srcmark(file,lines) VALUES (?,?) ON CONFLICT(file) DO UPDATE SET lines=excluded.lines');
  const del = db.prepare('DELETE FROM fact WHERE id=?');
  const put = db.prepare('INSERT INTO fact(id,agent,ts,repo,cwd,session,files,text) VALUES (?,?,?,?,?,?,?,?)');
  const gone = forgottenIds();
  const rows = []; const marks = [];
  for (const f of files) {
    const lines = completeLines(fs.readFileSync(path.join(dir, f), 'utf8'));
    const key = `facts/${f}`;   // 和经验的 claude.jsonl 等水位键分开，不会互相覆盖
    const done = getMark.get(key)?.lines ?? 0;
    if (lines.length <= done) continue;
    for (const l of lines.slice(done)) {
      try { const r = JSON.parse(l); if (r && r.id && !r.forget && !gone.has(String(r.id))) rows.push(r); } catch { /* 坏行 */ }
    }
    marks.push([key, lines.length]);
  }
  db.transaction(() => {
    for (const r of rows) {
      del.run(r.id);   // 按 id 幂等
      put.run(r.id, r.agent || '', r.ts || '', r.repo || '', r.cwd || '', r.session || '',
        (r.files || []).map((x) => `${x.path}（${(x.ops || []).join("/")}，${statusText(x)}）`).join('\n'), handoffText(r));
    }
    for (const g of gone) del.run(g);
    for (const [k, n] of marks) setMark.run(k, n);
  }).immediate();
}
const samePath = (a, b) => {
  if (!a || !b) return false;
  const win = /^[A-Za-z]:[\\/]|^\\\\/.test(a);
  const n = (x) => (win ? x.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : x.replace(/\/+$/, ''));
  return n(a) === n(b);
};
const z2 = (n) => String(n).padStart(2, '0');
const localTs = (ts) => {
  const d = ts ? new Date(ts) : null;
  return d && !Number.isNaN(d.getTime()) ? `${d.getFullYear()}-${z2(d.getMonth() + 1)}-${z2(d.getDate())} ${z2(d.getHours())}:${z2(d.getMinutes())}` : '（时间未知）';
};
// memo recall --facts：默认当前目录所在的 git 仓库（不在仓库里就按当前目录比），按事件时间倒序；--json 给 recall-hook 用
function cmdRecallFacts(args) {
  const db = openIndex();
  syncFacts(db);
  const where = typeof args.repo === 'string' ? path.resolve(args.repo) : process.cwd();
  const repo = gitRootOf(where) || where;
  const limit = Number(args.limit) > 0 ? Math.min(Number(args.limit), 100) : 10;
  const rows = db.prepare('SELECT id,agent,ts,repo,cwd,session,files,text FROM fact ORDER BY ts DESC').all();
  db.close();
  const picked = selectFacts(rows, repo, args, limit);
  if (args.json) { process.stdout.write(`${JSON.stringify(picked)}\n`); return; }
  const { text: cover } = handoffCoverage();
  if (!picked.length) { process.stdout.write(`${repo} 没有交接点。${cover}\n`); return; }
  process.stdout.write(`${repo} 最近的交接点（会话记录里的说法，不等于真实发生的事）：\n`);
  for (const r of picked) {
    process.stdout.write(`${localTs(r.ts)}  [${r.agent}]\n${String(r.text).replace(/^/gm, '    ')}\n`);
    const files = String(r.files || '').split('\n').filter(Boolean);
    if (files.length) process.stdout.write(`    动过：${files.slice(0, 5).join('、')}${files.length > 5 ? ` 等 ${files.length} 个文件` : ''}\n`);
  }
  process.stdout.write(`${cover}\n`);
}

async function cmdRecall(agent, args) {
  if (args.facts) return cmdRecallFacts(args);
  const query = args._.join(' ').trim();
  if (!query) die('recall 需要查询词。');
  const rows = await recallMemories(query, args);

  // --json 给调用方完整结果和 RRF 分数。
  // 自动唤起的 hook 需要**按相关度设门槛**：无差别注入会把上下文塞满不相关的东西，
  // 而人读 recall 时可以自己忽略，hook 不能。分数只有这里有，所以必须暴露。
  if (args.json) {
    process.stdout.write(`${JSON.stringify(rows.map(({ row: r, score, sim, rr, via, muted }) => ({
      id: r.id, ts: r.ts, agent: r.agent, type: r.type, title: r.title,
      // rr = 交叉编码器的原始 logit，自动唤起就靠它判注不注入（>0 才注）。
      // null 表示这次没跑精排（粗筛太低，连模型都没加载）—— 调用方一律当作不注入。
      text: r.text, score, sim: sim || 0, rr: typeof rr === 'number' ? rr : null, via: [...via], muted: Boolean(muted),
      workspace: r.workspace || '',
      branch: r.branch || '',
      status: r.status || 'active',
      ...(r.schema ? { schema: r.schema } : {}),
      ...(r.scene ? { scene: r.scene } : {}),
      ...(r.scope ? { scope: r.scope } : {}),
      ...(r.supersedes ? { supersedes: r.supersedes } : {}),
      ...(Array.isArray(r.search_keys) && r.search_keys.length ? { search_keys: r.search_keys } : {}),
      ...(Array.isArray(r.applies_when) && r.applies_when.length ? { applies_when: r.applies_when } : {}),
      ...(Array.isArray(r.sources) && r.sources.length ? { sources: r.sources } : {}),
    })), null, 0)}\n`);
    return;
  }

  if (!rows.length) { process.stdout.write('没有命中。\n'); return; }
  for (const { row: r, via, rr, muted } of rows) {
    const when = (r.ts || '').replace('T', ' ').slice(0, 16);
    const body = (r.title || r.text || '').replace(/\s+/g, ' ').slice(0, 58);
    // 把精排分打出来：它决定了注入与否，看不见就没法判断门槛合不合适。
    const mark = rr === undefined ? '' : ` ·精排${rr > 0 ? '+' : ''}${rr.toFixed(1)}`;
    const muteTag = muted ? ' ·已静音' : '';
    process.stdout.write(`${when}  [${r.agent}] ${r.type ? `(${r.type}) ` : ''}${body}  ·${[...via].join('+')}${mark}${muteTag}\n`);
  }
}

function cmdWho(agent) {
  const others = readPresence(agent);
  if (!others.length) { process.stdout.write(`只有 ${agent} 在线。\n`); return; }
  const here = process.cwd();
  for (const o of others) {
    const clash = overlaps(here, o.cwd);
    const mins = Math.round((Date.now() - Date.parse(o.ts)) / 60000);
    process.stdout.write(
      `${clash ? '⚠ 撞车 ' : '       '}[${o.agent}] ${mins} 分钟前  ${o.cwd}${o.task ? `  — ${o.task}` : ''}\n`
    );
  }
  if (others.some(o => overlaps(here, o.cwd))) {
    process.stdout.write('\n上面标 ⚠ 的 agent 和你在同一个目录（或互为上下级），动手前先确认。\n');
  }
}

async function cmdReindex() {
  // 索引是派生的：直接删掉重建，不做增量修复。坏了也不用诊断。
  // 删不掉（Windows 上别的 memo 进程正开着它，EPERM / EBUSY）就**报失败**：原来吞掉错误、打开旧库增量同步，
  // 还报「已重建」，旧库里的错误行一条没少（第二十二轮复核）。不存在的不算错（force）。
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(INDEX_PATH + suffix, { force: true }); } catch (e) {
      throw new Error(`删不掉旧索引 ${path.basename(INDEX_PATH + suffix)}（${e.code || e.message}）：多半有别的 memo 进程正开着它。没有重建，等它结束后再跑 memo reindex`);
    }
  }
  const db = openIndex();
  const n = await syncIndex(db, { quiet: false });  // 水位全清空后，syncIndex 等价于全量重建
  db.close();
  process.stdout.write(`索引已重建：${n} 条\n`);
}

// ---------------------------------------------------------------- 记忆飞轮诊断（P0）
// 只读 signals/*.jsonl 做聚合，不建表、不写任何状态。标题回 log/ 的真相源里查；
// 信号本身仍然只有 id、数字、时间和枚举，报告输出才带标题给人看。
const FLYWHEEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const FLYWHEEL_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isFlywheelId = (value) => typeof value === 'string' && FLYWHEEL_ID_RE.test(value);
const isFlywheelTs = (value) => typeof value === 'string' && FLYWHEEL_TS_RE.test(value)
  && !Number.isNaN(Date.parse(value));

// 只接受字段齐全、类型正确的两类信号。坏语法与字段不合格分开计数：
// 前者说明写入被打断，后者说明写入方越过了 schema，两者的排查方向不同。
function isFlywheelAttempt(row) {
  return row.kind === 'inject_attempt'
    && isFlywheelId(row.session) && isFlywheelId(row.memory)
    && typeof row.rr === 'number' && Number.isFinite(row.rr)
    && Number.isInteger(row.rank) && row.rank >= 1
    && isFlywheelTs(row.ts);
}

function isFlywheelConfirmed(row) {
  return row.kind === 'inject_confirmed'
    && isFlywheelId(row.session) && isFlywheelId(row.memory)
    && isFlywheelTs(row.attemptTs) && isFlywheelTs(row.ts);
}

function flywheelSignalRows() {
  const dir = path.join(ROOT, 'signals');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  } catch (e) {
    if (e.code === 'ENOENT') return { attempts: [], confirmed: [], badSyntax: 0, badFields: 0, unreadable: [] };
    return { attempts: [], confirmed: [], badSyntax: 0, badFields: 0, unreadable: [String(e.code || e.message)] };
  }
  const attempts = [];
  const confirmed = [];
  let badSyntax = 0;
  let badFields = 0;
  const unreadable = [];
  for (const name of names) {
    try {
      for (const line of completeLines(fs.readFileSync(path.join(dir, name), 'utf8'))) {
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          badSyntax += 1;
          continue;
        }
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          badFields += 1;
        } else if (row.kind === 'inject_attempt') {
          if (isFlywheelAttempt(row)) attempts.push(row);
          else badFields += 1;
        } else if (row.kind === 'inject_confirmed') {
          if (isFlywheelConfirmed(row)) confirmed.push(row);
          else badFields += 1;
        } else {
          badFields += 1;
        }
      }
    } catch (e) {
      unreadable.push(String(e.code || e.message));
    }
  }
  return { attempts, confirmed, badSyntax, badFields, unreadable };
}

// 信号只存 memory id；为了报告里能看标题，按 id 从日志里取。读不了的日志跳过，
// 标题缺失不影响计数 —— 报告的核心是「有没有被宿主收下」，不是标题完整性。
function flywheelTitles() {
  const titles = new Map();
  let names = [];
  try { names = fs.readdirSync(LOG_DIR).filter((f) => f.endsWith('.jsonl')); } catch { return titles; }
  for (const name of names) {
    let lines = [];
    try { lines = completeLines(fs.readFileSync(path.join(LOG_DIR, name), 'utf8')); } catch { continue; }
    for (const line of lines) {
      try {
        const row = JSON.parse(line);
        if (row && typeof row.id === 'string' && typeof row.title === 'string' && row.title) titles.set(row.id, row.title);
      } catch { /* 坏行跳过 */ }
    }
  }
  return titles;
}

export function cmdFlywheel(args) {
  const { attempts, confirmed, badSyntax, badFields, unreadable } = flywheelSignalRows();
  const titles = flywheelTitles();
  const { muted } = readMutes(ROOT);

  // 确认率的分母是尝试、分子必须是真能配上的确认。没对应尝试的确认、
  // 以及同一尝试被重复写的确认都只算一次，否则分母不动、分子膨胀，比率会超过 1。
  const attemptKeys = new Set(attempts.map((row) => `${row.session}\u0000${row.ts}\u0000${row.memory}`));
  const matchedByKey = new Map();
  for (const row of confirmed) {
    const key = `${row.session}\u0000${row.attemptTs}\u0000${row.memory}`;
    if (!attemptKeys.has(key) || matchedByKey.has(key)) continue;
    matchedByKey.set(key, row);
  }
  const matchedConfirmed = [...matchedByKey.values()];
  const counts = new Map();
  for (const row of matchedConfirmed) {
    counts.set(row.memory, (counts.get(row.memory) || 0) + 1);
  }
  const topMemories = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([id, count]) => ({ id, title: titles.get(id) || '', count }));
  const attemptCounts = new Map();
  for (const row of attempts) {
    attemptCounts.set(row.memory, (attemptCounts.get(row.memory) || 0) + 1);
  }
  const topAttemptMemories = [...attemptCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([id, count]) => ({ id, title: titles.get(id) || '', count, muted: muted.has(id) }));
  const covered = new Set([...attempts, ...matchedConfirmed].map((row) => row.memory));
  const times = [...attempts, ...matchedConfirmed].map((row) => row.ts).sort();
  const confirmationRate = attempts.length
    ? Number((matchedConfirmed.length / attempts.length).toFixed(4))
    : null;
  const note = '只做诊断，不是效果指标：尝试注入不等于宿主收下，确认率也不代表记忆有用。';
  const report = {
    note,
    attempts: attempts.length,
    confirmed: matchedConfirmed.length,
    confirmationRate,
    distinctMemories: covered.size,
    timeRange: { from: times[0] || null, to: times[times.length - 1] || null },
    topMemories,
    topAttemptMemories,
    badLines: { syntax: badSyntax, fields: badFields },
    unreadableSignals: unreadable,
  };

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return report;
  }
  const rate = confirmationRate === null ? '—' : `${(confirmationRate * 100).toFixed(1)}%`;
  const range = report.timeRange.from
    ? `${localTs(report.timeRange.from)} ~ ${localTs(report.timeRange.to)}`
    : '还没有信号';
  process.stdout.write([
    `记忆飞轮诊断（${note}）`,
    `尝试注入：${report.attempts} 次`,
    `确认注入：${report.confirmed} 次`,
    `确认率：${rate}`,
    `覆盖记忆：${report.distinctMemories} 条`,
    `时间范围：${range}`,
    `坏行：语法 ${badSyntax} 行；字段不合格 ${badFields} 行`,
    ...(unreadable.length ? [`⚠ 有 ${unreadable.length} 个信号文件读不了，本次统计缺一块`] : []),
    ...(topMemories.length ? ['确认注入最多的记忆：', ...topMemories.map((r, i) =>
      `  ${i + 1}. ${r.id}  ${r.title || '(标题未知)'}  ${r.count} 次`)] : []),
    ...(topAttemptMemories.length ? ['尝试注入条次最多的记忆：', ...topAttemptMemories.map((r, i) =>
      `  ${i + 1}. ${r.id}  ${r.title || '(标题未知)'}  ${r.count} 次${r.muted ? '  [已静音]' : ''}`)] : []),
  ].join('\n') + '\n');
  return report;
}

// scribe/review 要用的那几样能力，打包传过去。
const SCRIBE_CTX = { ROOT, openIndex, syncIndex, embedMany, cosine, blobToVec };


export { ROOT, INDEX_PATH, ensureDirs, touchPresence, readPresence, overlaps, openIndex, syncIndex, embedMany, cosine, blobToVec, cmdAdd, cmdForget, cmdMute, cmdUnmute, cmdRecall, cmdWho, cmdReindex, SCRIBE_CTX, normalizeHyFields, normalizeWorkspace, gitBranchOf, resolveWorkspaceMeta };

// ---------------------------------------------------------------- 「不要自动注入」开关（mutes）
// 只读扫描 mutes/*.jsonl：不建索引、不写任何日志（由调用方决定要不要记 auto.log）。
// 时间戳归并语义：每个 target 取 ts 最新的一条；同 ts 时 unmute 优先。
const MUTE_AGENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;

function boundaryError() {
  return Object.assign(new Error('数据目录含指向库外的路径，服务拒绝访问'), { status: 403 });
}

function muteFileForAgent(agent) {
  const name = String(agent || '');
  if (!MUTE_AGENT_RE.test(name) || name.includes('..')) {
    die(`非法的 agent 文件名：${name}`);
  }
  if (fs.existsSync(ROOT)) assertUIDataBoundary(ROOT);
  const mutesRoot = path.resolve(MUTES_DIR);
  try {
    const dirSt = fs.lstatSync(mutesRoot);
    if (dirSt.isSymbolicLink() || !insideHome(ROOT, mutesRoot)) throw boundaryError();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const dest = path.resolve(mutesRoot, `${name}.jsonl`);
  if (path.dirname(dest) !== mutesRoot) die(`非法的 agent 路径：${name}`);
  try {
    const fileSt = fs.lstatSync(dest);
    if (fileSt.isSymbolicLink() || !insideHome(ROOT, dest)) throw boundaryError();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  return dest;
}

export function readMutes(root = ROOT) {
  const dir = path.join(root, 'mutes');
  const rawStates = new Map();
  let badLines = 0;
  let boundaryBlocked = false;
  const errors = [];
  let names = [];
  let dirSt;
  try {
    dirSt = fs.lstatSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return { muted: new Set(), states: new Map(), badLines: 0, errors: [], boundaryBlocked: false };
    return { muted: new Set(), states: new Map(), badLines: 0, errors: [String(e.code || e.message)], boundaryBlocked: false };
  }
  if (dirSt.isSymbolicLink() || !insideHome(root, dir)) {
    if (process.env.AGENTMEM_UI === '1') throw boundaryError();
    return { muted: new Set(), states: new Map(), badLines: 0, errors: ['mutes 指向数据目录外，已拒绝读取'], boundaryBlocked: true };
  }
  if (!dirSt.isDirectory()) {
    return { muted: new Set(), states: new Map(), badLines: 0, errors: ['mutes 不是目录'], boundaryBlocked: false };
  }
  try {
    names = fs.readdirSync(dir).filter((f) => /\.jsonl$/i.test(f)).sort();
  } catch (e) {
    return { muted: new Set(), states: new Map(), badLines: 0, errors: [String(e.code || e.message)], boundaryBlocked: false };
  }
  for (const name of names) {
    let text;
    try {
      text = readSafeFileInRoot(root, path.join(dir, name));
    } catch (e) {
      if (e.status === 403) {
        if (process.env.AGENTMEM_UI === '1') throw e;
        boundaryBlocked = true;
        return { muted: new Set(), states: new Map(), badLines: 0, errors: [`${name}: 指向数据目录外，已拒绝读取`], boundaryBlocked };
      }
      errors.push(`${name}: ${String(e.code || e.message)}`);
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        badLines += 1;
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)
        || typeof row.id !== 'string' || !row.id.trim()
        || (row.kind !== 'mute' && row.kind !== 'unmute')
        || typeof row.target !== 'string' || !row.target.trim()
        || typeof row.ts !== 'string'
        || typeof row.by !== 'string' || !row.by.trim()) {
        badLines += 1;
        continue;
      }
      const ms = Date.parse(row.ts);
      if (!Number.isFinite(ms)) {
        badLines += 1;
        continue;
      }
      const target = row.target.trim();
      const prev = rawStates.get(target);
      if (!prev || ms > prev._ms || (ms === prev._ms && row.kind === 'unmute' && prev.kind !== 'unmute')) {
        rawStates.set(target, {
          id: row.id.trim(),
          kind: row.kind,
          target,
          ts: row.ts,
          by: row.by.trim(),
          _ms: ms,
        });
      }
    }
  }
  const states = new Map();
  const muted = new Set();
  for (const [target, state] of rawStates.entries()) {
    const clean = { id: state.id, kind: state.kind, target: state.target, ts: state.ts, by: state.by };
    states.set(target, clean);
    if (clean.kind === 'mute') muted.add(target);
  }
  return { muted, states, badLines, errors, boundaryBlocked };
}

function memoryExistsInLogs(target) {
  let names;
  try {
    const dirSt = fs.lstatSync(LOG_DIR);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory() || !insideHome(ROOT, LOG_DIR)) throw boundaryError();
    names = fs.readdirSync(LOG_DIR).filter((f) => /\.jsonl$/i.test(f));
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
  for (const name of names) {
    const text = readSafeFileInRoot(ROOT, path.join(LOG_DIR, name));
    if (!text.includes(target)) continue;
    for (const line of completeLines(text)) {
      try {
        const row = JSON.parse(line);
        if (row && typeof row === 'object' && !row.forget && row.id === target) return true;
      } catch { /* 坏行跳过 */ }
    }
  }
  return false;
}

export function muteMemory(agent, target) {
  const id = String(target || '').trim();
  if (!id) die('mute 需要目标 id');
  const dest = muteFileForAgent(agent);
  if (!memoryExistsInLogs(id)) die(`找不到记忆 ${id}`);
  const rec = {
    id: crypto.randomUUID(),
    kind: 'mute',
    target: id,
    ts: new Date().toISOString(),
    by: agent,
  };
  const tries = appendVerified(dest, rec, { root: ROOT });
  return { record: rec, tries };
}

export function unmuteMemory(agent, target) {
  const id = String(target || '').trim();
  if (!id) die('unmute 需要目标 id');
  const dest = muteFileForAgent(agent);
  if (!memoryExistsInLogs(id)) die(`找不到记忆 ${id}`);
  const rec = {
    id: crypto.randomUUID(),
    kind: 'unmute',
    target: id,
    ts: new Date().toISOString(),
    by: agent,
  };
  const tries = appendVerified(dest, rec, { root: ROOT });
  return { record: rec, tries };
}

export function addMemory(agent, args = {}) {
  const title = typeof args.title === 'string' ? args.title : '';
  const text = typeof args.text === 'string' ? args.text : '';
  const explicitCwd = typeof args.cwd === 'string' ? args.cwd : undefined;
  const cwd = explicitCwd !== undefined ? explicitCwd : process.cwd();
  const probeGit = args.probeGit !== false;
  let workspace = '';
  let branch = '';
  if (typeof args.workspace === 'string') {
    workspace = normalizeWorkspace(args.workspace);
    branch = typeof args.branch === 'string' ? args.branch.trim() : (probeGit && workspace ? gitBranchOf(args.workspace) : '');
  } else if (explicitCwd === '') {
    // 历史无 cwd 记录（如从旧日志恢复）：不盲填当前进程目录
    workspace = '';
    branch = typeof args.branch === 'string' ? args.branch.trim() : '';
  } else if (!probeGit) {
    // UI 路径只按纯字符串规范化，禁止根据不可信历史路径探测库外 .git/HEAD
    workspace = cwd ? normalizeWorkspace(cwd) : '';
    branch = typeof args.branch === 'string' ? args.branch.trim() : '';
  } else {
    const wsMeta = resolveWorkspaceMeta(cwd);
    workspace = wsMeta.workspace;
    branch = typeof args.branch === 'string' ? args.branch.trim() : wsMeta.branch;
  }
  const hy = normalizeHyFields({ ...args, workspace, branch });
  const rec = {
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    agent,
    cwd,
    type: typeof args.type === 'string' ? args.type : 'note',
    title,
    text: text.trim(),
    tags: Array.isArray(args.tags) ? [...args.tags] : typeof args.tags === 'string' ? args.tags.split(',').map(s => s.trim()).filter(Boolean) : [],
    schema: hy.schema || 'hy-p0',
    workspace: hy.workspace,
    branch: hy.branch,
    status: hy.status,
    ...(hy.scene ? { scene: hy.scene } : {}),
    ...(hy.scope ? { scope: hy.scope } : {}),
    ...(hy.supersedes ? { supersedes: hy.supersedes } : {}),
    ...(hy.search_keys.length ? { search_keys: hy.search_keys } : {}),
    ...(hy.applies_when.length ? { applies_when: hy.applies_when } : {}),
    ...(hy.sources.length ? { sources: hy.sources } : {}),
  };

  // 纯文件追加：不开 SQLite、不加锁。索引由 recall 惰性补齐。
  // 不拿 writer 锁是刻意的：agent 高频调它，不能被一个跑几分钟的 review 挡住。
  // 代价是可能和 review 同时往同一个文件追加 —— 所以写完回读确认，没写完整就重写（见 lib/jsonl.mjs）。
  const tries = appendVerified(path.join(LOG_DIR, `${agent}.jsonl`), rec);
  return { record: rec, tries };
}

export function forgetMemory(agent, target, reason = '') {
  const rec = {
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    agent,
    forget: target,
    reason: typeof reason === 'string' ? reason : '',
  };
  appendVerified(path.join(LOG_DIR, `${agent}.jsonl`), rec);
  return rec;
}

export async function recallMemories(query, args = {}) {
  const limit = Number(args.limit) > 0 ? Math.min(Number(args.limit), 50) : 8;
  const excludeMuted = Boolean(args.excludeMuted || args['exclude-muted']);
  if (fs.existsSync(ROOT)) assertUIDataBoundary(ROOT);
  const muteState = readMutes(ROOT);
  if (muteState.errors.length > 0 || muteState.badLines > 0) {
    try {
      const parts = [...muteState.errors, ...(muteState.badLines > 0 ? [`坏行 ${muteState.badLines} 行`] : [])];
      appendTextSafe(
        path.join(ROOT, 'auto.log'),
        `[${new Date().toISOString()}] recall：读取 mutes/ 异常（${parts.join('；')}）\n`,
        ROOT
      );
    } catch { /* auto.log 写不了或越界也不能挡路 */ }
  }
  if (excludeMuted && (muteState.boundaryBlocked || muteState.errors.length > 0)) return [];
  const mutedIds = muteState.muted;
  const db = openIndex();
  let scored;
  const lexical = [];
  try {
  await syncIndex(db);   // 惰性补齐：add 只写日志，索引在这里追上
  assertUIDataBoundary(ROOT);

  // ---- 字面路：按词项 OR，不是整句短语（见上面 lexTerms 那段的实测）
  // 粗筛要捞够喂给精排的量。原来是 limit*2 —— limit=3 时只有 6 条，
  // 池子再大也填不满，正确记忆排在第 9 就永远进不来。
  const cand = Math.max(limit * 2, RERANK_POOL);
  const { fts, like } = lexTerms(query);
  const lexSeen = new Set();
  const parseJsonArray = (raw) => {
    if (Array.isArray(raw)) return raw;
    if (typeof raw !== 'string' || !raw) return [];
    try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  };
  const hydrateRow = (r) => ({
    ...r,
    schema: r.schema || '',
    scene: r.scene || '',
    scope: r.scope || '',
    workspace: r.workspace || '',
    branch: r.branch || '',
    status: r.status || 'active',
    supersedes: r.supersedes || '',
    search_keys: parseJsonArray(r.search_keys),
    applies_when: parseJsonArray(r.applies_when),
    sources: parseJsonArray(r.sources),
  });
  const takeLex = (rows) => {
    for (const rawRow of rows) {
      const r = hydrateRow(rawRow);
      if (excludeMuted && mutedIds.has(r.id)) continue;
      if (!lexSeen.has(r.id)) { lexSeen.add(r.id); lexical.push(r); }
    }
  };
  const filterMutedSql = excludeMuted && mutedIds.size > 0;
  if (filterMutedSql) {
    db.exec('CREATE TEMP TABLE IF NOT EXISTS _muted(id TEXT PRIMARY KEY)');
    db.exec('DELETE FROM temp._muted');
    const insMuted = db.prepare('INSERT OR IGNORE INTO temp._muted(id) VALUES (?)');
    db.transaction(() => {
      for (const id of mutedIds) insMuted.run(id);
    })();
  }
  const selectCols = 'mem.id,mem.agent,mem.ts,mem.cwd,mem.type,mem.title,mem.text,'
    + 'mm.schema,mm.scene,mm.scope,mm.workspace,mm.branch,mm.status,mm.supersedes,mm.search_keys,mm.applies_when,mm.sources';
  if (fts.length) {
    // 每个词项单独加引号当短语（一个 3 字窗口 = 恰好一个 trigram token），
    // 再 OR 起来。引号内的双引号按 FTS5 规则双写转义。
    const expr = fts.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
    const ftsSql = filterMutedSql
      ? `SELECT ${selectCols} FROM mem LEFT JOIN mem_meta mm ON mm.id = mem.id WHERE mem MATCH ? AND mem.id NOT IN (SELECT id FROM temp._muted) ORDER BY mem.rank LIMIT ?`
      : `SELECT ${selectCols} FROM mem LEFT JOIN mem_meta mm ON mm.id = mem.id WHERE mem MATCH ? ORDER BY mem.rank LIMIT ?`;
    try {
      takeLex(db.prepare(ftsSql).all(expr, LEX_LIMIT));
    } catch {
      // 查询串被 FTS5 拒了就当字面路没命中 —— 语义路还在，不能让整个 recall 失败。
    }
  }
  const likeSql = filterMutedSql
    ? `SELECT ${selectCols} FROM mem LEFT JOIN mem_meta mm ON mm.id = mem.id
       WHERE (mem.title LIKE '%'||?||'%' OR mem.text LIKE '%'||?||'%' OR mem.tags LIKE '%'||?||'%' OR mem.search_keys LIKE '%'||?||'%')
         AND mem.id NOT IN (SELECT id FROM temp._muted)
       ORDER BY mem.ts DESC LIMIT ?`
    : `SELECT ${selectCols} FROM mem LEFT JOIN mem_meta mm ON mm.id = mem.id
       WHERE mem.title LIKE '%'||?||'%' OR mem.text LIKE '%'||?||'%' OR mem.tags LIKE '%'||?||'%' OR mem.search_keys LIKE '%'||?||'%'
       ORDER BY mem.ts DESC LIMIT ?`;
  for (const t of like) {
    takeLex(db.prepare(likeSql).all(t, t, t, t, LEX_LIMIT));
  }

  // ---- 语义路：这是加回向量的全部理由 ——
  // 「只记得大概思路、想不起当初用的词」时，字面路一条都召不回。
  const qvec = (await embedMany([query], 'query: '))[0];
  assertUIDataBoundary(ROOT);
  scored = db.prepare('SELECT v.id AS id, v.v AS v, mem.agent, mem.ts, mem.cwd, mem.type, mem.title, mem.text, '
    + 'mm.schema, mm.scene, mm.scope, mm.workspace, mm.branch, mm.status, mm.supersedes, mm.search_keys, mm.applies_when, mm.sources '
    + 'FROM vec v JOIN mem ON mem.id = v.id LEFT JOIN mem_meta mm ON mm.id = mem.id').all()
    .filter((r) => !excludeMuted || !mutedIds.has(r.id))
    .map(r => ({ row: hydrateRow(r), sim: cosine(qvec, blobToVec(r.v)) }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, cand);
  } finally { db.close(); }

  // ---- 融合：RRF。两条路都命中的排前面，各自独有的也保留。
  const merged = new Map();
  const bump = (r, rank, tag) => {
    const cur = merged.get(r.id) || { row: r, score: 0, via: new Set() };
    cur.score += 1 / (60 + rank);
    cur.via.add(tag);
    merged.set(r.id, cur);
  };
  lexical.slice(0, LEX_LIMIT).forEach((r, i) => bump(r, i, '字面'));
  scored.forEach((s, i) => {
    bump(s.row, i, '语义');
    // 把**原始余弦**也带上。RRF 分数只由排名决定（首条恒为 1/(60+0)=0.01667），
    // 拿它当相关度门槛等于没门槛 —— 实测「今天天气怎么样」和真问题的首条分数一模一样。
    // 自动唤起要判「值不值得注入」，只能看余弦。
    const cur = merged.get(s.row.id);
    if (cur) cur.sim = Math.max(cur.sim || 0, s.sim);
  });

  const rawRanked = [...merged.values()].sort((a, b) => b.score - a.score);
  // 过滤发生在截断精排池（30 条）与 limit 之前：静音的既不占精排池，也不占最终返回名额。
  const ranked = excludeMuted ? rawRanked.filter((r) => !mutedIds.has(r.row.id)) : rawRanked;

  // ---- 精排：粗筛捞一大把 → 交叉编码器挑 → 再切到 limit
  //
  // ⚠️ 顺序不能反。第一版写成「先切到 limit 再精排」，于是 reranker 只看得到
  //    最终要返回的那几条 —— 正确记忆排在第 5、第 9 时它**根本没机会**。
  //    实测代价：六个该命中的查询有四个 top1 拿负分，而原因全是粗筛没捞上来，
  //    不是精排判错。两段式检索的意义就在于**粗筛放宽、精排收紧**，切早了等于没做。
  let rows;
  const pool = ranked.slice(0, RERANK_POOL);
  const bestSim = Math.max(0, ...pool.map((r) => r.sim || 0));
  if (!args['no-rerank'] && pool.length && bestSim >= RERANK_SIM_FLOOR) {
    const scores = await rerank(query, pool.map((r) => r.row));
    if (scores) {
      pool.forEach((r, i) => { r.rr = scores[i]; });
      pool.sort((a, b) => b.rr - a.rr);
      rows = pool.slice(0, limit);
    } else {
      rows = ranked.slice(0, limit);   // 精排不可用 → 退回粗筛顺序
    }
  } else {
    rows = ranked.slice(0, limit);
  }

  return rows.map((item) => ({ ...item, muted: mutedIds.has(item.row.id) }));
}

export function selectFacts(rows, repo, args = {}, limit = 100) {
  const since = typeof args.since === 'string' ? Date.parse(args.since) : NaN;
  const by = typeof args.by === 'string' ? args.by : null;
  const grep = typeof args.grep === 'string' ? args.grep.toLowerCase() : null;
  rows = rows.filter((r) => (samePath(r.repo, repo) || (!r.repo && samePath(r.cwd, repo)))
      && (!by || r.agent === by) && (Number.isNaN(since) || Date.parse(r.ts) >= since)
      && (!grep || `${r.text}\n${r.files}`.toLowerCase().includes(grep)));
  // --distinct-session：每个（agent、会话）只留最新一条，**先去重再截 limit**（hook 用它）。
  // 原来 hook 先取 20 条再按会话去重，最新 20 条都是同一个会话时第二个会话就看不到了（交接点复核第二稿 G）
  const picked = [];
  const seenSess = new Set();
  for (const r of rows) {
    if (args['distinct-session']) {
      const k = `${r.agent}\u0000${r.session || r.id}`;
      if (seenSess.has(k)) continue;
      seenSess.add(k);
    }
    picked.push(r);
    if (picked.length >= limit) break;
  }
  return picked;
}

export function handoffCoverage() {
  // 覆盖情况：交接点从哪天开始有、还有几条待审 —— 空结果不能被读成「没有进展」
  let started = null;
  try { started = JSON.parse(fs.readFileSync(path.join(ROOT, 'handoffmark.json'), 'utf8')).since || null; } catch { /* 还没跑过 */ }
  let waiting = 0;
  try {
    waiting = fs.readdirSync(path.join(ROOT, 'pending')).filter((f) => f.endsWith('.json')).filter((f) => {
      try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'pending', f), 'utf8')).kind === 'handoff'; } catch { return false; }
    }).length;
  } catch { /* 没有 pending */ }
  // 这一行说的是**采集从哪天启用**和**全库**待审的条数：不代表这个仓库从那天起每次停下都有交接点（太短的段、判为闲聊的、
  // 还没停够 2 小时的都没有），待审的也可能是别的仓库的（交接点复核第二稿 F）
  const cover = `（交接点采集${started ? `从 ${localTs(new Date(started).toISOString())} 起启用，之前的会话没有` : '还没启用'}；`
    + `太短、判为闲聊、还没停够 2 小时的段没有交接点；全库另有 ${waiting} 条交接点在等审核）`;
  return { since: started, waiting, text: cover };
}
