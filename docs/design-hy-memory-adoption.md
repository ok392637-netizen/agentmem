# 对标 Hy Memory 2.0：agentmem 的改进方案

> 评估日期：2026-11-15
> 对象：Tencent Hunyuan `Hy-Memory` 2.0（开源仓库 `Tencent-Hunyuan/Hy-Memory`）
> 结论：**借记忆形状和生命周期，不替换存储与模型栈。**

## 1. 先区分腾讯的两套记忆系统

| 系统 | 团队 | 核心 | 与 agentmem 的关系 |
|---|---|---|---|
| TencentDB Agent Memory | 腾讯云数据库 | L0 原始对话 → L1 原子记忆 → L2 场景分块 → L3 用户画像；团队记忆、混合检索、白盒溯源 | 企业知识资产/团队共享思路可借，底层向量库与团队多租户不适合本机单人场景 |
| Hy Memory 2.0 | 腾讯混元 | Chat L0-L7、Working 事实+经验双层、Coding 双层+版本演进链、双系统认知、MemHub 跨应用 | **主对标对象**：面向 coding agent，且按任务场景拆分记忆，最贴近 agentmem |

本文以 Hy Memory 2.0 为主；TencentDB 只借“分层 + 溯源 + 团队资产”的产品思想。

## 2. Hy Memory 值得借的五件事

### 2.1 场景化记忆，而不是所有东西一个池子

Hy Memory 把记忆分成 `chat` / `working` / `coding` 三条链路：

- chat：偏好、身份、长期对话事实；
- working：任务目标、做法、阶段结果、可复用经验；
- coding：软件工程事实 + 经验 + 代码版本演进链。

agentmem 现在只有 `type=pitfall|decision|solution|progress|note` 和 tags，所有项目、所有任务共用一个检索池。结果是通用规则容易反复压过具体项目经验，当前数据已经验证：最近审计中 40 条被确认记忆里，少数高度重复的通用规则占据了超过半数的确认次数。

**建议**：给记忆增加 `scene`，但保留现有 `type`：

```json
{
  "scene": "coding",
  "type": "pitfall",
  "scope": "repo",
  "workspace": "~/dev/agentmem",
  "branch": "master"
}
```

`scene` 由低成本规则先判定：会话含工具调用且改动源码/测试/构建 → coding；有明确交付物但代码不是核心 → working；其余 → chat。不要在每次写入/召回都加一次 LLM 分类，agentmem 的 hook 预算承受不了。

### 2.2 Working 的双层：事实层 + 经验层

Hy Memory 每次生产力任务产出：

- **事实层**：这次做了什么、任务、做法、结果、涉及文件；每次恰好一条；
- **经验层**：下次可复用的做法；0-N 条，且必须带适用条件。

agentmem 的 handoff 只有 `done/open/next` 文本，且只在会话空闲两小时后生成；没有“当前任务状态”的稳定结构。`memo handoff` 更像交接摘要，不是工作记忆。

**建议**新增任务记忆（不必新增模型调用，可复用 handoff 那次抽取）：

```json
{
  "kind": "working",
  "task_id": "agentmem-flywheel",
  "goal": "补齐 DSH 飞轮确认",
  "constraints": ["JSONL 仍是真相源", "不自动改库"],
  "decisions": [{"text": "确认旁路读原始 zstd", "evidence": "..."}],
  "stage_results": ["119/120 验收通过"],
  "open_loops": ["DSH 重启后观察 24h"],
  "next_step": "检查新的 inject_attempt",
  "artifacts": ["lib/scribe.mjs"],
  "updated_at": "..."
}
```

写入策略：同一 `(workspace, task_id)` 只追加新版本，旧版本标 `superseded`，不覆盖历史。召回时优先返回最新 active 版本。

### 2.3 经验必须带适用边界

Hy Memory 的 `Experience` 有 `task`、`search_keys`、`solution`、`boundary_envs`、`confidence`；复用时先判断当前环境是否满足条件。

agentmem 的正文虽然常写“适用条件→原因→正确做法”，但这是自由文本，检索器不会用它过滤；不同 Node 版本、操作系统、仓库、账号状态的规则会互相污染。

**建议**增加结构化字段：

