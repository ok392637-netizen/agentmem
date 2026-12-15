# agentmem · 交接单

> 更新：2026-12-15　|　原开发：Claude Code / Codex / Antigravity
> **这是给下一个接手 agent 的第一份文件。读完它再动代码。**

## 1. 项目定位

本地多 agent 共享记忆系统：JSONL 记忆日志、SQLite 派生索引、自动提取与异族审核、提问前召回、修改历史、仓库交接点、本地 Web UI，以及记忆飞轮信号。

## 2. 机器可核对的状态

| 项 | 值 |
|---|---|
| 路径 | `~/dev/agentmem`（按本机克隆目录） |
| 分支 | `master` |
| 包名 | `agentmem` |
| 近期主线里程碑 | 2026-12-11 Antigravity 全链路接入 → 2026-12-15 OpenCode v2 SQLite WAL 接入 → 2026-12-15 Web UI 三栏工作台重构 |

## 3. 一周效果审计（2026-11-14，最新）

### 原始数字

- 飞轮累计：**130 次注入尝试 / 118 次确认 / 90.8% / 覆盖 40 条记忆 / 坏行 0**。
- 但 DSH 的 **101 次确认全部产生于 2026-11-03 一次性回填**，不是持续运行数据。
- `2026-11-04` 之后：Codex **12 次尝试 / 6 次确认 / 仅 3 个会话**；DSH、Claude 均为 **0 次尝试**。
- 因此 **90.8% 不能当作这一周的实际有效率**。

### 两个运行端故障（已处理，需重启 DSH）

1. **DSH 自动召回整周未运行。** `dsh-recall.log` 最后一条停在 2026-11-03T12:20Z；desktop profile 的 `node_modules/agentmem-dsh-recall` 已被 pnpm 清走（`.ignored` 时间 2026-11-03 20:20 本地），而 `cordis.patch.yml` 仍在加载它。已用 `scripts/install-dsh-plugin.mjs` 恢复到 desktop profile，`recall-hook.json` 指向当前仓库。
2. **desktop hooks protocol 再次缺失。** 桥接已升级到 `0.2.2-rc.3`，但 profile 内没有匹配的 `@deepseek-ai/dsh-hook-protocol`，DSH 自己的 Stop 自动记录也会静默不注册。已运行 `scripts/ensure-dsh-hook-protocol.mjs --profile ~/.dsh/profiles/desktop` 补齐；重启后确认实际版本为 `0.2.2-rc.3`，导出齐全。

重启后确认：召回插件已加载，protocol 已在位；但官方 Stop 桥接仍只执行 hook 外壳、未拉起 auto worker，改由原生插件兜底（见下）。

### 审核端故障（已改本地配置）

- `~/.agentmem/pending` 积压 **41 条，全部是 dsh 作者**；原审核环要求 dsh 候选交给 Claude，但 Claude Code 审核者持续不可用。
- 已备份 `~/.agentmem/scribes.json`，并把本地审核环临时改为 `codex ⇄ dsh`：dsh 候选交 codex，codex 候选交 dsh。下一次自动 worker 会开始消化积压。
- 这一周新增记忆 21 条（Codex 19、dsh 2），另有 18 条驳回、41 条待审。自动审核对 Codex 有效，对 dsh 基本停摆。

### 会话抽样结论

- 在已确认会话中抽取最新 20 个可用样本做人工核对。
- **没有发现一条“注入记忆本身错误或已过时”的真实案例。** 仅 2 个非工程领域日常会话命中纠错关键词，与注入记忆无关。
- 可见的实际生效例子：接手项目时按记忆先读规范文档；环境咨询与文档生成任务命中既有工具经验。
- **检索集中度很高**：少数高度重叠的通用规则占据超过半数确认次数，在重复测试会话中反复出现，属于上下文噪声。

### P1 结论

**P1 不开启。** 数量门槛虽然被回填数据推过 80，但：

1. DSH 整周实际没有持续注入，观察窗口无效；
2. 20 个样本没有找到真实的记忆错误/过时案例；
3. 高频重复记忆还压缩了检索多样性。

