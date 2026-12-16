// 网页服务入口：CLI 调用 startUI；本模块向共享记忆、审核与历史模块取数，并把结果及稳定错误码送给浏览器。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { ROOT, ensureDirs, addMemory } from './memo.mjs';
import { listCandidates, reviewCandidate } from './scribe.mjs';
import { queryHistory, loadChain } from './chain.mjs';
import { assertDataBoundary, insideHome, validUIModel } from './data-boundary.mjs';
import { getMemory, listMemories, listHandoffs, listPresence, editMemory, forgetRecord, restoreMemory, undoEdit, muteRecord, unmuteRecord } from './memory-data.mjs';
import { en } from '../ui/i18n.js';

const UI_DIR = path.resolve(import.meta.dirname, '..', 'ui');
export const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
]);
const WRITES = new Set(['/api/add', '/api/edit', '/api/forget', '/api/restore', '/api/undo-edit', '/api/review', '/api/mute', '/api/unmute']);
// 错误白名单从前端纯词典取得，避免两份清单漂移；只有这些业务码允许保留兼容原文。
const UI_ERROR_CODES = new Set(Object.keys(en).filter(key => key.startsWith('error.')).map(key => key.slice('error.'.length)));
// 共享模块的错误原文要保留给旧客户端；HTTP 边界在这里映射，不改变 CLI 的抛错消息。
const upstreamCodes = new Map([
  ['数据目录含指向库外的路径，服务拒绝访问', 'data_boundary'],
  ['后台正在审，稍后再试', 'review_lock_busy'],
  ['拿不到 writer 锁，未提交', 'review_lock_unavailable'],
  ['候选已经处理或不存在，请刷新', 'review_candidate_not_found'],
  ['候选身份或编号无效，未提交', 'review_candidate_invalid'],
  ['候选已有结论，未重复提交', 'review_already_decided'],
  ['写入后未能回读确认，候选保留，请重试', 'review_not_confirmed'],
]);
/** 以状态 status、词典键 uiCode、兼容消息 message 与可选安全参数 uiParams 构造错误，供响应层分类。 */
const fail = (status, uiCode, message, uiParams) => Object.assign(new Error(message), { status, uiCode, uiParams });
/** 校验浏览器提供的记录编号 value，返回可传给共享记忆模块的编号；拒绝路径式编号。 */
const idValue = (value) => {
  if (typeof value !== 'string' || !/^[\w.-]{1,160}$/.test(value) || value === '.' || value === '..') throw fail(400, 'invalid_id', '记录编号无效');
  return value;
};
/** 校验请求字段 value：name 用于兼容错误文本，max 是长度上限，fallback 是缺省值；返回可用文本，并只传字段代号给翻译层。 */
function stringValue(value, name, max, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > max) {
    const field = { 标题: 'title', 正文: 'body', 类型: 'type', 原因: 'reason', 理由: 'reviewReason', 查询: 'query', 路径: 'path' }[name];
    throw fail(400, 'invalid_string', `${name}必须是长度不超过 ${max} 的文字`, { field, max });
  }
  return value;
}
/** 从新增或编辑请求 body 提取记忆字段，返回共享写入模块接受的形状；统一校验避免两种操作分叉。 */
function memoryFields(body) {
  const title = stringValue(body.title, '标题', 2000);
  const text = stringValue(body.text, '正文', 200000);
  const type = stringValue(body.type, '类型', 80, 'note');
  const tags = body.tags === undefined ? [] : body.tags;
  if (!Array.isArray(tags) || tags.length > 100 || tags.some((t) => typeof t !== 'string' || t.length > 200)) throw fail(400, 'invalid_tags', '标签须为不超过 100 项的文字列表');
  if (!title && !text.trim()) throw fail(400, 'memory_content_required', '请填写标题或正文');
  return { title, text, type, tags };
}
/** 读取写请求 req 的 JSON 对象，返回已解析对象；限制字节数以免把过大请求交给解析器。 */
async function readBody(req) {
  const parts = [];
  let bytes = 0;
  for await (const part of req) {
    bytes += part.length;
    if (bytes > 1024 * 1024) throw fail(413, 'request_too_large', '请求过大，请缩短正文后重试');
    parts.push(part);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw fail(400, 'invalid_json', '请求不是有效的 JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'json_object_required', '请求必须是 JSON 对象');
  return body;
}
/** 校验请求 body 只含该操作允许的 fields，成功时不返回数据；额外字段可能是客户端版本不匹配。 */
function allowedFields(body, fields) {
  if (Object.keys(body).some((k) => !fields.includes(k))) throw fail(400, 'unsupported_fields', '请求含不支持的字段');
}

/** 启动 port 上的本机 UI，noOpen 控制是否打开浏览器，agent 标记写入者；返回服务实例与内存令牌。 */
export async function startUI({ port = 7777, noOpen = false, agent = 'human' } = {}) {
  port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail(400, 'invalid_port', '端口须为 1 到 65535 的整数');
  if (!/^[\w.-]{1,80}$/.test(agent)) throw fail(400, 'invalid_agent', 'UI 的 agent 名无效');
  if (process.env.AGENTMEM_RERANK_MODEL && !validUIModel(process.env.AGENTMEM_RERANK_MODEL)) throw fail(400, 'invalid_ui_model', 'UI 模型必须是 Hugging Face 模型标识符，不能是本地路径');
  // CLI 的路径型故障注入仅用于验收；常驻服务不能继承任意库外屏障文件。
  if (/^(?:embed-wait:|read-wait:)/.test(process.env.AGENTMEM_FAULT || '')) throw fail(400, 'invalid_ui_fault', 'UI 不接受路径型故障注入');
  fs.mkdirSync(ROOT, { recursive: true });
  assertDataBoundary(ROOT);
  ensureDirs();
  // UI 不沿用机器级模型缓存覆盖项，数据读取范围随启动时的库固定。
  process.env.AGENTMEM_MODEL_CACHE = path.resolve(ROOT, 'model-cache');
  process.env.AGENTMEM_UI = '1';
  const tokenBytes = crypto.randomBytes(32);
  const token = tokenBytes.toString('hex');
  const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  let search = Promise.resolve();
  /** 处理浏览器请求 req 并写入响应 res；先设安全头，再统一鉴权与错误 JSON。 */
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    /** 将 HTTP 状态 status 与数据 data 序列化为响应，返回时已结束请求；由唯一出口保证 MIME。 */
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    let operation = null, auditId = '', status = 'failed';
    try {
      if (!hosts.has(req.headers.host)) throw fail(403, 'invalid_host', 'Host 不受信任');
      const raw = req.url || '/';
      let decoded;
      try { decoded = decodeURIComponent(raw.split('?')[0]); }
      catch { throw fail(404, 'path_not_found', '路径不存在'); }
      if (!raw.startsWith('/') || decoded.split(/[\\/]/).includes('..')) throw fail(404, 'path_not_found', '路径不存在');
      const url = new URL(raw, `http://127.0.0.1:${port}`);
      const route = url.pathname;
      if (!route.startsWith('/api/')) {
        if (req.method !== 'GET') throw fail(405, 'static_method_not_allowed', '静态文件只接受 GET');
        const asset = STATIC.get(route);
        if (!asset) throw fail(404, 'path_not_found', '路径不存在');
        const file = path.join(UI_DIR, asset[0]);
        if (!insideHome(UI_DIR, file)) throw fail(404, 'path_not_found', '路径不存在');
        const body = fs.readFileSync(file);
        res.writeHead(200, { 'Content-Type': asset[1] });
        res.end(body);
        return;
      }
      // 长度不对也进行一次固定长度比较，令牌不进 URL 查询串、cookie 或日志。
      const candidate = Buffer.from(req.headers['x-agentmem-token'] || '', 'utf8');
      const expected = Buffer.from(token, 'utf8');
      const equal = crypto.timingSafeEqual(candidate.length === expected.length ? candidate : Buffer.alloc(expected.length), expected);
      if (!equal || candidate.length !== expected.length) throw fail(401, 'invalid_token', '令牌无效，请用终端中的启动地址重新打开');
      assertDataBoundary(ROOT);
      if (WRITES.has(route)) {
        if (req.method !== 'POST') throw fail(405, 'write_method_not_allowed', '写操作只接受 POST');
        if (req.headers.origin !== undefined && !origins.has(req.headers.origin)) throw fail(403, 'invalid_origin', 'Origin 不受信任');
        if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') throw fail(415, 'json_content_type_required', '写操作须使用 application/json');
        operation = route.slice('/api/'.length);
        const body = await readBody(req);
        // 读 body 会让出事件循环，落盘前再检查，避免这期间刚换上的库外链接。
        assertDataBoundary(ROOT);
        let result;
        switch (route) {
          case '/api/add':
            allowedFields(body, ['title', 'text', 'type', 'tags']);
            result = addMemory(agent, { ...memoryFields(body), probeGit: false });
            break;
          case '/api/edit':
            allowedFields(body, ['id', 'title', 'text', 'type', 'tags']);
            auditId = idValue(body.id);
            result = editMemory(agent, auditId, memoryFields(body));
            break;
          case '/api/forget':
            allowedFields(body, ['id', 'reason']);
            auditId = idValue(body.id);
            result = forgetRecord(agent, auditId, stringValue(body.reason, '原因', 2000));
            break;
          case '/api/restore':
            allowedFields(body, ['id']);
            auditId = idValue(body.id);
            result = restoreMemory(agent, auditId);
            break;
          case '/api/undo-edit':
            allowedFields(body, ['id', 'previousId']);
            auditId = idValue(body.id);
            result = undoEdit(agent, auditId, idValue(body.previousId));
            break;
          case '/api/mute':
            allowedFields(body, ['id']);
            auditId = idValue(body.id);
            result = muteRecord(agent, auditId);
            break;
          case '/api/unmute':
            allowedFields(body, ['id']);
            auditId = idValue(body.id);
            result = unmuteRecord(agent, auditId);
            break;
          case '/api/review': {
            allowedFields(body, ['id', 'decision', 'reason']);
            auditId = idValue(body.id);
            if (!['approve', 'reject'].includes(body.decision)) throw fail(400, 'invalid_review_decision', '请选择通过或驳回');
            const reason = stringValue(body.reason, '理由', 2000);
            if (body.decision === 'reject' && !reason.trim()) throw fail(400, 'reject_reason_required', '驳回理由必填');
            result = await reviewCandidate(ROOT, auditId, body.decision, reason);
            break;
          }
        }
        auditId = result.record?.id || result.id || auditId;
        status = 'ok';
        json(200, result);
        return;
      }
      if (req.method !== 'GET') throw fail(405, 'read_method_not_allowed', '查询只接受 GET');
      const params = url.searchParams;
      let data;
      switch (route) {
        case '/api/memories': {
          const q = stringValue(params.get('q') || '', '查询', 4000).trim();
          const page = Number(params.get('page') || 1);
          if (!Number.isSafeInteger(page) || page < 1) throw fail(400, 'invalid_page', '页码必须是正整数');
          // 同一进程的检索共用模型；串行补索引也避免并发首次加载出多份模型。
          /** 以当前查询词 q、页码 page 和请求筛选项读取列表；每次排队执行前重查数据目录边界。 */
          const task = () => { assertDataBoundary(ROOT); return listMemories({ q, page, type: params.get('type') || '', agent: params.get('agent') || '' }); };
          if (q) { const pending = search.then(task, task); search = pending.catch(() => {}); data = await pending; }
          else data = await task();
          break;
        }
        case '/api/memory': data = getMemory(idValue(params.get('id'))); break;
        case '/api/presence': data = listPresence(); break;
        case '/api/handoffs': data = listHandoffs(params.get('repo') || undefined); break;
        case '/api/pending': data = { items: listCandidates(ROOT).map(({ candidate }) => ({ ...candidate, kind: candidate.kind === 'handoff' ? 'handoff' : 'experience' })) }; break;
        case '/api/history': {
          if (params.has('raw')) throw fail(400, 'raw_history_forbidden', 'UI 只显示脱敏后的改动');
          const target = stringValue(params.get('path') || '', '路径', 4000).trim();
          data = target ? queryHistory(ROOT, { _: [target], limit: 100 }) : { items: [], total: 0, unknown: 0 };
          if (data.items.length) {
            // 坑：files 把未知路径占位与真实路径混在文本里，必须从原操作取结构，不能按中文后缀猜。
            const operations = new Map([...loadChain(ROOT).calls.values()].map((call) => [call.id, call.ops]));
            data.items = data.items.map((item) => ({ ...item, fileEntries: (operations.get(item.id) || []).map((op) => ({ op: op.op, path: op.path?.resolved || op.path?.raw || null, moveTo: op.moveTo?.resolved || op.moveTo?.raw || null })) }));
          }
          break;
        }
        default: throw fail(404, 'api_not_found', '接口不存在');
      }
      json(200, data);
    } catch (e) {
      if (!res.headersSent) {
        const candidate = e.uiCode || (e.status && upstreamCodes.get(e.message));
        const code = UI_ERROR_CODES.has(candidate) ? candidate : 'internal_error';
        // 坑：未知上游异常的消息可能含本机路径，只对已分类的业务错误保留原文。
        json(e.status || 500, {
          error: code === 'internal_error' ? '读取或写入失败，请检查数据目录后重试' : e.message,
          code,
          ...(code !== 'internal_error' && e.uiParams ? { params: e.uiParams } : {}),
        });
      }
      else res.destroy();
    } finally {
      if (operation) process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), operation, id: auditId, status })}\n`);
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${port}/#t=${token}`;
  process.stdout.write(`${url}\n`);
  if (!noOpen) {
    const command = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    execFile(command[0], command[1], { windowsHide: true }, (e) => {
      if (e) process.stderr.write('memo: 无法打开浏览器，请打开终端中的地址\n');
    });
  }
  return { server, token, url };
}
