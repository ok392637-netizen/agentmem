// 网页交互入口；index.html 加载，调用 i18n 纯函数和本机 /api 接口。
// 令牌和未提交草稿只留在本页内存；服务数据与输入先进入页面状态，再由文本节点渲染为当前语言。
import { en, t as translate, resolveLanguage, normalizeLanguage, LANGUAGE_KEY, relativeTime, formatDate, historyText } from './i18n.js';
let language = 'en';
try { language = resolveLanguage(localStorage); } catch { /* 坑：访问存储对象本身也可能被浏览器拒绝。 */ }
/** 以文案键 key 和插值参数 params 取当前语言文本；返回纯字符串，语言取自本次模块加载的偏好。 */
const t = (key, params) => translate(key, params, language);
/** 生成记忆类型到当前语言名称的映射；返回用于筛选与表单的纯文本表。 */
const typeNames = () => Object.fromEntries(['pitfall', 'solution', 'decision', 'progress', 'fact', 'preference'].map((type) => [type, t('type.' + type)]));
/** 把页面标识 page 翻成当前语言导航名；返回页面标题及错误定位共用的文本。 */
const pageName = (page) => t('nav.' + page);
const launchToken = new URLSearchParams(location.hash.slice(1)).get('t');
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
/** 按固定元素编号 id 取页面节点；返回节点，集中入口便于看清动态区域。 */
const byId = (id) => document.getElementById(id);
const state = { page: 'memories', q: '', type: '', agent: '', pageNum: 1, repo: '', historyPath: '', selectedId: '', mode: '', flash: null, cache: {}, busy: false, generation: 0, drafts: new Map(), views: new Map() };
let searchTimer;

/** 以所属页面 page、操作 mode 和目标记录 id 构造草稿键；返回无歧义键，避免不同表单互相覆盖。 */
function draftKey(page, mode, id) { return JSON.stringify([page, mode, text(id)]); }
/** 为操作 mode、原记录 item 和字段初值 values 取得内存草稿；返回含原记录快照的草稿，重绘不重新取初值。 */
function formDraft(mode, item, values) {
  const id = text(item?.id), key = draftKey(state.page, mode, id);
  if (!state.drafts.has(key)) state.drafts.set(key, { key, page: state.page, mode, id, item, values });
  return state.drafts.get(key);
}
/** 丢弃已成功提交或取消的 draft；无返回值，只关闭对应页面的同一表单，避免异步回包关闭别页草稿。 */
function discardDraft(draft) {
  if (state.drafts.get(draft.key) !== draft) return;
  state.drafts.delete(draft.key);
  const view = state.page === draft.page ? state : state.views.get(draft.page);
  if (view?.mode === draft.mode && (draft.mode === 'add' || view.selectedId === draft.id)) view.mode = '';
}
/** 将 host 中当前 draft 的输入与按钮按提交状态禁用；无返回值，只锁该草稿，防止成功回包清除提交后新输入。 */
function lockDraft(host, draft) {
  for (const input of host.querySelectorAll('input, textarea, select, button')) input.disabled = !!draft.submitting;
}
/** 提交内存草稿 draft 对应的 path/body，after 接收成功结果；返回完成承诺，失败后解锁原稿，重绘仍遵守该稿的锁。 */
async function submitDraft(draft, path, body, after) {
  if (state.busy || draft.submitting) return;
  draft.submitting = true;
  try { repaint(); await perform(path, body, after); }
  finally { draft.submitting = false; repaint(); }
}
/** 重绘当前加载态；无参数和返回值，已打开的表单从内存恢复，首次加载仍显示骨架。 */
function renderLoading() {
  if (state.mode === 'add' || state.drafts.has(draftKey(state.page, state.mode, state.selectedId))) {
    ({ memories: renderMemories, handoffs: renderHandoffs, pending: renderPending })[state.page](state.cache[state.page] || { items: [] });
  } else clear(byId('workspace')).append(skeleton());
}