```json
{
  "search_keys": ["DSH 不召回", "plugin 被 pnpm 清掉"],
  "applies_when": ["Windows", "DSH desktop profile", "pnpm 安装后"],
  "not_applies_when": ["web profile", "Claude Code"],
  "confidence": 0.9
}
```

第一版可以只做 `search_keys` + `applies_when` 字符串数组；不需要马上上复杂条件引擎。

`search_keys` 还能直接解决 agentmem 已知的召回天花板：查询和标题没有共同词时，e5 精排无法桥接。把 0-5 个“用户可能怎么问”的替代表述一并建索引，比每次提问都做 query rewrite 便宜。

### 2.4 版本演进与冲突消解

Hy Memory 的 L2 事实是版本化不可变记录；Coding 另有 diff 链，记录同一处代码被改过几次、每次真实 diff。事实被覆盖时保留 superseded 状态，并可沿链回溯。

agentmem 已有：

- JSONL 只追加；
- forget 墓碑；
- `memo history` 的文件修改索引；
- 但普通记忆没有 `supersedes` / `valid_from` / `valid_until` / `status`。

**建议**增加轻量血缘字段，不改存储模型：

```json
{
  "supersedes": "old-memory-id",
  "superseded_by": null,
  "status": "active",
  "valid_from": "2026-11-15T...",
  "valid_until": null,
  "reason": "Node 22 起 API 改变"
}
```

召回默认只取 `active`；`memo recall --history <id>` 或 UI 可展开旧版本。不要自动合并/覆盖，仍保持人工确认。

Coding 版本链不另建库：agentmem 已有 `chain` 的编辑记录和 diff 回源能力，可在记忆里存 `diff_ref`（chain call id + file + hash），需要时回源读取。这样只借 Hy Memory 的“链式引用”，不复制一套 diff 存储。

### 2.5 来源与可追溯

Hy Memory 的结论保留指向原始对话/证据的链接；agentmem 的候选有 quotes/windowSha，但**入库后的记忆记录本身没有来源指针**。

**建议**给记忆增加 `sources`：

```json
{
  "sources": [
    {"agent": "dsh", "session": "...", "file": "...", "range": [start, end], "hash": "..."}
  ]
}
```

只存指针和哈希，不复制原文；这样 P1 纠错、审计和下钻都能用，且不扩大隐私面。

## 3. 检索层应借什么

Hy Memory 不是只靠向量：它有场景路由、混合检索、事实层主索引再顺链带经验、可选 rerank/图扩展。agentmem 已有 FTS trigram + e5 + RRF + cross-encoder，基础不差，缺的是**过滤与多样性**。

建议按顺序加：

1. **范围过滤**：先按 `workspace/repo`、`branch`、`scene` 过滤，再做 RRF/精排。早期抽样中绝大多数历史记忆没有 cwd，跨项目串味是结构性问题。
2. **状态过滤**：默认排除 `superseded`、`conflict`、已 forget；`active` 才参与注入。
3. **search_keys 索引**：把标题、正文、search_keys 一起做 FTS/embedding；解决“换个说法就召回不到”。
4. **MMR/近重复抑制**：精排后做多样性选择，近似重复只保留一条；当前前两条 persona 规则重复就是实例。
5. **预算控制**：保留现有“最多注入 2 条”，但每条带 `scene/scope/applies_when` 标签，便于模型判断是否适用。

不建议现在上图数据库或每查询一次 LLM 场景判断；这会把 agentmem 从“8 秒 hook + 本地 SQLite”推向重服务。

## 4. 不建议照搬的部分

| Hy Memory 能力 | 不照搬的理由 |
|---|---|
| Hy-Memory-30B-A3B 专用写入模型 | 本机部署成本高；agentmem 已有跨厂商便宜模型 + 脚本核验，先用提示词和规则能获得大部分收益 |
| Chroma/Qdrant/FAISS + Kuzu/Neo4j 多后端 | 与 agentmem 的“JSONL 真相源 + 单 SQLite 派生索引 + 无守护进程”设计冲突；当前规模不需要图库 |
| Chat L0-L7 全层级 | 对 coding agent 过重；L4/L5 在 Hy Memory 里仍保留未启用，说明并非必需 |
| 自动合并/自动改写记忆 | 会重演“作者兼审核者”的问题；agentmem 的 P1/P2 设计已经明确要人工采纳 |
| MemHub 整套桌面产品 | agentmem 已有 claude/codex/dsh hooks、跨 agent 归属和历史；可借 source/connector 概念，不必替换入口 |
| 原生云端团队记忆 | 本机单人系统暂不需要多租户、团队权限和云向量库 |