先恢复运行端并重新积累一周有效 DSH 数据，再按原门槛评估。

### 2026-11-15 重启后验证

- **召回插件已恢复**：`dsh-recall.log` 在 2026-11-14T10:54Z 和 2026-11-15T04:59Z 出现新的 `pre-step`；短于 12 字的输入按设计跳过，较长的两次查询无命中，因此还没有新的 `inject_attempt`。
- **41 条积压已清零**：`pending` 从 41 降到 0，`codex ⇄ dsh` 审核环已实际工作。
- **官方 Stop 桥接仍只跑外壳**：DSH 会话里有 `hook/invoked` / `hook/result`，exitCode=0，但 `auto.log` 没有对应 worker 记录。已把自动记录直接挂到自写插件的 `agent/turn-stopping`：顶层会话由 DSH 主进程 `spawn` 独立的 `auto.mjs --worker`，子会话按 `delegationDepth` 跳过，`ELECTRON_RUN_AS_NODE=1` 已验证可用。
- 插件验收新增 D6：顶层只触发一次、子会话不触发、参数为 `--worker --agent dsh --via dsh-plugin`，`acceptance-dsh-plugin.mjs` 6/6 通过；已重新安装到 desktop profile。
- 如果 HMR 没有自动重载这次插件改动，需要在下一轮之前再重启一次 DSH；判断标准是 `dsh-recall.log` 出现 `turn-stopping：已启动 auto worker`，且 `auto.log` 出现新的 dsh 触发记录。

## 4. 2026-11-03 开发收尾

### DSH 适配收尾

- `bin/recall-hook.mjs`：超长 prompt 的检索词取开头 1200 字 + `\n…\n` + 结尾 300 字，避免 Windows argv 上限及全文噪声；完整 prompt 仍用于意图等判断。
- `lib/chain.mjs`：修改历史同时支持 DSH v3/v4；只收已核对 schema 的版本，未来 v5 不按旧格式猜解。
- `dsh-plugin/`：注入消息使用 `source: { kind: 'agentmem-dsh-recall' }`，声明 `dsh-llm` peer 依赖。
- `scripts/ensure-dsh-hook-protocol.mjs`：检查 desktop profile 的 protocol 实际解析与必需导出，缺失时安装匹配版本。
- `lib/model-keys.mjs`：环境变量为空时从 `<AGENTMEM_HOME>/model-keys.json` 兜底；显式非空环境变量优先。没有硬编码密钥。
- `bin/auto.mjs`：接入密钥兜底；已删除 2026-10-26 留下的三位置 `hook-probe.log` 临时诊断代码。
- 中英文 README：补 protocol 修复入口、密钥文件格式用途与当前用户 ACL 命令。

### 飞轮 P0 补齐 DSH 确认

此前实际信号（尝试/确认）为 claude 6/6、codex 7/5、dsh 103/0；DSH 为 0 的直接原因是确认器只支持 claude/codex，不应解释成 DSH 注入全部失败。

现在 `lib/scribe.mjs`：

- 从原始 `session.v3/v4.jsonl.zstd` 读取完整注入，不使用只有截断摘要的 projcache。
- 只认 `user/message`、`data.role='user'`、`data.source.kind='agentmem-dsh-recall'` 和固定注入抬头，普通用户粘贴同样文本不算确认。
- session 取会话头 `id`，时间取顶层 epoch milliseconds `time`。
- seeded/fork 会话只认最后一条 inherited `session/end-seed` 之后的事件。
- 复用现有 120 秒最近批次、标题出现次数和幂等确认逻辑。
- completed-turn 正文提取与水位坐标完全不变；原始 zstd 只是独立确认旁路。
- 全部 attempt 已确认的会话不再解压；仍有未确认信号的会话保留重读。

`docs/design-flywheel.md` 已同步 P0 实现与验收边界。

### 运行端核对

