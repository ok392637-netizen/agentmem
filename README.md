# agentmem

四个 agent（`claude` `codex` `kimi` `dsh`）共享的本地记忆。
**无服务器、无账号、无云同步。** 数据全在 `~/.agentmem`。

它只解决三件事：

1. **共享知识** —— 任一 agent 写的，其它 agent 能检索到
2. **撞车预警** —— 我正要动的目录，别人是不是刚动过 / 正在动
3. **归属** —— 每条记忆都知道是谁写的

## 装

```bash
cd ~/dev/agentmem && npm install
```

## 用

```bash
memo add --title "阿里云 DNS 主机记录只填前缀" --type pitfall --tags dns,aliyun
memo recall 主机记录
memo forget <id> --reason "记错了"   # 追加墓碑，原记录留着但不再被检索到
memo who
memo reindex
```

正文从管道进来时**必须显式加 `--stdin`**：`echo "长内容" | memo add --title "…" --stdin`

（不加就不读 stdin。这是刻意的：agent 多半以管道方式起进程，
“缺 --text 就自动读 stdin”会在那种管道上永久阻塞。）

## 身份（必须配）

每个 agent 用自己的名字，**没有默认值** —— 记错归属比没有归属更糟。

| Agent | 怎么配 | 状态 |
|---|---|---|
| **claude** | `~/.claude/settings.json` → `env.AGENTMEM_AGENT = "claude"` | ✅ 已配 |
| **codex** | `~/.codex/config.toml` → `[shell_environment_policy.set]` 下 `AGENTMEM_AGENT = "codex"` | ✅ 已配 |
| **kimi** | 配置里没有 env 段 → 每次带 `--agent kimi` | 走参数 |
| **dsh** | 配置里没有 env 段 → 每次带 `--agent dsh` | 走参数 |

kimi 和 dsh 的 `config.toml` / `settings.yaml` 里没有注入环境变量的地方，
所以走 `--agent`。把这句写进它们的指令文件即可：
**「记忆用 `memo`，每次带 `--agent kimi`」**。


## 数据长什么样

```
~/.agentmem/
  log/<agent>.jsonl      真相源。append-only，每个 agent 独占一个文件
  presence/<agent>.json  在线状态，TTL 15 分钟
  index.sqlite           派生索引。删掉跑 memo reindex 就回来
```

**日志是纯文本，可以直接 `cat`、可以进 git、可以手改。**
索引坏了不用诊断，删掉重建。

## 三个设计决定，和它们的依据

**1. 真相源是每 agent 一个 JSONL，不是一个 SQLite。**
本机前科：claude-memo 曾被 25 个孤儿进程锁死数据库，那时还只有 1 个 agent。
每个 agent 只写自己的文件 → 写冲突在物理上不存在。

**2. `add` 不写索引，`recall` 才惰性补。**
索引是所有 agent 共用的一个 SQLite；在 `add` 里写等于把写冲突从 JSONL 请回索引上。
实测 100 个并发 `add` 会互相撞锁跑不完。现在 `add` 只做文件追加，无锁无 SQLite。

**3. 检索 = 两段式：粗筛（字面 + 语义，RRF 融合）→ 交叉编码器精排。**

粗筛 = FTS5 trigram（字面）+ e5 向量（语义），RRF 融合取前 30；精排 = `bge-reranker-base` q8 重排。
向量当初被砍掉的理由（「常驻 570 MB × 五个 agent = 2.8 GB」）是**算错的账** ——
那笔账只对常驻守护进程成立，而 `memo` 是短命 CLI：实测加载 574 ms、查询 6 ms、跑完即还内存。

四条实测结论，每条都推翻过一个先前的判断：

- **字面路要按词项 OR，不能整句当短语。** trigram 下短语 = 连续子串，整句查询恒返回 0 条 ——
  这条路曾经**一直是死的**，`·字面` 标记从没出现过，只看结果看不出来。
  不引入中文分词器：trigram 索引本身就是分词器，把查询切成 3 字窗口逐个 OR，
  bm25 的 IDF 自动压低「怎么办」抬高「会话记」。停用词表要跟新说法永远赛跑，IDF 不用维护。
- **字面路只取 12 条，语义路取 30 条。** 两路权重相同、池子封顶 30，所以融合后 ≈ 各路 top-15；
  字面路也取 30 条时会把语义路第 16–30 名整段挤掉，**修召回反而弄丢一条**。
- **精排必须逐条算。** q8 动态量化的 scale 按整批张量算，打成一批会让同一对的分被邻居挪动
  **0.71 个 logit**，而注入门槛就建在这个分上。逐条算之后分数是 `(查询, 条目)` 的纯函数，
  而且**快 3.5 倍**（30 条 555 ms vs 一批 1977 ms —— 批处理把每行补齐到最长那行，短文档全在空算）。
- **注入门槛 2.5，不是 0。** 「0 是模型自带的校准点」是在会摆动的批算分数上得出的，已作废。

`scripts/bench-recall.mjs` 是这些结论的来源：14 条转述型查询（刻意避开标题用词）
+ 8 条字面型查询（粘报错串/标识符）+ 6 条真闲聊，量的是**正确那条排第几**。

## 迁移历史记忆

```bash
node scripts/migrate-legacy.mjs --db D:\claude-memo\restored-20260912.sqlite
memo reindex
```

幂等，跑几次都一样。归属统一写 `legacy:claude-memo` —— 不假装是某个 agent 写的。

## 自动记忆（claude / codex / dsh）

不用自己想着写。每家的会话结束 hook 都会在后台：

