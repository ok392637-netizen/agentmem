# agentmem

五个 agent（`claude` `codex` `kimi` `dsh` `gemini`）共享的本地记忆。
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
| **gemini** | `~/.gemini/settings.json` → `env.AGENTMEM_AGENT = "gemini"` | ✅ 已配 |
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

**3. 检索用 FTS5 trigram + LIKE 兜底，没有向量。**
向量要常驻约 570 MB 模型，五个 agent 各起一份就是 2.8 GB，收益不抵成本。
实测 trigram 门槛是 **3 个字符**（`额度耗` 命中，`额度` 命中 0），
所以查询不足 3 字符时退回 `LIKE`。

## 迁移历史记忆

```bash
node scripts/migrate-legacy.mjs --db D:\claude-memo\restored-20260912.sqlite
memo reindex
```

幂等，跑几次都一样。归属统一写 `legacy:claude-memo` —— 不假装是某个 agent 写的。

## 明确不做

服务器 · 网页界面 · 账号密码 · 多租户/团队层 · 晋升审核 · 脱敏 · 邮件 ·
云同步 · 向量检索 · MCP · 定时任务 · 守护进程。

想要了再说。**上一个项目就是这么长大然后被放弃的。**
