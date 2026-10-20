# 设计：代码修改历史（edit history）v3

状态：第三稿，待复核（2026-10-20），还没有实现。第二稿经 Codex 设计复核判「改完再实现」（方向与方案 A 认可，严重项集中在协议），本稿逐条回应（见文末对照表）。

## 目标与范围（用户 2026-10-20 选了方案 A）

**做的是「来源查询」，不是「版本保留」**：跨 agent 回答「这个文件被谁、什么时候、在哪条请求的上下文里、用什么工具改过，工具报告成功还是失败」。

- 只存**索引**：谁、何时、哪个文件、什么操作、工具报告的结果、关联的上下文（类型 + 短摘要）、指向原会话记录的位置、那条原始记录的哈希。
- **改动内容不复制**：要看改了什么时，按位置回原会话记录取出来，用存下的哈希核对那条记录没被改过；原记录不在了或对不上，如实说「内容已不可得」。
  代价（用户已接受）：原会话记录被删以后（换机器、手动清理、Claude 一年后自动清理），只剩索引。
- 记录的是**各家会话记录里的工具调用和工具报告的结果**，不是「真实发生的修改」：工具报告成功不等于文件现在还是那样；关联的上下文只是「调用前最近的那条」，不证明因果。显示措辞照此。

覆盖：claude / codex / dsh / kimi 的**专用改文件工具**。不覆盖：shell 命令改的文件（`sed -i`、`Set-Content`、codex 的 `exec_command` 等）—— 已知边界。

## 各家怎么提取（以两轮复核的实测为准）

### 通用规则

- **一条索引记录 = 一次原生工具调用**（一个 call 组），里面列出它涉及的全部文件操作（可以是 0 个、1 个或多个）。
  codex 一个 `exec` 里嵌套多次 `apply_patch`、一个补丁改多个文件，都在同一条记录里。这样「一次调用拆成几行」从根上不存在，解析器升级时也是整条替换（见「存什么」）。
- **上下文分类**：每家都把「调用前最近的有效上下文」分成 `human`（人的请求）/ `task`（委派来的任务）/ `notification`（后台通知）/ `summary`（恢复摘要）/ `meta`（系统注入）/ `inherited`（从父会话复制来的）/ `unknown`。
  **只有有来源证据的才标 human / task**；判不了的标 unknown。显示时只把 human / task 当「关联的请求」，其余只显示类型和位置。
- 跨水位时保存「最近一条有效上下文的类型 + 位置」（不只最近的 human），以及 codex 当时的 cwd 和会话身份。

### 各家

