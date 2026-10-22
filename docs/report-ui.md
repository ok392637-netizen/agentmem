# memo ui 实现报告

## 设计质疑

1. **历史回源与安全 8 冲突。** 原 CLI 的 --diff 通常读取库外会话。按安全承诺执行：UI 保留索引摘要，只读 AGENTMEM_HOME 内来源的脱敏改动，库外明确显示“内容不可读”；CLI 不变。
2. **原 writer 锁只适合短命进程。** 常驻 UI 不能持有到退出。增加释放能力，人工审核仍拿同一把锁，finally 释放；CLI 生命周期不变。
3. **“一次性令牌”实际是本次启动的会话令牌。** API 会重复使用它。按设计每次启动生成 256 位随机值、清 fragment、只留内存；刷新后需要重新打开启动地址，不改为持久登录。
4. **样稿不能直接当页面。** 模板、内联代码和本地模拟撤销不符合安全及写语义；只采用视觉、文案和交互方向，写成功后重读服务端。
5. **普通浏览不必加载模型。** 空查询直接读取同一日志的快照并分页，搜索才走原混合检索；大库的扫描成本仍是观察项。

## 实现与偏离

- memo ui [--port N] [--no-open]：Node http，默认 7777，绑定 127.0.0.1，占用即退出，默认打开系统浏览器。
- 原生 ui/index.html、app.css、app.js：记忆、交接点、待审、在线、修改历史五页；搜索、类型/agent 筛选、50 条分页、详情、增改忘、撤销、人工审核、撞车、空/加载/错误状态、窄屏和深色模式。
- 编辑先追加新 id、edited-from 标签，再墓碑旧 id；恢复追加新 id、restored-from 标签。审核者 human，驳回理由由服务端要求。没有 shell 调 CLI 来解析打印文本。
- 默认 human 仅适用于 UI；原 CLI 缺身份拒绝保留。帮助文本新增 UI 一行，现有命令行为保持。
- 安全 8 优先产生的可见限制：库外历史无 diff；UI 模型缓存固定库内，覆盖只收安全 HF 名称，拒绝本地路径与路径型故障注入。固定程序、依赖和静态资源仍按设计从安装目录加载。
- 没有改写设计的安全承诺或最终写入状态；撤销通过追加记录完成。

## 拆出的共用函数

| 能力 | 函数与调用者 |
|---|---|
| 新增/忘记 | lib/memo.mjs：addMemory、forgetMemory，供 CLI add/forget 和 UI 编辑/恢复/撤销调用 |
| 搜索/墓碑 | recallMemories 供 CLI recall 和 UI 搜索；forgottenIds 供 CLI facts 和 UI 快照共用归约 |
| 交接点 | selectFacts、handoffCoverage，供 CLI recall --facts 和 UI 选仓库/覆盖说明 |
| 在线 | readPresence、overlaps，从原 CLI 导出，CLI who 与 UI 共用 |
| 待审读取 | lib/scribe.mjs：candidateFiles、readCandidate，CLI pending 与 UI listCandidates 共用 |
| 审核提交 | commitReviewedCandidate，CLI review 与 UI reviewCandidate 共用；先提交、回读再删候选，同一 writer 锁 |
| 历史 | lib/chain.mjs 新增 queryHistory，与原命令共用 selectHistory 和 showDiff；UI 固定脱敏、限制回源 |
| 新组合能力 | lib/memory-data.mjs 提供原 CLI 没有的分页/详情/编辑/恢复组合，底层调用上述共用函数及原 appendVerified |

## 九条安全约束对应断言

编号均见 [acceptance-ui.mjs](../scripts/acceptance-ui.mjs)。

| 条款 | 断言 |
|---|---|
| 1 只监听 127.0.0.1 | S1 启动地址、真实 ::1 TCP 拒绝、占用端口退出；实现显式绑定 IPv4 loopback |
| 2 随机令牌/API 验证/清 fragment | S2 全部读写路由无/错令牌 401、同长/异长错误值、定长比较检查、静态页开放、清 fragment、重启换令牌 |
| 3 Host | S3 原始 HTTP 请求发送错误 Host/端口，均 403 |
| 4 POST/JSON/Origin/无 CORS | S4 全部写接口 GET 405、非 JSON 415、跨源 403，无 CORS 许可 |
| 5 文本渲染 | S5 HTML/脚本正文 JSON 原样返回，扫描全部 UI JS 的 HTML 解析接口；另有浏览器脚本未执行断言 |
| 6 CSP 等头 | S6 精确比对 CSP、nosniff、no-referrer，检查无内联脚本/样式 |
| 7 历史脱敏/无 raw | S7 对照 CLI 默认 diff，秘密标记不可见，raw=1 返回 400 |
| 8 数据目录/路径 | S8 原始及编码 .. 路径 404；库外来源不回源；排队中换 junction 两请求均 403；绝对模型路径与 11 个伪 HF 名拒绝；相对 HOME 可用且库外链接仍 403 |
| 9 无正文审计 | S9 六种操作 14 次请求对应 14 行时间/操作/id，含锁忙失败，不含正文 |

