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

**3. 检索 = 字面 + 语义，两路 RRF 融合。**
检索 = FTS5 trigram（字面）+ e5 向量（语义），用 RRF 融合。
实测 trigram 门槛是 **3 个字符**（`额度耗` 命中，`额度` 命中 0），所以不足 3 字符时退回 `LIKE`。
向量当初被砍掉的理由（「常驻 570 MB × 五个 agent = 2.8 GB」）是**算错的账** ——
那笔账只对常驻守护进程成立，而 `memo` 是短命 CLI：实测加载 574 ms、查询 6 ms、跑完即还内存。

## 迁移历史记忆

```bash
node scripts/migrate-legacy.mjs --db D:\claude-memo\restored-20260912.sqlite
memo reindex
```

幂等，跑几次都一样。归属统一写 `legacy:claude-memo` —— 不假装是某个 agent 写的。

## 自动记忆（claude / codex）

不用自己想着写。`claude` 的 `SessionEnd` hook 会在后台：

1. **scribe** —— 扫两家新增的会话记录，各用**自己家族的小模型**判断有没有值得长期记住的事
2. **review** —— 候选交给**环形下一家**的模型审，通过了才进库

```bash
memo scribe --init     # 首次必跑：水位对齐到当前末尾，历史不回溯
memo scribe            # 扫一遍，产出候选
memo review            # 交叉审核，通过的进 log
memo pending           # 看待审的 + 被驳回的
```

模型配置在 `~/.agentmem/scribes.json`，**模型名一定会腐烂**所以外置在那里，不写死在代码里。

| agent | scribe 用 | 审核它的 |
|---|---|---|
| claude | `haiku` | codex 的 `gpt-5.6-luna` |
| codex | `gpt-5.6-luna` @`low` | claude 的 `haiku` |

**一个 hook 覆盖两个 agent**：scribe 从磁盘读 transcript，不需要跑在被扫的那个进程里，
所以 codex 的 `hooks.json` 一个字都没动（那文件被 oh-my-codex 占着，还有 `trusted_hash` 校验）。
代价是 codex 的会话要等下一次 claude 会话结束才被扫到 —— 日志 append-only，晚扫不丢。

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

## 明确不做

服务器 · 网页界面 · 账号密码 · 多租户/团队层 · 晋升审核 · 脱敏 · 邮件 ·
云同步 · MCP · 定时任务 · 守护进程 · kimi/dsh 的自动记忆（先跑 claude+codex 一段时间看质量）。

想要了再说。**上一个项目就是这么长大然后被放弃的。**
