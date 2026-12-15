// 网页界面的双语词典与纯格式化函数；app.js 调用，验收脚本直接导入。
// 输入语言、文案键和业务数据，输出纯文本；不访问 DOM，也不保存启动令牌。
export const en = {
  'app.title': 'agentmem · Local memory',
  'app.tagline': 'Local memory',
  'nav.label': 'Main navigation',
  'nav.memories': 'Memories', 'nav.handoffs': 'Handoffs', 'nav.pending': 'Review', 'nav.presence': 'Active agents', 'nav.history': 'File history',
  'local.note': 'Local only', 'language.label': 'Language', 'language.en': 'English', 'language.zh': '中文',
  'theme.label': 'Appearance', 'theme.aria': 'Appearance: {mode}', 'theme.auto': 'Auto', 'theme.light': 'Light', 'theme.dark': 'Dark',
  'shortcut.search': 'Search', 'shortcut.navigate': 'Step',
  'handoff.sectionDone': 'Done', 'handoff.sectionPending': 'Unfinished', 'handoff.sectionNext': 'Next',
  'presence.live': 'Active', 'presence.count': '{count} active agents', 'history.count': '{count} recorded changes',
  'type.pitfall': 'Pitfall', 'type.solution': 'Solution', 'type.decision': 'Decision', 'type.progress': 'Progress', 'type.fact': 'Fact', 'type.preference': 'Preference', 'type.handoff': 'Handoff', 'type.note': 'Note',
  'common.unknown': 'Unknown', 'common.untitled': 'Untitled', 'common.noBody': '(No content)', 'common.retry': 'Retry', 'common.cancel': 'Cancel', 'common.undo': 'Undo', 'common.dismiss': 'Dismiss', 'common.loading': 'Loading…',
  'common.source': 'Source', 'common.review': 'Review', 'common.id': 'ID', 'common.repo': 'Repository', 'common.time': 'Time',
  'subtitle.memories': 'Search and organize local memory', 'subtitle.handoffs': 'Repository progress from session records', 'subtitle.pending': 'Review automatically extracted candidates', 'subtitle.presence': 'Recently active agents', 'subtitle.history': 'See changes to files and directories',
  'error.load': 'Could not load {page}', 'error.operation': 'Action failed: {message}', 'error.network': 'Could not reach the server. Check that memo ui is running and try again.', 'error.http': 'Request failed (HTTP {status}).',
  'auth.missing': 'This page has no launch token. Run memo ui again and open the new address from the terminal.',
  'auth.requestMissing': 'Missing launch token. Run memo ui again and open the new address.',
  'collision.agents': '{agents} are editing the same repository, {repo}', 'collision.join': ' and ', 'collision.separator': '; ', 'collision.warning': '{summary}. They may change the same files.', 'collision.view': 'See active agents', 'collision.title': 'Overlapping working directories', 'collision.entry': '{agents}: {cwd}',
  'memory.add': 'New memory', 'memory.count': 'Showing {count} of {total}', 'memory.search': 'Search memories', 'memory.searchHint': 'Search titles, content, or tags', 'memory.allAgents': 'All agents', 'memory.agent': 'Agent', 'memory.all': 'All', 'memory.list': 'Memory list', 'memory.detail': 'Memory details',
  'memory.empty': 'No matching memories', 'memory.emptyFilter': 'Try another search or clear the filters.', 'memory.emptyStart': 'Start with “New memory”, or add one with memo add.', 'memory.noneSelected': 'No memory selected', 'memory.selectHint': 'Select a memory to view its content and actions.',
  'memory.previous': 'Previous', 'memory.next': 'Next', 'memory.page': 'Page {page}',
  'memory.autoSource': 'Automatic: extracted from a session with {agent}', 'memory.manualSource': 'Manual: added by {agent}', 'memory.unmarked': 'Not marked', 'memory.reviewUnneeded': 'Not needed (manual entry)', 'memory.copyId': 'Copy ID', 'memory.copied': 'ID copied', 'memory.copyFailed': 'Could not copy. Select and copy the ID manually.', 'memory.edit': 'Edit', 'memory.forget': 'Forget', 'memory.mute': 'Do not auto-inject', 'memory.unmute': 'Resume auto-inject', 'memory.mutedBadge': 'Muted',
  'form.title': 'Title', 'form.body': 'Content', 'form.tags': 'Tags (comma-separated)', 'form.type': 'Type', 'form.editNote': 'Saving adds a new record and forgets the old one. Undo also adds a new record.', 'form.editNoteMuted': 'Saving adds a new record and forgets the old one. This muted memory will resume auto-injection with the new ID. Undo also adds a new record.', 'form.addNote': 'The new memory will be appended to the log.', 'form.save': 'Save changes',
  'flash.saved': 'Changes saved: {title}', 'flash.savedMuted': 'Changes saved: {title} (auto-injection resumed; undoing also creates an unmuted new ID)', 'flash.editUndone': 'Edit undone. The previous content has a new ID.', 'flash.added': 'Memory added: {title}', 'flash.addUndone': 'New memory undone.', 'flash.muted': 'Auto-injection muted.', 'flash.unmuted': 'Auto-injection resumed.', 'reason.undoAdd': 'Undo new memory',
  'forget.memory': 'Forget this memory?', 'forget.handoff': 'Forget this handoff?', 'forget.note': 'It will no longer appear in search. Undo adds the original content as a new record with a new ID.', 'forget.mutedNote': 'This memory is muted. Restoring it later creates a new ID and resumes auto-injection.', 'forget.reason': 'Reason (optional, saved in the log)', 'forget.confirm': 'Confirm forget', 'flash.forgotten': 'Forgotten.', 'flash.forgottenMuted': 'Forgotten. Restoring it later creates a new ID and resumes auto-injection.', 'flash.restored': 'Original content restored with a new ID.',
  'handoff.done': 'Done: {text}', 'handoff.pending': 'Unfinished: {text}', 'handoff.next': 'Next: {text}', 'handoff.recent': 'Repository with the latest handoff', 'handoff.list': 'Handoff list', 'handoff.empty': 'No handoffs for this repository', 'handoff.emptyHint': 'Session handoffs collected after setup appear here. Try another repository.', 'handoff.rowTitle': 'Handoff: {text}', 'handoff.detail': 'Handoff details', 'handoff.noneSelected': 'No handoff selected', 'handoff.selectHint': 'Select a handoff from the list.', 'handoff.title': 'Repository handoff', 'handoff.claim': 'The session record reports (this does not confirm what happened):', 'handoff.files': 'Files changed', 'handoff.forget': 'Forget handoff',
  'handoff.coverageSince': '(Handoff collection started on {since}; earlier sessions are not included; very short sessions, casual chats, and sessions idle for less than 2 hours have no handoff; {waiting} handoffs await review across all repositories)',
  'handoff.coverageNever': '(Handoff collection is not enabled yet; very short sessions, casual chats, and sessions idle for less than 2 hours have no handoff; {waiting} handoffs await review across all repositories)',
  'pending.list': 'Review candidate list', 'pending.empty': 'No candidates to review', 'pending.emptyHint': 'New automatically extracted lessons and handoffs will appear here for review.', 'pending.experience': 'Lessons', 'pending.handoff': 'Handoffs', 'pending.detail': 'Candidate details', 'pending.noneSelected': 'No candidate selected', 'pending.selectHint': 'Select a candidate from the list.', 'pending.title': 'Review candidate', 'pending.quotes': 'Supporting excerpts', 'pending.position': 'Session position', 'pending.approve': 'Approve', 'pending.reject': 'Reject', 'pending.reason': 'Reason for rejection (required)', 'pending.confirmReject': 'Confirm rejection', 'flash.approved': 'Approved and saved.', 'reason.undoApprove': 'Undo candidate approval', 'flash.approvalUndone': 'Approved record forgotten.', 'flash.rejected': 'Rejected and archived.',
  'presence.label': 'Active agents', 'presence.empty': 'No active agents', 'presence.emptyHint': 'Active agents appear here with their working directory, task, and last activity.', 'presence.directory': 'Directory', 'presence.task': 'Task', 'presence.activity': 'Activity', 'presence.notProvided': 'Not provided',
  'history.path': 'File or directory path', 'history.pathHint': 'Enter an absolute path', 'history.query': 'Search', 'history.label': 'File history results', 'history.empty': 'No matching file history', 'history.emptyPath': 'Check the path or try its parent directory.', 'history.emptyStart': 'Enter a file or directory path to see related changes.', 'history.unknownTool': 'Unknown tool', 'history.noContext': '(No linked request summary)', 'history.previousRequest': 'Earlier request (may be unrelated): {request}', 'history.noDiff': '(No redacted changes to display)',
  'history.status.ok': 'Tool reported success', 'history.status.error': 'Tool reported failure', 'history.status.unknown': 'Result unknown', 'history.status.exec': 'Result unknown (call nested in exec)', 'history.status.missing': 'No tool result found (result unknown)',
  'history.diff.external': 'Content unavailable (the source session is outside AGENTMEM_HOME; the UI only reads local sources)', 'history.diff.missing': '    Content unavailable (the source session is gone or the line has changed)', 'history.diff.empty': '    (No displayable arguments for this call)', 'history.diff.unparsed': '    Cannot parse the JavaScript in this exec call to display its patch',
  'history.diff.patch': '    Patch:', 'history.diff.old': '    Before:', 'history.diff.new': '    After:', 'history.diff.append': '    Appended content:', 'history.diff.content': '    Written content (previous full content unavailable):', 'history.diff.cell': '    New cell content (previous content unavailable):', 'history.diff.segment': '    Patch {number}:', 'history.diff.dynamic': '    Patch {number}: dynamically built expression cannot be resolved statically', 'history.pathUnknown': '(Unknown path)',
  'field.title': 'Title', 'field.body': 'Content', 'field.type': 'Type', 'field.reason': 'Reason', 'field.reviewReason': 'Review reason', 'field.query': 'Query', 'field.path': 'Path',
  'error.invalid_agent': 'The UI agent name is invalid.', 'error.invalid_port': 'Port must be an integer from 1 to 65535.', 'error.invalid_ui_fault': 'The UI does not accept path-based fault injection.', 'error.invalid_ui_model': 'The UI model must be a Hugging Face model identifier, not a local path.',
  'error.invalid_id': 'Invalid record ID.', 'error.invalid_string': '{name} must be text no longer than {max} characters.', 'error.invalid_tags': 'Tags must be a list of at most 100 text values.', 'error.memory_content_required': 'Enter a title or content.', 'error.request_too_large': 'Request too large. Shorten the content and try again.', 'error.invalid_json': 'The request is not valid JSON.', 'error.json_object_required': 'The request must be a JSON object.', 'error.unsupported_fields': 'The request contains unsupported fields.',
  'error.invalid_host': 'This host is not trusted.', 'error.path_not_found': 'Path not found.', 'error.static_method_not_allowed': 'Static files only accept GET requests.', 'error.invalid_token': 'The launch token is missing or invalid. Run memo ui again and open the new address.', 'error.write_method_not_allowed': 'Changes require a POST request.', 'error.invalid_origin': 'This request origin is not trusted.', 'error.json_content_type_required': 'Changes require application/json.', 'error.invalid_review_decision': 'Choose approve or reject.', 'error.reject_reason_required': 'Enter a reason for rejection.', 'error.read_method_not_allowed': 'Queries only accept GET requests.', 'error.invalid_page': 'Page number must be a positive integer.', 'error.raw_history_forbidden': 'The UI only displays redacted changes.', 'error.api_not_found': 'API endpoint not found.', 'error.data_boundary': 'A data path points outside the memory directory. Access was refused.',
  'error.memory_not_found': 'Record not found. Refresh the list.', 'error.memory_not_editable': 'This memory was forgotten or cannot be edited. Refresh the list.', 'error.memory_not_mutable': 'This memory was forgotten or cannot be muted. Refresh the list.', 'error.edit_partial_save': 'New record {id} was saved, but the old record could not be forgotten. Refresh the list to resolve this.', 'error.restore_not_forgotten': 'The original record has not been forgotten. No duplicate was created.', 'error.undo_edit_conflict': 'This record has changed. The edit cannot be undone. Refresh the list.', 'error.undo_partial_save': 'The original content was restored as {id}, but the edited record could not be forgotten. Refresh the list to resolve this.',
  'error.review_lock_busy': 'A background review is running. Try again shortly.', 'error.review_lock_unavailable': 'Could not acquire the review lock. Nothing was submitted.', 'error.review_candidate_not_found': 'The candidate was already processed or no longer exists. Refresh the list.', 'error.review_candidate_invalid': 'The candidate identity or ID is invalid. Nothing was submitted.', 'error.review_already_decided': 'This candidate already has a decision. Nothing was submitted again.', 'error.review_not_confirmed': 'Could not verify the saved record. The candidate was kept. Try again.', 'error.internal_error': 'Could not read or write data. Check the memory directory and try again.',
};

