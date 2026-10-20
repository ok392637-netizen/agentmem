# 设计：代码修改历史（edit history）v2

状态：第二稿，待复核（2026-10-20），还没有实现。第一稿经 Codex 设计复核判「改完再实现」，本稿逐条回应（见文末对照表）。

## 目标与范围（用户 2026-10-20 选了方案 A）

**做的是「来源查询」，不是「版本保留」**：跨 agent 回答「这个文件被谁、什么时候、在哪条请求的上下文里、用什么工具改过，工具报告成功还是失败」。

- 只存**索引**：谁、何时、哪个文件、什么操作、成功与否、关联的请求（短摘要）、指向原会话记录的位置、内容的哈希。
- **改动内容不复制**：要看改了什么时，按位置回原会话记录取出来，并用存下的哈希核对原记录没被改过；原记录不在了或对不上，如实说「内容已不可得」。
  代价（用户已接受）：原会话记录被删以后（换机器、手动清理、Claude 一年后自动清理），只剩索引。
- 第一稿说「找回被撤掉的版本」与「Edit 只存替换片段、Write 没有覆盖前全文」矛盾 —— 本稿不承诺保留任何版本的全文。
- 记录的是**各家会话记录里的工具调用和工具报告的结果**，不是「真实发生的修改」：工具报告成功不等于文件现在还是那样，请求只是「关联的上下文」，不证明因果。显示措辞照此。

覆盖：claude / codex / dsh / kimi 的**专用改文件工具**。不覆盖：shell 命令改的文件（`sed -i`、`Set-Content`、codex 的 `exec_command` 等）—— 已知边界。

## 各家怎么提取（以复核实测为准）

| | 发现会话 | 改文件的调用 | 成功与否 | 关联的请求 | 路径 |
|---|---|---|---|---|---|
| claude | `~/.claude/projects/` 下**递归**找 `*.jsonl`（含将来可能的子 agent 目录） | `tool_use`：`Edit` / `Write`；`NotebookEdit`（字段 `notebook_path / new_source / cell_id / edit_mode`）；`MultiEdit` 本机未见，按未知工具处理 | 用 `tool_use.id` ↔ `tool_result.tool_use_id` 配对，`is_error=true` 为失败；没配上的标 pending | 往前找**人写的文字**：`type=user` 且内容是文本（不是 `tool_result`）；区分人类请求 / 子任务指令 / 恢复摘要 | 绝对路径；记录行有 `cwd` |
| codex | `~/.codex/sessions/` 递归 + `archived_sessions/` | ① `custom_tool_call name=apply_patch`，`input` 是补丁文本；② `custom_tool_call name=exec`，`input` 是 JavaScript，**静态**找 `tools.apply_patch(<字符串字面量>)`（不执行代码；不是字面量的记 `op=unknown`，只留位置）。一个 exec 里可以有多次嵌套 apply_patch，一个补丁可以改多个文件（Update / Add / Delete / Move to） | 直接 apply_patch 的结果按输出判断；exec 里嵌套的结果混在一起、判不了，标 `unknown` | 前面最近的用户消息；子会话（`source.subagent`）的输入是委派任务，标 task | 绝对 / 相对都有；cwd 取**当时**的 `session_meta.payload.cwd` / `turn_context.payload.cwd`；子会话里复制来的父 `session_meta` 不能覆盖当前会话身份 |
| dsh | `~/.dsh/sessions/` 下**递归**找 `session.v3.jsonl.zstd`（39 个子会话目录是裸 UUID，第一稿的 `*/session-*` 会漏）；会话头 cwd 是 `~/.agentmem/dsh-sandbox` 的跳过 | `tool/call`：`name = edit / write`，`arguments` 是 JSON 字符串 | `tool/result` 用 callId 配对，`isError` / `data.error` 为失败 | 前面的 `user/message` 且 `source.kind = user`；plugin / agent-message 等来源不算人类请求 | 绝对路径 |
| kimi | `~/.kimi-code/sessions/` 下递归找 `wire.jsonl`（主 agent 和子 agent 各一份） | `context.append_loop_event` 里 `event.type = tool.call`，`name = Edit / Write`；`Write` 带 `mode=append` 的是追加 | `tool.result` 按 toolCallId 配对，`isError` 为失败 | `turn.prompt` 且 origin 是 user；`system_trigger` / `retry` / `turn.steer`（后台通知）不算 | 优先用事件上的 `display.path`（实测全是绝对路径），保留 `args.path` 原值；都没有时按 `state.json` 的 `workDir` 解析并标「推断」 |