| | 发现会话 | 改文件的调用 | 结果 | 上下文分类（实测依据） | 路径 |
|---|---|---|---|---|---|
| claude | `~/.claude/projects/` 下递归找 `*.jsonl` | `tool_use`：`Edit` / `Write`；`NotebookEdit`（`notebook_path / new_source / cell_id / cell_type / edit_mode`，本机 0 次，按接口定义 + 夹具）；`MultiEdit` 本机未见，按未知工具报出 | `tool_use.id` ↔ `tool_result.tool_use_id`，`is_error=true` 为失败 | `type=user` 且内容里**没有** `tool_result` 块的记录才看：`isCompactSummary` → summary；`isMeta` 或带 `sourceToolUseID` → meta；`origin.kind=task-notification` → notification；`origin.kind=human`（`promptSource` 为 typed / sdk / queued）→ human；`isSidechain` → task；文本以 `<command-name>` / `<command-message>` 开头 → human（斜杠命令）；以 `<local-command-stdout>` 开头 → meta；**没有 origin 字段的旧格式**（本机 57 + 31 条）→ unknown。2026-10-20 本机 1 500 多条 user 文本记录全部落进这几类 | 绝对路径；记录行有 `cwd` |
| codex | `~/.codex/sessions/` 递归 + `archived_sessions/` | ① `custom_tool_call name=apply_patch`，`input` 是补丁文本；② `custom_tool_call name=exec`，`input` 是 JavaScript，**静态**找 `tools.apply_patch(参数)`：参数是**单个字符串字面量**（双引号 / 单引号 / 无插值模板）才解码拆文件；拼接、变量、带插值模板一律 `unknown`（只记位置，不拆文件）。本机历史 80 处里 76 处单字面量、4 处拼接 | 直接 apply_patch 按输出判断；exec 里嵌套的结果混在一起，**整次调用的结果标 unknown**；静态发现的嵌套调用标「可能调用、执行未知」（`static: true`），不当作执行过的事实 | 会话身份：**第一条** `session_meta` 的 id（与文件名里的 id 交叉核对，不一致报异常）；之后出现的 id 不同的 `session_meta` 是复制来的父会话头，不覆盖身份。**子会话**（第一条 meta 的 `source.subagent` 存在）：user 消息一律 inherited，请求只认 `response_item/agent_message`（委派来的任务，task）—— 本机 45 个子会话里，user 消息全部出现在第一条 agent_message 之前（都是复制来的父消息），之后 0 条。主会话：`message role=user` 里以 `# AGENTS.md instructions`、`<environment_context>`、`<user_instructions>` 开头的是注入的 → meta（本机主会话 user 消息 82 条里 38 条是这种），其余 → human；找不到 → unknown | 绝对 / 相对都有；cwd 取**当时**的 `turn_context.payload.cwd`（没有时用自身 session_meta 的 cwd） |
| dsh | `~/.dsh/sessions/` 下递归找 `session.v3.jsonl.zstd`；会话头 cwd 是 agentmem 旧沙盒目录的跳过 | `tool/call`：`name = edit / write`，`arguments` 是 JSON 字符串（edit 可带 `replace_all`） | `tool/result` 用 callId 配对，`isError` / `data.error` 为失败 | **fork 继承**：只看会话头 `isSeeded=true` 的会话 —— 第一条 `data.inherited === true` 的 `session/end-seed` 之前的事件是从父会话复制来的（dsh 源码：fork 把父会话已完成的轮次作为 seed，snapshot 模式下写这条带 inherited 的事件），**一律 inherited、不提取调用**；isSeeded 但还没读到这条（文件还在写）→ 这个文件本轮不提取。⚠️ **不带 inherited 的 end-seed（`data: {}`）是会话恢复时写的标记，它之前是会话自己的事件**：本机 22 个 isSeeded=false 的会话中途有这种标记（有的 2–3 条），按「end-seed 之前都是继承」会把它们自己的调用丢掉。`user/message` 且 `source.kind=user` → human；`agent-instructions` / `agent-message` → task；plugin 等 → meta | 本机 49 次全是绝对路径，但工具接受相对路径（`resolve(cwd, path)`）：保留原值，按会话头 cwd 解析 |
| kimi | `~/.kimi-code/sessions/` 下递归找 `wire.jsonl`（主 agent 和子 agent 各一份） | `context.append_loop_event` 里 `event.type = tool.call`，`name = Edit / Write`；`Write` 带 `mode=append` 的是追加（op=append）；Edit 可带 `replace_all` | `tool.result` 按 toolCallId 配对，`isError` 为失败 | `turn.prompt` 的 origin：user → human；system_trigger / retry → task（子 agent 的指令多是 system_trigger）；`turn.steer` → notification | 优先 `display.path`（本机 1320/1320 都在、都是绝对）；没有 display 但有 `args.path` → 按 `state.json` 的 `workDir` 解析并标 inferred；**两者都没有 → 路径 unknown**，不凭 workDir 编 |

### dsh 的 zstd 读法

- 按 RFC 8878 的结构算每一帧的确切边界：帧头（由 frame descriptor 决定窗口 / 内容大小 / 字典 id 字段的宽度，字典 id 为 0 / 1 / 2 / 4 字节）→ 各块的 3 字节块头（raw / compressed 按块长前进，**RLE 块的载荷只有 1 字节**）→ 最后一块 → 有校验和时再 4 字节。
  skippable frame（单独的魔数 + 4 字节长度）跳过，不当事件解码；带字典 id 的帧没有字典解不了，**报「不支持」、不推进**。本机 8349 帧里这些情况都是 0，只有合成夹具。
- 不按魔数切（第一稿复核的反例：压缩数据里可以出现魔数）。
- **帧不等于行**：一帧可以有多行，一行也可以跨帧。三个坐标分开记：
  ① 已经物理读到的帧边界；② **已经完整解析、索引已提交到的那一行在哪一帧开始、在帧内解压后的第几个字节**；③ 不完整的那一行从哪一帧开始。
  水位只推进到 ②；下一轮从 ② 所在的帧重新解码、跳过帧内已消费的字节。**不完整的那一行的正文不存**（可能含改动内容），只存它的起点。
