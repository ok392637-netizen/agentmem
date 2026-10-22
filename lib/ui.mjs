import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { ROOT, ensureDirs, addMemory } from './memo.mjs';
import { listCandidates, reviewCandidate } from './scribe.mjs';
import { queryHistory } from './chain.mjs';
import { assertDataBoundary, insideHome, validUIModel } from './data-boundary.mjs';
import { getMemory, listMemories, listHandoffs, listPresence, editMemory, forgetRecord, restoreMemory, undoEdit } from './memory-data.mjs';

const UI_DIR = path.resolve(import.meta.dirname, '..', 'ui');
export const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);
const WRITES = new Set(['/api/add', '/api/edit', '/api/forget', '/api/restore', '/api/undo-edit', '/api/review']);
const fail = (status, message) => Object.assign(new Error(message), { status });
const idValue = (value) => {
  if (typeof value !== 'string' || !/^[\w.-]{1,160}$/.test(value) || value === '.' || value === '..') throw fail(400, '记录编号无效');
  return value;
};
function stringValue(value, name, max, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > max) throw fail(400, `${name}必须是长度不超过 ${max} 的文字`);
  return value;
}
function memoryFields(body) {
  const title = stringValue(body.title, '标题', 2000);
  const text = stringValue(body.text, '正文', 200000);
  const type = stringValue(body.type, '类型', 80, 'note');
  const tags = body.tags === undefined ? [] : body.tags;
  if (!Array.isArray(tags) || tags.length > 100 || tags.some((t) => typeof t !== 'string' || t.length > 200)) throw fail(400, '标签须为不超过 100 项的文字列表');
  if (!title && !text.trim()) throw fail(400, '请填写标题或正文');
  return { title, text, type, tags };
}
async function readBody(req) {
  const parts = [];
  let bytes = 0;
  for await (const part of req) {
    bytes += part.length;
    if (bytes > 1024 * 1024) throw fail(413, '请求过大，请缩短正文后重试');
    parts.push(part);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw fail(400, '请求不是有效的 JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, '请求必须是 JSON 对象');
  return body;
}
function allowedFields(body, fields) {
  if (Object.keys(body).some((k) => !fields.includes(k))) throw fail(400, '请求含不支持的字段');
}

export async function startUI({ port = 7777, noOpen = false, agent = 'human' } = {}) {
  port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail(400, '端口须为 1 到 65535 的整数');
  if (!/^[\w.-]{1,80}$/.test(agent)) throw fail(400, 'UI 的 agent 名无效');
  if (process.env.AGENTMEM_RERANK_MODEL && !validUIModel(process.env.AGENTMEM_RERANK_MODEL)) throw fail(400, 'UI 模型必须是 Hugging Face 模型标识符，不能是本地路径');
  // CLI 的路径型故障注入仅用于验收；常驻服务不能继承任意库外屏障文件。
  if (/^(?:embed-wait:|read-wait:)/.test(process.env.AGENTMEM_FAULT || '')) throw fail(400, 'UI 不接受路径型故障注入');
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
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    let operation = null, auditId = '', status = 'failed';
    try {
      if (!hosts.has(req.headers.host)) throw fail(403, 'Host 不受信任');
      const raw = req.url || '/';
      let decoded;
      try { decoded = decodeURIComponent(raw.split('?')[0]); }
      catch { throw fail(404, '路径不存在'); }
      if (!raw.startsWith('/') || decoded.split(/[\\/]/).includes('..')) throw fail(404, '路径不存在');
      const url = new URL(raw, `http://127.0.0.1:${port}`);
      const route = url.pathname;
      if (!route.startsWith('/api/')) {
        if (req.method !== 'GET') throw fail(405, '静态文件只接受 GET');
        const asset = STATIC.get(route);
        if (!asset) throw fail(404, '路径不存在');
        const file = path.join(UI_DIR, asset[0]);
        if (!insideHome(UI_DIR, file)) throw fail(404, '路径不存在');
        const body = fs.readFileSync(file);
        res.writeHead(200, { 'Content-Type': asset[1] });
        res.end(body);
        return;
      }
      // 长度不对也进行一次固定长度比较，令牌不进 URL 查询串、cookie 或日志。
      const candidate = Buffer.from(req.headers['x-agentmem-token'] || '', 'utf8');
      const expected = Buffer.from(token, 'utf8');
      const equal = crypto.timingSafeEqual(candidate.length === expected.length ? candidate : Buffer.alloc(expected.length), expected);
      if (!equal || candidate.length !== expected.length) throw fail(401, '令牌无效，请用终端中的启动地址重新打开');
      assertDataBoundary(ROOT);
      if (WRITES.has(route)) {
        if (req.method !== 'POST') throw fail(405, '写操作只接受 POST');
        if (req.headers.origin !== undefined && !origins.has(req.headers.origin)) throw fail(403, 'Origin 不受信任');
        if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') throw fail(415, '写操作须使用 application/json');
        operation = route.slice('/api/'.length);
        const body = await readBody(req);
        // 读 body 会让出事件循环，落盘前再检查，避免这期间刚换上的库外链接。
        assertDataBoundary(ROOT);
        let result;
        switch (route) {
          case '/api/add':
            allowedFields(body, ['title', 'text', 'type', 'tags']);
            result = addMemory(agent, memoryFields(body));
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
          case '/api/review': {
            allowedFields(body, ['id', 'decision', 'reason']);
            auditId = idValue(body.id);
            if (!['approve', 'reject'].includes(body.decision)) throw fail(400, '请选择通过或驳回');
            const reason = stringValue(body.reason, '理由', 2000);
            if (body.decision === 'reject' && !reason.trim()) throw fail(400, '驳回理由必填');
            result = await reviewCandidate(ROOT, auditId, body.decision, reason);
            break;
          }
        }
        auditId = result.record?.id || result.id || auditId;
        status = 'ok';
        json(200, result);
        return;
      }
      if (req.method !== 'GET') throw fail(405, '查询只接受 GET');
      const params = url.searchParams;
      let data;
      switch (route) {
        case '/api/memories': {
          const q = stringValue(params.get('q') || '', '查询', 4000).trim();
          const page = Number(params.get('page') || 1);
          if (!Number.isSafeInteger(page) || page < 1) throw fail(400, '页码必须是正整数');
          // 同一进程的检索共用模型；串行补索引也避免并发首次加载出多份模型。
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
          if (params.has('raw')) throw fail(400, 'UI 只显示脱敏后的改动');
          const target = stringValue(params.get('path') || '', '路径', 4000).trim();
          data = target ? queryHistory(ROOT, { _: [target], limit: 100 }) : { items: [], total: 0, unknown: 0 };
          break;
        }
        default: throw fail(404, '接口不存在');
      }
      json(200, data);
    } catch (e) {
      if (!res.headersSent) json(e.status || 500, { error: e.status ? e.message : '读取或写入失败，请检查数据目录后重试' });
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