export const zh = {
  'app.title': 'agentmem · 本机记忆库', 'app.tagline': '本机记忆库', 'nav.label': '主导航',
  'nav.memories': '记忆', 'nav.handoffs': '交接点', 'nav.pending': '待审', 'nav.presence': '在线', 'nav.history': '修改历史',
  'local.note': '只在本机', 'language.label': '界面语言', 'language.en': 'English', 'language.zh': '中文',
  'theme.label': '外观主题', 'theme.aria': '外观主题：{mode}', 'theme.auto': '跟随系统', 'theme.light': '浅色', 'theme.dark': '深色',
  'shortcut.search': '搜索', 'shortcut.navigate': '切换',
  'handoff.sectionDone': '已完成', 'handoff.sectionPending': '待完成', 'handoff.sectionNext': '下一步',
  'presence.live': '在线', 'presence.count': '当前 {count} 个活跃 agent', 'history.count': '共 {count} 条修改记录',
  'type.pitfall': '踩坑', 'type.solution': '方案', 'type.decision': '决定', 'type.progress': '进展', 'type.fact': '事实', 'type.preference': '偏好', 'type.handoff': '交接点', 'type.note': '笔记',
  'common.unknown': '未知', 'common.untitled': '无标题', 'common.noBody': '（无正文）', 'common.retry': '重试', 'common.cancel': '取消', 'common.undo': '撤销', 'common.dismiss': '关闭提示', 'common.loading': '加载中…',
  'common.source': '来源', 'common.review': '审核', 'common.id': '编号', 'common.repo': '仓库', 'common.time': '时间',
  'subtitle.memories': '检索、整理本机记忆', 'subtitle.handoffs': '会话记录中的仓库进度', 'subtitle.pending': '审核自动提取的候选', 'subtitle.presence': '最近活跃的 agent', 'subtitle.history': '查看文件与目录的改动',
  'error.load': '{page}加载失败', 'error.operation': '操作失败：{message}', 'error.network': '无法连接服务，请确认 memo ui 正在运行后重试。', 'error.http': '请求失败（HTTP {status}）。',
  'auth.missing': '此页面缺少启动令牌。请重新运行 memo ui，并打开命令输出的新地址。', 'auth.requestMissing': '缺少本次启动的令牌，请重新运行 memo ui 并打开新地址。',
  'collision.agents': '{agents} 正在同一仓库 {repo} 改代码', 'collision.join': ' 和 ', 'collision.separator': '；', 'collision.warning': '{summary}，可能改到同一批文件。', 'collision.view': '去看谁在线', 'collision.title': '工作目录撞车提醒', 'collision.entry': '{agents}：{cwd}',
  'memory.add': '新建记忆', 'memory.count': '显示 {count} 条，共 {total} 条', 'memory.search': '搜索记忆', 'memory.searchHint': '按标题、正文或标签搜索', 'memory.allAgents': '全部 agent', 'memory.agent': 'Agent', 'memory.all': '全部', 'memory.list': '记忆列表', 'memory.detail': '记忆详情',
  'memory.empty': '没有符合条件的记忆', 'memory.emptyFilter': '换个说法搜索，或清除筛选。', 'memory.emptyStart': '用“新建记忆”开始，也可以通过 memo add 写入。', 'memory.noneSelected': '尚未选择记忆', 'memory.selectHint': '从左侧选择一条记忆，在这里查看全文与操作。', 'memory.previous': '上一页', 'memory.next': '下一页', 'memory.page': '第 {page} 页',
  'memory.autoSource': '自动记忆：从 {agent} 的会话里抽取', 'memory.manualSource': '手动记录：{agent} 写入', 'memory.unmarked': '未标记', 'memory.reviewUnneeded': '不需要（手动记录）', 'memory.copyId': '复制编号', 'memory.copied': '编号已复制', 'memory.copyFailed': '复制失败，请手动选择编号。', 'memory.edit': '编辑', 'memory.forget': '忘记', 'memory.mute': '不要自动注入', 'memory.unmute': '恢复自动注入', 'memory.mutedBadge': '已静音',
  'form.title': '标题', 'form.body': '正文', 'form.tags': '标签（用逗号分隔）', 'form.type': '类型', 'form.editNote': '保存会追加新记录，并忘记旧记录；撤销也会追加新记录。', 'form.editNoteMuted': '保存会追加新记录，并忘记旧记录；此记忆已静音，操作后将恢复自动注入；撤销也会追加新记录。', 'form.addNote': '新记忆会追加到日志。', 'form.save': '保存修改',
  'flash.saved': '已保存修改：{title}', 'flash.savedMuted': '已保存修改：{title}（操作后将恢复自动注入；撤销编辑也会生成未静音的新编号）', 'flash.editUndone': '已撤销编辑，旧内容以新编号恢复。', 'flash.added': '已新建记忆：{title}', 'flash.addUndone': '已撤销新建记忆。', 'flash.muted': '已静音，不再自动注入。', 'flash.unmuted': '已恢复自动注入。', 'reason.undoAdd': '撤销新建',
  'forget.memory': '忘记这条记忆？', 'forget.handoff': '忘记这条交接点？', 'forget.note': '之后将检索不到它。撤销会按原内容追加一条新记录，编号也会改变。', 'forget.mutedNote': '此记忆当前已静音；若之后恢复，将生成新编号，操作后将恢复自动注入。', 'forget.reason': '原因（可选，会记进日志）', 'forget.confirm': '确认忘记', 'flash.forgotten': '已忘记。', 'flash.forgottenMuted': '已忘记。若恢复将生成新编号，操作后将恢复自动注入。', 'flash.restored': '已按原内容恢复为新编号。',
  'handoff.done': '已做：{text}', 'handoff.pending': '没做完：{text}', 'handoff.next': '下一步：{text}', 'handoff.recent': '最近有交接点的仓库', 'handoff.list': '交接点列表', 'handoff.empty': '这个仓库没有交接点', 'handoff.emptyHint': '采集启用后产生的会话交接信息会显示在这里；可以换一个仓库查看。', 'handoff.rowTitle': '交接：{text}', 'handoff.detail': '交接点详情', 'handoff.noneSelected': '尚未选择交接点', 'handoff.selectHint': '从左侧选择一条交接点。', 'handoff.title': '仓库交接点', 'handoff.claim': '会话记录称（不等于真实发生的事）：', 'handoff.files': '动过的文件', 'handoff.forget': '忘记交接点',
  'handoff.coverageSince': '（交接点采集从 {since} 起启用，之前的会话没有；太短、判为闲聊、还没停够 2 小时的段没有交接点；全库另有 {waiting} 条交接点在等审核）',
  'handoff.coverageNever': '（交接点采集还没启用；太短、判为闲聊、还没停够 2 小时的段没有交接点；全库另有 {waiting} 条交接点在等审核）',
  'pending.list': '待审候选列表', 'pending.empty': '目前没有待审候选', 'pending.emptyHint': '自动提取新的经验或交接点后，会在这里等待人工判断。', 'pending.experience': '经验', 'pending.handoff': '交接点', 'pending.detail': '候选详情', 'pending.noneSelected': '尚未选择候选', 'pending.selectHint': '从左侧选择一条候选。', 'pending.title': '待审候选', 'pending.quotes': '引证摘段', 'pending.position': '会话位置', 'pending.approve': '通过', 'pending.reject': '驳回', 'pending.reason': '驳回理由（必填）', 'pending.confirmReject': '确认驳回', 'flash.approved': '已通过，候选已提交。', 'reason.undoApprove': '撤销待审通过', 'flash.approvalUndone': '已忘记通过后的记录。', 'flash.rejected': '已驳回，候选已留档。',
  'presence.label': '在线 agent', 'presence.empty': '目前没有在线的 agent', 'presence.emptyHint': 'agent 活跃后，会在这里显示工作目录、任务和最后活动时间。', 'presence.directory': '目录', 'presence.task': '任务', 'presence.activity': '活动', 'presence.notProvided': '未提供',
  'history.path': '文件或目录路径', 'history.pathHint': '输入完整路径', 'history.query': '查询', 'history.label': '修改历史结果', 'history.empty': '没有匹配的修改历史', 'history.emptyPath': '检查路径，或换成上级目录再试。', 'history.emptyStart': '输入一个文件或目录路径，查看相关改动。', 'history.unknownTool': '未知工具', 'history.noContext': '（没有关联的请求摘要）', 'history.previousRequest': '再往前最近的请求（更早，未必相关）：{request}', 'history.noDiff': '（没有可显示的脱敏改动）',
  'history.status.ok': '工具报告成功', 'history.status.error': '工具报告失败', 'history.status.unknown': '结果未知', 'history.status.exec': '结果未知（exec 里嵌套的调用）', 'history.status.missing': '未见工具结果（结果未知）',
  'history.diff.external': '内容不可读（原会话在 AGENTMEM_HOME 之外；UI 只访问库内来源）', 'history.diff.missing': '    内容已不可得（原会话记录不在了，或那一行已经被改过）', 'history.diff.empty': '    （这次调用没有可显示的参数）', 'history.diff.unparsed': '    这段 exec 的 JavaScript 解析不了，显示不了补丁',
  'history.diff.patch': '    补丁：', 'history.diff.old': '    旧：', 'history.diff.new': '    新：', 'history.diff.append': '    追加的内容：', 'history.diff.content': '    写入的内容（没有覆盖前的全文）：', 'history.diff.cell': '    新的单元格内容（旧内容不可得）：', 'history.diff.segment': '    第 {number} 段补丁：', 'history.diff.dynamic': '    第 {number} 段补丁：表达式是拼出来的，静态解不出来', 'history.pathUnknown': '（路径未知）',
  'field.title': '标题', 'field.body': '正文', 'field.type': '类型', 'field.reason': '原因', 'field.reviewReason': '理由', 'field.query': '查询', 'field.path': '路径',
  'error.invalid_agent': 'UI 的 agent 名无效', 'error.invalid_port': '端口须为 1 到 65535 的整数', 'error.invalid_ui_fault': 'UI 不接受路径型故障注入', 'error.invalid_ui_model': 'UI 模型必须是 Hugging Face 模型标识符，不能是本地路径',
  'error.invalid_id': '记录编号无效', 'error.invalid_string': '{name}必须是长度不超过 {max} 的文字', 'error.invalid_tags': '标签须为不超过 100 项的文字列表', 'error.memory_content_required': '请填写标题或正文', 'error.request_too_large': '请求过大，请缩短正文后重试', 'error.invalid_json': '请求不是有效的 JSON', 'error.json_object_required': '请求必须是 JSON 对象', 'error.unsupported_fields': '请求含不支持的字段',
  'error.invalid_host': 'Host 不受信任', 'error.path_not_found': '路径不存在', 'error.static_method_not_allowed': '静态文件只接受 GET', 'error.invalid_token': '令牌无效，请用终端中的启动地址重新打开', 'error.write_method_not_allowed': '写操作只接受 POST', 'error.invalid_origin': 'Origin 不受信任', 'error.json_content_type_required': '写操作须使用 application/json', 'error.invalid_review_decision': '请选择通过或驳回', 'error.reject_reason_required': '驳回理由必填', 'error.read_method_not_allowed': '查询只接受 GET', 'error.invalid_page': '页码必须是正整数', 'error.raw_history_forbidden': 'UI 只显示脱敏后的改动', 'error.api_not_found': '接口不存在', 'error.data_boundary': '数据目录含指向库外的路径，服务拒绝访问',
  'error.memory_not_found': '记录不存在，请刷新列表', 'error.memory_not_editable': '该记忆已被忘记或不是可编辑的记忆，请刷新', 'error.memory_not_mutable': '该记忆已被忘记或不是可静音的经验记忆，请刷新', 'error.edit_partial_save': '新记录 {id} 已保存，旧记录未能忘记，请刷新后处理', 'error.restore_not_forgotten': '原记录尚未忘记，未创建重复记录', 'error.undo_edit_conflict': '这条记录已经变化，无法撤销该次编辑，请刷新', 'error.undo_partial_save': '原内容已恢复为 {id}，编辑版本未能忘记，请刷新后处理',
  'error.review_lock_busy': '后台正在审，稍后再试', 'error.review_lock_unavailable': '拿不到 writer 锁，未提交', 'error.review_candidate_not_found': '候选已经处理或不存在，请刷新', 'error.review_candidate_invalid': '候选身份或编号无效，未提交', 'error.review_already_decided': '候选已有结论，未重复提交', 'error.review_not_confirmed': '写入后未能回读确认，候选保留，请重试', 'error.internal_error': '读取或写入失败，请检查数据目录后重试',
};