- 尾帧不完整：可能正在写，也可能是永久截断，一次读分不出来 —— 停在它的起点下次再读；连续多轮停在同一处就报出来。
- **中间坏帧**：只是校验和错、长度结构仍可信时，隔离这一帧的范围、记缺口、往后读；**帧头 / 块长坏了就没有可信的下一个边界**，这个文件停在最后一个可信帧，报「来源损坏，停在 offset X」，等源文件被重写后重扫。不靠搜魔数续读。
- 参考 dsh 自己的 `scanZstdFrames`（只认普通帧），不调用它会修复 / 改写源文件的接口。dsh 自己会截断重写残尾（`persistContiguous`），所以不能假设压缩文件只追加（见水位）。

## 存什么

`~/.agentmem/chain/<agent>.jsonl`，只追加，三种行：

```json
{ "kind": "call", "key": "<调用组身份>", "parser": 1, "id": "<sha(key, parser)>",
  "agent": "codex", "session": "<逻辑会话 id>", "sub": "<子 agent / 子会话 id，或 main>", "call": "<原生调用 id>",
  "ts": "<调用事件的时间>", "tool": "exec", "static": true,
  "ops": [ { "op": "edit | write | append | notebook-edit | patch-update | patch-add | patch-delete | patch-move | unknown",
             "nested": 0, "path": { "raw": "src/a.ts", "cwd": "C:\\repo", "resolved": "C:\\repo\\src\\a.ts", "canonical": "…", "flavor": "win32" },
             "moveTo": null } ],
  "context": { "kind": "human | task | notification | summary | meta | inherited | unknown", "at": "<位置>", "snippet": "前 200 字（先脱敏再截）" },
  "src": { "file": "<会话文件>", "at": "<位置>", "hash": "<原始记录行的 sha256>", "hashScope": "record-line-utf8-v1" } }
{ "kind": "status", "key": "<调用组身份>", "id": "<sha(key, resultAt, resultHash)>", "status": "ok | error | unknown",
  "resultTs": "<结果事件的时间>", "resultAt": "<位置>", "resultHash": "…" }
{ "kind": "loc", "key": "<调用组身份>", "id": "<sha(key, file, at)>", "file": "<又一个副本所在的会话文件>", "at": "…", "hash": "…" }
```

- **调用组身份 key = sha256(长度前缀编码的 [agent, 逻辑会话 id, 子 agent, 原生调用 id])** —— 不含解析器版本、不含嵌套序号、不含文件路径和行号。
  逻辑会话 id 由来源身份决定（claude 的 sessionId、codex 第一条 session_meta 的 id、dsh 会话头 id、kimi 的会话 id + agent id），不由物理文件决定。
  claude 同一事件在多个文件里重放（本机 12 个调用、17 份）→ 同一个 key。
  没有原生调用 id 的事件不退回行号冒充稳定身份：标 `weakId`，只尽力去重，并在 probe 里单列。
- **解析器升级 = 整条替换**：一条 call 行就是这次调用在某个解析器版本下的**完整**结果（ops 可以为空 —— 「新版本判定这不是改文件操作」）。
  查询时对每个 key **先取 parser 最大的那条，再按路径 / 时间 / limit 筛**；一条 JSON 行要么完整写进去、要么是坏尾，不存在「新版本只写了一半」。
  升级后从头重扫来源，逐个 key 追加新版本；**来源已删、无法重解析的 key 保留旧版本并标「旧解析器」**，不因全局有了新版本就消失。
- **status**：调用级（一次原生调用一个结果），独立成行，有自己的幂等 id（key + 结果位置 + 结果哈希），重扫重复追加时按 id 去重。
  同一 key 有多条 status 时按**结果事件的时间 / 来源序号**取，不按扫描到达的先后。没有 status = 「未见工具结果（结果未知）」，不暗示还在跑、不超时推导成失败。
  codex `exec` 的嵌套调用：整次调用的结果不套给每个 op，op 层面一律 unknown。
- **loc**：同一个 key 在另一个物理文件里又出现（重放 / 复制），追加一条副本位置；回源时按顺序试，原副本没了还能用活着的那一份。
- 去重：每次扫描**拿到 chain 锁之后**流式读一遍 chain 文件，建 id 集合（call / status / loc 三种 id），本轮新增随写随加；之后只查内存。读 chain 失败 → 本轮不提交任何东西。
- 只存的文本：路径、上下文摘要（≤ 200 字）。改动内容一个字都不存。

## 回源与哈希（`--diff`）

- **哈希的范围定死为「那条原始记录行」**：claude / codex / kimi 是 JSONL 的那一物理行；dsh 是解压后、拼好的那一行（跨帧的先拼完整）。
  取 UTF-8 字节、去掉行尾的 `\n` 和可能的 `\r`，算 sha256。`hashScope: "record-line-utf8-v1"`，以后换范围就换版本号。
