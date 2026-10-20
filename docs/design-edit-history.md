# 设计：代码修改历史（edit history）

状态：草案，待复核（2026-10-20）。借鉴腾讯 Hy Memory 2.0 的「代码版本演进链」：
摘要（记忆）刻意不贴代码，所以被撤掉的那一版代码不会出现在记忆里，事后也读不回来 —— 那一版往往不在工作区、不在 HEAD。

## 要解决什么

- agent 改了又撤的、还没提交的中间版本，git 里没有；「为什么改」（是哪句用户请求引起的）git 里也没有。
- Claude Code 自带的文件快照只管 Claude 自己，不能跨 agent 查；本机有四个 agent 在改同一批仓库。
- 目标查询：「`lib/scribe.mjs` 被谁、为什么、改过几次，每次改了什么」。

用户的决定（2026-10-20）：记录**所有现在的 agent**（claude / codex / dsh / kimi）的修改历史。

## 不做什么

- **不调模型**：改动是会话记录里的原始数据，直接提取。零成本、不会编造、不需要审核。
- **不进记忆库、不参与 recall**：修改历史量大（实测 claude 一家 30 天 1569 次写文件），混进记忆会淹没召回。单独一个命令查。
- **不记 shell 改的文件**：`sed -i`、`Set-Content`、`codex exec_command` 改的文件在会话记录里只是一行命令，内容和结果都不可靠 —— 已知边界，见最后。
- 不做「装饰到召回结果上」（Hy 把修改链挂在每条事实下面）：等「会话事实」那一层做完再看要不要接。

## 数据从哪来（2026-10-20 实测各家格式）

| agent | 会话记录 | 改文件的工具调用 | 「为什么改」 | 路径 |
|---|---|---|---|---|
| claude | `~/.claude/projects/*/*.jsonl` | assistant 消息里的 `tool_use`：`Edit{file_path, old_string, new_string, replace_all}`、`MultiEdit{file_path, edits[]}`、`Write{file_path, content}`、`NotebookEdit` | 前面最近一条 user 消息 | 绝对路径；记录行里有 `cwd` |
| codex | `~/.codex/sessions/*/*/*/rollout-*.jsonl` | `custom_tool_call` / `function_call` 的 `apply_patch`：一段补丁文本，可能一次改多个文件（`*** Update File:` / `*** Add File:` / `*** Delete File:`） | 前面最近一条 user 消息 | 补丁里多为相对路径，按会话的 cwd 解析 |
| dsh | `~/.dsh/sessions/*/session-*/session.v3.jsonl.zstd`：**多个 zstd 帧首尾相接**（一次性解压只能拿到第一帧，要按帧魔数切开逐帧解） | `tool/call` 事件，`name` 为 `edit` / `write`，`arguments` 是 JSON **字符串**：`{file_path, old_string, new_string}` / `{file_path, content}` | 前面最近的 `user/message` 事件 | 绝对路径 |
| kimi | `~/.kimi-code/sessions/*/session_*/agents/*/wire.jsonl`（主 agent 和每个子 agent 各一份） | `context.append_loop_event` 里 `event.type = tool.call`，`name` 为 `Edit` / `Write`，`args: {path, old_string, new_string}` / `{path, content}` | 前面最近的 `turn.prompt` | **相对路径**，按同一会话 `state.json` 的 `workDir` 解析 |

dsh 那份 `sessions/` 里还有 agentmem 自己以前经 dsh 命令行叫模型留下的会话（cwd 是 `~/.agentmem/dsh-sandbox`），跳过。

## 存什么

每个 agent 一个只追加的文件 `~/.agentmem/chain/<agent>.jsonl`，一行一次改动：

```json
{ "id": "<sha256(agent|会话文件|工具调用 id 或行号|第几个文件)> 前 24 位",
  "ts": "改动发生的时间（会话记录里的时间戳）", "agent": "claude",
  "session": "会话文件路径", "cwd": "...", "file": "规范化后的绝对路径",
  "op": "edit | write | patch-update | patch-add | patch-delete",
  "old": "改前（edit / patch）", "new": "改后", "content": "全文（write / patch-add）",
  "request": "引起这次改动的用户请求，前 500 字",
  "redacted": "secret-path | secret-content | 无", "truncated": false, "sha256": "超长时内容的哈希", "len": 12345 }
```

