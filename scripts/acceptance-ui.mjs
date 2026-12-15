// memo ui 验收脚本：位于独立验收层，由开发者运行，调用真实 CLI 和 HTTP 服务。
// 开发者调用本脚本；本脚本启动真实服务并驱动前端内存 DOM，用临时 HOME 构造夹具，最后汇总断言。
// 核心数据流：在临时 HOME 构造夹具、发起请求、核对文件与响应，再输出逐项结果。
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { parse } from 'acorn';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-ui-'));
const CACHE = path.join(HOME, 'model-cache');
const SOURCES = path.join(HOME, 'sessions');
fs.mkdirSync(CACHE, { recursive: true });
fs.mkdirSync(SOURCES, { recursive: true });
// 现有检索每次都加载 130MB 模型；这里让 CLI 和 UI 同时使用临时确定性桩，验证同一路检索代码和排序。
const MODEL_STUB = path.join(HOME, 'model-stub.mjs');
const MODEL_LOADER = path.join(HOME, 'model-loader.mjs');
fs.writeFileSync(MODEL_STUB, `
import fs from 'node:fs';
import path from 'node:path';
export const env = {};
export async function pipeline() {
  return async text => {
    const words = String(text).replace(/^(query|passage): /, '');
    // 两个 HTTP 请求都完成入口检查后，才允许验收切换数据目录链接。
    if (words === 'BOUNDARY_GATE_Q1') {
      const gate = path.join(process.env.AGENTMEM_HOME, 'ui-boundary-gate');
      fs.writeFileSync(gate + '.ready', '1');
      const deadline = Date.now() + 15000;
      while (!fs.existsSync(gate + '.release') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      if (!fs.existsSync(gate + '.release')) throw new Error('边界验收 gate 超时');
    }
    const v = new Float32Array(32);
    for (let i = 0; i < words.length - 1; i++) {
      const h = ((words.charCodeAt(i) * 131 + words.charCodeAt(i + 1)) >>> 0) % v.length;
      v[h] += 1;
    }
    const norm = Math.hypot(...v) || 1;
    return { data: v.map(x => x / norm) };
  };
}
export const AutoTokenizer = { from_pretrained: async () => { throw new Error('验收不加载精排模型'); } };
export const AutoModelForSequenceClassification = AutoTokenizer;
`);
fs.writeFileSync(MODEL_LOADER, `
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@huggingface/transformers') return { url: ${JSON.stringify(pathToFileURL(MODEL_STUB).href)}, shortCircuit: true };
  return nextResolve(specifier, context);
} });
`);
const ENV = {
  ...process.env, AGENTMEM_HOME: HOME, AGENTMEM_AGENT: '', AGENTMEM_MODEL_CACHE: CACHE,
  AGENTMEM_HISTORY_SOURCES: JSON.stringify({ claude: [SOURCES] }),
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(MODEL_LOADER).href}`].filter(Boolean).join(' '),
};
const results = [];
const I18N_FILE = path.join(REPO, 'ui', 'i18n.js');
let i18n = {};
try { i18n = await import(pathToFileURL(I18N_FILE).href); } catch { /* L1 和 L3 会报告模块缺失。 */ }
const { en, zh, resolveLanguage } = i18n;

/** 创建只覆盖应用所用接口的内存 DOM；无业务参数，返回文档，真实应用仍负责事件与渲染。 */
function memoryDocument() {
  class Node {
    /** tag 是界面元素名；初始化节点，避免依赖浏览器或额外 DOM 包。 */
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.listeners = {}; this.parent = null; this._text = ''; this._value = ''; }
    /** 返回节点及后代的纯文本，供测试按当前语言定位按钮。 */
    get textContent() { return this._text + this.children.map(node => node.textContent).join(''); }
    /** value 是界面文案；赋值时移除旧子节点，与浏览器文本赋值行为一致。 */
    set textContent(value) { this.replaceChildren(); this._text = String(value); }
    /** 返回表单当前值；选择框遵循显式选项或首项的浏览器默认值。 */
    get value() { return this.tag === 'select' ? (this.children.find(node => node.selected) || this.children[0])?.value || '' : this._value; }
    /** value 是用户输入或恢复值；同步选择框选项，确保测试覆盖类型草稿。 */
    set value(value) { this._value = String(value); if (this.tag === 'select') for (const option of this.children) option.selected = option.value === this._value; }
    /** nodes 是新增界面节点；更新父子关系，无返回值。 */
    append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
    /** node 是首个显示的提示；插到当前内容之前，无返回值。 */
    prepend(node) { node.parent = this; this.children.unshift(node); }
    /** nodes 是重绘后的内容；断开旧关系后替换，无返回值，防止测试误读已删除表单。 */
    replaceChildren(...nodes) { for (const node of this.children) node.parent = null; this.children = []; this._text = ''; this.append(...nodes); }
    /** name/value 是文本属性；保存后供选择器检查，无返回值。 */
    setAttribute(name, value) { this.attributes[name] = String(value); }
    /** name 是取消的属性；无返回值，用于导航当前态。 */
    removeAttribute(name) { delete this.attributes[name]; }
    /** event 是用户动作，handler 是应用回调；登记监听，无返回值。 */
    addEventListener(event, handler) { (this.listeners[event] ||= []).push(handler); }
    /** event 是用户动作；执行真实监听器，无返回值，不直接修改应用状态。 */
    fire(event) { for (const handler of this.listeners[event] || []) handler({ target: this, preventDefault() {} }); }
    /** 提交当前表单；无参数和返回值，验收只使用满足原生必填约束的输入。 */
    requestSubmit() { this.fire('submit'); }
    /** 将本节点设为焦点；无参数和返回值，供应用恢复查询光标。 */
    focus() { document.activeElement = this; }
    /** start/end 是查询光标范围；保存后供重绘读取，无返回值。 */
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    /** selector 是应用使用的标签或属性选择器；返回是否匹配，不模拟未使用的 CSS。 */
    matches(selector) {
      const match = selector.match(/^([\w-]+)?(?:\[([\w-]+)\])?$/);
      if (!match) throw new Error(`unsupported selector: ${selector}`);
      const [, tag, attr] = match;
      return (!tag || this.tag === tag) && (!attr || (attr === 'id' ? !!this.id : attr.startsWith('data-')
        ? Object.hasOwn(this.dataset, attr.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())) : Object.hasOwn(this.attributes, attr)));
    }
    /** selector 是界面查询条件；返回仍连接在本节点下的匹配后代，支持应用用到的后代与逗号选择器。 */
    querySelectorAll(selector) {
      const selectors = selector.split(',').map(part => part.trim().split(/\s+/));
      const found = [];
      const visit = node => {
        for (const child of node.children) {
          if (selectors.some(parts => {
            if (!child.matches(parts.at(-1))) return false;
            let ancestor = child.parent;
            for (let i = parts.length - 2; i >= 0; i--) {
              while (ancestor && !ancestor.matches(parts[i])) ancestor = ancestor.parent;
              if (!ancestor) return false;
              ancestor = ancestor.parent;
            }
            return true;
          })) found.push(child);
          visit(child);
        }
      };
      visit(this); return found;
    }
    /** selector 是单个界面目标；返回第一个匹配节点或空值。 */
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }
  const root = new Node('html'), main = new Node('main'); root.append(main);
  const document = { documentElement: root, activeElement: root, createElement: tag => new Node(tag),
    querySelectorAll: selector => root.querySelectorAll(selector),
    getElementById: id => root.querySelectorAll('[id]').find(node => node.id === id) || null };
  for (const id of ['workspace', 'controls', 'page-title', 'page-subtitle', 'toolbar-actions', 'flash', 'auth-warning',
    'nav-items', 'language', 'local-address', 'presence-count', 'pending-count', 'memory-count', 'collision']) {
    const node = new Node(id === 'language' ? 'select' : 'div'); node.id = id; node.setAttribute('id', id); main.append(node);
  }
  // 语言选择器属于侧栏，不在 main 的表单快照范围内。
  const language = document.getElementById('language'); main.children = main.children.filter(node => node !== language); root.append(language);
  for (const value of ['en', 'zh']) { const option = new Node('option'); option.value = value; language.append(option); }
  for (const page of ['memories', 'pending', 'handoffs', 'presence', 'history']) {
    const nav = new Node('button'); nav.dataset.page = page; document.getElementById('nav-items').append(nav);
  }
  return document;
}

/** 运行真实应用的草稿回归；无业务参数，返回每个场景的结果，独立收集失败以免首个红灯遮住后续路径。 */
async function draftRegression() {
  const checks = [];
  const marker = 'UNSAVED_DRAFT_L6';
  const original = { id: 'memory-l6', title: 'original title', text: 'original body', type: 'fact', tags: ['original'] };
  const candidate = { id: 'pending-l6', kind: 'experience', title: 'candidate', text: 'candidate body' };
  const source = fs.readFileSync(path.join(REPO, 'ui', 'app.js'), 'utf8');
  const imports = parse(source, { ecmaVersion: 'latest', sourceType: 'module' }).body.filter(node => node.type === 'ImportDeclaration');
  assert.equal(imports.length, 1, 'DOM 验收必须注入唯一的词典依赖');
  const bindings = Object.fromEntries(imports[0].specifiers.map(spec => [spec.local.name, i18n[spec.imported.name]]));
  /** name 是回归场景名，run 执行用户动作；记录结果，无返回值，所有断言最终归入 L6。 */
  async function scenario(name, run) {
    const document = memoryDocument(), requests = [], writes = [], reads = [], timers = new Map();
    const stores = [new Map(), new Map()], storageWrites = [];
    const storage = store => ({ getItem: key => store.get(key) ?? null,
      setItem: (key, value) => { storageWrites.push([key, String(value)]); store.set(key, String(value)); }, removeItem: key => store.delete(key) });
    let held = null, failWrite = false, holdWrite = false, mutedState = false;
    const currentItem = () => ({ ...original, muted: mutedState });
    const data = url => url.split('?')[0] === '/api/memories' ? { items: [currentItem()], total: 3, pageSize: 1, page: Number(new URLSearchParams(url.split('?')[1]).get('page') || 1) } : url === '/api/pending' ? { items: [candidate] } : { items: [] };
    /** 返回尚未放行的路由响应；辅助请求立即完成，确保只控制正在复现的查询。 */
    const fetch = (url, options) => {
      const route = url.split('?')[0];
      const response = payload => ({ ok: true, json: async () => payload });
      if (options.method === 'POST') {
        const parsedBody = JSON.parse(options.body);
        writes.push({ route, body: parsedBody });
        if (!failWrite && route === '/api/mute' && parsedBody?.id === original.id) mutedState = true;
        if (!failWrite && route === '/api/unmute' && parsedBody?.id === original.id) mutedState = false;
        const result = failWrite ? { ok: false, status: 500, json: async () => ({ code: 'internal_error' }) } : response(route === '/api/mute' || route === '/api/unmute' ? { id: parsedBody.id, muted: mutedState } : { record: { id: 'saved-l6' } });
        return holdWrite ? new Promise(resolve => requests.push(() => resolve(result))) : Promise.resolve(result);
      }
      reads.push(url);
      if (route === held) return new Promise(resolve => requests.push(() => resolve(response(data(url)))));
      return Promise.resolve(response(data(url)));
    };
    vm.runInNewContext(source.slice(0, imports[0].start) + source.slice(imports[0].end), {
      ...bindings, document, localStorage: storage(stores[0]), sessionStorage: storage(stores[1]), fetch, URLSearchParams,
      location: { hash: '#t=synthetic-l6-token', pathname: '/', search: '', host: '127.0.0.1:7777' }, history: { replaceState() {} },
      setTimeout: callback => { const id = {}; timers.set(id, callback); return id; }, clearTimeout: id => timers.delete(id),
    }, { filename: 'ui/app.js' });
    const settle = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
    const all = selector => document.querySelectorAll(selector);
    const click = key => {
      const lang = document.documentElement.lang === 'zh-CN' ? 'zh' : 'en';
      const node = all('button').find(button => button.textContent === i18n.t(key, {}, lang));
      assert.ok(node, `missing button ${key}`); node.fire('click');
    };
    const input = (node, value) => { assert.ok(node, `missing input for ${value}`); node.value = value; node.fire(node.tag === 'select' ? 'change' : 'input'); };
    const language = () => { const node = document.getElementById('language'); node.value = document.documentElement.lang === 'en' ? 'zh' : 'en'; node.fire('change'); };
    const navigate = async page => { all('button[data-page]').find(node => node.dataset.page === page).fire('click'); await settle(); };
    const query = () => { held = '/api/memories'; input(document.getElementById('memory-query'), 'loading'); for (const [id, callback] of timers) { timers.delete(id); callback(); } };
    const release = async () => { held = null; assert.ok(requests.length, 'query was not suspended'); requests.splice(0).forEach(resolve => resolve()); await settle(); };
    const noStorage = () => assert.ok([...storageWrites, ...stores.flatMap(store => [...store])]
      .every(([key, value]) => !`${key}${value}`.includes(marker)), 'draft persisted in browser storage');
    try {
      await settle();
      await run({ document, all, click, input, language, navigate, query, release, settle, writes, reads, noStorage,
        hold: route => { held = route; }, fail: value => { failWrite = value; }, holdWrite: value => { holdWrite = value; } });
      checks.push(`${name}=PASS`);
    } catch (error) { checks.push(`${name}=FAIL:${error.message.split('\n')[0]}`); }
    finally {
      try { noStorage(); } catch (error) { checks.push(`${name}-storage=FAIL:${error.message}`); }
      held = null; requests.splice(0).forEach(resolve => resolve()); await settle();
    }
  }
  for (const mode of ['add', 'edit']) await scenario(mode, async ui => {
    ui.query();
    if (mode === 'edit') { ui.click('memory.add'); ui.click('common.cancel'); }
    ui.click(mode === 'add' ? 'memory.add' : 'memory.edit');
    /** 读取当前表单；返回业务字段，测试必须重新定位重绘后的节点。 */
    const fields = () => ({ title: ui.all('form input')[0], body: ui.all('form textarea')[0], tags: ui.all('form input')[1], type: ui.all('form select')[0] });
    const values = { title: `${marker} title`, body: marker, tags: `${marker}, tag`, type: 'solution' };
    for (const [key, value] of Object.entries(values)) ui.input(fields()[key], value);
    /** stage 是触发重绘的动作；逐字段核对新节点值并检查两种存储，无返回值。 */
    const retained = stage => { for (const [key, value] of Object.entries(values)) assert.equal(fields()[key]?.value, value, `${mode}/${stage}/${key}`); ui.noStorage(); };
    ui.language(); retained('language');
    await ui.release(); retained('response');
    await ui.navigate('presence'); await ui.navigate('memories'); retained('navigation');
    ui.fail(true); ui.holdWrite(true); ui.document.querySelectorAll('form')[0].requestSubmit(); await ui.settle();
    assert.ok(Object.values(fields()).every(node => node.disabled), `${mode}/submitting-lock`);
    ui.language(); retained('submitting-language');
    assert.ok(Object.values(fields()).every(node => node.disabled), `${mode}/submitting-repaint-lock`);
    await ui.navigate('presence'); await ui.navigate('memories'); retained('submitting-navigation');
    assert.ok(Object.values(fields()).every(node => node.disabled), `${mode}/submitting-navigation-lock`);
    await ui.release(); retained('failed-submit');
    assert.ok(Object.values(fields()).every(node => !node.disabled), `${mode}/failed-submit-unlock`);
    ui.fail(false); ui.holdWrite(false); ui.document.querySelectorAll('form')[0].requestSubmit(); await ui.settle();
    assert.equal(ui.writes.at(-1).body.text, marker, 'submitted payload');
    if (mode === 'edit') ui.click('memory.edit'); else ui.click('memory.add');
    assert.equal(fields().body.value, mode === 'edit' ? original.text : '', `${mode}/success-clears`);
    ui.input(fields().body, marker); ui.click('common.cancel');
    ui.click(mode === 'edit' ? 'memory.edit' : 'memory.add');
    assert.equal(fields().body.value, mode === 'edit' ? original.text : '', `${mode}/cancel-clears`);
  });
  for (const mode of ['add', 'edit', 'forget']) await scenario(`${mode}-pagination`, async ui => {
    ui.click(mode === 'add' ? 'memory.add' : `memory.${mode}`);
    const body = ui.all(mode === 'forget' ? 'aside input' : 'form textarea')[0];
    ui.input(body, marker);
    ui.click('memory.next'); await ui.settle();
    assert.ok(ui.reads.includes('/api/memories?page=2'), `${mode}/next-page-request`);
    assert.equal(ui.all(mode === 'forget' ? 'aside input' : 'form textarea')[0]?.value, marker, `${mode}/next-page-draft`);
  });
  for (const action of ['reject', 'forget']) await scenario(action, async ui => {
    if (action === 'reject') await ui.navigate('pending');
    ui.click(action === 'reject' ? 'pending.reject' : 'memory.forget');
    const reason = () => ui.all(action === 'reject' ? 'form input' : 'aside input')[0];
    ui.input(reason(), marker);
    ui.language(); assert.equal(reason()?.value, marker, `${action}/language`);
    const page = action === 'reject' ? 'pending' : 'memories';
    ui.hold(`/api/${page}`); await ui.navigate('presence'); await ui.navigate(page); ui.language();
    await ui.release(); assert.equal(reason()?.value, marker, `${action}/navigation-response`);
    ui.click('common.cancel'); ui.click(action === 'reject' ? 'pending.reject' : 'memory.forget');
    assert.equal(reason().value, '', `${action}/cancel-clears`);
    ui.input(reason(), marker);
    if (action === 'reject') ui.all('form')[0].requestSubmit(); else ui.click('forget.confirm');
    await ui.settle(); ui.click(action === 'reject' ? 'pending.reject' : 'memory.forget');
    assert.equal(reason().value, '', `${action}/success-clears`);
  });
  await scenario('mute-ui', async ui => {
    const badges = () => ui.all('span').filter(node => String(node.className || '').includes('badge-muted')).map(node => node.textContent);
    assert.equal(badges().length, 0, 'initial-no-muted-badge');
    ui.fail(true);
    ui.click('memory.mute'); await ui.settle();
    assert.equal(ui.writes.at(-1).route, '/api/mute', 'failed-mute-route');
    assert.equal(ui.writes.at(-1).body.id, original.id, 'failed-mute-id');
    assert.equal(badges().length, 0, 'failed-mute-keeps-unmuted');
    ui.fail(false);
    ui.click('memory.mute'); await ui.settle();
    assert.equal(ui.writes.at(-1).route, '/api/mute', 'mute-route');
    assert.equal(ui.writes.at(-1).body.id, original.id, 'mute-id');
    assert.deepEqual(badges(), [i18n.t('memory.mutedBadge', {}, 'en'), i18n.t('memory.mutedBadge', {}, 'en')], 'muted-badges-en');
    ui.click('memory.edit');
    assert.ok(ui.all('aside p').some(node => node.textContent === i18n.t('form.editNoteMuted', {}, 'en')), 'edit-muted-note');
    ui.click('common.cancel');
    ui.click('memory.forget');
    assert.ok(ui.all('aside p').some(node => node.textContent === i18n.t('forget.mutedNote', {}, 'en')), 'forget-muted-note');
    ui.click('common.cancel');
    ui.language();
    assert.deepEqual(badges(), [i18n.t('memory.mutedBadge', {}, 'zh'), i18n.t('memory.mutedBadge', {}, 'zh')], 'muted-badges-zh');
    ui.fail(true);
    ui.click('memory.unmute'); await ui.settle();
    assert.equal(ui.writes.at(-1).route, '/api/unmute', 'failed-unmute-route');
    assert.equal(ui.writes.at(-1).body.id, original.id, 'failed-unmute-id');
    assert.deepEqual(badges(), [i18n.t('memory.mutedBadge', {}, 'zh'), i18n.t('memory.mutedBadge', {}, 'zh')], 'failed-unmute-keeps-muted');
    ui.fail(false);
    ui.click('memory.unmute'); await ui.settle();
    assert.equal(ui.writes.at(-1).route, '/api/unmute', 'unmute-route');
    assert.equal(ui.writes.at(-1).body.id, original.id, 'unmute-id');
    assert.equal(badges().length, 0, 'unmuted-no-badge');
  });
  return checks;
}

const draftChecks = await draftRegression();
ok('L6 草稿跨语言、查询回包与切页保留，成功/取消清除且不落浏览器存储',
  draftChecks.every(check => !check.includes('=FAIL')), draftChecks.join('\n      '));

// 从用户可见文案 value 提取命名参数；返回去重排序后的占位符，顺序不影响双语一致性断言。
/** 提取用户可见文案 value 的命名参数；返回排序后的集合，供 L1 比较两种语言占位符。 */
function placeholders(value) {
  return [...new Set(String(value).match(/\{[a-zA-Z][\w]*\}/g) || [])].sort().join(',');
}

// 从源码 source 剔除注释，kind 区分 HTML 与 JS；返回仍含全部文案的文本。
// 坑：正则里的 // 不是注释，因此 JS 用解析器定位注释范围；解析失败交给 L2 报红。
/** 去掉源码 source 中 kind 指定的 HTML 或 JS 注释；返回剩余文本，供 L2 检查硬编码中日韩字符且不误判正则字面量。 */
function withoutComments(source, kind) {
  if (kind === 'html') return source.replace(/<!--[\s\S]*?-->/g, '');
  const ranges = [];
  parse(source, { ecmaVersion: 'latest', sourceType: 'module', onComment: (_block, _text, start, end) => ranges.push([start, end]) });
  let offset = 0, result = '';
  for (const [start, end] of ranges) { result += source.slice(offset, start); offset = end; }
  return result + source.slice(offset);
}

const enKeys = en && typeof en === 'object' ? Object.keys(en).sort() : [];
const zhKeys = zh && typeof zh === 'object' ? Object.keys(zh).sort() : [];
const dictionaryGap = [...new Set([...enKeys, ...zhKeys])].filter(key => !enKeys.includes(key) || !zhKeys.includes(key)
  || typeof en[key] !== 'string' || !en[key].trim() || typeof zh[key] !== 'string' || !zh[key].trim()
  || placeholders(en[key]) !== placeholders(zh[key]));
ok('L1 双语词典 key、非空值与参数占位符一致', enKeys.length > 0 && enKeys.join('\n') === zhKeys.join('\n') && dictionaryGap.length === 0,
  `en=${enKeys.length} zh=${zhKeys.length} 差异=${dictionaryGap.slice(0, 12).join(',') || '无'}`);

const uiFiles = ['index.html', ...fs.readdirSync(path.join(REPO, 'ui')).filter(file => file.endsWith('.js') && file !== 'i18n.js')];
const cjkFiles = uiFiles.filter(file => {
  try { return /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u.test(
    withoutComments(fs.readFileSync(path.join(REPO, 'ui', file), 'utf8'), file.endsWith('.html') ? 'html' : 'js')); }
  catch { return true; }
});
ok('L2 HTML 与非词典 JS 去注释后无中日韩字符', cjkFiles.length === 0, `违规文件=${cjkFiles.join(',') || '无'}`);

const languageCases = [
  [{ getItem: () => null }, 'en'],
  [{ getItem: () => 'fr' }, 'en'],
  [{ getItem: () => { throw new Error('storage unavailable'); } }, 'en'],
  [{ getItem: key => key === 'agentmem.language' ? 'zh' : null }, 'zh'],
];
let languageActual = [];
try { languageActual = languageCases.map(([storage]) => resolveLanguage(storage)); } catch (error) { languageActual = [String(error)]; }
ok('L3 缺失、非法、异常存储回退英文，zh 可选', languageActual.length === languageCases.length
  && languageCases.every(([, expected], i) => languageActual[i] === expected),
  `实际=${languageActual.join(',')} 期望=${languageCases.map(([, expected]) => expected).join(',')}`);
// 记录验收项 name 的 pass 结果，detail 是失败定位线索；返回空值，由统一汇总决定进程退出码。
/** 记录名为 name 的断言是否 pass，detail 是失败定位信息；无返回值，失败后继续跑完其余检查。 */
function ok(name, pass, detail = '') {
  results.push({ name, pass: !!pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
}
// 以身份 agent 执行真实 memo CLI 参数 args；返回退出码与输出，用独立入口交叉核对 UI。
/** 在临时库中调用 CLI，args 是命令参数，agent 是本次写入归属；返回退出码和输出。 */
function cli(args, agent = 'human') {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: REPO, env: { ...ENV, AGENTMEM_AGENT: agent }, encoding: 'utf8' });
  return { code: r.status, out: String(r.stdout), err: String(r.stderr) };
}
// 读取临时库中目录 dir、身份 agent 的完整 JSONL 行；返回记录数组，缺文件按空列表处理。
/** 读取临时库 dir 中 agent 的 JSONL 记录；返回解析后的记录数组，缺失文件视为空。 */
function lines(dir, agent) {
  try { return fs.readFileSync(path.join(HOME, dir, `${agent}.jsonl`), 'utf8').split('\n').filter(Boolean).map(JSON.parse); }
  catch { return []; }
}
// 将待审业务候选 cand 写入临时库；返回空值，让 HTTP 审核使用真实磁盘夹具。
/** 将候选 cand 写入临时待审目录；无返回值，供后续通过、驳回与锁测试消费。 */
function pending(cand) {
  const dir = path.join(HOME, 'pending');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${cand.id}.json`), `${JSON.stringify(cand)}\n`);
}
// 向系统申请一个本机空闲端口并释放；返回端口号，避免验收占用默认 UI 端口。
/** 临时占用再释放一个回环端口；返回可用端口号，避免并行验收互相冲突。 */
function availablePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
const port = await availablePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [CLI, 'ui', '--port', String(port), '--no-open'], {
  cwd: REPO, env: ENV, stdio: ['ignore', 'pipe', 'pipe'],
});
let stdout = '', stderr = '';
child.stdout.on('data', b => { stdout += b; });
child.stderr.on('data', b => { stderr += b; });
let started = false;
for (let i = 0; i < 80; i++) {
  if (child.exitCode !== null) break;
  if (stdout.includes(`${base}/#t=`)) { started = true; break; }
  await new Promise(resolve => setTimeout(resolve, 100));
}
const token = stdout.match(/#t=([^\s]+)/)?.[1] || '';
ok('S1 只监听 127.0.0.1 并打印随机令牌地址', started && token.length >= 28,
  `exit=${child.exitCode} url=${stdout.trim().slice(0, 90)} err=${stderr.trim().slice(0, 100)}`);

// 请求当前验收服务的路由 url；method/body/headers 是业务请求，tokenHeader 控制认证反例；返回状态、头和数据。
/** 请求本机 UI：url 是路由，method/body 描述调用，headers 是附加头，tokenHeader 决定是否带启动令牌；返回解析后的 HTTP 结果。 */
async function req(url, { method = 'GET', body, headers = {}, tokenHeader = true } = {}) {
  try {
    const h = { ...headers };
    if (tokenHeader) h['X-Agentmem-Token'] = token;
    if (body !== undefined && !('Content-Type' in h)) h['Content-Type'] = 'application/json';
    const r = await fetch(`${base}${url}`, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const raw = await r.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = raw; }
    return { status: r.status, headers: r.headers, data, raw };
  } catch (e) { return { status: 0, headers: new Headers(), data: {}, raw: String(e) }; }
}
// 向写入路由 route 发送业务 body，options 覆盖默认头；返回 HTTP 结果，复用同一令牌处理。
/** 以 route 和 JSON body 发起写请求，options 覆盖请求配置；返回 req 的结果。 */
const post = (route, body, options) => req(route, { method: 'POST', body, ...options });
// 用独立临时库启动真实服务：fault 指定底层失败点；返回业务调用的 HTTP 结果，避免污染主验收库。
/** 在独立临时库启动真实服务触发 fault 注入；返回 HTTP 结果，隔离错误用例避免污染主验收状态。 */
async function isolatedError(fault) {
  const probeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-ui-error-'));
  const probeLog = path.join(probeHome, 'log');
  const marker = path.join(probeHome, 'inject-error');
  const hook = path.join(probeHome, 'failure-hook.mjs');
  fs.writeFileSync(hook, `
import fs from 'node:fs';
import net from 'node:net';
const log = ${JSON.stringify(probeLog)};
const marker = ${JSON.stringify(marker)};
const fault = ${JSON.stringify(fault)};
const injected = () => Object.assign(new Error(fault.startsWith('code-') ? ${JSON.stringify(String.raw`C:\fake\private\path`)} : 'isolated test fault'),
  { code: 'EIO', ...(fault.startsWith('code-') ? { uiCode: fault === 'code-known' ? 'invalid_id' : fault.slice(5) } : {}) });
const append = fs.appendFileSync.bind(fs);
fs.appendFileSync = (...args) => {
  if (fs.existsSync(marker) && (fault === 'forget' || fault === 'undo') && String(args[0]) === log + ${JSON.stringify(path.sep + 'human.jsonl')}
    && String(args[1]).includes('"forget":')) throw injected();
  return append(...args);
};
const readDir = fs.readdirSync.bind(fs);
fs.readdirSync = (...args) => {
  if (fs.existsSync(marker) && (fault === 'internal' || fault.startsWith('code-')) && String(args[0]) === log) throw injected();
  return readDir(...args);
};
const createServer = net.createServer.bind(net);
net.createServer = (...args) => {
  if (fs.existsSync(marker) && fault === 'lock') throw injected();
  return createServer(...args);
};
`);
  const probePort = await availablePort();
  const probeBase = `http://127.0.0.1:${probePort}`;
  const probeEnv = { ...ENV, AGENTMEM_HOME: probeHome, AGENTMEM_FAULT: fault === 'torn' ? 'commit-torn' : '',
    NODE_OPTIONS: `${ENV.NODE_OPTIONS} --import=${pathToFileURL(hook).href}` };
  const service = spawn(process.execPath, [CLI, 'ui', '--port', String(probePort), '--no-open'], {
    cwd: REPO, env: probeEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '', error = '';
  service.stdout.on('data', chunk => { output += chunk; });
  service.stderr.on('data', chunk => { error += chunk; });
  try {
    for (let i = 0; i < 80 && !output.includes('/#t=') && service.exitCode === null; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const probeToken = output.match(/#t=([^\s]+)/)?.[1];
    if (!probeToken) return { status: 0, data: {}, detail: `service exit=${service.exitCode} ${error.slice(0, 100)}` };
    // 仅对这次进程及临时 HOME 发请求；token 不落文件，marker 控制何时开始故障注入。
    // route/body/method 指定当前业务请求；返回解析后的 HTTP 状态与 JSON，避免把异常伪造成响应。
    const send = async (route, body, method = 'POST') => {
      const response = await fetch(`${probeBase}${route}`, { method,
        headers: { 'X-Agentmem-Token': probeToken, 'Content-Type': 'application/json' },
        body: method === 'POST' ? JSON.stringify(body) : undefined });
      return { status: response.status, data: await response.json() };
    };
    if (fault === 'forget') {
      const original = await send('/api/add', { title: 'synthetic original', text: 'synthetic body', type: 'note' });
      if (original.status !== 200) return { ...original, detail: 'setup add failed' };
      fs.writeFileSync(marker, '1');
      return await send('/api/edit', { id: original.data.record.id, title: 'synthetic edit', text: 'synthetic body', type: 'note' });
    }
    if (fault === 'undo') {
      const original = await send('/api/add', { title: 'synthetic original', text: 'synthetic body', type: 'note' });
      if (original.status !== 200) return { ...original, detail: 'setup add failed' };
      const edited = await send('/api/edit', { id: original.data.record.id, title: 'synthetic edit', text: 'synthetic body', type: 'note' });
      if (edited.status !== 200) return { ...edited, detail: 'setup edit failed' };
      fs.writeFileSync(marker, '1');
      return await send('/api/undo-edit', { id: edited.data.record.id, previousId: original.data.record.id });
    }
    if (fault === 'internal' || fault.startsWith('code-')) {
      fs.writeFileSync(marker, '1');
      return await send('/api/memories', undefined, 'GET');
    }
    const review = { id: crypto.randomUUID(), ts: new Date().toISOString(), agent: 'human', model: 'stub',
      kind: 'experience', type: 'fact', title: 'synthetic review', text: 'synthetic body' };
    const dir = path.join(probeHome, 'pending');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${review.id}.json`), JSON.stringify(review));
    if (fault === 'lock') fs.writeFileSync(marker, '1');
    return await send('/api/review', { id: review.id, decision: 'approve' });
  } catch (failure) { return { status: 0, data: {}, detail: String(failure) }; }
  finally {
    if (service.exitCode === null) { service.kill(); await new Promise(resolve => service.once('exit', resolve)); }
  }
}
// 以原始路径 route 和请求头 headers 发本机 GET；返回状态和正文，用于检验浏览器会规范化的 Host/路径反例。
/** 按原始 route 和 headers 发送本机 GET；返回状态与正文，用于保留浏览器会自动规范化的 Host 与路径反例。 */
function rawRequest(route, headers = {}) {
  return new Promise(resolve => {
    const r = http.request({ hostname: '127.0.0.1', port, path: route, method: 'GET', headers }, response => {
      const chunks = [];
      response.on('data', part => chunks.push(part));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.once('error', e => resolve({ status: 0, body: String(e) })); r.end();
  });
}
if (started) {
  const privatePath = String.raw`C:\fake\private\path`;
  const unknownErrors = await Promise.all(['invented', 'toString', '__proto__'].map(code => isolatedError(`code-${code}`)));
  const knownError = await isolatedError('code-known');
  ok('L7 未知 uiCode 不泄露原文，已知业务码保留兼容消息',
    unknownErrors.every(response => response.status === 500 && response.data?.code === 'internal_error'
      && response.data?.error === zh['error.internal_error'] && !JSON.stringify(response.data).includes('fake'))
      && knownError.status === 500 && knownError.data?.code === 'invalid_id' && knownError.data?.error === privatePath,
    `未知=${unknownErrors.map(response => `${response.status}/${response.data?.code}/path=${JSON.stringify(response.data).includes('fake')}`).join(',')} 已知=${knownError.status}/${knownError.data?.code}/原文=${knownError.data?.error === privatePath}`);
  // S1：对 ::1 的连接不应成功；监听地址由真实 TCP 行为确认。
  let ipv6Rejected = false;
  try { await fetch(`http://[::1]:${port}/`, { signal: AbortSignal.timeout(1000) }); } catch { ipv6Rejected = true; }
  ok('S1 真实 TCP 不监听 ::1', ipv6Rejected);
  const occupied = spawn(process.execPath, [CLI, 'ui', '--port', String(port), '--no-open'], {
    cwd: REPO, env: ENV, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const occupiedExit = await Promise.race([
    new Promise(resolve => occupied.once('exit', code => resolve(code))),
    new Promise(resolve => setTimeout(() => { occupied.kill(); resolve(null); }, 2000)),
  ]);
  ok('S1 端口被占时退出而不换端口', occupiedExit !== null && occupiedExit !== 0);
  const healthy = await req('/');
  // S2：每个 API 都验 token，静态页无需 token；前端读 fragment 后必须清除地址栏。
  const routes = ['/api/memories', '/api/memory?id=x', '/api/presence', '/api/handoffs', '/api/pending', '/api/history?path=x'];
  const writes = ['/api/add', '/api/edit', '/api/forget', '/api/restore', '/api/undo-edit', '/api/review', '/api/mute', '/api/unmute'];
  const noToken = await Promise.all(routes.map(route => req(route, { tokenHeader: false })));
  const badToken = await Promise.all(routes.flatMap(route => [40, token.length].map(length =>
    req(route, { headers: { 'X-Agentmem-Token': 'x'.repeat(length) }, tokenHeader: false }))));
  const noTokenPost = await Promise.all(writes.map(route => post(route, {}, { tokenHeader: false })));
  const front = await req('/app.js', { tokenHeader: false });
  ok('S2 静态文件开放、读写 API 无/错 token 均 401、前端清 fragment',
    healthy.status === 200 && front.status === 200 && noToken.every(x => x.status === 401) && badToken.every(x => x.status === 401)
    && noTokenPost.every(x => x.status === 401) && /replaceState/.test(front.raw) && /location\.hash/.test(front.raw));
  const serverSource = fs.readFileSync(path.join(REPO, 'lib', 'ui.mjs'), 'utf8');
  ok('S2 令牌使用固定时间比较且长度错误也做等长比较',
    /crypto\.timingSafeEqual\s*\(/.test(serverSource) && /Buffer\.alloc\s*\(\s*expected\.length\s*\)/.test(serverSource));
  // S3：请求行的 Host 必须严格落在启动端口。
  const wrongHost = await rawRequest('/api/memories', { Host: 'evil.example', 'X-Agentmem-Token': token });
  const wrongPort = await rawRequest('/api/memories', { Host: '127.0.0.1:9', 'X-Agentmem-Token': token });
  ok('S3 错 Host 和端口均 403', wrongHost.status === 403 && wrongPort.status === 403,
    `Host=${wrongHost.status} ${wrongHost.body.slice(0, 80)}；port=${wrongPort.status} ${wrongPort.body.slice(0, 80)}`);
  // S4：检查方法、类型、Origin、CORS，不能靠 token 放松写入条件。
  const getWrite = await Promise.all(writes.map(route => req(route)));
  const plain = await Promise.all(writes.map(route => post(route, '{}', { headers: { 'Content-Type': 'text/plain' } })));
  const foreign = await Promise.all(writes.map(route => post(route, {}, { headers: { Origin: 'https://evil.example' } })));
  const allowed = await req('/api/memories', { headers: { Origin: 'https://evil.example' } });
  ok('S4 GET 写接口 405、非 JSON 415、跨源写 403、无 CORS',
    getWrite.every(x => x.status === 405) && plain.every(x => x.status === 415) && foreign.every(x => x.status === 403)
    && !allowed.headers.has('access-control-allow-origin'));
  // S5：正文原样经 JSON 返回；脚本静态扫描禁止所有把数据当 HTML 解析的入口。
  const injection = '<img src=x onerror=alert(1)><script>evil()</script>';
  const addX = await post('/api/add', { title: 'HTML 文本', text: injection, type: 'note', tags: [] });
  const gotX = addX.data?.record?.id ? await req(`/api/memory?id=${encodeURIComponent(addX.data.record.id)}`) : { data: {} };
  const jsFiles = fs.existsSync(path.join(REPO, 'ui')) ? fs.readdirSync(path.join(REPO, 'ui')).filter(n => n.endsWith('.js')) : [];
  const source = jsFiles.map(n => fs.readFileSync(path.join(REPO, 'ui', n), 'utf8')).join('\n');
  const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|setHTML(?:Unsafe)?|DOMParser)\b|\bdocument\.write(?:ln)?\b|<[^>]+>\s*\$\{|\bhref\s*=\s*[^\n]*\$\{|\bsetAttribute\s*\(\s*['"]href['"]/;
  ok('S5 不可信正文原样返回且 JS 无 HTML 解析 DOM 接口',
    addX.status === 200 && gotX.data?.record?.text === injection && jsFiles.length > 0 && !forbidden.test(source)
    && /textContent|createTextNode/.test(source));
  // S6：头和静态资源共同证明 CSP 能生效。
  const csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  ok('S6 CSP、nosniff、no-referrer', healthy.headers.get('content-security-policy') === csp
    && healthy.headers.get('x-content-type-options') === 'nosniff'
    && healthy.headers.get('referrer-policy') === 'no-referrer'
    && !/<script(?![^>]*\bsrc=)/i.test(healthy.raw) && !/\sstyle=/.test(healthy.raw));
  const i18nAsset = await req('/i18n.js', { tokenHeader: false });
  ok('L5 i18n.js 在静态白名单且继承 CSP/nosniff，并纳入 S5 扫描',
    i18nAsset.status === 200 && jsFiles.includes('i18n.js')
    && i18nAsset.headers.get('content-security-policy') === csp
    && i18nAsset.headers.get('x-content-type-options') === 'nosniff'
    && !forbidden.test(source),
  `status=${i18nAsset.status} 扫描=${jsFiles.includes('i18n.js')} CSP=${i18nAsset.headers.get('content-security-policy') === csp}`);
  // S7：改动 diff 内的口令不能从 API 泄露；夹具和 CLI 走同一段临时会话。
  const historyFile = path.join(SOURCES, 'ui-history.jsonl');
  const changed = path.join(HOME, 'sample.ts');
  const t = new Date().toISOString();
  fs.writeFileSync(historyFile, [
    { type: 'user', sessionId: 'UI-H1', timestamp: t, cwd: HOME, origin: { kind: 'human' }, message: { role: 'user', content: '修改 sample.ts，token=SECRETFX123' } },
    { type: 'assistant', sessionId: 'UI-H1', timestamp: t, cwd: HOME, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ui_1', name: 'Edit', input: { file_path: changed, old_string: 'a', new_string: 'token=SECRETFX123' } }] } },
    { type: 'user', sessionId: 'UI-H1', timestamp: t, cwd: HOME, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ui_1', is_error: false }] } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  cli(['history', '--scan']);
  const history = await req(`/api/history?path=${encodeURIComponent(changed)}`);
  const cliHistory = cli(['history', changed, '--diff']);
  ok('S7 历史 API 仅返回脱敏 diff 且与 CLI 一致', history.status === 200
    && history.data?.items?.length > 0 && !history.raw.includes('SECRETFX123')
    && !cliHistory.out.includes('SECRETFX123') && /\[REDACTED\]/.test(history.raw));
  const rawHistory = await req(`/api/history?path=${encodeURIComponent(changed)}&raw=1`);
  ok('S7 历史 API 拒绝 raw 参数', rawHistory.status === 400 && !rawHistory.raw.includes('SECRETFX123'));
  // S8：源会话在 HOME 内，UI 不得读取 HOME 外路径；静态路径穿越一律 404。
  const traversal = await Promise.all(['/../package.json', '/%2e%2e/package.json', '/%2e%2e%2fpackage.json', '/..%5cpackage.json']
    .map(rawRequest));
  const external = await req(`/api/history?path=${encodeURIComponent(path.join(REPO, 'bin', 'memo.mjs'))}`);
  ok('S8 路径穿越 404，历史不回源读取 HOME 外会话', traversal.every(x => x.status === 404)
    && external.status === 200 && external.data?.items?.length === 0);
  // 索引确实命中时把来源改成库外路径，验证 UI 会拒绝回源，而非只测试空结果。
  const chainFile = path.join(HOME, 'chain', 'claude.jsonl');
  let indexedOutside = { status: 0, data: {} };
  if (fs.existsSync(chainFile)) {
    const rows = fs.readFileSync(chainFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    const row = rows.find(x => x.kind === 'call' && x.src?.file === historyFile);
    if (row) {
      row.src.file = path.join(REPO, 'docs', 'design-ui.md');
      fs.writeFileSync(chainFile, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
      indexedOutside = await req(`/api/history?path=${encodeURIComponent(changed)}`);
    }
  }
  ok('S8 索引命中但源会话在 HOME 外时拒绝回源', indexedOutside.status === 200
    && indexedOutside.data?.items?.length > 0
    && indexedOutside.data.items.every(x => /内容不可读/.test(x.diff) && !x.diff.includes('SECRETFX123')),
  `status=${indexedOutside.status} items=${indexedOutside.data?.items?.length ?? 0} diff=${String(indexedOutside.data?.items?.[0]?.diff || '').slice(0, 80)}`);
  // S9：日志只出现时间、动作、id；正文和编辑正文不得写 stderr。
  const secretBody = 'BODYSECRET_UI_6fd00';
  const logAdd = await post('/api/add', { title: '日志检查', text: secretBody, type: 'note', tags: [] });
  await new Promise(resolve => setTimeout(resolve, 80));
  ok('S9 写操作 stderr 单行审计且不含正文', logAdd.status === 200
    && stderr.includes(String(logAdd.data?.record?.id || 'no-id')) && !stderr.includes(secretBody)
    && /\d{4}-\d\d-\d\d.*\badd\b/.test(stderr));

  // 写语义：交叉核对日志和 CLI 查询，不能只信 API 自报成功。
  const add = await post('/api/add', { title: 'UI 新建验证', text: '验收正文', type: 'decision', tags: ['ui-test'] });
  const first = add.data?.record;
  const logAddFound = lines('log', 'human').find(r => r.id === first?.id);
  ok('W1 新建完整入库，CLI recall 可见', add.status === 200 && first?.agent === 'human'
    && logAddFound?.text === '验收正文' && cli(['recall', 'UI 新建验证', '--json', '--no-rerank']).out.includes(first?.id || 'no-id'));
  const edit = first?.id ? await post('/api/edit', { id: first.id, title: 'UI 编辑验证', text: '改后正文', type: 'decision', tags: ['ui-test'] }) : { data: {} };
  const editRows = lines('log', 'human');
  const second = edit.data?.record;
  const old = first?.id ? await req(`/api/memory?id=${first.id}`) : { data: {} };
  ok('W2 编辑先追加新记录再墓碑旧 id，旧详情查不到', edit.status === 200 && second?.id && second.id !== first.id
    && edit.data?.previousId === first.id && second.tags?.includes(`edited-from:${first.id}`)
    && editRows.findIndex(r => r.id === second.id) < editRows.findIndex(r => r.forget === first.id)
    && old.data?.forgotten === true && cli(['recall', 'UI 编辑验证', '--json', '--no-rerank']).out.includes(second.id));
  const undoEdit = second?.id ? await post('/api/undo-edit', { id: second.id, previousId: first.id }) : { data: {} };
  ok('W3 撤销编辑追加恢复记录并忘记编辑后记录', undoEdit.status === 200 && undoEdit.data?.record?.id !== first?.id
    && lines('log', 'human').some(r => r.forget === second?.id)
    && cli(['recall', 'UI 新建验证', '--json', '--no-rerank']).out.includes(undoEdit.data?.record?.id || 'no-id'));
  const target = undoEdit.data?.record?.id;
  const forget = target ? await post('/api/forget', { id: target, reason: '验收忘记' }) : { data: {} };
  ok('W4 忘记用墓碑，CLI recall 不再见 id', forget.status === 200 && lines('log', 'human').some(r => r.forget === target)
    && !cli(['recall', 'UI 新建验证', '--json', '--no-rerank']).out.includes(target || 'no-id'));
  const restore = target ? await post('/api/restore', { id: target }) : { data: {} };
  ok('W5 恢复用新 id，CLI 可召回', restore.status === 200 && restore.data?.record?.id !== target
    && restore.data?.record?.tags?.includes(`restored-from:${target}`)
    && cli(['recall', 'UI 新建验证', '--json', '--no-rerank']).out.includes(restore.data?.record?.id || 'no-id'));
  const restoredId = restore.data?.record?.id;
  const uiMute = restoredId ? await post('/api/mute', { id: restoredId }) : { status: 0, data: {} };
  const detailMuted = restoredId ? await req(`/api/memory?id=${encodeURIComponent(restoredId)}`) : { data: {} };
  const listMuted = await req(`/api/memories?q=${encodeURIComponent('UI 新建验证')}`);
  const cliMutedList = cli(['mute', '--list', '--json']);
  let cliMutedRows = null;
  try { cliMutedRows = JSON.parse(cliMutedList.out.trim() || 'null'); } catch { /* 下面按失败报 */ }
  const uiUnmute = restoredId ? await post('/api/unmute', { id: restoredId }) : { status: 0, data: {} };
  const detailUnmuted = restoredId ? await req(`/api/memory?id=${encodeURIComponent(restoredId)}`) : { data: {} };
  const listUnmuted = await req('/api/memories?page=1');
  const cliUnmutedList = cli(['mute', '--list', '--json']);
  let cliUnmutedRows = null;
  try { cliUnmutedRows = JSON.parse(cliUnmutedList.out.trim() || 'null'); } catch { /* 下面按失败报 */ }
  ok('W10 网页静音/恢复接口与标签状态同步',
    uiMute.status === 200 && uiMute.data?.muted === true && uiMute.data?.id === restoredId
    && detailMuted.data?.muted === true
    && listMuted.data?.items?.find(x => x.id === restoredId)?.muted === true
    && cliMutedList.code === 0 && Array.isArray(cliMutedRows) && cliMutedRows.some(x => x.id === restoredId)
    && uiUnmute.status === 200 && uiUnmute.data?.muted === false && uiUnmute.data?.id === restoredId
    && detailUnmuted.data?.muted === false
    && listUnmuted.data?.items?.find(x => x.id === restoredId)?.muted === false
    && cliUnmutedList.code === 0 && Array.isArray(cliUnmutedRows) && cliUnmutedRows.every(x => x.id !== restoredId),
    `mute=${uiMute.status} unmute=${uiUnmute.status} cliMutedExit=${cliMutedList.code} cliUnmutedExit=${cliUnmutedList.code}`);

  // 根据编号 id、经验或交接 kind、展示标题 title 构造真实待审候选；返回带会话引证的磁盘夹具。
  /** 按编号 id、类别 kind 和标题 title 构造真实候选夹具；返回带引证和文件操作的磁盘对象。 */
  const candidate = (id, kind, title) => {
    const quote = `${title} 的原会话引证`;
    const common = {
      id, ts: new Date().toISOString(), agent: 'claude', model: 'stub', source: path.basename(historyFile),
      sourceFile: historyFile, window: [0, 3], windowSha: crypto.createHash('sha256').update(fs.readFileSync(historyFile)).digest('hex'),
      quotes: [quote], quoteFormat: 'source-span-v4', modelQuotes: [quote], excerpt: quote,
    };
    return kind === 'handoff' ? {
      ...common, kind, scannedAt: new Date().toISOString(), session: 'UI-H1', cwd: HOME, repo: HOME,
      title, done: `${title} 已做`, open: '', next: '继续',
      files: [{ path: changed, ops: ['edit'], status: 'ok', statuses: ['ok'] }],
    } : { ...common, type: 'fact', title, text: `${title} 正文` };
  };
  const accepted = candidate(crypto.randomUUID(), 'experience', 'UI 审核通过');
  const rejected = candidate(crypto.randomUUID(), 'experience', 'UI 审核驳回');
  const handoff = candidate(crypto.randomUUID(), 'handoff', 'UI 交接通过');
  pending(accepted); pending(rejected); pending(handoff);
  const pendView = await req('/api/pending');
  ok('W6 待审列表与 CLI pending 同源且保留真实引证和文件结构', pendView.status === 200
    && [accepted, rejected, handoff].every(c => pendView.data?.items?.some(x => x.id === c.id
      && JSON.stringify(x.window) === JSON.stringify(c.window) && JSON.stringify(x.quotes) === JSON.stringify(c.quotes)))
    && JSON.stringify(pendView.data?.items?.find(x => x.id === handoff.id)?.files) === JSON.stringify(handoff.files)
    && cli(['pending']).out.includes(accepted.title));
  const approve = await post('/api/review', { id: accepted.id, decision: 'approve', reason: '' });
  const reject = await post('/api/review', { id: rejected.id, decision: 'reject', reason: '引用不足' });
  const approveH = await post('/api/review', { id: handoff.id, decision: 'approve', reason: '' });
  ok('W7 待审通过/驳回按 CLI review 提交到 log/facts/rejected', approve.status === 200 && reject.status === 200 && approveH.status === 200
    && lines('log', 'claude').some(r => r.id === accepted.id) && lines('facts', 'claude').some(r => r.id === handoff.id)
    && JSON.stringify(lines('facts', 'claude').find(r => r.id === handoff.id)?.files) === JSON.stringify(handoff.files)
    && JSON.stringify(lines('facts', 'claude').find(r => r.id === handoff.id)?.quotes) === JSON.stringify(handoff.quotes)
    && fs.existsSync(path.join(HOME, 'rejected', `${rejected.id}.json`))
    && !fs.readdirSync(path.join(HOME, 'pending')).some(n => [accepted.id, rejected.id, handoff.id].some(id => n.includes(id))));
  // writer 锁与 review 同一把：持锁时 API 必须明确拒绝，候选原地保留。
  const locked = candidate(crypto.randomUUID(), 'experience', 'UI 锁冲突'); pending(locked);
  const lockScript = path.join(HOME, 'hold-writer.mjs');
  fs.writeFileSync(lockScript, `import { holdLock } from ${JSON.stringify(new URL('../lib/oslock.mjs', import.meta.url).href)}; const r = await holdLock(${JSON.stringify(HOME)}, 'writer'); if (!r.ok) process.exit(2); process.stdout.write('locked\\n'); setInterval(() => {}, 1000);`);
  const holder = spawn(process.execPath, [lockScript], { stdio: ['ignore', 'pipe', 'pipe'], env: ENV });
  const lockReady = await Promise.race([
    new Promise(resolve => holder.stdout.once('data', () => resolve(true))),
    new Promise(resolve => holder.once('exit', () => resolve(false))),
    new Promise(resolve => setTimeout(() => resolve(false), 3000)),
  ]);
  const busy = await post('/api/review', { id: locked.id, decision: 'approve', reason: '' });
  holder.kill();
  await new Promise(resolve => holder.once('exit', resolve));
  ok('W8 review writer 锁占用返回 409 且不吞候选', lockReady && busy.status === 409 && fs.existsSync(path.join(HOME, 'pending', `${locked.id}.json`)));
  const afterLock = await post('/api/review', { id: locked.id, decision: 'approve', reason: '' });
  const nextReview = candidate(crypto.randomUUID(), 'experience', 'UI 后续审核'); pending(nextReview);
  const afterAgain = await post('/api/review', { id: nextReview.id, decision: 'approve', reason: '' });
  ok('W8 writer 锁释放后可连续审核两条', afterLock.status === 200 && afterAgain.status === 200
    && [locked, nextReview].every(c => lines('log', 'claude').some(r => r.id === c.id)));
  const forgetH = await post('/api/forget', { id: handoff.id, reason: '验收' });
  ok('W9 忘记交接点后 CLI facts 消失', forgetH.status === 200 && !cli(['recall', '--facts', '--repo', HOME, '--json']).out.includes(handoff.id));
  const pageSeed = Array.from({ length: 55 }, (_, i) => ({ id: crypto.randomUUID(), ts: new Date(Date.now() - i * 1000).toISOString(), agent: 'claude', cwd: HOME,
    type: 'note', title: `分页夹具 ${i}`, text: '', tags: [] }));
  fs.mkdirSync(path.join(HOME, 'log'), { recursive: true });
  fs.appendFileSync(path.join(HOME, 'log', 'claude.jsonl'), pageSeed.map(r => JSON.stringify(r)).join('\n') + '\n');
  const page1 = await req('/api/memories?page=1'); const page2 = await req('/api/memories?page=2');
  ok('R1 记忆按时间倒序每页 50 且类型、agent 计数可用', page1.status === 200 && page2.status === 200
    && page1.data?.items?.length === 50 && page2.data?.total >= 55 && page2.data?.items?.some(x => x.id === pageSeed[54].id)
    && page1.data?.pageSize === 50 && page1.data?.agents?.includes('claude'));
  const q = await req(`/api/memories?q=${encodeURIComponent('UI 新建验证')}`);
  const cliQ = cli(['recall', 'UI 新建验证', '--limit', '50', '--json', '--no-rerank']);
  let cliIds = []; try { cliIds = JSON.parse(cliQ.out).map(x => x.id); } catch { /* 让断言报告失败 */ }
  ok('R2 搜索与 CLI recall --json 返回同一批 id', q.status === 200 && Array.isArray(q.data?.items)
    && q.data.items.map(x => x.id).join(',') === cliIds.join(','));
  const whoA = cli(['who'], 'alpha'); const whoB = cli(['who'], 'beta');
  const presence = await req('/api/presence');
  ok('R3 在线/撞车与 CLI who 对应', whoA.code === 0 && whoB.out.includes('alpha')
    && presence.status === 200 && presence.data?.items?.some(x => x.agent === 'alpha')
    && presence.data?.collisions?.some(x => x.agents?.includes('alpha') && x.agents?.includes('beta')));
  const handoffs = await req(`/api/handoffs?repo=${encodeURIComponent(HOME)}`);
  ok('R4 交接列表与 CLI facts 对应且有覆盖信息', handoffs.status === 200 && Array.isArray(handoffs.data?.items)
    && handoffs.data?.repo === HOME && handoffs.data?.coverage && cli(['recall', '--facts', '--repo', HOME]).code === 0);
  ok('R5 历史结果与 CLI 记录数及 id 对应', history.status === 200 && history.data?.total === history.data?.items?.length
    && history.data?.items?.every(x => cliHistory.out.includes(String(x.id).slice(0, 12))));
  // S9：每种真实写操作都恰有一条可归属的审计行，正文只在库内。
  const audits = stderr.split(/\r?\n/).filter(Boolean).flatMap(line => {
    try { const x = JSON.parse(line); return x.operation ? [x] : []; } catch { return []; }
  });
  const expectedAudits = [
    ['add', addX.data?.record?.id], ['add', logAdd.data?.record?.id], ['add', first?.id],
    ['edit', second?.id], ['undo-edit', undoEdit.data?.record?.id],
    ['forget', target], ['restore', restore.data?.record?.id],
    ['mute', restoredId], ['unmute', restoredId],
    ['review', accepted.id], ['review', rejected.id], ['review', handoff.id],
    ['review', locked.id], ['review', locked.id], ['review', nextReview.id], ['forget', handoff.id],
  ];
  const expectedCounts = new Map();
  for (const [operation, id] of expectedAudits) {
    const key = `${operation}:${id}`;
    expectedCounts.set(key, (expectedCounts.get(key) || 0) + 1);
  }
  ok('S9 每种写操作各记一行时间/操作/id 且不记正文', [...expectedCounts].every(([key, count]) =>
    !key.endsWith(':undefined') && audits.filter(a => `${a.operation}:${a.id}` === key && /^\d{4}-\d\d-\d\dT/.test(a.time)).length === count)
    && audits.length === expectedAudits.length
    && !stderr.includes(secretBody) && !stderr.includes(injection) && !stderr.includes('改后正文')
    && ['add', 'edit', 'forget', 'restore', 'undo-edit', 'mute', 'unmute', 'review'].every(operation => audits.some(a => a.operation === operation)),
  `审计 ${audits.length} 行，期望 ${expectedAudits.length} 组，操作 ${[...new Set(audits.map(a => a.operation))].join(',')}`);

  // S8：q1 等模型、q2 已入检索队列后换库内目录链接；两条都必须拒绝库外数据。
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-ui-outside-'));
  const outsideLog = path.join(outsideRoot, 'log');
  fs.mkdirSync(outsideLog);
  const outsideMarker = 'OUTSIDE_SYNTHETIC_CONTENT';
  fs.writeFileSync(path.join(outsideLog, 'outside.jsonl'), `${JSON.stringify({
    id: crypto.randomUUID(), ts: new Date().toISOString(), agent: 'outside', cwd: outsideRoot,
    type: 'note', title: outsideMarker, text: outsideMarker, tags: [],
  })}\n`);
  const gate = path.join(HOME, 'ui-boundary-gate');
  const originalLog = path.join(HOME, 'log');
  const safeLog = path.join(HOME, 'log-safe');
  let gateReady = false, swapped = false, linkMade = false;
  let response1 = { status: 0, raw: '' }, response2 = { status: 0, raw: '' };
  let raceError = '';
  try {
    const firstQuery = req('/api/memories?q=BOUNDARY_GATE_Q1');
    for (let i = 0; i < 200 && !fs.existsSync(`${gate}.ready`); i++) await new Promise(resolve => setTimeout(resolve, 10));
    gateReady = fs.existsSync(`${gate}.ready`);
    if (!gateReady) throw new Error('q1 未进入临时模型等待点');
    const secondQuery = req(`/api/memories?q=${outsideMarker}`);
    await new Promise(resolve => setTimeout(resolve, 150));
    // rename 目标明确落在本次 mkdtemp 的 HOME，原 log 留在同一 HOME 内待恢复。
    if (path.dirname(originalLog) !== HOME || path.dirname(safeLog) !== HOME || fs.existsSync(safeLog)) throw new Error('临时 log 路径不安全');
    fs.renameSync(originalLog, safeLog);
    swapped = true;
    fs.symlinkSync(outsideLog, originalLog, process.platform === 'win32' ? 'junction' : 'dir');
    linkMade = true;
    if (fs.realpathSync.native(originalLog).toLowerCase() !== fs.realpathSync.native(outsideLog).toLowerCase()) throw new Error('临时链接未指向夹具');
    fs.writeFileSync(`${gate}.release`, '1');
    [response1, response2] = await Promise.all([firstQuery, secondQuery]);
  } catch (e) { raceError = String(e); }
  finally {
    fs.writeFileSync(`${gate}.release`, '1');
    if (linkMade) {
      if (!fs.lstatSync(originalLog).isSymbolicLink()
        || fs.realpathSync.native(originalLog).toLowerCase() !== fs.realpathSync.native(outsideLog).toLowerCase()) {
        throw new Error('临时链接不符，停止清理以免误删');
      }
      fs.unlinkSync(originalLog); // 仅移除自己建立的链接，不递归触及库外目标。
    }
    if (swapped) fs.renameSync(safeLog, originalLog);
  }
  ok('S8 排队中途库内 log 被换成库外链接，两请求均 403 且无库外正文',
    gateReady && linkMade && response1.status === 403 && response2.status === 403
    && !response1.raw.includes(outsideMarker) && !response2.raw.includes(outsideMarker),
    `q1=${response1.status} q2=${response2.status} gate=${gateReady} 泄露=${response1.raw.includes(outsideMarker)}/${response2.raw.includes(outsideMarker)} ${raceError.slice(0, 100)}`);

  // S8-mute：mutes/ 或 mutes/human.jsonl 若指向库外，网页静音/恢复接口与列表均必须 403 且不写库外文件。
  const mutesDir = path.join(HOME, 'mutes');
  const mutesBackup = path.join(HOME, 'mutes-safe');
  const outsideMutesDir = path.join(outsideRoot, 'mutes');
  fs.mkdirSync(outsideMutesDir, { recursive: true });
  const outsideMutesFile = path.join(outsideMutesDir, 'human.jsonl');
  const outsideMutesSeed = '{"id":"outside-mute","kind":"mute","target":"x","ts":"2026-10-29T00:00:00.000Z","by":"human"}\n';
  fs.writeFileSync(outsideMutesFile, outsideMutesSeed, 'utf8');
  let muteDirMuteRes = { status: 0, data: {} }, muteDirUnmuteRes = { status: 0, data: {} }, muteDirListRes = { status: 0, data: {} };
  let muteFileLinkCreated = false, muteFileMuteRes = null, muteFileUnmuteRes = null, muteFileListRes = null;
  let muteHardlinkCreated = false, muteHardlinkMuteRes = null, muteHardlinkUnmuteRes = null, muteHardlinkListRes = null;
  fs.renameSync(mutesDir, mutesBackup);
  try {
    fs.symlinkSync(outsideMutesDir, mutesDir, process.platform === 'win32' ? 'junction' : 'dir');
    muteDirMuteRes = await post('/api/mute', { id: restoredId });
    muteDirUnmuteRes = await post('/api/unmute', { id: restoredId });
    muteDirListRes = await req('/api/memories');
    fs.unlinkSync(mutesDir);
    fs.mkdirSync(mutesDir, { recursive: true });
    const muteFileLink = path.join(mutesDir, 'human.jsonl');
    try {
      fs.symlinkSync(outsideMutesFile, muteFileLink, 'file');
      muteFileLinkCreated = true;
    } catch (e) {
      if (e.code !== 'EPERM') throw e;
    }
    if (muteFileLinkCreated) {
      try {
        muteFileMuteRes = await post('/api/mute', { id: restoredId });
        muteFileUnmuteRes = await post('/api/unmute', { id: restoredId });
        muteFileListRes = await req('/api/memories');
      } finally {
        fs.unlinkSync(muteFileLink);
      }
    } else {
      // Windows 无文件 symlink 权限（EPERM）时，在详情中记录并用硬链接+目录联结继续验证边界。
    }
    try {
      fs.linkSync(outsideMutesFile, muteFileLink);
      muteHardlinkCreated = true;
    } catch (e) {
      if (e.code !== 'EXDEV' && e.code !== 'EPERM') throw e;
    }
    if (muteHardlinkCreated) {
      try {
        muteHardlinkMuteRes = await post('/api/mute', { id: restoredId });
        muteHardlinkUnmuteRes = await post('/api/unmute', { id: restoredId });
        muteHardlinkListRes = await req('/api/memories');
      } finally {
        fs.unlinkSync(muteFileLink);
      }
    }
  } finally {
    try {
      if (fs.existsSync(mutesDir) && fs.lstatSync(mutesDir).isSymbolicLink()) fs.unlinkSync(mutesDir);
      else fs.rmSync(mutesDir, { recursive: true, force: true });
    } catch { /* ignore cleanup error */ }
    fs.renameSync(mutesBackup, mutesDir);
  }
  const outsideMutesAfter = fs.readFileSync(outsideMutesFile, 'utf8');
  ok('S8 mutes 库外链接时网页静音/恢复接口与列表均 403 且库外文件未改',
    muteDirMuteRes.status === 403 && muteDirMuteRes.data?.code === 'data_boundary'
    && muteDirUnmuteRes.status === 403 && muteDirUnmuteRes.data?.code === 'data_boundary'
    && muteDirListRes.status === 403 && muteDirListRes.data?.code === 'data_boundary'
    && outsideMutesAfter === outsideMutesSeed
    && (muteFileLinkCreated || muteHardlinkCreated)
    && (!muteFileLinkCreated || (
      muteFileMuteRes?.status === 403 && muteFileMuteRes?.data?.code === 'data_boundary'
      && muteFileUnmuteRes?.status === 403 && muteFileUnmuteRes?.data?.code === 'data_boundary'
      && muteFileListRes?.status === 403 && muteFileListRes?.data?.code === 'data_boundary'
    ))
    && (!muteHardlinkCreated || (
      muteHardlinkMuteRes?.status === 403 && muteHardlinkMuteRes?.data?.code === 'data_boundary'
      && muteHardlinkUnmuteRes?.status === 403 && muteHardlinkUnmuteRes?.data?.code === 'data_boundary'
      && muteHardlinkListRes?.status === 403 && muteHardlinkListRes?.data?.code === 'data_boundary'
    )),
    `dir=${muteDirMuteRes.status}/${muteDirUnmuteRes.status}/${muteDirListRes.status} fileLink=${muteFileLinkCreated ? `${muteFileMuteRes?.status}/${muteFileUnmuteRes?.status}/${muteFileListRes?.status}` : 'SKIP(EPERM)'} hardlink=${muteHardlinkCreated ? `${muteHardlinkMuteRes?.status}/${muteHardlinkUnmuteRes?.status}/${muteHardlinkListRes?.status}` : 'SKIP'}`);

  const invalidCandidate = { ...candidate(crypto.randomUUID(), 'experience', 'invalid candidate'), agent: '../invalid' };
  pending(invalidCandidate);
  pending(accepted);
  // HTTP 逐项触发实际错误；每组写明预期 code、状态及真实服务响应，防止只检查词典自报。
  const errorCases = [
    ['invalid_host', 403, { status: wrongHost.status, data: JSON.parse(wrongHost.body) }],
    ['invalid_token', 401, noToken[0]],
    ['write_method_not_allowed', 405, getWrite[0]],
    ['invalid_origin', 403, foreign[0]],
    ['json_content_type_required', 415, plain[0]],
    ['reject_reason_required', 400, await post('/api/review', { id: crypto.randomUUID(), decision: 'reject', reason: '' })],
    ['review_lock_busy', 409, busy],
    ['memory_not_found', 404, await req('/api/memory?id=does-not-exist')],
    ['request_too_large', 413, await post('/api/add', { title: 'large', text: 'x'.repeat(1024 * 1024), type: 'note' })],
    ['invalid_json', 400, await post('/api/add', '{')],
    ['json_object_required', 400, await post('/api/add', '[]')],
    ['unsupported_fields', 400, await post('/api/add', { title: 'test', surprise: 1 })],
    ['unsupported_fields', 400, await post('/api/mute', { id: restoredId, reason: 'disallow' })],
    ['unsupported_fields', 400, await post('/api/unmute', { id: restoredId, reason: 'disallow' })],
    ['invalid_id', 400, await req('/api/memory?id=..')],
    ['invalid_string', 400, await post('/api/add', { title: 7, text: 'test' })],
    ['invalid_tags', 400, await post('/api/add', { title: 'test', tags: [7] })],
    ['memory_content_required', 400, await post('/api/add', {})],
    ['invalid_review_decision', 400, await post('/api/review', { id: crypto.randomUUID(), decision: 'maybe' })],
    ['read_method_not_allowed', 405, await req('/api/memories', { method: 'POST', body: {} })],
    ['invalid_page', 400, await req('/api/memories?page=0')],
    ['raw_history_forbidden', 400, rawHistory],
    ['api_not_found', 404, await req('/api/unknown')],
    ['path_not_found', 404, await req('/not-an-asset')],
    ['static_method_not_allowed', 405, await req('/', { method: 'POST', body: {} })],
    ['data_boundary', 403, response1],
    ['memory_not_editable', 409, await post('/api/edit', { id: first.id, title: 'test', text: 'test' })],
    ['memory_not_mutable', 409, await post('/api/mute', { id: first.id })],
    ['memory_not_mutable', 409, await post('/api/unmute', { id: first.id })],
    ['restore_not_forgotten', 409, await post('/api/restore', { id: restore.data.record.id })],
    ['undo_edit_conflict', 409, await post('/api/undo-edit', { id: restore.data.record.id, previousId: first.id })],
    ['review_candidate_not_found', 404, await post('/api/review', { id: crypto.randomUUID(), decision: 'approve' })],
    ['review_candidate_invalid', 400, await post('/api/review', { id: invalidCandidate.id, decision: 'approve' })],
    ['review_already_decided', 409, await post('/api/review', { id: accepted.id, decision: 'approve' })],
    ['edit_partial_save', 503, await isolatedError('forget')],
    ['undo_partial_save', 503, await isolatedError('undo')],
    ['review_lock_unavailable', 503, await isolatedError('lock')],
    ['review_not_confirmed', 503, await isolatedError('torn')],
    ['internal_error', 500, await isolatedError('internal')],
  ];
  const errorCodes = [
    'invalid_id', 'invalid_string', 'invalid_tags', 'memory_content_required', 'request_too_large',
    'invalid_json', 'json_object_required', 'unsupported_fields', 'invalid_host', 'path_not_found',
    'static_method_not_allowed', 'invalid_token', 'write_method_not_allowed', 'invalid_origin',
    'json_content_type_required', 'invalid_review_decision', 'reject_reason_required',
    'read_method_not_allowed', 'invalid_page', 'raw_history_forbidden', 'api_not_found',
    'data_boundary', 'memory_not_found', 'memory_not_editable', 'memory_not_mutable', 'edit_partial_save',
    'restore_not_forgotten', 'undo_edit_conflict', 'undo_partial_save', 'review_lock_busy',
    'review_lock_unavailable', 'review_candidate_not_found', 'review_candidate_invalid',
    'review_already_decided', 'review_not_confirmed', 'internal_error',
  ];
  const badResponses = errorCases.filter(([expected, status, response]) => response.status !== status
    || response.data?.code !== expected || typeof response.data?.error !== 'string' || !response.data.error);
  const missingTranslations = errorCodes.filter(code => !en?.[`error.${code}`] || !zh?.[`error.${code}`]);
  const serverOnly = serverSource.slice(serverSource.indexOf('const server = http.createServer'));
  const declaredCodes = [serverOnly, fs.readFileSync(path.join(REPO, 'lib', 'memory-data.mjs'), 'utf8')]
    .flatMap(sourceText => [...sourceText.matchAll(/\b(?:fail|problem)\(\s*\d+\s*,\s*'([a-z_]+)'/g)].map(match => match[1]));
  const unregisteredCodes = declaredCodes.filter(code => !errorCodes.includes(code)
    || !en?.[`error.${code}`] || !zh?.[`error.${code}`]);
  const observedErrors = [...noToken, ...badToken, ...noTokenPost, ...getWrite, ...plain, ...foreign,
    ...traversal.map(response => ({ status: response.status, data: JSON.parse(response.body) })),
    { status: wrongPort.status, data: JSON.parse(wrongPort.body) }, response2, ...errorCases.map(([, , response]) => response)];
  const unlabeledErrors = observedErrors.filter(response => response.status < 400 || response.status >= 600
    || typeof response.data?.code !== 'string' || !response.data.code
    || typeof response.data?.error !== 'string' || !response.data.error
    || !en?.[`error.${response.data?.code}`] || !zh?.[`error.${response.data?.code}`]);
  ok('L4 每种 UI 错误有稳定 code 与双语文案，35 种真实 HTTP 失败逐一命中',
    badResponses.length === 0 && missingTranslations.length === 0 && unlabeledErrors.length === 0 && unregisteredCodes.length === 0,
    `错误响应=${badResponses.map(([expected, status, response]) => `${expected}:${response.status}/${status}:${response.data?.code || '无code'}`).join(',') || '无'} 词典缺失=${missingTranslations.join(',') || '无'} 源码未登记=${unregisteredCodes.join(',') || '无'} 无码响应=${unlabeledErrors.length}/${observedErrors.length}`);

  // S8：绝对路径模型标识会让 UI 服务进程触碰库外文件，启动时就应拒绝。
  const invalidModelPort = await availablePort();
  const invalidModel = spawn(process.execPath, [CLI, 'ui', '--port', String(invalidModelPort), '--no-open'], {
    cwd: REPO, env: { ...ENV, AGENTMEM_RERANK_MODEL: path.join(outsideRoot, 'absolute-model') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let invalidOut = '', invalidErr = '';
  invalidModel.stdout.on('data', b => { invalidOut += b; });
  invalidModel.stderr.on('data', b => { invalidErr += b; });
  const invalidExit = await Promise.race([
    new Promise(resolve => invalidModel.once('exit', code => resolve(code))),
    new Promise(resolve => setTimeout(() => resolve(null), 2000)),
  ]);
  if (invalidModel.exitCode === null) {
    invalidModel.kill();
    await new Promise(resolve => invalidModel.once('exit', resolve));
  }
  ok('S8 UI 拒绝绝对路径精排模型标识并非零退出', invalidExit !== null && invalidExit !== 0
    && !invalidOut.includes('/#t='),
  `exit=${invalidExit} url=${invalidOut.trim().slice(0, 80)} err=${invalidErr.trim().slice(0, 80)}`);

  // 直接导入已安装依赖的纯校验工具（不经模型桩、不发网络请求），锁住底层“模型 ID 或本地路径”的分界。
  const { isValidHfModelId } = await import(pathToFileURL(path.join(REPO,
    'node_modules', '@huggingface', 'transformers', 'src', 'utils', 'hub', 'utils.js')).href);
  const invalidIds = [
    'owner/model--x', 'owner/model..x', 'owner/model.git', 'owner/model.ipynb',
    'owner/model.', 'owner/model-', `owner/${'x'.repeat(97)}`,
    '-owner/model', 'owner-/model', '.owner/model', 'owner./model',
  ];
  ok('S8 参数化模型夹具与已安装 transformers 的模型 ID 判定一致',
    isValidHfModelId('Xenova/bge-reranker-base') && invalidIds.every(id => !isValidHfModelId(id)));
  for (const modelId of invalidIds) {
    const testPort = await availablePort();
    const probe = spawn(process.execPath, [CLI, 'ui', '--port', String(testPort), '--no-open'], {
      cwd: REPO, env: { ...ENV, AGENTMEM_RERANK_MODEL: modelId }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    let printed;
    const printedUrl = new Promise(resolve => { printed = resolve; });
    probe.stdout.on('data', b => { out += b; if (out.includes('/#t=')) printed({ kind: 'url' }); });
    probe.stderr.on('data', b => { err += b; });
    const exited = new Promise(resolve => probe.once('exit', code => resolve({ kind: 'exit', code })));
    let timer;
    const timedOut = new Promise(resolve => { timer = setTimeout(() => resolve({ kind: 'timeout' }), 2000); });
    const outcome = await Promise.race([exited, printedUrl, timedOut]);
    clearTimeout(timer);
    if (probe.exitCode === null) { probe.kill(); await exited; }
    ok(`S8 非法模型 ID 启动拒绝：${modelId.length > 40 ? 'owner/97字' : modelId}`,
      !isValidHfModelId(modelId) && outcome.kind === 'exit' && outcome.code !== 0 && !out.includes('/#t='),
      `依赖判定=${isValidHfModelId(modelId)} 退出=${outcome.kind === 'exit' ? outcome.code : outcome.kind} URL=${out.includes('/#t=')} ${err.trim().slice(0, 60)}`);
  }

  // 相对 HOME 仍是合法的临时库；只清理由本轮 mkdtemp 建在 worktree 内的目录。
  const relativeHomeAbs = fs.mkdtempSync(path.join(REPO, 'agentmem-ui-relative-'));
  const relativeHome = path.relative(REPO, relativeHomeAbs);
  const relativePort = await availablePort();
  const relativeService = spawn(process.execPath, [CLI, 'ui', '--port', String(relativePort), '--no-open'], {
    cwd: REPO, env: { ...ENV, AGENTMEM_HOME: relativeHome, AGENTMEM_MODEL_CACHE: path.join(relativeHomeAbs, 'model-cache'),
      AGENTMEM_HISTORY_SOURCES: JSON.stringify({ claude: [path.join(relativeHomeAbs, 'sessions')] }) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let relativeOut = '', relativeErr = '';
  relativeService.stdout.on('data', b => { relativeOut += b; });
  relativeService.stderr.on('data', b => { relativeErr += b; });
  let relativeStatus = 0, relativeBoundaryStatus = 0, relativeLinkMade = false;
  const relativeLink = path.join(relativeHomeAbs, 'boundary-link');
  try {
    for (let i = 0; i < 50 && !relativeOut.includes('/#t=') && relativeService.exitCode === null; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const relativeToken = relativeOut.match(/#t=([^\s]+)/)?.[1];
    if (relativeToken) {
      try {
        const response = await fetch(`http://127.0.0.1:${relativePort}/api/memories`, {
          headers: { 'X-Agentmem-Token': relativeToken }, signal: AbortSignal.timeout(3000),
        });
        relativeStatus = response.status;
        if (relativeStatus === 200) {
          fs.symlinkSync(outsideLog, relativeLink, process.platform === 'win32' ? 'junction' : 'dir');
          relativeLinkMade = true;
          const blocked = await fetch(`http://127.0.0.1:${relativePort}/api/memories`, {
            headers: { 'X-Agentmem-Token': relativeToken }, signal: AbortSignal.timeout(3000),
          });
          relativeBoundaryStatus = blocked.status;
        }
      } catch { /* 断言展示服务状态 */ }
    }
  } finally {
    if (relativeService.exitCode === null) { relativeService.kill(); await new Promise(resolve => relativeService.once('exit', resolve)); }
    if (relativeLinkMade) {
      if (!fs.lstatSync(relativeLink).isSymbolicLink()
        || fs.realpathSync.native(relativeLink).toLowerCase() !== fs.realpathSync.native(outsideLog).toLowerCase()) {
        throw new Error('相对 HOME 临时链接不符，停止清理');
      }
      fs.unlinkSync(relativeLink);
    }
    const repoReal = fs.realpathSync.native(REPO);
    const tempReal = fs.realpathSync.native(relativeHomeAbs);
    if (path.dirname(tempReal).toLowerCase() !== repoReal.toLowerCase()
      || !path.basename(tempReal).startsWith('agentmem-ui-relative-')) throw new Error('临时 HOME 路径不符，停止清理');
    fs.rmSync(relativeHomeAbs, { recursive: true, force: false });
  }
  ok('S8 相对 AGENTMEM_HOME 可用且库外链接仍拒绝', relativeOut.includes('/#t=')
    && relativeStatus === 200 && relativeLinkMade && relativeBoundaryStatus === 403,
    `HOME=${relativeHome} status=${relativeStatus} link=${relativeBoundaryStatus} err=${relativeErr.trim().slice(0, 90)}`);
}
if (child.exitCode === null) {
  child.kill();
  await new Promise(resolve => child.once('exit', resolve));
}
if (started) {
  const again = spawn(process.execPath, [CLI, 'ui', '--port', String(port), '--no-open'], {
    cwd: REPO, env: ENV, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let nextOut = '';
  again.stdout.on('data', b => { nextOut += b; });
  for (let i = 0; i < 50 && !nextOut.includes(`${base}/#t=`) && again.exitCode === null; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const token2 = nextOut.match(/#t=([^\s]+)/)?.[1] || '';
  ok('S2 重启必须生成不同令牌', token2.length >= 28 && token2 !== token);
  if (again.exitCode === null) { again.kill(); await new Promise(resolve => again.once('exit', resolve)); }
}
const failed = results.filter(r => !r.pass);
console.log(`UI 验收：${results.length - failed.length}/${results.length} 通过。`);
if (failed.length) process.exitCode = 1;