- 回源：按 locator 找到那一行 → 核对哈希 → 再解析出 call（按调用 id / 嵌套序号）→ 显示。哈希只证明**这一行**没变，不证明周围的会话、结果、请求没变，更不证明工具实际落盘。
- locator 的位置用**字节偏移**（JSONL）或「起始帧偏移 + 帧内解压字节偏移」（dsh），不用 JS 字符下标（UTF-16 和 UTF-8 不一样）。
- 显示：Edit 显示 old → new；Write 只有新内容、没有覆盖前全文；append 只是追加片段；patch-delete 没有被删的全文；NotebookEdit 未必有旧源 —— **缺什么就写「不可得」**，不伪造统一的 old → new。
  先在完整范围上脱敏、再截短显示（见脱敏）；`--raw` 才显示原文。

## 扫描与水位

- `memo history --scan`：auto worker 里排在 scribe 之前，**每轮最多 5 分钟**，用单独的锁 `chain`，不占 scribe / review 的 writer 锁。
  **公平推进**：水位里记「上一轮停在哪个文件」，下一轮从那里接着轮转，不总从第一个文件开始（否则一个大文件会让后面的来源永远轮不到）；
  大文件按记录批次 checkpoint，5 分钟到点停在最后一个完整提交的调用组之后，不写半个组。
- 水位 `~/.agentmem/chainmark.json`，每个源文件：
  `{ 卷序列号 + 文件索引（fs.stat 的 bigint dev/ino，存成字符串，不用 Number）、已读字节偏移（只到最后一个完整提交的行）、头 4KB 哈希、偏移前 4KB 哈希、dsh 的三个坐标、最近有效上下文的类型和位置、codex 当时的 cwd 和会话身份、解析器版本、上一次全量核验的时间 }`。
- **每轮的快速检查**：文件身份变了、变短了、头 4KB 或偏移前 4KB 的哈希对不上 → 从头重扫这个文件（靠 key / id 去重，不会记两遍）。
  读的时候固定一个打开的句柄和当时的大小，读完再核一次身份，避免把新文件的信息写进旧文件的水位。
- **快速检查抓不住的**（第二稿复核在临时 NTFS 文件上实测）：中间某段等长改写、截短后又长回原大小，身份、长度、两头的锚点都不变。
  所以**每 24 小时对全部来源做一次全量重扫**（不信水位，从头解析、按 id 去重补漏；本机现存约 483MiB，结构解析是秒级到数十秒），也按 5 分钟一轮分批、可续。
  **诚实的边界**：只追加以外的改写，最长 24 小时后才会被补上；全量重扫之前的查询可能缺这部分。
- 改名 / 复制：同卷改名文件身份不变，水位跟着身份走、locator 追加 loc 行；复制到发现范围内的另一处是新身份，从头扫，同一个 key 只加 loc 行。跨卷移动等于复制后删除。
- 源文件被删：水位留着、报一次「源已不在」，已有索引照留。
- 提交顺序：一批 call / status / loc 行追加完 → **按批回读校验**（不逐条回读整个链）→ 原子写水位（tmp + rename）。中途被杀 → 下次从旧水位重扫、按 id 去重。chain 文件末尾的半截行在追加前先隔离（沿用 `lib/jsonl.mjs` 的做法）。
  这只保证「进程被杀」不漏不重；整机断电时的持久性取决于文件系统刷盘，不额外承诺。
- 读不了的文件、解析失败的行、超过上限的行（单行 > 32MB、单帧解压 > 64MB）：**不当成 0、不当成已扫完**，记原因、水位不越过它，在 probe 里列出。

## 脱敏

只有「上下文摘要」会进 chain；回源显示的参数也要过同一套规则。**先在完整文本上脱敏，再截 200 字 / 截显示长度**（反过来会切掉密钥的前后缀、认不出来）。