- **id 由来源确定**（同一次工具调用永远得到同一个 id）：中途被杀、重扫同一段时，按 id 去重，不会记两遍。
  这比 scribe 那套「写临时件 → 存水位 → 改名」简单：修改历史没有审核环节，记两遍的唯一代价就是重复，按 id 就能挡。
- **超长**：old / new / content 单项超过 20KB 时只存头尾各 2KB + sha256 + 长度，标 `truncated`（实测 30 天里 1569 次中只有 32 次超过）。
- **密钥**：路径像密钥的（`.env*`、`*.pem`、`*.key`、`id_rsa*`、含 `credential` / `secret` 的文件名）只记元数据，不记内容，标 `redacted: secret-path`；
  内容里出现像密钥的串（`sk-…`、`AKIA…`、`-----BEGIN … PRIVATE KEY-----`、`ghp_…`）就把那一段替换成 `[REDACTED]`，标 `secret-content`。
  这是修改历史比记忆库**更危险**的地方：它存的是原文，而 agent 改 `.env` 是常事（实测 30 天 4 次）。

## 怎么扫

- 独立的一步 `memo history --scan`，auto worker 里排在 scribe 之前，拿同一把 writer 锁。
- 自己的水位 `~/.agentmem/chainmark.json`（每个会话文件扫到哪一行 / 哪一帧），**和 scribe 的水位无关**：
  scribe 只处理「过了预筛、要送模型」的窗口，修改历史要每一次改动都记。
- 只读完整的行（和 scribe 一样，见 `completeLines`）；dsh 的 zstd 按帧数记水位，坏帧跳过并计数报出。
- **冷启动回填全部历史**：不调模型，只花磁盘和时间。第一次跑报进度；之后每次只扫新增部分。
  （scribe 冷启动不回填是因为每个窗口都要叫模型；这里没有这个成本。）
- 读不了的文件：本轮跳过、水位不动、报出来（同 scribe）。

## 怎么查

```
memo history <路径或目录> [--grep 文本] [--agent claude] [--since 2026-10-01] [--limit 20] [--full]
```

- 路径不区分大小写、`/` 与 `\` 等价（Windows）；给目录就列目录下所有文件的改动。
- 默认最新在前，每条显示：时间、agent、op、用户请求（截短）、改动（old → new 的行级对比，截短；`--full` 给全文）。
- 只读，不拿锁。

## 六问自查（G4）

1. **跑 20 次后哪里会腐烂**：四家的会话格式。各家 CLI 自动升级时会改格式（dsh 已经从「一行会话头」变成多帧 v3）。
   对策：`memo history --probe` 对每家最新的几个会话跑提取器、报「看到多少次改动」，挂在验收里；某家突然变成 0 就是格式变了。谁更新：发现时由我改提取器。
2. **第一次失败时**：某家格式变了 → 提取到 0 条，不报错（这是最危险的「失败是绿色的」）。对策同上：probe 里「最近 N 天有写操作的会话却提取到 0 条改动」直接报红。
3. **冷启动**：回填全部历史，见上。
4. **成本超过收益的边界**：存储（实测 claude 30 天 4.3MB，四家估计每月 ≤ 20MB，可接受）；冷启动回填时间（几百 MB 会话记录，一次性）。
   `request` 字段让每条都带一段用户原话 —— 量大时是主要体积，截到 500 字。
5. **下一个瓶颈**：查询时全文件扫描。按每月 20MB 估，一年 240MB 时线性扫描会慢；到那时再加按文件路径的索引（SQLite）。现在不做。
6. **永远需要人的部分**：密钥判断只能按路径和常见格式猜，猜不到的密钥会原样进修改历史 —— 这是诚实的上限。修改历史只存本机，不同步、不随仓库分发。

## 已知边界

- shell 命令改的文件不记（见「不做什么」）。
- codex 的 `apply_patch` 补丁格式如果解析失败，整条补丁存原文、不拆文件（`op: patch-raw`），不丢。
- kimi 的相对路径靠 `state.json` 的 `workDir`；读不到就存相对路径并标 `cwd: 未知`。
- 同一个文件被两个 agent 同时改时，各自记各自的；不做冲突合并（修改历史只记录，不还原）。