/** 创建标签为 tag 的元素，className 是语义样式，content 是不可信纯文本；返回节点，文字只走 textContent。 */
function el(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined && content !== null) node.textContent = String(content);
  return node;
}
/** 将非空子节点 children 依次放入宿主 parent；返回宿主，保留链式构造且不做字符串解析。 */
function put(parent, ...children) { for (const child of children) if (child) parent.append(child); return parent; }
/** 清空动态区域 node；返回同一节点，便于立即追加新视图。 */
function clear(node) { node.replaceChildren(); return node; }
/** 创建按钮：label 是纯文本，action 是点击处理，className 决定视觉类型；返回可键盘操作的按钮。 */
function button(label, action, className = 'button') {
  const node = el('button', className, label);
  node.type = 'button'; node.addEventListener('click', action); return node;
}
/** 创建显示纯文本 text 的 span，className 是附加样式；返回节点。 */
function span(text, className = '') { return el('span', className, text); }
/** 创建带标签字段：label/value 是业务显示与初值，change 接收当前输入，opts 配置占位、必填和多行；返回标签与输入节点。 */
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
/** 创建原生选择框：choices 是值与文本对，selected 是当前值，change 接收新值；返回带标签的容器。 */
function select(label, choices, selected, change) {
  const wrap = el('label', 'field inline'); put(wrap, span(label));
  const input = el('select');
  for (const [value, text] of choices) {
    const option = el('option', '', text); option.value = value; option.selected = value === selected; input.append(option);
  }
  input.addEventListener('change', () => change(input.value)); put(wrap, input); return wrap;
}
/** 将业务值 value 归一为空串或字符串；返回展示前的基础纯文本。 */
function text(value) { return value == null ? '' : String(value); }
/** 从路径 value 取最后一段作为项目名；返回不泄露完整路径的短文本。 */
function pathTail(value) { return text(value).split(/[\\/]/).filter(Boolean).at(-1) || ''; }
/** 将记录时间 value 按当前语言格式化；返回相对时间或本地日期。 */
function relative(value) { return relativeTime(value, language); }
/** 渲染 agent 名称与固定色点；agent 是记录作者，返回文字与颜色都不丢语义的节点。 */
function agentNode(agent) {
  const name = text(agent) || t('common.unknown');
  const box = el('span', 'agent');
  put(box, el('span', `agent-dot ${['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'opencode'].includes(name.toLowerCase()) ? name.toLowerCase() : 'other'}`), span(name));
  return box;
}
/** 把业务元信息 entries 构造成定义列表；每项含名称、值、是否等宽，返回详情区节点。 */
function metadata(entries) {
  const dl = el('dl', 'metadata');
  for (const [key, value, mono] of entries) put(dl, el('dt', '', key), el('dd', mono ? 'mono' : '', value));
  return dl;
}
/** 创建加载骨架；无业务参数，返回带可访问加载标签的占位节点，避免转圈造成闪动。 */
function skeleton() {
  const box = el('div', 'list-panel skeleton'); box.setAttribute('role', 'status'); box.setAttribute('aria-label', t('common.loading'));
  for (let i = 0; i < 9; i++) box.append(el('span'));
  return box;
}
/** 创建状态消息：title/body 为纯文本说明，retry 是可选重试处理，className 选择空或错样式；返回状态节点。 */
function message(title, body, retry, className = 'empty-box') {
  const box = el('div', className); put(box, el('strong', '', title), el('p', '', body));
  if (retry) box.append(button(t('common.retry'), retry)); return box;
}
/** 在 where 页面显示 error 的本地化原因，retry 负责恢复；无返回值，直接替换工作区。 */
function showError(where, error, retry) {
  clear(byId('workspace')).append(message(t('error.load', { page: pageName(where) }), errorText(error), retry, 'error-box wide-panel'));
}
/** 将 API 错误 error 转为当前语言文本；返回稳定 code 的翻译，未知 code 才回退兼容原文。 */
function errorText(error) {
  if (error.code && Object.hasOwn(en, 'error.' + error.code)) {
    const params = { ...error.params };
    if (params.field) params.name = t('field.' + params.field);
    return t('error.' + error.code, params);
  }
  if (error.key) return t(error.key);
  return error.serverMessage || error.message || String(error);
}
/** 记录提示文案键 key、插值 params 和可选撤销动作 undo；无返回值，状态可随语言重新翻译。 */
function setFlash(key, undo, params = {}) {
  state.flash = { key, params, undo }; renderFlash();
}
/** 按当前语言重绘 flash 状态；无参数和返回值，撤销与关闭按钮使用真实 button。 */
function renderFlash() {
  const host = clear(byId('flash')); host.hidden = !state.flash;
  if (!state.flash) return;
  const { key, params, undo } = state.flash;
  put(host, span(t(key, params.error ? { message: errorText(params.error) } : params)));
  if (undo) host.append(button(t('common.undo'), async () => { await perform(undo.path, undo.body, undo.after); }, 'button'));
  host.append(button(t('common.dismiss'), () => { state.flash = null; host.hidden = true; }, 'button'));
}
/** 请求同源接口 path；body 存在表示写操作，返回 JSON 数据，并把网络和服务错误统一成可翻译对象。 */
async function api(path, body) {
  if (!launchToken) throw Object.assign(new Error(), { key: 'auth.requestMissing' });
  const headers = { 'X-Agentmem-Token': launchToken };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try { response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); }
  catch { throw Object.assign(new Error(), { key: 'error.network' }); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(t('error.http', { status: response.status })), { code: data.code, params: data.params, serverMessage: data.error });
  return data;
}
/** 执行写请求 path/body，after 在成功后更新本地选择；返回 Promise，统一刷新并按当前页重绘。 */
async function perform(path, body, after) {
  if (state.busy) return;
  state.busy = true;
  try {
    const result = await api(path, body);
    await refresh();
    if (after) after(result);
    const render = { memories: renderMemories, handoffs: renderHandoffs, pending: renderPending, presence: renderPresence, history: renderHistory }[state.page];
    if (state.cache[state.page]) render(state.cache[state.page]);
  } catch (error) { setFlash('error.operation', null, { error }); }
  finally { state.busy = false; }
}
/** 切换到页面 page；无返回值，保存并恢复各页的选择与表单模式，让返回旧页能继续输入。 */
function changePage(page) {
  clearTimeout(searchTimer);
  state.views.set(state.page, { selectedId: state.selectedId, mode: state.mode });
  state.page = page;
  const view = state.views.get(page);
  state.selectedId = view?.selectedId || ''; state.mode = view?.mode || '';
  for (const nav of byId('nav-items').querySelectorAll('button[data-page]')) {
    if (nav.dataset.page === page) nav.setAttribute('aria-current', 'page'); else nav.removeAttribute('aria-current');
  }
  refresh();
}
/** 重绘页面标题、副标题与主操作；无参数和返回值，文案均来自当前词典。 */
function renderChrome() {
  byId('page-title').textContent = pageName(state.page);
  const host = clear(byId('toolbar-actions'));
  byId('page-subtitle').textContent = t('subtitle.' + state.page);
  if (state.page === 'memories') host.append(button(t('memory.add'), () => { state.selectedId = ''; state.mode = 'add'; renderMemories(state.cache.memories || { items: [] }); }, 'button-primary'));
}
/** 读取当前页和筛选条件对应数据；返回 Promise，成功渲染，失败保留可重试状态。 */
async function refresh() {
  const generation = ++state.generation;
  state.loading = true; state.loadError = null;
  renderChrome();
  // 搜索等待模型时仍保留输入框；响应回来后也恢复光标，才能连续用键盘输入。
  if (state.page !== 'memories' || !byId('memory-query')) clear(byId('controls'));
  renderLoading();
  if (!launchToken) {
    byId('auth-warning').hidden = false;
    byId('auth-warning').textContent = t('auth.missing');
    state.loading = false; clear(byId('workspace')); return;
  }
  byId('auth-warning').hidden = true;
  const page = state.page;
  let path = { memories: '/api/memories', handoffs: '/api/handoffs', pending: '/api/pending', presence: '/api/presence', history: '/api/history' }[page];
  const params = new URLSearchParams();
  if (page === 'memories') { if (state.q) params.set('q', state.q); if (state.type) params.set('type', state.type); if (state.agent) params.set('agent', state.agent); params.set('page', String(state.pageNum)); }
  if (page === 'handoffs' && state.repo) params.set('repo', state.repo);
  if (page === 'history' && state.historyPath) params.set('path', state.historyPath);
  if (page === 'history' && !state.historyPath) { state.loading = false; state.cache.history = { items: [] }; renderHistory(state.cache.history); return; }
  if (params.size) path += `?${params}`;
  try {
    const data = await api(path);
    if (generation !== state.generation) return;
    if (page === 'memories' && Number.isSafeInteger(data.page) && data.page > 0) state.pageNum = data.page;
    state.loading = false; state.cache[page] = data;
    clear(byId('workspace'));
    ({ memories: renderMemories, handoffs: renderHandoffs, pending: renderPending, presence: renderPresence, history: renderHistory })[page](data);
    if (page !== 'presence') updatePresence();
    if (page !== 'pending') updatePendingCount();
  } catch (error) { if (generation === state.generation) { state.loading = false; state.loadError = error; showError(page, error, refresh); } }
}
/** 辅助刷新在线人数和撞车条；返回 Promise，失败不覆盖当前页。 */
async function updatePresence() {
  try {
    const data = await api('/api/presence'); state.cache.presence = data;
    byId('presence-count').textContent = String((data.items || []).length);
    renderCollision(data);
  } catch { /* 辅助提示失败不覆盖当前页，在线页仍有独立重试。 */ }
}
/** 辅助刷新待审数量；返回 Promise，仅供导航徽标使用。 */
async function updatePendingCount() {
  try { const data = await api('/api/pending'); byId('pending-count').textContent = String((data.items || []).length); }
  catch { /* 导航数字不是当前页的读取结果。 */ }
}
/** 根据在线数据 data 显示撞车提醒；无返回值，仓库只显示末段且 agent 组合用当前语言连接。 */
function renderCollision(data) {
  const host = clear(byId('collision'));
  const collisions = data.collisions || [];
  host.hidden = !collisions.length || state.page !== 'memories';
  if (host.hidden) return;
  const summary = collisions.map((c) => t('collision.agents', { agents: (c.agents || []).join(t('collision.join')), repo: pathTail(c.cwd) })).join(t('collision.separator'));
  put(host, span(t('collision.warning', { summary })), button(t('collision.view'), () => changePage('presence')));
}
/** 从列表 items 中按 state 选择当前项；返回记录，活动草稿的原记录优先于首项，避免查询变化把输入绑到另一条记录。 */
function selected(items) { return items.find((item) => text(item.id) === state.selectedId) || state.drafts.get(draftKey(state.page, state.mode, state.selectedId))?.item || items[0] || null; }
/** 构造列表按钮：item 是记录，active 表示选中，onClick 处理选择；返回整行文本节点。 */
function memoryRow(item, active, onClick) {
  const row = button('', onClick, 'list-row'); row.setAttribute('aria-current', active ? 'true' : 'false');
  const main = el('span', 'row-main');
  const meta = el('span', 'row-meta');
  put(meta, agentNode(item.agent), span(pathTail(item.cwd || item.repo)), span(relative(item.ts), 'mono'));
  put(main, span(item.title || item.text?.slice(0, 60) || t('common.untitled'), 'row-title'), meta);
  put(row, span(Object.hasOwn(en, 'type.' + item.type) ? t('type.' + item.type) : item.type || t('nav.memories'), 'badge'), main);
  return row;
}
/** 渲染搜索、agent 与类型筛选：data 提供选项和计数；无返回值，加载中切语言也可重绘。 */
function renderMemoryControls(data) {
  const items = data.items || [];
  const controls = clear(byId('controls'));
  const search = field(t('memory.search'), state.q, (value) => {
    state.q = value; state.pageNum = 1;
    clearTimeout(searchTimer); searchTimer = setTimeout(refresh, 300);
  }, { className: 'search', placeholder: t('memory.searchHint') });
  search.input.id = 'memory-query';
  const agentChoices = [['', t('memory.allAgents')], ...(data.agents || []).map((a) => [text(a), text(a)])];
  put(controls, search.wrap, select(t('memory.agent'), agentChoices, state.agent, (value) => { state.agent = value; state.pageNum = 1; refresh(); }));
  const chips = el('div', 'chips');
  for (const [value, label] of [['', t('memory.all')], ...Object.entries(typeNames())]) {
    const count = value ? (data.counts?.[value] ?? 0) : (data.total ?? items.length);
    const chip = button(`${label} ${count}`, () => { state.type = value; state.pageNum = 1; refresh(); }, 'chip');
    chip.setAttribute('aria-pressed', state.type === value ? 'true' : 'false'); chips.append(chip);
  }
  controls.append(chips);
}
/** 渲染记忆列表与详情：data 是本页 API 结果；无返回值，保留搜索焦点和选中项。 */
function renderMemories(data) {
  const items = data.items || [];
  const focused = document.activeElement === byId('memory-query');
  const cursor = focused ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  byId('memory-count').textContent = String(data.total ?? items.length);
  byId('page-subtitle').textContent = t('memory.count', { count: items.length, total: data.total ?? items.length });
  renderMemoryControls(data);
  const search = { input: byId('memory-query') };
  const list = el('section', 'list-panel'); list.setAttribute('aria-label', t('memory.list'));
  if (!items.length) list.append(message(t('memory.empty'), state.q || state.type || state.agent ? t('memory.emptyFilter') : t('memory.emptyStart'), () => { state.q = ''; state.type = ''; state.agent = ''; state.pageNum = 1; refresh(); }));
  else {
    const chosen = selected(items);
    if (!state.selectedId || !items.some((item) => text(item.id) === state.selectedId)) state.selectedId = text(chosen.id);
    for (const item of items) list.append(memoryRow(item, text(item.id) === state.selectedId, () => { state.selectedId = text(item.id); state.mode = ''; renderMemories(data); }));
  }
  if (!state.q && (data.total || 0) > (data.pageSize || 50)) {
    const pager = el('div', 'pager');
    const prev = button(t('memory.previous'), () => { state.pageNum--; refresh(); }); prev.disabled = state.pageNum <= 1;
    const next = button(t('memory.next'), () => { state.pageNum++; refresh(); }); next.disabled = state.pageNum * (data.pageSize || 50) >= data.total;
    put(pager, prev, span(t('memory.page', { page: state.pageNum })), next); list.append(pager);
  }
  const detail = el('aside', 'detail-panel'); detail.setAttribute('aria-label', t('memory.detail'));
  if (state.mode === 'add') renderMemoryForm(detail, null);
  else if (selected(items)) renderMemoryDetail(detail, selected(items));
  else detail.append(message(t('memory.noneSelected'), t('memory.selectHint')));
  put(clear(byId('workspace')), list, detail);
  if (focused) { search.input.focus(); search.input.setSelectionRange(...cursor); }
}
/** 在 host 中显示或编辑同类记录 item；无返回值，来源、审核与操作均按当前词典。 */
function renderMemoryDetail(host, item) {
  put(host, el('h2', '', item.title || t('common.untitled')));
  const meta = el('div', 'detail-meta');
  put(meta, span(Object.hasOwn(en, 'type.' + item.type) ? t('type.' + item.type) : item.type, 'badge'), agentNode(item.agent), span(pathTail(item.cwd || item.repo)), span(relative(item.ts), 'mono'));
  put(host, meta);
  if (state.mode === 'edit') { renderMemoryForm(host, item); return; }
  if (state.mode === 'forget') { renderForgetForm(host, item); return; }
  put(host, el('p', 'detail-body', item.text || t('common.noBody')));
  const tags = el('div', 'tags'); for (const tag of item.tags || []) tags.append(span(tag, 'tag')); host.append(tags);
  const auto = (item.tags || []).includes('auto');
  const reviewer = item.reviewedBy || (item.tags || []).find((tag) => tag.startsWith('ok:'))?.slice(3);
  put(host, metadata([[t('common.source'), auto ? t('memory.autoSource', { agent: item.agent }) : t('memory.manualSource', { agent: item.agent })], [t('common.review'), reviewer || (auto ? t('memory.unmarked') : t('memory.reviewUnneeded'))], [t('common.id'), item.id, true]]));
  const actions = el('div', 'button-row');
  put(actions, button(t('memory.copyId'), () => navigator.clipboard.writeText(text(item.id)).then(() => setFlash('memory.copied', null)).catch(() => setFlash('memory.copyFailed', null))), button(t('memory.edit'), () => { state.mode = 'edit'; renderMemories(state.cache.memories); }), button(t('memory.forget'), () => { state.mode = 'forget'; renderMemories(state.cache.memories); }, 'button subtle-danger'));
  host.append(actions);
}
/** 在 host 中构造新增或编辑表单；item 为空表示新增，无返回值，字段以内存草稿为准，成功或取消才丢弃。 */
function renderMemoryForm(host, item) {
  const draft = formDraft(item ? 'edit' : 'add', item, { title: item?.title || '', text: item?.text || '', tags: (item?.tags || []).join(', '), type: item?.type || 'fact' });
  const form = el('form', 'form');
  const title = field(t('form.title'), draft.values.title, (value) => { draft.values.title = value; }, { required: true, maxLength: 500 });
  const body = field(t('form.body'), draft.values.text, (value) => { draft.values.text = value; }, { multiline: true });
  const tags = field(t('form.tags'), draft.values.tags, (value) => { draft.values.tags = value; });
  const choices = Object.entries(typeNames()).map(([value, label]) => [value, label]);
  if (item?.type && !typeNames()[item.type]) choices.push([item.type, Object.hasOwn(en, 'type.' + item.type) ? t('type.' + item.type) : item.type]);
  const type = select(t('form.type'), choices, draft.values.type, (value) => { draft.values.type = value; });
  put(form, title.wrap, body.wrap, tags.wrap, type, el('p', 'form-note', item ? t('form.editNote') : t('form.addNote')));
  const actions = el('div', 'button-row');
  put(actions, button(item ? t('form.save') : t('memory.add'), () => form.requestSubmit(), 'button-primary'), button(t('common.cancel'), () => { discardDraft(draft); renderMemories(state.cache.memories || { items: [] }); }));
  form.append(actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const fields = { title: title.input.value, text: body.input.value, type: type.querySelector('select').value, tags: tags.input.value.split(',').map((part) => part.trim()).filter(Boolean) };
    const oldId = item?.id;
    submitDraft(draft, item ? '/api/edit' : '/api/add', item ? { id: oldId, ...fields } : fields, (result) => {
      discardDraft(draft);
      const view = state.page === 'memories' ? state : state.views.get('memories');
      if (view && !view.mode) view.selectedId = text(result.record?.id);
      if (item) setFlash('flash.saved', { path: '/api/undo-edit', body: { id: result.record?.id, previousId: result.previousId || oldId }, after: (undo) => { state.selectedId = text(undo.record?.id); setFlash('flash.editUndone', null); } }, { title: fields.title });
      else setFlash('flash.added', { path: '/api/forget', body: { id: result.record?.id, reason: t('reason.undoAdd') }, after: () => setFlash('flash.addUndone', null) }, { title: fields.title });
    });
  });
  lockDraft(form, draft); host.append(form);
}
/** 在 host 中展开忘记确认；item 是目标记录，无返回值，原因会作为追加日志的一部分。 */
function renderForgetForm(host, item) {
  const draft = formDraft('forget', item, { reason: '' });
  const box = el('div', 'danger-box');
  put(box, el('strong', '', t(state.page === 'handoffs' ? 'forget.handoff' : 'forget.memory')), el('p', '', t('forget.note')));
  const reason = field(t('forget.reason'), draft.values.reason, (value) => { draft.values.reason = value; }); box.append(reason.wrap);
  const actions = el('div', 'button-row');
  put(actions, button(t('forget.confirm'), () => submitDraft(draft, '/api/forget', { id: item.id, reason: reason.input.value }, () => {
    discardDraft(draft);
    setFlash('flash.forgotten', { path: '/api/restore', body: { id: item.id }, after: (result) => { state.selectedId = text(result.record?.id); setFlash('flash.restored', null); } });
  }), 'button-danger'), button(t('common.cancel'), () => { discardDraft(draft); (state.page === 'handoffs' ? renderHandoffs : renderMemories)(state.cache[state.page]); }));
  box.append(actions); lockDraft(box, draft); host.append(box);
}
/** 将交接记录 item 的已做、未完成和下一步组合成正文；返回保留原始业务内容的纯文本。 */
function handoffText(item) { return [item.done && t('handoff.done', { text: item.done }), (item.pending || item.open) && t('handoff.pending', { text: item.pending || item.open }), item.next && t('handoff.next', { text: item.next })].filter(Boolean).join('\n\n') || item.text || t('common.noBody'); }
/** 将文件操作 file 转为显示文本；返回路径与操作摘要，不生成链接。 */
function fileText(file) {
  if (typeof file === 'string') return file;
  return [file?.path, ...(file?.ops || [])].filter(Boolean).join(' · ');
}
/** 渲染仓库选择、交接列表和详情：data 是交接 API 结果；无返回值。 */
function renderHandoffs(data) {
  const controls = clear(byId('controls'));
  const repos = data.repos || [];
  if (!state.repo && data.repo) state.repo = data.repo;
  controls.append(select(t('common.repo'), [['', t('handoff.recent')], ...repos.map((repo) => [text(repo), text(repo)])], state.repo, (value) => { state.repo = value; state.selectedId = ''; refresh(); }));
  const items = data.items || []; const list = el('section', 'list-panel'); list.setAttribute('aria-label', t('handoff.list'));
  if (!items.length) list.append(message(t('handoff.empty'), t('handoff.emptyHint')));
  else { const current = selected(items); if (!items.some((item) => text(item.id) === state.selectedId)) state.selectedId = text(current.id);
    for (const item of items) list.append(memoryRow({ ...item, type: 'handoff', title: item.title || t('handoff.rowTitle', { text: text(item.done).slice(0, 40) }) }, text(item.id) === state.selectedId, () => { state.selectedId = text(item.id); state.mode = ''; renderHandoffs(data); })); }
  const detail = el('aside', 'detail-panel'); detail.setAttribute('aria-label', t('handoff.detail'));
  const item = selected(items);
  if (!item) detail.append(message(t('handoff.noneSelected'), t('handoff.selectHint')));
  else {
    put(detail, el('h2', '', item.title || t('handoff.title')), el('p', 'muted', t('handoff.claim')), el('p', 'detail-body', handoffText(item)));
    if (item.files?.length) put(detail, el('h3', '', t('handoff.files')), el('p', 'detail-body mono', item.files.map(fileText).join('\n')));
    detail.append(metadata([[t('common.repo'), item.repo || item.cwd, true], [t('common.time'), relative(item.ts)], [t('common.id'), item.id, true]]));
    if (state.mode === 'forget') renderForgetForm(detail, item);
    else detail.append(button(t('handoff.forget'), () => { state.mode = 'forget'; renderHandoffs(data); }, 'button subtle-danger'));
  }
  put(clear(byId('workspace')), list, detail);
  const coverage = data.coverage || {};
  const note = el('p', 'coverage', t(coverage.since ? 'handoff.coverageSince' : 'handoff.coverageNever', { since: formatDate(coverage.since, language, true), waiting: coverage.waiting || 0 }));
  detail.append(note);
}
/** 组合待审候选 item 的正文；返回纯文本，优先使用候选原文以免改写模型结论。 */
function pendingBody(item) { return item.text || [item.title, item.done && t('handoff.done', { text: item.done }), (item.pending || item.open) && t('handoff.pending', { text: item.pending || item.open }), item.next && t('handoff.next', { text: item.next })].filter(Boolean).join('\n'); }
/** 渲染经验和交接点两组候选及审核操作：data 是待审 API 结果；无返回值。 */
function renderPending(data) {
  const items = data.items || []; byId('pending-count').textContent = String(items.length);
  const list = el('section', 'list-panel'); list.setAttribute('aria-label', t('pending.list'));
  if (!items.length) list.append(message(t('pending.empty'), t('pending.emptyHint')));
  else {
    const current = selected(items); if (!items.some((item) => text(item.id) === state.selectedId)) state.selectedId = text(current.id);
    for (const [kind, label] of [['experience', t('pending.experience')], ['handoff', t('nav.handoffs')]]) {
      const group = items.filter((item) => item.kind === kind);
      if (!group.length) continue; list.append(el('div', 'group-heading', `${label} · ${group.length}`));
      for (const item of group) list.append(memoryRow({ ...item, type: kind === 'handoff' ? 'handoff' : item.type || 'fact', title: item.title || pendingBody(item).slice(0, 50) }, text(item.id) === state.selectedId, () => { state.selectedId = text(item.id); state.mode = ''; renderPending(data); }));
    }
  }
  const detail = el('aside', 'detail-panel'); detail.setAttribute('aria-label', t('pending.detail'));
  const item = selected(items);
  if (!item) detail.append(message(t('pending.noneSelected'), t('pending.selectHint')));
  else {
    put(detail, el('h2', '', item.title || t('pending.title')), el('p', 'detail-body', pendingBody(item)));
    const quotes = Array.isArray(item.quotes) ? item.quotes.join('\n\n') : '';
    if (quotes || item.excerpt) put(detail, el('h3', '', t('pending.quotes')), el('p', 'detail-body', quotes || item.excerpt));
    detail.append(metadata([[t('common.source'), item.sourceFile || item.source || item.session || '', true], [t('pending.position'), Array.isArray(item.window) ? item.window.join('–') : item.window || item.position || '', true], [t('common.id'), item.id, true]]));
    const actions = el('div', 'button-row');
    actions.append(button(t('pending.approve'), () => perform('/api/review', { id: item.id, decision: 'approve' }, (result) => {
      const id = result.record?.id;
      const draft = state.drafts.get(draftKey('pending', 'reject', item.id));
      if (draft) discardDraft(draft);
      setFlash('flash.approved', id ? { path: '/api/forget', body: { id, reason: t('reason.undoApprove') }, after: () => setFlash('flash.approvalUndone', null) } : null);
    }), 'button-primary'));
    actions.append(button(t('pending.reject'), () => { state.mode = 'reject'; renderPending(data); }, 'button subtle-danger')); detail.append(actions);
    if (state.mode === 'reject') {
      const draft = formDraft('reject', item, { reason: '' });
      const reason = field(t('pending.reason'), draft.values.reason, (value) => { draft.values.reason = value; }, { required: true });
      const form = el('form', 'form');
      put(form, reason.wrap, button(t('pending.confirmReject'), () => form.requestSubmit(), 'button-danger'), button(t('common.cancel'), () => { discardDraft(draft); renderPending(data); }));
      form.addEventListener('submit', (event) => { event.preventDefault(); if (reason.input.value.trim()) submitDraft(draft, '/api/review', { id: item.id, decision: 'reject', reason: reason.input.value.trim() }, () => { discardDraft(draft); setFlash('flash.rejected', null); }); });
      lockDraft(form, draft); detail.append(form);
    }
  }
  put(clear(byId('workspace')), list, detail);
}
/** 渲染在线 agent 与目录撞车：data 是在线 API 结果；无返回值，路径只当文字。 */
function renderPresence(data) {
  byId('presence-count').textContent = String((data.items || []).length); byId('collision').hidden = true;
  const panel = el('section', 'wide-panel'); panel.setAttribute('aria-label', t('presence.label'));
  if (!data.items?.length) panel.append(message(t('presence.empty'), t('presence.emptyHint')));
  else for (const item of data.items) {
    const entry = el('div', 'history-entry');
    put(entry, agentNode(item.agent), metadata([[t('presence.directory'), item.cwd, true], [t('presence.task'), item.task || t('presence.notProvided')], [t('presence.activity'), relative(item.ts)]]));
    panel.append(entry);
  }
  if (data.collisions?.length) {
    const box = el('div', 'collision');
    box.append(el('strong', '', t('collision.title')));
    for (const c of data.collisions) box.append(el('p', '', t('collision.entry', { agents: (c.agents || []).join(t('collision.join')), cwd: c.cwd })));
    panel.prepend(box);
  }
  clear(byId('workspace')).append(panel);
}
/** 渲染脱敏历史条目 data；无返回值，固定服务端标签按词典翻译且补丁正文保持原样。 */
function renderHistory(data) {
  const controls = clear(byId('controls'));
  const path = field(t('history.path'), state.historyPath, (value) => { state.historyPath = value; }, { className: 'search', placeholder: t('history.pathHint') });
  path.input.addEventListener('keydown', (event) => { if (event.key === 'Enter') refresh(); });
  put(controls, path.wrap, button(t('history.query'), refresh, 'button-primary'));
  const panel = el('section', 'list-panel'); panel.setAttribute('aria-label', t('history.label'));
  if (!data.items?.length) panel.append(message(t('history.empty'), state.historyPath ? t('history.emptyPath') : t('history.emptyStart')));
  else for (const item of data.items) {
    const details = el('details', 'history-entry');
    const summary = el('summary');
    put(summary, el('strong', '', `${item.agent || t('common.unknown')} · ${item.tool || t('history.unknownTool')}`), span(historyText(item.statusText, language) || t(Object.hasOwn(en, 'history.status.' + item.status) ? 'history.status.' + item.status : 'common.unknown')), span(` · ${relative(item.ts)}`, 'mono'));
    const context = typeof item.context === 'string' ? item.context : item.context?.snippet;
    const request = typeof item.request === 'string' ? item.request : item.request?.snippet;
    put(details, summary, el('p', 'detail-body', context || t('history.noContext')));
    if (request) details.append(el('p', 'detail-body muted', t('history.previousRequest', { request })));
    if (item.fileEntries?.length || item.files?.length) details.append(el('p', 'mono muted', item.fileEntries ? item.fileEntries.map((entry) => entry.op + ' ' + (entry.path ?? t('history.pathUnknown')) + (entry.moveTo ? ' → ' + entry.moveTo : '')).join(' · ') : item.files.join(' · ')));
    details.append(el('pre', 'history-diff', historyText(item.diff, language) || t('history.noDiff')));
    panel.append(details);
  }
  clear(byId('workspace')).append(panel);
}