- 键值形式：JSON / YAML / JS 对象 / `.env` / 命令行参数里，键名匹配 `pass(word)? | pwd | secret | token | api[_-]?key | access[_-]?key | private[_-]?key | auth(orization)? | cookie | session[_-]?id | credential`（不分大小写，允许下划线 / 连字符 / 引号 / 冒号 / 等号）的值。
- 请求头：`Authorization: Bearer …` / `Basic …`、`Cookie:` / `Set-Cookie:`、`X-API-Key:`。
- 带前缀的令牌：`sk-…`、`ghp_` / `gho_` / `ghu_` / `ghs_` / `ghr_` / `github_pat_…`、`AKIA` / `ASIA…`、`xox[abpr]-…`、JWT（三段 base64url）。
- 连接串与 URL：`scheme://user:pass@`；查询参数 `token / access_token / api_key / key / sig / signature / X-Amz-Signature / X-Amz-Security-Token`。
- 私钥：`-----BEGIN … PRIVATE KEY-----` 到 `-----END … PRIVATE KEY-----` **整块**；只有 BEGIN 没有 END（被截断）的从 BEGIN 到文本末尾。
- 诚实的上限：没有特征的密码、拆开或编码过的值识别不了；路径本身不脱敏（它是索引的主键）。方案 A 只在摘要里存 200 字，曝光面比第一稿（复制全部原文）小得多。
  chain 文件在 `~/.agentmem/` 下，和记忆库同一个备份范围；要清掉某条误存的摘要，用 `memo history --redact <id>` 重写该 agent 的 chain 文件（唯一的非追加操作，显式命令）。

## 查询

```
memo history <路径或目录> [--grep 文本] [--agent kimi] [--since 2026-10-01] [--limit 20] [--diff] [--raw] [--unknown]
```