## 5. 落地顺序

### P0：无模型调用的结构改造（建议先做）

1. 记忆 schema 增加可选字段：`schema`、`scene`、`scope`、`workspace`、`branch`、`status`、`supersedes`、`search_keys`、`applies_when`、`sources`。
2. SQLite 索引增加对应列；旧日志重放时字段缺省，不迁移原始 JSONL。
3. `addMemory` 自动填 `cwd → workspace`、git branch；自动抽取候选从会话头补 workspace，解决历史记忆缺少 cwd 的问题。
4. 召回加 `workspace/scene/status` 过滤；保持 `--no-rerank` 和旧调用兼容。
5. 精排后加 MMR/近重复抑制，并给注入块加 scope 标签。
6. 验收：不改变现有 20/72/46/26/17 套件结果；新增“跨仓库不串味”“重复只留一条”“旧字段缺省可读”用例。

预计改动集中在 `lib/memo.mjs`、`lib/scribe.mjs`、`lib/recall-hook.mjs`、`lib/ui.mjs`，不碰存储目录结构。

### P1：Working 任务记忆

在现有 handoff 抽取里同时产出结构化任务态，沿用同一引证核验和审核，不额外调模型：

- `goal/constraints/decisions/stage_results/open_loops/next_step/artifacts`；
- 同 `(workspace, task_id)` 新版本 supersede 旧版本；
- 在“继续/上次/下一步”意图下注入，不占用普通经验召回名额。

### P2：Coding 记忆与现有 history 链连接

- 自动记忆增加 `diff_ref`，指向 `memo history` 的 chain call id；
- 召回 coding 记忆时按 branch/file 过滤；
- 需要时回源显示真实 diff，不在记忆正文复制代码；
- 复用现有 `acceptance-chain`，不新建 diff 数据库。

### P3：慢速整理

只做“候选列表”，不自动改写：

- 近重复记忆聚类；
- 相互矛盾/过期候选；
- 人在 Web UI 一键合并/采纳；
- 与现有 P4 整理候选设计合并，不另造系统。

## 6. 试用与对比实验

先做影子评估，不动生产记忆：

1. 从真实会话抽 50 个查询，标注目标记忆 id；覆盖“换说法”“跨项目”“同标题不同事实”“过时事实”四类。
2. 记录基线：top-1/top-3、注入重复率、跨仓库污染率、每次召回耗时、prompt 字符数。
3. 只启用 P0 的 scope/status/MMR/search_keys，重跑同一批查询。
4. 接受标准：
   - 既有验收不回归；
   - top-3 召回不下降；
   - 注入近重复率显著下降；
   - 跨仓库无关注入下降；
   - 不增加模型调用。
5. 如果 P0 有效，再评估 Working 记忆；Hy Memory 本体只在临时数据目录做概念验证，不接生产库。

## 7. 结论

agentmem 不需要换成 Hy Memory。两者解决的是同一层问题，但 agentmem 的优势是本地、可读、无守护进程、跨 agent 归属和已有跨厂商审核；Hy Memory 的优势是记忆场景化、任务态、适用边界和版本链。

最划算的改进顺序是：

**先修 scope/workspace（大量历史记忆缺少项目归属）→ 加 search_keys + 多样性 → 再做 Working 任务记忆 → 最后把 Coding diff 链接上。**

这套改法能直接改善已经观测到的两个问题：高频重复记忆占据注入名额，以及历史规则跨项目串味；同时不引入 30B 模型和新的数据库栈。

## 参考

- Hy Memory GitHub：<https://github.com/Tencent-Hunyuan/Hy-Memory>
- Hy Memory 中文 README：<https://github.com/Tencent-Hunyuan/Hy-Memory/blob/main/README.zh.md>
- TencentDB Agent Memory：<https://github.com/TencentCloud/TencentDB-Agent-Memory>
- TencentDB Agent Memory 文档：<https://cloud.tencent.com/document/product/1813/132100>
- Hy Memory 2.0 发布报道：<https://www.ithome.com/1/014/108.htm>