2026-11-03 时 `~/.dsh/profiles/web/node_modules/agentmem-dsh-recall/` 已包含 source/peerDependencies 修复，其 `recall-hook.json` 指向当前仓库的 `bin/recall-hook.mjs`。2026-11-14 审计发现 desktop profile 的副本已被 pnpm 清掉，已重新安装；同时补装 `0.2.2-rc.1` hooks protocol。当前以第 3 节的 desktop 状态为准，**必须重启 DSH 后生效**。

## 5. 2026-11-03 验收

| 套件 | 结果 |
|---|---|
| `scripts/acceptance-core.mjs` | 20/20 |
| `scripts/acceptance-scribe.mjs` | 72/72 |
| `scripts/acceptance-handoff.mjs` | 46/46（含 40142 字 prompt 的 R13） |
| `scripts/acceptance-chain.mjs` | 26/26（含 v4 收、v5 不收的 C22） |
| `scripts/acceptance-dsh-plugin.mjs` | 5/5（含 source.kind 与 protocol no-op） |
| `scripts/acceptance-flywheel.mjs` | 17/17（含 DSH v3/v4、防伪来源、fork、幂等与跳过读取） |
| `scripts/acceptance-detach.mjs` | 5/5 |
| `scripts/acceptance-nowindow.mjs` | 1/1 |
| 合计 | **192/192** |

另：13 个实现/测试 JavaScript 文件 `node --check` 通过；`git diff --check` 通过。部分文件只有既有的 LF→CRLF 提示，不是 diff 错误。

scribe 代理断言已改为从明确不含 `NODE_USE_ENV_PROXY` 的基线启动，再验证 API runner 自行补 1；避免宿主预置环境造成假红。

## 6. 怎么跑

- CLI：`node bin/memo.mjs <子命令>`，或已链接的 `memo <子命令>`；未注入环境变量的 agent 需显式传 `--agent <name>`。
- 插件源码：`dsh-plugin/`；安装：`node scripts/install-dsh-plugin.mjs`。
- 数据：`~/.agentmem`。
- 飞轮诊断：`memo flywheel --agent dsh --report`。

## 7. 下一步

1. **确认 Stop 兜底已加载**：如果 HMR 没重载刚安装的插件，再重启一次 DSH。验证：`~/.agentmem/dsh-recall.log` 出现 `turn-stopping：已启动 auto worker`，随后 `~/.agentmem/auto.log` 出现新的 dsh 触发；召回侧则应有新的 `pre-step`，并且长查询命中时出现新的 dsh `inject_attempt`。当前 protocol 为 `0.2.2-rc.3`。
2. 审核积压已经由 41 降到 0，最近一轮为通过 3、驳回 6、留待重试 0；以后看 `memo pending` 是否重新堆积。
3. 重新积累至少一周有效 DSH 数据后运行 `memo flywheel --agent dsh --report`，并再抽 20 个真实会话。满足“确认注入 ≥80 + 20 个样本中存在真实记忆纠错”才评估 P1。
4. 高频重复记忆（前两条占比过高）需要单独评估是否合并/收缩，不能靠 P1 自动处理。
5. （2026-11-14 历史备注；后续批次改动均已验收并合入 `master`。）

## 8. 2026-11-15 追加：Hy Memory 2.0 对标

- 新增 [docs/design-hy-memory-adoption.md](docs/design-hy-memory-adoption.md)：对比腾讯 Hy Memory 2.0 与 TencentDB Agent Memory，给出 agentmem 的改造顺序。
- 结论：借场景化记忆、适用边界、Working 双层、版本链和来源指针；不照搬 30B 写入模型、Chroma/Kuzu 多后端、自动合并与全量 L0-L7。
- 第一优先不是上 Hy Memory，而是补 agentmem 的 scope/workspace：早期样本中绝大多数活跃记忆缺少 `cwd`，跨项目串味优先于换框架。
- 本轮仅新增评估文档，未改记忆运行逻辑和生产数据；若实施 P0，从可选 schema 字段、索引列、范围过滤和近重复抑制开始。

**关联项目**：`claude-memo`（前身）。

---

## 9. 2026-11-18：Kimi Work 自动召回接线