W1–W9 用日志和 CLI recall/facts/pending 交叉核对写操作；W8 证明锁忙不吞候选、释放后连续审核。R1–R5 核对分页、搜索排序、在线、交接点、历史。

## 先红后绿

- 新脚本首先在未实现 UI 的原 CLI 上运行：exit 1，未知命令 ui，0/1。入口失败使后续依赖服务的用例无法执行，没有声称它们当时已单独运行。
- 异步目录链接和绝对模型路径：修复前 31/33；排队请求实际读到库外合成正文。修复后两个请求均 403、无库外正文。
- 模型规则：收紧前 36/45，11 个上游非法值有 9 个仍能启动；收紧后全部拒绝。
- 相对 HOME：修复前 45/46、GET 403；修复后 GET 200，库外链接仍 403。
- 原始输出：[ui-acceptance-red.txt](ui-acceptance-red.txt)。浏览器展示与页码也先红后绿：[红灯](ui-browser-red.json)、[展示绿灯](ui-browser-green.json)、[操作绿灯](ui-browser-functional.json)。

## 七套验收

全部数据使用 fs.mkdtempSync 临时 AGENTMEM_HOME，没有在真实库起服务。旧脚本不改，使用临时 homedir 预加载器隔离默认来源及模型缓存，见 [隔离说明](ui-validation-environment.md)。

| 套件 | 最后非空行（原样） |
|---|---|
| core | `=== 20/20 通过 ===` |
| history | `=== 15/15 通过 ===` |
| chain | `=== 25/25 通过 ===` |
| detach | `=== 5/5 通过 ===` |
| scribe | `测试数据目录（未删，可查看）：<temp-dir>/agentmem-scribe`；汇总 `=== 72/72 通过 ===` |
| handoff | `=== 31/31 通过 ===` |
| ui | `UI 验收：46/46 通过。` |

- 上表各套最终单套 exit 均为 0。最终整轮入口曾因 detach 首次 4/5 退出 1；保留失败日志后，仅复跑 detach 一次，5/5。不是“一次全部通过”。
- 最后共享读取提取后，仅重跑受影响的 core、scribe、handoff，均 exit 0。
- UI 验收用 CLI/UI 共用的确定性向量桩；旧验收在临时缓存实际加载嵌入/精排模型，浏览器另验证真实模型搜索。
- history H1、scribe 第 10 条原文称“真实会话”，本次实际是隔离目录的合成磁盘样本，不当成真实用户样本验证。
- 十个 JavaScript 文件 node --check、git diff --check 通过。未新增 lint/build 工具链。

## 浏览器与审核

- 已确认引证、文件对象、历史摘要、审核来源、HTML 文本渲染、fragment、新增/编辑/两种撤销、通过/驳回、真实模型搜索、焦点/光标、页码，以及 390px 深色布局。
- [桌面](ui-desktop.png)、[窄屏深色](ui-mobile-dark.png)、[响应式断言](ui-responsive-check.json)；内容全为临时夹具。
- 实际参与：当前 Codex 负责人；frontend/acceptance 两位 executor（工具配置 GPT-6 Sol）；独立 code-reviewer/architect（工具配置 GPT-6 Astra）。早期代码审核未取得完整回传后，另由未参与编写的 code-reviewer 完成冷上下文审核。
- 代码 APPROVE，未解决问题 0；架构 WATCH，已解除已复现问题导致的 BLOCK。按 code-review 技能合并规则，总建议 COMMENT。见 [审核记录](ui-review.md)。
- Claude 未调用，不宣称完成设计文档提及的 Claude 签审。

## 没做完与限制

- 本任务功能无未完成项，改动留工作区，未 commit。
- 大库性能未测量，同步扫描是观察项。
- 当前为应用层路径检查，不夸大成可抵抗同权限本地进程任意时刻换链接的 OS 沙箱；本轮已复现异步越界已关闭。
- 未测试真实用户数据，这是任务要求的隔离范围。

## 发现但未修的既有 bug

1. **CLI 自动经验 review 的 title/text 没有入库脱敏。** 原代码直接保存候选，和设计描述不完全一致。为保持 CLI 行为，未改默认值；共用提交函数增加 sanitize，仅人工 UI 批准启用。交接点原脱敏保留。
2. **detach 验收有清理采样窗口。** 旧脚本见 review 日志后立刻查 auto.running，而 bin/auto.mjs 在退出回调才删。首轮失败后文件确实随后消失，单独复跑通过；未改旧脚本或 worker。失败日志：.omx/ui-validation/detach-first-failure.log。

## 工作区约束

只改 ~/dev/agentmem-ui，未暂存/commit。package.json、package-lock.json、仓库配置和旧验收未改，无新增 npm 依赖。edits/zstdframes/redact、其他 design 文档未改，chain 原行为保持。源码未引入 BOM；原文件备份在 .omx/ui-backups/*.bak.20261021，前端备份日期 20261022。