export const LANGUAGE_KEY = 'agentmem.language';

/** 将持久化偏好 value 限制为支持的语言；返回 en/zh，避免跟随浏览器设置。 */
export function normalizeLanguage(value) { return value === 'zh' ? 'zh' : 'en'; }

/** 从偏好存储 storage 读取语言；返回 en/zh，读取失败与非法值均使用英文。 */
export function resolveLanguage(storage) {
  try { return normalizeLanguage(storage?.getItem(LANGUAGE_KEY)); }
  catch { return 'en'; }
}

/** 用 language 选择 key 文案并填入业务参数 params；返回文本，替换函数保留参数中的美元符号。 */
export function t(key, params = {}, language = 'en') {
  const dictionary = normalizeLanguage(language) === 'zh' ? zh : en;
  const template = Object.hasOwn(dictionary, key) ? dictionary[key] : key;
  return template.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? String(params[name]) : match);
}

/** 把 language 变为浏览器格式化器使用的地区标识；返回固定地区，忽略系统语言。 */
export function locale(language) { return normalizeLanguage(language) === 'zh' ? 'zh-CN' : 'en'; }

const MAX_DATE_MS = 8.64e15;

function parseTimestamp(value) {
  let ts = NaN;
  if (typeof value === 'number') ts = value;
  else if (typeof value === 'string') {
    const raw = value.trim();
    if (/^\d+$/.test(raw)) {
      if (raw.length !== 13) return NaN;
      ts = Number(raw);
    } else {
      ts = Date.parse(raw);
    }
  } else {
    return NaN;
  }
  if (!Number.isFinite(ts) || Math.abs(ts) > MAX_DATE_MS) return NaN;
  return Number.isNaN(new Date(ts).getTime()) ? NaN : ts;
}