- 新增 `bin/kimi-recall-hook.mjs`：调用现有 `recall-hook.mjs --agent kimi`，只把 `hookSpecificOutput.additionalContext` 转成 Kimi `UserPromptSubmit` 能注入的纯文本；异常、超时和非零退出均静默放行。原有召回脚本未改。
- 已在 Kimi Work 使用的 `config.toml` 中注册一条 `UserPromptSubmit`，`timeout = 10`，命令使用 Node 与适配器的绝对路径（写入前先做本地备份）。
- 已验证：TOML 解析、适配器 `node --check`、配置里的原始命令实际召回并输出纯文本、非法 JSON 输入退出 0 且无输出。宿主自动触发仍需新开会话确认；若新会话未触发，再重启 Kimi Work。
- **范围只含自动召回（截至 2026-11-18）**。没有注册 `Stop`：当时 `DEFAULT_SCRIBES` 只有 claude / codex / dsh（现已扩展至含 antigravity 的四家），Kimi Work 的 `wire.jsonl` 尚无解析器，因此 Kimi 会话的自动经验提取、自动交接点和飞轮确认都还没有实现。手动 `memo recall` / `memo add --agent kimi` 可用。

---

## 10. 2026-12-11 / 12-12：Antigravity 原生全链路接入与仓库收尾

- **钩子桥接**：新增 `bin/antigravity-hook.mjs`（`--event PreInvocation` 首轮召回转严格 protojson `injectSteps`，后续工具循环直出 `{}`；`--event Stop` 正常回合结束拉起 `auto.mjs --agent antigravity` 并回 `{"decision":""}`）。
- **转录解析与多通道支持**：`lib/edits.mjs`、`lib/chain.mjs`、`lib/scribe.mjs`、`lib/handoff.mjs` 补齐 Antigravity 转录文件解析、修改历史回源、经验提取 + 异族审核、仓库交接点自动推断与飞轮防伪确认；`ui/app.js` / `ui/app.css` 增加 `antigravity` 标识点。
- **验收**：新增 `scripts/acceptance-antigravity.mjs`（7/7 通过）；复跑 `scripts/acceptance-core.mjs`（20/20）全部通过。
- **工作区整理（2026-12-12）**：上述改动已合入 `master`。

---

## 11. 2026-12-15：OpenCode v2 接入与 Web UI 三栏工作台重构

- **OpenCode v2 SQLite WAL 全链路接入**：
  - 新增 `lib/opencode-db.mjs`，以 SQLite 只读 + WAL 安全快照方式读取 `~/.local/share/opencode/opencode.db`，避免与活跃 OpenCode 进程锁冲突。
  - 接通 `lib/edits.mjs`、`lib/chain.mjs`、`lib/scribe.mjs`、`lib/handoff.mjs` 与 Web UI 标识，包含前缀 SHA-256 校验、流式正文回退到所属用户轮次起点、部分 v2 schema 严检与出库前双重脱敏。
  - 验收：`scripts/acceptance-opencode.mjs` 19/19 通过，并完成跨厂商只读复核。
- **Web UI「Swiss Archival Workbench」重构**：
  - 重构 `ui/index.html`、`ui/app.css`、`ui/app.js`、`ui/i18n.js`：视口锁定三栏工作台布局（精简导航栏 + 检索列表 + 固定详情/编辑面板），零新增依赖，严格保留原 CSP 与纯文本安全边界。
  - 新增浅色 / 深色双主题（Porcelain & Graphite / Obsidian Studio）与手动切换开关（含 `localStorage` 持久化与 WCAG AA ≥ 4.5:1 对比度校准），新增 `/` 聚焦搜索、`↑`/`↓` 与 `j`/`k` 列表导航、`Esc` 关闭编辑表单等快捷键。
  - 验收：`scripts/acceptance-ui.mjs` 53/53 通过，全仓库 12 套验收套件 287/287 项全部通过，多视图与暗黑/移动端真实浏览器巡检 0 报错，并完成跨厂商只读复核。