/** 按当前语言更新 html lang、静态文本标题和纯文本 aria-label；无参数和返回值。 */
function renderStatic() {
  document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
  for (const node of document.querySelectorAll('[data-i18n-aria]')) node.setAttribute('aria-label', t(node.dataset.i18nAria));
  byId('language').value = language;
}
/** 就地重绘当前页面而不重新请求；无参数和返回值，保留页面与选择状态。 */
function repaint() {
  renderStatic(); renderChrome(); renderFlash();
  if (!launchToken) { byId('auth-warning').textContent = t('auth.missing'); return; }
  if (state.cache.presence) renderCollision(state.cache.presence);
  if (state.page === 'memories' && (state.loading || state.loadError)) renderMemoryControls(state.cache.memories || { items: [] });
  if (state.loadError) { showError(state.page, state.loadError, refresh); return; }
  if (state.loading) { renderLoading(); return; }
  const data = state.cache[state.page];
  if (data) ({ memories: renderMemories, handoffs: renderHandoffs, pending: renderPending, presence: renderPresence, history: renderHistory })[state.page](data);
}
/** 切换语言 value 并尽力持久化；无返回值，同时保留表单草稿和展开状态。 */
function changeLanguage(value) {
  language = normalizeLanguage(value);
  try { localStorage.setItem(LANGUAGE_KEY, language); } catch { /* 偏好写入失败不妨碍本页使用。 */ }
  // 坑：重绘会创建新节点；草稿来自 state，展开状态单独保留，不能按控件序号把旧输入灌进新表单。
  const expanded = [...document.querySelectorAll('main details')].map((node) => node.open);
  repaint();
  document.querySelectorAll('main details').forEach((node, index) => { node.open = !!expanded[index]; });
}
byId('language').addEventListener('change', (event) => changeLanguage(event.target.value));
renderStatic();
byId('local-address').textContent = location.host;
for (const nav of byId('nav-items').querySelectorAll('button[data-page]')) nav.addEventListener('click', () => changePage(nav.dataset.page));
refresh();