- 匹配：按路径**分段**比较（`C:\repo` 不匹配 `C:\repo2`）；win32 路径不分大小写、`/` `\` 等价；posix 路径（WSL、Linux）原样比较、不互相映射。
  比 resolved / canonical，以及 **moveTo**（改名的旧、新路径都能查到）；raw 只在 cwd 相同时才参与比较（不同目录下相同的相对路径不混）；cwd unknown 的相对路径不进路径匹配，只在 `--unknown` 里列。
  canonical 是**采集时**解析的真实路径（处理 8.3 短名、junction）；对已删除的文件可能为空，不在查询时用当前 realpath 补造历史别名。目录大小写敏感、硬链接不处理（已知边界）。
- 目录还是文件：输入以 `\` 或 `/` 结尾、或 `--dir`，按目录前缀查；否则先按文件查，查不到再按目录前缀查（文件已删除时不靠当前 stat 判断）。
- `--grep` 只搜索引里有的字段：路径、上下文摘要、工具名。
- 排序按事件时间；时间缺失或解析不了的排在最后并标出；同一时间按 (会话, 调用, 嵌套序号)。先选每个 key 的最高解析器版本，再筛、再排、再截 limit。
- 每次查询末尾报一行「另有 N 条 unknown 操作（路径未知 / 表达式未解析），用 --unknown 查看」—— 按路径查不到它们，不能让结果显得完整。
- 只读，不拿锁；只认能解析的完整行。

## 怎么发现漏记（不承诺「必报红」）

- **固定夹具**：每家一份脱敏后的小会话样本，覆盖失败调用、子会话 / fork 继承、exec 嵌套补丁（字面量与拼接）、mode=append、相对路径、重放、恢复摘要、无结果、跨帧半行、解析器升级后零输出、源文件改写 / 复制、损坏帧。验收逐条核对提取结果。
- **`memo history --probe`**：
  - 发现清单：每个来源根目录下实际有多少个文件、读了多少、跳过多少（原因：读失败 / 解压缺口 / 超限 / 旧沙盒）。
  - 对已发现的输入做**解析交叉检查**：一个独立的粗规则（原始行里匹配已知的改文件工具名）列出候选位置，逐个归类为「已解析的调用」「unknown 表达式」「不支持的工具」「继承 / 重放跳过」「明确失败」；调用数和文件操作数分开报。
  - **它抓得到的**：已发现文件里工具字段形状变了、部分解析异常、已知工具名没被解析。**抓不到的**：两边都没发现的新目录 / 新文件名、两边都不认识的新工具名、两边共用的解压器一起跳过的帧。这些只能靠新版本 CLI 出来后人工看一眼工具列表、补夹具。

## 六问自查

1. **20 次后哪里腐烂**：各家会话格式、工具名、子 agent / fork 布局；解析器拆法（升级走整条替换）；脱敏规则；locator 存活。谁更新：probe 和 `--unknown` 是看得见的入口，由我看、改适配器、补夹具。
2. **第一次失败**：已知工具的字段变了 → probe 的交叉检查出现「未解析的候选」；新工具名 / 新目录两边一起看不见 → **不会报红**，只能靠 CLI 升级后的人工检查（见上）。读不了 / 坏帧 → 水位停住、probe 列出。
3. **冷启动**：回填全部现存历史，每轮 5 分钟、按文件轮转分批推进、可续（本机现存约 483MiB；结构解析秒级是复核实测，完整实现的端到端耗时未实测）。
4. **成本边界**：每条 call 行估计几百字节到 1–2KB（路径的几种写法 + 200 字摘要 + JSON 转义，实现后实测）；去重集合按 id 数量占内存；每天一次全量重扫的读盘成本随会话总量线性增长 —— 超过约 2GB 时改成按文件抽查轮转。
5. **下一个瓶颈**：覆盖率和归因正确性（unknown 的比例、上下文分类的准确率），不是查询速度（复核在 240MiB 合成数据上实测线性查询 0.2–0.4 秒）。
6. **永远需要人**：新工具 / 新格式的适配；上下文与改动的因果判断；损坏来源的处置；unknown 身份 / 请求的解读；误存摘要的清除；原会话记录被删后的内容不可恢复。

## 已知边界

- shell 命令改的文件不记；codex `exec` 里不是单个字符串字面量的补丁只记位置、不拆文件（本机历史 4/80）；静态发现的嵌套调用是「可能调用」，执行与否未知。
- 原会话记录被删后只剩索引（方案 A 的代价）；但同一调用的其他副本还在时，回源用活着的副本。
- 只追加以外的源文件改写，最长 24 小时后由全量重扫补上。
- 没有原生调用 id 的事件只尽力去重（`weakId`）。
- 目录大小写敏感、硬链接、采集之前的历史路径别名不处理。

## 对照第二稿复核

| 复核项 | 本稿处理 |
|---|---|
| C3 解析器升级：双显 / 零输出 / 半组（严重） | 一条 call 行 = 一次原生调用在某个解析器版本下的完整结果（ops 可空）；key 不含 parser / 序号；先选最高版本再筛；来源已删的保留旧版本 |
| D1 4KB 锚点漏前缀改写（严重） | 快速检查加头 4KB；**每 24 小时全量重扫**补漏，写明最长漏检窗口；固定句柄和大小快照 |
| D2 完整帧 ≠ 完整行（严重） | 三个坐标；水位只推进到已提交的完整行；残行只存起点不存正文 |
| E 回源哈希范围（严重） | 定死为原始记录行的 UTF-8 字节（去行尾），带 hashScope 版本；字节偏移不用 JS 下标 |
| B3 claude 恢复摘要 / isMeta（严重） | 按记录上的来源标记逐类分（isCompactSummary / isMeta / origin.kind / sourceToolUseID / 命令标签），旧格式无 origin 的标 unknown |
| B2 codex 继承父消息（严重） | 身份取第一条 session_meta；子会话 user 一律 inherited，请求只认 agent_message（本机 45/45 子会话验证） |
| B4 dsh fork 重放（严重） | 只对 isSeeded=true 的会话，把第一条带 inherited 的 end-seed 之前的事件当 inherited、不提取；恢复会话写的 end-seed {} 不算边界（本机 22 个会话有这种） |
| 坏帧续读（严重） | 校验和错可隔离；帧头 / 块长坏了停在最后可信帧、报来源损坏，不搜魔数 |
| G probe「必报红」（严重） | 改成发现清单 + 已发现输入的解析交叉检查，明列抓不到的情形 |
| C2 status 幂等 / 优先级 | status 有自己的 id；按结果事件时间取；调用级；exec 嵌套 op 为 unknown |
| I1.3 静态调用 ≠ 执行 | `static: true`，显示「可能调用、执行未知」 |
| I1.5 去重丢副本 | loc 行记录副本位置，回源按顺序试 |
| kimi 两种路径都缺 | unknown，不凭 workDir 编 |
| codex 覆盖比例 | 写明 76/80 单字面量；单 / 双引号、无插值模板可解，其余 unknown |
| F 脱敏清单 | 扩充键值、请求头、令牌前缀、URL 参数、整块私钥；先脱敏后截断；显式 `--redact` |
| E 回填公平 | 按文件轮转续扫，批次 checkpoint，不写半组 |
| F 路径细节 | cwd unknown 不进路径匹配、moveTo 可查、raw 只在同 cwd 比、目录判定规则、--grep 字段 |
| H2 时间戳 / 超限 / 读失败 | 缺时间排最后并标出；单行 / 单帧上限；读不了不当 0 |
| NTFS 文件索引精度 | 卷序列号 + bigint 文件索引，存成字符串 |