**dsh 的 zstd 读法**：按 RFC 8878 的帧结构（帧头 → 各块的 3 字节块头 → 最后一块 → 可选校验和）算出每一帧的确切边界，再逐帧交给 Node 的解码器。
不再「按魔数切」（复核给出了确定反例：压缩数据里可以出现魔数）。尾帧不完整 = 还在写，停在它的起点下次再读，不算坏帧；中间坏帧记下 offset 当作缺口、报出来。
帧不等于事件：一帧可以有多行，跨帧的半行按行拼接处理。（参考 dsh 自己的 `scanZstdFrames`，但不调用它会修复 / 改写源文件的接口。）

## 存什么

`~/.agentmem/chain/<agent>.jsonl`，只追加，两种行：

```json
{ "kind": "op", "id": "…", "agent": "codex", "session": "<逻辑会话 id>", "sub": "<子 agent / 子会话 id 或 main>",
  "call": "<原生调用 id>", "nested": 0, "fileIndex": 0, "parser": 1,
  "ts": "…", "op": "edit | write | append | notebook-edit | patch-update | patch-add | patch-delete | patch-move | unknown",
  "path": { "raw": "src/a.ts", "cwd": "C:\\repo", "resolved": "C:\\repo\\src\\a.ts", "canonical": "…", "flavor": "win32 | posix", "inferred": false },
  "moveTo": null,
  "request": { "kind": "human | task | unknown", "at": "<位置>", "snippet": "前 200 字（脱敏后）" },
  "src": { "file": "<会话文件>", "at": "<字节偏移或帧偏移+行>", "hash": "<该次调用参数原文的 sha256>" },
  "status": "pending" }
{ "kind": "status", "agent": "codex", "session": "…", "call": "…", "status": "ok | error | unknown", "ts": "…" }
```

- **id = sha256(agent | 逻辑会话 id | 子 agent | 原生调用 id | 嵌套序号 | 文件序号 | 解析器版本)** 前 24 位 —— **不含会话文件的路径和行号**。
  claude 同一事件会在不同会话文件里重放（复核实测 12 个调用 id 出现在多个文件），按 sessionId + 调用 id 识别为同一条。
  解析器升级改变了拆法时 `parser` 加一，旧记录照留、查询时以新版本为准（不做迁移）。
- **状态单独成行**：调用和结果可能隔了好几轮扫描才出现。先记 op（status=pending），结果出现时追加一行 status；查询时按 (agent, session, call) 取最新状态。不需要跨扫描保存「未配对的调用」。
- 去重：每次扫描开始把该 agent 的 chain 文件**流式读一遍**、建 id 集合，之后只查内存（复核指出逐条读整个文件会变成平方级）。
- **只存的文本**：路径、请求摘要（≤ 200 字）。请求摘要过统一脱敏（见下）。改动内容一个字都不存，只存哈希。

## 扫描与水位

- `memo history --scan`：auto worker 里排在 scribe 之前，**每轮最多跑 5 分钟**（冷启动回填分几轮做完，每轮推进水位并报进度），用单独的锁 `chain`，不占 scribe / review 的 writer 锁。
- 水位 `~/.agentmem/chainmark.json`，每个源文件：`{ 文件身份（NTFS 文件索引）、已读到的字节偏移（只到最后一个完整行 / 完整帧为止）、偏移前 4KB 的哈希、最近一条人类请求的位置、codex 当时的 cwd、解析器版本 }`。
  - 文件变短、偏移前那 4KB 的哈希对不上、文件身份变了 → 判为被改写，**从头重扫**，靠 id 去重，不会记两遍；宁可重扫，不许静默漏记。
  - 源文件被删：水位留着、报一次「源已不在」，已有索引照留。
- 提交顺序：追加 op / status 行并回读确认 → 再原子写水位（tmp + rename）。中途被杀 → 下次从旧水位重扫、按 id 去重。

## 脱敏

只有「请求摘要」会进 chain，**统一对它做**：常见密钥格式（`sk-…`、`ghp_…`、`AKIA…`、JWT、`Bearer …`、`-----BEGIN … PRIVATE KEY-----`、URL 里的 `user:pass@`、`password=` / `token=` / `secret=` 后面的值）替换成 `[REDACTED]`。
回源显示改动内容时同样过这一遍（`--raw` 才显示原文）。路径本身不脱敏（路径是索引的主键）。
诚实的上限：没有特征的密码、拆开或编码过的值识别不了 —— 但方案 A 只在摘要里存 200 字，曝光面比第一稿（复制全部原文）小得多。

