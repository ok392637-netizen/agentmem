// 令牌只留在本页内存；重开服务后旧页面不会误用过期地址。
const launchToken = new URLSearchParams(location.hash.slice(1)).get('t');
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
const byId = (id) => document.getElementById(id);
const TYPE_NAMES = { pitfall: '踩坑', solution: '方案', decision: '决定', progress: '进展', fact: '事实', preference: '偏好' };
const PAGE_NAMES = { memories: '记忆', handoffs: '交接点', pending: '待审', presence: '在线', history: '修改历史' };
const state = { page: 'memories', q: '', type: '', agent: '', pageNum: 1, repo: '', historyPath: '', selectedId: '', mode: '', flash: null, cache: {}, busy: false, generation: 0 };
let searchTimer;

function el(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined && content !== null) node.textContent = String(content);
  return node;
}
function put(parent, ...children) { for (const child of children) if (child) parent.append(child); return parent; }
function clear(node) { node.replaceChildren(); return node; }
function button(label, action, className = 'button') {
  const node = el('button', className, label);
  node.type = 'button'; node.addEventListener('click', action); return node;
}
function span(text, className = '') { return el('span', className, text); }
function field(label, value, change, opts = {}) {
  const wrap = el('label', `field ${opts.className || ''}`);
  put(wrap, span(label));
  const input = el(opts.multiline ? 'textarea' : 'input');
  if (!opts.multiline) input.type = opts.type || 'text';
  input.value = value == null ? '' : String(value);
  if (opts.placeholder) input.placeholder = opts.placeholder;
  if (opts.required) input.required = true;
  if (opts.maxLength) input.maxLength = opts.maxLength;
  input.addEventListener(opts.event || 'input', () => change(input.value));
  put(wrap, input); return { wrap, input };
}
function select(label, choices, selected, change) {
  const wrap = el('label', 'field inline'); put(wrap, span(label));
  const input = el('select');
  for (const [value, text] of choices) {
    const option = el('option', '', text); option.value = value; option.selected = value === selected; input.append(option);
  }
  input.addEventListener('change', () => change(input.value)); put(wrap, input); return wrap;
}
function text(value) { return value == null ? '' : String(value); }
function pathTail(value) { return text(value).split(/[\\/]/).filter(Boolean).at(-1) || ''; }
function relative(value) {
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return text(value);
  const minutes = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  if (minutes < 10080) return `${Math.floor(minutes / 1440)} 天前`;
  return new Date(ts).toLocaleDateString('zh-CN');
}
function agentNode(agent) {
  const name = text(agent) || '未知';
  const box = el('span', 'agent');
  put(box, el('span', `agent-dot ${['claude', 'codex', 'dsh', 'kimi'].includes(name.toLowerCase()) ? name.toLowerCase() : 'other'}`), span(name));
  return box;
}
function metadata(entries) {
  const dl = el('dl', 'metadata');
  for (const [key, value, mono] of entries) put(dl, el('dt', '', key), el('dd', mono ? 'mono' : '', value));
  return dl;
}
function skeleton() {
  const box = el('div', 'list-panel skeleton');
  for (let i = 0; i < 9; i++) box.append(el('span'));
  return box;
}
function message(title, body, retry, className = 'empty-box') {
  const box = el('div', className); put(box, el('strong', '', title), el('p', '', body));
  if (retry) box.append(button('重试', retry)); return box;
}
function showError(where, error, retry) {
  clear(byId('workspace')).append(message(`${where}加载失败`, error.message || String(error), retry, 'error-box wide-panel'));
}
function setFlash(label, undo) {
  state.flash = { label, undo }; const host = clear(byId('flash')); host.hidden = false;
  put(host, span(label));
  if (undo) host.append(button('撤销', async () => { await perform(undo.path, undo.body, undo.after); }, 'button'));
  host.append(button('关闭提示', () => { state.flash = null; host.hidden = true; }, 'button'));
}
async function api(path, body) {
  if (!launchToken) throw new Error('缺少本次启动的令牌，请重新运行 memo ui 并打开新地址。');
  const headers = { 'X-Agentmem-Token': launchToken };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
async function perform(path, body, after) {
  if (state.busy) return;
  state.busy = true;
  try {
    const result = await api(path, body);
    await refresh();
    if (after) after(result);
    const render = { memories: renderMemories, handoffs: renderHandoffs, pending: renderPending, presence: renderPresence, history: renderHistory }[state.page];
    if (state.cache[state.page]) render(state.cache[state.page]);
  } catch (error) { setFlash(`操作失败：${error.message}`, null); }
  finally { state.busy = false; }
}
function changePage(page) {
  clearTimeout(searchTimer);
  state.page = page; state.selectedId = ''; state.mode = '';
  for (const nav of byId('nav-items').querySelectorAll('button[data-page]')) {
    if (nav.dataset.page === page) nav.setAttribute('aria-current', 'page'); else nav.removeAttribute('aria-current');
  }
  refresh();
}
function renderChrome() {
  byId('page-title').textContent = PAGE_NAMES[state.page];
  const host = clear(byId('toolbar-actions'));
  const subtitles = { memories: '检索、整理本机记忆', handoffs: '会话记录中的仓库进度', pending: '审核自动提取的候选', presence: '最近活跃的 agent', history: '查看文件与目录的改动' };
  byId('page-subtitle').textContent = subtitles[state.page];
  if (state.page === 'memories') host.append(button('新建记忆', () => { state.selectedId = ''; state.mode = 'add'; renderMemories(state.cache.memories || { items: [] }); }, 'button-primary'));
}
async function refresh() {
  const generation = ++state.generation;
  renderChrome();
  // 搜索等待模型时仍保留输入框；响应回来后也恢复光标，才能连续用键盘输入。
  if (state.page !== 'memories' || !byId('memory-query')) clear(byId('controls'));
  clear(byId('workspace')).append(skeleton());
  if (!launchToken) {
    byId('auth-warning').hidden = false;
    byId('auth-warning').textContent = '此页面缺少启动令牌。请重新运行 memo ui，并打开命令输出的新地址。';
    clear(byId('workspace')); return;
  }
  byId('auth-warning').hidden = true;
  const page = state.page;
  let path = { memories: '/api/memories', handoffs: '/api/handoffs', pending: '/api/pending', presence: '/api/presence', history: '/api/history' }[page];
  const params = new URLSearchParams();
  if (page === 'memories') { if (state.q) params.set('q', state.q); if (state.type) params.set('type', state.type); if (state.agent) params.set('agent', state.agent); params.set('page', String(state.pageNum)); }
  if (page === 'handoffs' && state.repo) params.set('repo', state.repo);
  if (page === 'history' && state.historyPath) params.set('path', state.historyPath);
  if (page === 'history' && !state.historyPath) { state.cache.history = { items: [] }; renderHistory(state.cache.history); return; }
  if (params.size) path += `?${params}`;
  try {
    const data = await api(path);
    if (generation !== state.generation) return;
    state.cache[page] = data;
    clear(byId('workspace'));
    ({ memories: renderMemories, handoffs: renderHandoffs, pending: renderPending, presence: renderPresence, history: renderHistory })[page](data);
    if (page !== 'presence') updatePresence();
    if (page !== 'pending') updatePendingCount();
  } catch (error) { if (generation === state.generation) showError(PAGE_NAMES[page], error, refresh); }
}
async function updatePresence() {
  try {
    const data = await api('/api/presence'); state.cache.presence = data;
    byId('presence-count').textContent = String((data.items || []).length);
    renderCollision(data);
  } catch { /* 辅助提示失败不覆盖当前页，在线页仍有独立重试。 */ }
}
async function updatePendingCount() {
  try { const data = await api('/api/pending'); byId('pending-count').textContent = String((data.items || []).length); }
  catch { /* 导航数字不是当前页的读取结果。 */ }
}
function renderCollision(data) {
  const host = clear(byId('collision'));
  const collisions = data.collisions || [];
  host.hidden = !collisions.length || state.page !== 'memories';
  if (host.hidden) return;
  const summary = collisions.map((c) => `${(c.agents || []).join(' 和 ')} 正在同一仓库 ${pathTail(c.cwd)} 改代码`).join('；');
  put(host, span(`${summary}，可能改到同一批文件。`), button('去看谁在线', () => changePage('presence')));
}
function selected(items) { return items.find((item) => text(item.id) === state.selectedId) || items[0] || null; }
function memoryRow(item, active, onClick) {
  const row = button('', onClick, 'list-row'); row.setAttribute('aria-current', active ? 'true' : 'false');
  const main = el('span', 'row-main');
  const meta = el('span', 'row-meta');
  put(meta, agentNode(item.agent), span(pathTail(item.cwd || item.repo)), span(relative(item.ts), 'mono'));
  put(main, span(item.title || item.text?.slice(0, 60) || '无标题', 'row-title'), meta);
  put(row, span(TYPE_NAMES[item.type] || (item.type === 'handoff' ? '交接点' : item.type) || '记忆', 'badge'), main);
  return row;
}
function renderMemories(data) {
  const items = data.items || [];
  if (Number.isSafeInteger(data.page) && data.page > 0) state.pageNum = data.page;
  const focused = document.activeElement === byId('memory-query');
  const cursor = focused ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  byId('memory-count').textContent = String(data.total ?? items.length);
  byId('page-subtitle').textContent = `显示 ${items.length} 条，共 ${data.total ?? items.length} 条`;
  const controls = clear(byId('controls'));
  const search = field('搜索记忆', state.q, (value) => {
    state.q = value; state.pageNum = 1;
    clearTimeout(searchTimer); searchTimer = setTimeout(refresh, 300);
  }, { className: 'search', placeholder: '按标题、正文或标签搜索' });
  search.input.id = 'memory-query';
  const agentChoices = [['', '全部 agent'], ...(data.agents || []).map((a) => [text(a), text(a)])];
  put(controls, search.wrap, select('Agent', agentChoices, state.agent, (value) => { state.agent = value; state.pageNum = 1; refresh(); }));
  const chips = el('div', 'chips');
  for (const [value, label] of [['', '全部'], ...Object.entries(TYPE_NAMES)]) {
    const count = value ? (data.counts?.[value] ?? 0) : (data.total ?? items.length);
    const chip = button(`${label} ${count}`, () => { state.type = value; state.pageNum = 1; refresh(); }, 'chip');
    chip.setAttribute('aria-pressed', state.type === value ? 'true' : 'false'); chips.append(chip);
  }
  controls.append(chips);
  const list = el('section', 'list-panel'); list.setAttribute('aria-label', '记忆列表');
  if (!items.length) list.append(message('没有符合条件的记忆', state.q || state.type || state.agent ? '换个说法搜索，或清除筛选。' : '用“新建记忆”开始，也可以通过 memo add 写入。', () => { state.q = ''; state.type = ''; state.agent = ''; state.pageNum = 1; refresh(); }));
  else {
    const chosen = selected(items);
    if (!state.selectedId || !items.some((item) => text(item.id) === state.selectedId)) state.selectedId = text(chosen.id);
    for (const item of items) list.append(memoryRow(item, text(item.id) === state.selectedId, () => { state.selectedId = text(item.id); state.mode = ''; renderMemories(data); }));
  }
  if (!state.q && (data.total || 0) > (data.pageSize || 50)) {
    const pager = el('div', 'pager');
    const prev = button('上一页', () => { state.pageNum--; refresh(); }); prev.disabled = state.pageNum <= 1;
    const next = button('下一页', () => { state.pageNum++; refresh(); }); next.disabled = state.pageNum * (data.pageSize || 50) >= data.total;
    put(pager, prev, span(`第 ${state.pageNum} 页`), next); list.append(pager);
  }
  const detail = el('aside', 'detail-panel'); detail.setAttribute('aria-label', '记忆详情');
  if (state.mode === 'add') renderMemoryForm(detail, null);
  else if (items.length) renderMemoryDetail(detail, selected(items));
  else detail.append(message('尚未选择记忆', '从左侧选择一条记忆，在这里查看全文与操作。'));
  put(clear(byId('workspace')), list, detail);
  if (focused) { search.input.focus(); search.input.setSelectionRange(...cursor); }
}
function renderMemoryDetail(host, item) {
  put(host, el('h2', '', item.title || '无标题'));
  const meta = el('div', 'detail-meta');
  put(meta, span(TYPE_NAMES[item.type] || item.type, 'badge'), agentNode(item.agent), span(pathTail(item.cwd || item.repo)), span(relative(item.ts), 'mono'));
  put(host, meta);
  if (state.mode === 'edit') { renderMemoryForm(host, item); return; }
  if (state.mode === 'forget') { renderForgetForm(host, item); return; }
  put(host, el('p', 'detail-body', item.text || '（无正文）'));
  const tags = el('div', 'tags'); for (const tag of item.tags || []) tags.append(span(tag, 'tag')); host.append(tags);
  const auto = (item.tags || []).includes('auto');
  const reviewer = item.reviewedBy || (item.tags || []).find((tag) => tag.startsWith('ok:'))?.slice(3);
  put(host, metadata([['来源', auto ? `自动记忆：从 ${item.agent} 的会话里抽取` : `手动记录：${item.agent} 写入`], ['审核', reviewer || (auto ? '未标记' : '不需要（手动记录）')], ['编号', item.id, true]]));
  const actions = el('div', 'button-row');
  put(actions, button('复制编号', () => navigator.clipboard.writeText(text(item.id)).then(() => setFlash('编号已复制', null)).catch(() => setFlash('复制失败，请手动选择编号。', null))), button('编辑', () => { state.mode = 'edit'; renderMemories(state.cache.memories); }), button('忘记', () => { state.mode = 'forget'; renderMemories(state.cache.memories); }, 'button subtle-danger'));
  host.append(actions);
}
function renderMemoryForm(host, item) {
  const form = el('form', 'form');
  const title = field('标题', item?.title || '', () => {}, { required: true, maxLength: 500 });
  const body = field('正文', item?.text || '', () => {}, { multiline: true });
  const tags = field('标签（用逗号分隔）', (item?.tags || []).join(', '), () => {});
  const choices = Object.entries(TYPE_NAMES).map(([value, label]) => [value, label]);
  if (item?.type && !TYPE_NAMES[item.type]) choices.push([item.type, item.type]);
  const type = select('类型', choices, item?.type || 'fact', () => {});
  put(form, title.wrap, body.wrap, tags.wrap, type, el('p', 'form-note', item ? '保存会追加新记录，并忘记旧记录；撤销也会追加新记录。' : '新记忆会追加到日志。'));
  const actions = el('div', 'button-row');
  put(actions, button(item ? '保存修改' : '新建记忆', () => form.requestSubmit(), 'button-primary'), button('取消', () => { state.mode = ''; renderMemories(state.cache.memories); }));
  form.append(actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const fields = { title: title.input.value, text: body.input.value, type: type.querySelector('select').value, tags: tags.input.value.split(',').map((part) => part.trim()).filter(Boolean) };
    const oldId = item?.id;
    perform(item ? '/api/edit' : '/api/add', item ? { id: oldId, ...fields } : fields, (result) => {
      state.mode = ''; state.selectedId = text(result.record?.id); renderMemories(state.cache.memories);
      if (item) setFlash(`已保存修改：${fields.title}`, { path: '/api/undo-edit', body: { id: result.record?.id, previousId: result.previousId || oldId }, after: (undo) => { state.selectedId = text(undo.record?.id); setFlash('已撤销编辑，旧内容以新编号恢复。', null); } });
      else setFlash(`已新建记忆：${fields.title}`, { path: '/api/forget', body: { id: result.record?.id, reason: '撤销新建' }, after: () => setFlash('已撤销新建记忆。', null) });
    });
  });
  host.append(form);
}
function renderForgetForm(host, item) {
  const box = el('div', 'danger-box');
  put(box, el('strong', '', `忘记这条${state.page === 'handoffs' ? '交接点' : '记忆'}？`), el('p', '', '之后将检索不到它。撤销会按原内容追加一条新记录，编号也会改变。'));
  const reason = field('原因（可选，会记进日志）', '', () => {}); box.append(reason.wrap);
  const actions = el('div', 'button-row');
  put(actions, button('确认忘记', () => perform('/api/forget', { id: item.id, reason: reason.input.value }, () => {
    state.mode = ''; state.selectedId = '';
    setFlash('已忘记。', { path: '/api/restore', body: { id: item.id }, after: (result) => { state.selectedId = text(result.record?.id); setFlash('已按原内容恢复为新编号。', null); } });
  }), 'button-danger'), button('取消', () => { state.mode = ''; (state.page === 'handoffs' ? renderHandoffs : renderMemories)(state.cache[state.page]); }));
  box.append(actions); host.append(box);
}
function handoffText(item) { return [item.done && `已做：${item.done}`, (item.pending || item.open) && `没做完：${item.pending || item.open}`, item.next && `下一步：${item.next}`].filter(Boolean).join('\n\n') || item.text || '（无正文）'; }
function fileText(file) {
  if (typeof file === 'string') return file;
  return [file?.path, ...(file?.ops || [])].filter(Boolean).join(' · ');
}
function renderHandoffs(data) {
  const controls = clear(byId('controls'));
  const repos = data.repos || [];
  if (!state.repo && data.repo) state.repo = data.repo;
  controls.append(select('仓库', [['', '最近有交接点的仓库'], ...repos.map((repo) => [text(repo), text(repo)])], state.repo, (value) => { state.repo = value; state.selectedId = ''; refresh(); }));
  const items = data.items || []; const list = el('section', 'list-panel'); list.setAttribute('aria-label', '交接点列表');
  if (!items.length) list.append(message('这个仓库没有交接点', '采集启用后产生的会话交接信息会显示在这里；可以换一个仓库查看。'));
  else { const current = selected(items); if (!items.some((item) => text(item.id) === state.selectedId)) state.selectedId = text(current.id);
    for (const item of items) list.append(memoryRow({ ...item, type: 'handoff', title: item.title || `交接：${text(item.done).slice(0, 40)}` }, text(item.id) === state.selectedId, () => { state.selectedId = text(item.id); state.mode = ''; renderHandoffs(data); })); }
  const detail = el('aside', 'detail-panel'); detail.setAttribute('aria-label', '交接点详情');
  const item = selected(items);
  if (!item) detail.append(message('尚未选择交接点', '从左侧选择一条交接点。'));
  else {
    put(detail, el('h2', '', item.title || '仓库交接点'), el('p', 'muted', '会话记录称（不等于真实发生的事）：'), el('p', 'detail-body', handoffText(item)));
    if (item.files?.length) put(detail, el('h3', '', '动过的文件'), el('p', 'detail-body mono', item.files.map(fileText).join('\n')));
    detail.append(metadata([['仓库', item.repo || item.cwd, true], ['时间', relative(item.ts)], ['编号', item.id, true]]));
    if (state.mode === 'forget') renderForgetForm(detail, item);
    else detail.append(button('忘记交接点', () => { state.mode = 'forget'; renderHandoffs(data); }, 'button subtle-danger'));
  }
  put(clear(byId('workspace')), list, detail);
  const coverage = data.coverage || {};
  const note = el('p', 'coverage', coverage.text || (coverage.since ? `采集从 ${coverage.since} 启用；此前会话可能没有交接点。` : '交接点采集启用前的会话不会补录。'));
  detail.append(note);
}
function pendingBody(item) { return item.text || [item.title, item.done && `已做：${item.done}`, (item.pending || item.open) && `没做完：${item.pending || item.open}`, item.next && `下一步：${item.next}`].filter(Boolean).join('\n'); }
function renderPending(data) {
  const items = data.items || []; byId('pending-count').textContent = String(items.length);
  const list = el('section', 'list-panel'); list.setAttribute('aria-label', '待审候选列表');
  if (!items.length) list.append(message('目前没有待审候选', '自动提取新的经验或交接点后，会在这里等待人工判断。'));
  else {
    const current = selected(items); if (!items.some((item) => text(item.id) === state.selectedId)) state.selectedId = text(current.id);
    for (const [kind, label] of [['experience', '经验'], ['handoff', '交接点']]) {
      const group = items.filter((item) => item.kind === kind);
      if (!group.length) continue; list.append(el('div', 'group-heading', `${label} · ${group.length}`));
      for (const item of group) list.append(memoryRow({ ...item, type: kind === 'handoff' ? 'handoff' : item.type || 'fact', title: item.title || pendingBody(item).slice(0, 50) }, text(item.id) === state.selectedId, () => { state.selectedId = text(item.id); state.mode = ''; renderPending(data); }));
    }
  }
  const detail = el('aside', 'detail-panel'); detail.setAttribute('aria-label', '候选详情');
  const item = selected(items);
  if (!item) detail.append(message('尚未选择候选', '从左侧选择一条候选。'));
  else {
    put(detail, el('h2', '', item.title || '待审候选'), el('p', 'detail-body', pendingBody(item)));
    const quotes = Array.isArray(item.quotes) ? item.quotes.join('\n\n') : '';
    if (quotes || item.excerpt) put(detail, el('h3', '', '引证摘段'), el('p', 'detail-body', quotes || item.excerpt));
    detail.append(metadata([['来源', item.sourceFile || item.source || item.session || '', true], ['会话位置', Array.isArray(item.window) ? item.window.join('–') : item.window || item.position || '', true], ['编号', item.id, true]]));
    const actions = el('div', 'button-row');
    actions.append(button('通过', () => perform('/api/review', { id: item.id, decision: 'approve' }, (result) => {
      const id = result.record?.id;
      setFlash('已通过，候选已提交。', id ? { path: '/api/forget', body: { id, reason: '撤销待审通过' }, after: () => setFlash('已忘记通过后的记录。', null) } : null);
    }), 'button-primary'));
    actions.append(button('驳回', () => { state.mode = 'reject'; renderPending(data); }, 'button subtle-danger')); detail.append(actions);
    if (state.mode === 'reject') {
      const reason = field('驳回理由（必填）', '', () => {}, { required: true });
      const form = el('form', 'form');
      put(form, reason.wrap, button('确认驳回', () => form.requestSubmit(), 'button-danger'), button('取消', () => { state.mode = ''; renderPending(data); }));
      form.addEventListener('submit', (event) => { event.preventDefault(); if (reason.input.value.trim()) perform('/api/review', { id: item.id, decision: 'reject', reason: reason.input.value.trim() }, () => { state.mode = ''; setFlash('已驳回，候选已留档。', null); }); });
      detail.append(form);
    }
  }
  put(clear(byId('workspace')), list, detail);
}
function renderPresence(data) {
  byId('presence-count').textContent = String((data.items || []).length); byId('collision').hidden = true;
  const panel = el('section', 'wide-panel'); panel.setAttribute('aria-label', '在线 agent');
  if (!data.items?.length) panel.append(message('目前没有在线的 agent', 'agent 活跃后，会在这里显示工作目录、任务和最后活动时间。'));
  else for (const item of data.items) {
    const entry = el('div', 'history-entry');
    put(entry, agentNode(item.agent), metadata([['目录', item.cwd, true], ['任务', item.task || '未提供'], ['活动', relative(item.ts)]]));
    panel.append(entry);
  }
  if (data.collisions?.length) {
    const box = el('div', 'collision');
    box.append(el('strong', '', '工作目录撞车提醒'));
    for (const c of data.collisions) box.append(el('p', '', `${(c.agents || []).join(' 和 ')}：${c.cwd}`));
    panel.prepend(box);
  }
  clear(byId('workspace')).append(panel);
}
function renderHistory(data) {
  const controls = clear(byId('controls'));
  const path = field('文件或目录路径', state.historyPath, (value) => { state.historyPath = value; }, { className: 'search', placeholder: '输入完整路径' });
  path.input.addEventListener('keydown', (event) => { if (event.key === 'Enter') refresh(); });
  put(controls, path.wrap, button('查询', refresh, 'button-primary'));
  const panel = el('section', 'list-panel'); panel.setAttribute('aria-label', '修改历史结果');
  if (!data.items?.length) panel.append(message('没有匹配的修改历史', state.historyPath ? '检查路径，或换成上级目录再试。' : '输入一个文件或目录路径，查看相关改动。'));
  else for (const item of data.items) {
    const details = el('details', 'history-entry');
    const summary = el('summary');
    put(summary, el('strong', '', `${item.agent || '未知'} · ${item.tool || '未知工具'}`), span(item.statusText || item.status || '未知'), span(` · ${relative(item.ts)}`, 'mono'));
    const context = typeof item.context === 'string' ? item.context : item.context?.snippet;
    const request = typeof item.request === 'string' ? item.request : item.request?.snippet;
    put(details, summary, el('p', 'detail-body', context || '（没有关联的请求摘要）'));
    if (request) details.append(el('p', 'detail-body muted', `再往前最近的请求（更早，未必相关）：${request}`));
    if (item.files?.length) details.append(el('p', 'mono muted', item.files.join(' · ')));
    details.append(el('pre', 'history-diff', item.diff || '（没有可显示的脱敏改动）'));
    panel.append(details);
  }
  clear(byId('workspace')).append(panel);
}

byId('local-address').textContent = location.host;
for (const nav of byId('nav-items').querySelectorAll('button[data-page]')) nav.addEventListener('click', () => changePage(nav.dataset.page));
refresh();
