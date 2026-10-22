import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, addMemory, forgetMemory, recallMemories, readPresence, overlaps, selectFacts, handoffCoverage, forgottenIds } from './memo.mjs';
import { appendVerified, completeLines } from './jsonl.mjs';
import { assertUIDataBoundary } from './data-boundary.mjs';

const problem = (status, message) => Object.assign(new Error(message), { status });
const byTime = (a, b) => String(b.ts || '').localeCompare(String(a.ts || '')) || String(a.id).localeCompare(String(b.id));

// 日志仍是真相源；浏览和详情不需要为整库补向量，空库也能立即打开。
export function readMemoryRecords(kind = 'memory') {
  const dir = path.join(ROOT, kind === 'handoff' ? 'facts' : 'log');
  let files;
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const records = [];
  for (const f of files) for (const line of completeLines(fs.readFileSync(path.join(dir, f), 'utf8'))) {
    try { const r = JSON.parse(line); if (r && typeof r === 'object') records.push(r); }
    catch { /* 和索引一样跳过坏行，完整的原记录保留。 */ }
  }
  return records;
}

export function memorySnapshot() {
  assertUIDataBoundary(ROOT);
  const memory = readMemoryRecords();
  const handoff = readMemoryRecords('handoff');
  const forgotten = forgottenIds([...memory, ...handoff]);
  const unique = (rows) => [...new Map(rows.filter((r) => r.id && !r.forget).map((r) => [r.id, r])).values()].sort(byTime);
  return { memory: unique(memory), handoff: unique(handoff), forgotten };
}

export function getMemory(id) {
  const data = memorySnapshot();
  for (const kind of ['memory', 'handoff']) {
    const record = data[kind].find((r) => r.id === id);
    if (record) return { record, kind, forgotten: data.forgotten.has(id) };
  }
  throw problem(404, '记录不存在，请刷新列表');
}

export async function listMemories({ q = '', type = '', agent = '', page = 1 } = {}) {
  const ranked = q ? await recallMemories(q, { limit: 50 }) : null;
  assertUIDataBoundary(ROOT);
  const snapshot = memorySnapshot();
  const all = snapshot.memory.filter((r) => !snapshot.forgotten.has(r.id));
  const counts = Object.create(null);
  for (const r of all) counts[r.type || 'note'] = (counts[r.type || 'note'] || 0) + 1;
  const agents = [...new Set(all.map((r) => r.agent))].sort();
  const byId = new Map(all.map((r) => [r.id, r]));
  let rows = ranked ? ranked.filter((r) => byId.has(r.row.id)).map((r) => ({
    ...byId.get(r.row.id), score: r.score, sim: r.sim || 0, rr: typeof r.rr === 'number' ? r.rr : null, via: [...r.via],
  })) : all;
  rows = rows.filter((r) => (!type || r.type === type) && (!agent || r.agent === agent));
  const total = rows.length;
  const last = Math.max(1, Math.ceil(total / 50));
  page = q ? 1 : Math.min(page, last);
  return { items: q ? rows : rows.slice((page - 1) * 50, page * 50), total, page, pageSize: 50, counts, agents };
}

export function listHandoffs(repo) {
  const data = memorySnapshot();
  const all = data.handoff.filter((r) => !data.forgotten.has(r.id));
  const repos = [...new Set(all.map((r) => r.repo || r.cwd).filter(Boolean))];
  const selected = repo || repos[0] || '';
  const items = selectFacts(all, selected, {}, Number.MAX_SAFE_INTEGER);
  return { items, repos, repo: selected, coverage: handoffCoverage() };
}

export function listPresence() {
  const items = readPresence();
  const collisions = [];
  for (let a = 0; a < items.length; a++) for (let b = a + 1; b < items.length; b++) {
    if (items[a].cwd && items[b].cwd && overlaps(items[a].cwd, items[b].cwd)) {
      collisions.push({ agents: [items[a].agent, items[b].agent], cwd: items[a].cwd });
    }
  }
  return { items, collisions };
}

export function editMemory(agent, id, fields) {
  const old = getMemory(id);
  if (old.kind !== 'memory' || old.forgotten) throw problem(409, '该记忆已被忘记或不是可编辑的记忆，请刷新');
  const { record } = addMemory(agent, { ...fields, tags: [...fields.tags, `edited-from:${id}`] });
  // 新记录回读成功之后才墓碑旧记录；失败时两条都留着，不能丢掉原文。
  try { forgetMemory(agent, id, `改写为 ${record.id}`); }
  catch { throw problem(503, `新记录 ${record.id} 已保存，旧记录未能忘记，请刷新后处理`); }
  return { record, previousId: id };
}

export function forgetRecord(agent, id, reason) {
  const old = getMemory(id);
  if (!old.forgotten) forgetMemory(agent, id, reason);
  return { id };
}

export function restoreMemory(agent, id) {
  const old = getMemory(id);
  if (!old.forgotten) throw problem(409, '原记录尚未忘记，未创建重复记录');
  const tags = [...(Array.isArray(old.record.tags) ? old.record.tags : []), `restored-from:${id}`];
  if (old.kind === 'memory') return addMemory(agent, { ...old.record, tags });
  const record = { ...old.record, id: crypto.randomUUID(), ts: new Date().toISOString(), agent, tags };
  appendVerified(path.join(ROOT, 'facts', `${agent}.jsonl`), record);
  return { record };
}

export function undoEdit(agent, id, previousId) {
  const edited = getMemory(id);
  if (edited.forgotten || !Array.isArray(edited.record.tags) || !edited.record.tags.includes(`edited-from:${previousId}`)) {
    throw problem(409, '这条记录已经变化，无法撤销该次编辑，请刷新');
  }
  const restored = restoreMemory(agent, previousId);
  try { forgetMemory(agent, id, `撤销编辑，恢复为 ${restored.record.id}`); }
  catch { throw problem(503, `原内容已恢复为 ${restored.record.id}，编辑版本未能忘记，请刷新后处理`); }
  return { record: restored.record };
}