## 查询

```
memo history <路径或目录> [--grep 文本] [--agent kimi] [--since 2026-10-01] [--limit 20] [--diff] [--raw]
```

- 匹配：按路径**分段**比较（`C:\repo` 不匹配 `C:\repo2`）；win32 路径不分大小写、`/` `\` 等价；posix 路径（WSL、Linux）原样比较、不互相映射；
  同时比 raw / resolved / canonical（canonical 是**采集时**解析的真实路径，处理 8.3 短名、junction；不在查询时用当前 realpath 重解释旧记录）。
- 排序按事件时间；同一时间按 (会话, 调用, 序号)。
- `--diff`：回源取出那次调用的参数，核对哈希后显示 old → new（截短）；原记录不在或哈希不符，显示「内容已不可得」。
- 只读，不拿锁；只认能解析的完整行。

## 怎么证明没漏（复核：「提取数非 0」抓不住部分丢失）

- **固定夹具**：每家一份脱敏后的小会话样本（含失败调用、子会话、exec 包装的补丁、mode=append、相对路径、重放），验收逐条核对提取结果。
- **独立的粗计数**：`memo history --probe` 对每家最近的会话，用一个**不经过解析器**的粗规则（原始行里匹配改文件工具名）数「候选次数」，再和解析器提取的次数比；
  对不上的逐条列出（是新工具、新格式、还是解析失败）。粗计数和解析器是两套代码，前者坏了不会让后者「看起来对」。

## 六问自查

1. **20 次后哪里腐烂**：各家会话格式、工具名、子 agent 布局都会随 CLI 升级变；解析器拆法会变（`parser` 版本号）。谁更新：probe 报差异时由我改适配器、补夹具。
2. **第一次失败**：某家改了格式 → probe 的粗计数和解析结果对不上 → 报红（不是等到「提取到 0」）。
3. **冷启动**：回填全部现存历史，每轮 5 分钟分批推进（本机现存约 483MiB 原始会话，复核实测解析本身是秒级）。
4. **成本边界**：只存索引，每条约几百字节；`--diff` 回源要读原会话文件，单次查询按需读。
5. **下一个瓶颈**：覆盖率和归因正确性，不是查询速度（复核实测 240MiB 线性查询 0.2–0.4 秒）。
6. **永远需要人**：新工具 / 新格式的适配；「请求」与改动的因果判断；原会话记录被删后的内容不可恢复。

## 已知边界

- shell 命令改的文件不记；codex `exec` 里不是字符串字面量的补丁只记位置、不拆文件。
- 原会话记录被删后只剩索引（方案 A 的代价）。
- dsh 子会话 fork 会复制父会话事件：本机实测未出现重放（750 个 callId 全局唯一），按 (会话, callId) 去重兜底。

## 对照第一稿复核

| 复核项 | 本稿处理 |
|---|---|
| A2 codex 主要补丁在 exec 里 | 静态识别 `tools.apply_patch(字面量)`；不执行代码 |
| A3 dsh 子会话目录漏掉 | 递归按文件名发现 |
| A1/A3/A4 把失败当修改、把工具回显当请求 | 调用 / 结果配对存状态；请求按来源分类 |
| A4 kimi 路径 / append | 优先 display.path；append 单列 |
| A5 魔数切帧 | 按帧结构解析，尾帧等待、坏帧记缺口 |
| B id 含路径 | 逻辑身份，不含路径和行号 |
| B 逐条读文件去重 | 每次扫描建一次内存集合 |
| C 行号水位静默漏记 | 字节偏移 + 锚点哈希 + 文件身份，变了就重扫 |
| C 跨扫描的上下文 | 状态单独成行；水位里存最近请求位置和 cwd |
| D 脱敏不全、原文兜底 | 不存内容；只有请求摘要，统一脱敏 |
| E 回填占锁太久 | 单独的锁，每轮 5 分钟分批 |
| F 路径 | 分段匹配、按 flavor、采集时存 canonical |
| G probe 自证循环 | 夹具 + 独立粗计数 |
| H 目标冲突 | 改成来源查询，不承诺版本保留 |