1. **scribe** —— 扫三家新增的会话记录，各用**自己家族的小模型**判断有没有值得长期记住的事
2. **review** —— 候选交给**环形下一家**的模型审，通过了才进库

```bash
memo scribe --init     # 首次必跑：水位对齐到当前末尾，历史不回溯
memo scribe            # 扫一遍，产出候选
memo review            # 交叉审核，通过的进 log
memo pending           # 看待审的 + 被驳回的
```

模型配置在 `~/.agentmem/scribes.json`，**模型名一定会腐烂**所以外置在那里，不写死在代码里。

环是 claude → codex → dsh → claude，**审核者永远是异族**：

| agent | scribe 用 | 审核它的 | 记录 | 唤起 |
|---|---|---|---|---|
| claude | `haiku` | codex 的 `gpt-5.6-luna` | `SessionEnd` hook | `UserPromptSubmit` hook |
| codex | `gpt-5.6-luna` @`low` | dsh 的 `deepseek-flash` | `Stop` hook | `UserPromptSubmit` hook |
| dsh | `deepseek-flash` | claude 的 `haiku` | `Stop` hook（走官方 bridge 插件）| 自写 cordis 插件 |

**scribe 从磁盘读 transcript，不需要跑在被扫的那个进程里** —— 所以任一家的 hook 都能扫全部三家，
日志 append-only，晚扫不丢。

四个接线上的坑，都踩过：
- **会话结束弹窗抢焦点**（2026-10-08 修）：worker 是 `detached` 起的，Windows 上等于**没有控制台**；
  它起的 `memo scribe/review` 没控制台可继承，系统就新建一个可见的，Win11 默认交给 Windows Terminal
  → 每次会话结束弹 2 个窗口、抢 2 次焦点（codex/dsh 的 Stop 每轮回复都触发）。
  修法是 worker 起子进程时 `windowsHide: true`，下面的 claude/codex/dsh 都继承那个隐藏控制台。
  闸：`node scripts/acceptance-nowindow.mjs` —— 枚举真实窗口、盯前台，不查代码里有没有那个选项。
- **codex 的 `hooks.json` 有 `trusted_hash` 白名单**：没登记的 hook **被静默跳过，不报错**。
  登记算法反推出来了，`scripts/codex-hook-trust.mjs --verify` 先对现有条目验 7/7 再写。
- **codex 的注入要 `systemMessage` 和 `additionalContext` 两个字段都给**，单给任一个实测都不生效。
- **dsh 官方 bridge 的 `UserPromptSubmit` 不触发**（根因未确认），所以唤起改走自写插件
  `dsh-plugin/`。它装在 pnpm 管的 `node_modules` 里，**`pnpm install` 会静默抹掉它** ——
  恢复：`node scripts/install-dsh-plugin.mjs`。

### 四道闸，三道不需要信任模型

| 闸 | 判定方式 | 挡掉什么 |
|---|---|---|
| 窗口内没有写操作 | 脚本 | 「一整天在读代码」的会话，**根本不加载模型** |
| 引证在原文里逐字对不上 | 脚本 | 编造。对不上会**带着错重问一次**，两次都对不上才丢 |
| 与已有记忆余弦 ≥ 0.96 | 脚本 | 已经记过的 |
| 交叉审核 | **异族**模型 | 流水账 · 没有判据 · 把一次性细节写成普适规则 |

**审核者不可用时候选留在 `pending/`，绝不默认放行** —— 默认放行等于没有审核。

### 两个量出来的数

**去重阈值 0.96 不是拍的。** 同一件事换个说法 0.9702 · 同领域但不同的事 0.8837 · 跨领域 0.8884。
e5 对中文相似度整体偏高（真·无关的两条也有 0.88），能用的缝只有 0.89–0.97，0.96 落在中间。

**「核实忠实性」不能交给模型。** 早先把整个 16000 字窗口喂给审核者，
`gpt-5.6-luna@low` 判成「源片段未提及」—— 而那些词在源里出现了 13 / 5 / 2 / 2 次。
大海捞针式的核对便宜模型做不了，结果是**系统性误驳**。
所以改成 scribe 交出引证、脚本逐字核对，审核者只看短上下文里的可复用性。

### 当前的诚实状况

真模型实测通过率约 **1/4**。被驳回的多数理由站得住（正文用了引证之外的事实、
把一次性清单写成通用规则），但这个闸**偏精度、不偏召回** ——
进库的质量可信，代价是会漏。想放宽就改 `lib/scribe.mjs` 里的审核 prompt。

**它补充而不取代主动 `memo add`**：「这个项目不值得做」这类战略判断，scribe 在 transcript 里看不出来。

**召回的已知上限（2026-09-28 量出来的）**：22 条查询里 **20 条粗筛都能捞到**，
所以瓶颈**不在粗筛**；卡住的是 4 条**用词完全不重叠**的 ——
比如问「第一次跑自动记录把所有历史会话都翻了一遍」，库里那条叫「无初始化水位导致冷启动爆炸」，
把这一对直接交给精排也只有 −4.39，只有字面出现「冷启动」才给 +2.94。
**不是池子太小**（加大池子对它无用，已实测），是交叉编码器接不上这种零锚点的转述。
要治只能上查询改写／HyDE，那意味着每条 prompt 多一次模型调用 —— 当前不做，记着这个上限。

## 明确不做

服务器 · 网页界面 · 账号密码 · 多租户/团队层 · 晋升审核 · 脱敏 · 邮件 ·
云同步 · MCP · 定时任务 · 守护进程。

想要了再说。**上一个项目就是这么长大然后被放弃的。**