/** 将记录时间 value 按 language 和比对时刻 now 格式化；返回相对时间或本地日期，无效时间保持原文。 */
export function relativeTime(value, language = 'en', now = Date.now()) {
  const ts = parseTimestamp(value);
  if (!Number.isFinite(ts)) return String(value ?? '');
  const minutes = Math.floor((now - ts) / 60000);
  const rtf = new Intl.RelativeTimeFormat(locale(language), { numeric: 'auto' });
  if (Math.abs(minutes) < 1) return rtf.format(0, 'second');
  if (Math.abs(minutes) < 60) return rtf.format(-minutes, 'minute');
  if (Math.abs(minutes) < 1440) return rtf.format(-Math.trunc(minutes / 60), 'hour');
  if (Math.abs(minutes) < 10080) return rtf.format(-Math.trunc(minutes / 1440), 'day');
  return formatDate(value, language);
}

/** 按 language 显示业务时间 value；includeTime 表示采集启用时间需要时分，返回本地日期文本。 */
export function formatDate(value, language = 'en', includeTime = false) {
  const ts = parseTimestamp(value);
  if (!Number.isFinite(ts)) return String(value ?? '');
  return new Intl.DateTimeFormat(locale(language), { year: 'numeric', month: 'short', day: 'numeric', ...(includeTime ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}) }).format(ts);
}

/** 将历史展示 value 中的服务端固定标签按 language 翻译；只匹配四格缩进元信息，不改六格缩进的用户补丁正文。 */
export function historyText(value, language = 'en') {
  const keys = Object.keys(zh).filter((key) => key.startsWith('history.status.') || key.startsWith('history.diff.'));
  return String(value ?? '').split('\n').map((line) => {
    const exact = keys.find((key) => !zh[key].includes('{') && zh[key] === line);
    if (exact) return t(exact, {}, language);
    for (const key of ['history.diff.segment', 'history.diff.dynamic']) {
      const [start, end] = zh[key].split('{number}');
      if (line.startsWith(start) && line.endsWith(end)) {
        const number = line.slice(start.length, line.length - end.length);
        if (/^\d+$/.test(number)) return t(key, { number }, language);
      }
    }
    return line;
  }).join('\n');
}
