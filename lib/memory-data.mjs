// 网页数据适配层：UI 服务调用这里读取与修改记忆；这里调用共享日志、索引和边界检查，返回记录或带 HTTP 信息的错误。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, addMemory, forgetMemory, recallMemories, readPresence, overlaps, selectFacts, handoffCoverage, forgottenIds, readMutes, muteMemory, unmuteMemory } from './memo.mjs';
import { appendVerified, completeLines } from './jsonl.mjs';
import { assertUIDataBoundary } from './data-boundary.mjs';

/** 根据状态 status、词典键 uiCode、兼容消息 message 与可选安全参数 uiParams 构造错误，供 UI 响应层分类。 */
const problem = (status, uiCode, message, uiParams) => Object.assign(new Error(message), { status, uiCode, uiParams });
/** 比较记录 a、b 的时间与编号，返回降序排序值；同一时间用编号保证列表稳定。 */
const byTime = (a, b) => String(b.ts || '').localeCompare(String(a.ts || '')) || String(a.id).localeCompare(String(b.id));

/** 读取 kind 指定的记忆或交接日志，返回完整记录数组；容忍缺目录和坏行，让空库仍可浏览。 */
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

/** 汇总记忆与交接日志，返回去重记录和墓碑编号；用日志真相源避免浏览时先构建向量索引。 */
export function memorySnapshot() {
  assertUIDataBoundary(ROOT);
  const memory = readMemoryRecords();
  const handoff = readMemoryRecords('handoff');
  const forgotten = forgottenIds([...memory, ...handoff]);
  /** 将同一类别的 rows 按编号去重并按时间排序，返回可显示的记录；墓碑另行保存。 */
  const unique = (rows) => [...new Map(rows.filter((r) => r.id && !r.forget).map((r) => [r.id, r])).values()].sort(byTime);
  return { memory: unique(memory), handoff: unique(handoff), forgotten };
}

/** 按 id 查日志和交接点，返回记录、类别、忘记状态与静音状态；保留墓碑信息供恢复与冲突判断。 */
export function getMemory(id) {
  const data = memorySnapshot();
  const { muted } = readMutes(ROOT);
  for (const kind of ['memory', 'handoff']) {
    const record = data[kind].find((r) => r.id === id);
    if (record) return { record, kind, forgotten: data.forgotten.has(id), muted: kind === 'memory' && muted.has(id) };
  }
  throw problem(404, 'memory_not_found', '记录不存在，请刷新列表');
}

/** 按搜索词 q、类别 type、作者 agent 和页码 page 返回列表及筛选计数；有搜索词时沿用共享召回排序。 */
export async function listMemories({ q = '', type = '', agent = '', page = 1 } = {}) {
  const ranked = q ? await recallMemories(q, { limit: 50 }) : null;
  assertUIDataBoundary(ROOT);
  const snapshot = memorySnapshot();
  const { muted } = readMutes(ROOT);
  const all = snapshot.memory.filter((r) => !snapshot.forgotten.has(r.id));
  const counts = Object.create(null);
  for (const r of all) counts[r.type || 'note'] = (counts[r.type || 'note'] || 0) + 1;
  const agents = [...new Set(all.map((r) => r.agent))].sort();
  const byId = new Map(all.map((r) => [r.id, r]));
  let rows = ranked ? ranked.filter((r) => byId.has(r.row.id)).map((r) => ({
    ...byId.get(r.row.id), score: r.score, sim: r.sim || 0, rr: typeof r.rr === 'number' ? r.rr : null, via: [...r.via], muted: muted.has(r.row.id),
  })) : all.map((r) => ({ ...r, muted: muted.has(r.id) }));
  rows = rows.filter((r) => (!type || r.type === type) && (!agent || r.agent === agent));
  const total = rows.length;
  const last = Math.max(1, Math.ceil(total / 50));
  page = q ? 1 : Math.min(page, last);
  return { items: q ? rows : rows.slice((page - 1) * 50, page * 50), total, page, pageSize: 50, counts, agents };
}

/** 按仓库 repo 筛选未忘记的交接点，返回交接记录、仓库选项和采集说明；空选择落到首个仓库。 */
export function listHandoffs(repo) {
  const data = memorySnapshot();
  const all = data.handoff.filter((r) => !data.forgotten.has(r.id));
  const repos = [...new Set(all.map((r) => r.repo || r.cwd).filter(Boolean))];
  const selected = repo || repos[0] || '';
  const items = selectFacts(all, selected, {}, Number.MAX_SAFE_INTEGER);
  return { items, repos, repo: selected, coverage: handoffCoverage() };
}

/** 读取在线代理并返回位置及目录重叠提醒；共用 CLI 的重叠判断以保持冲突语义一致。 */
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

/** 以作者 agent 把旧编号 id 的新字段 fields 追加为新记录并墓碑旧记录，返回新旧编号；失败时保留已落盘的新记录。 */
export function editMemory(agent, id, fields) {
  const old = getMemory(id);
  if (old.kind !== 'memory' || old.forgotten) throw problem(409, 'memory_not_editable', '该记忆已被忘记或不是可编辑的记忆，请刷新');
  const { id: _id, ts: _ts, agent: _agent, ...preserved } = old.record;
  const { record } = addMemory(agent, {
    ...preserved,
    cwd: typeof preserved.cwd === 'string' ? preserved.cwd : '',
    probeGit: false,
    ...fields,
    tags: [...fields.tags, `edited-from:${id}`],
  });
  // 新记录回读成功之后才墓碑旧记录；失败时两条都留着，不能丢掉原文。
  try { forgetMemory(agent, id, `改写为 ${record.id}`); }
  catch { throw problem(503, 'edit_partial_save', `新记录 ${record.id} 已保存，旧记录未能忘记，请刷新后处理`, { id: record.id }); }
  return { record, previousId: id };
}

/** 由作者 agent 按原因 reason 忘记编号 id，返回该编号；已忘记时不重复写墓碑。 */
export function forgetRecord(agent, id, reason) {
  const old = getMemory(id);
  if (!old.forgotten) forgetMemory(agent, id, reason);
  return { id };
}

/** 以作者 agent 恢复已忘记的编号 id，返回新记录；用新编号而不撤销原墓碑以守住追加式日志。 */
export function restoreMemory(agent, id) {
  const old = getMemory(id);
  if (!old.forgotten) throw problem(409, 'restore_not_forgotten', '原记录尚未忘记，未创建重复记录');
  const tags = [...(Array.isArray(old.record.tags) ? old.record.tags : []), `restored-from:${id}`];
  if (old.kind === 'memory') return addMemory(agent, { ...old.record, cwd: typeof old.record.cwd === 'string' ? old.record.cwd : '', probeGit: false, tags });
  const record = { ...old.record, id: crypto.randomUUID(), ts: new Date().toISOString(), agent, tags };
  appendVerified(path.join(ROOT, 'facts', `${agent}.jsonl`), record);
  return { record };
}

/** 由作者 agent 撤销编辑编号 id 并恢复旧编号 previousId，返回恢复记录；先恢复再墓碑编辑版本以避免内容丢失。 */
export function undoEdit(agent, id, previousId) {
  const edited = getMemory(id);
  if (edited.forgotten || !Array.isArray(edited.record.tags) || !edited.record.tags.includes(`edited-from:${previousId}`)) {
    throw problem(409, 'undo_edit_conflict', '这条记录已经变化，无法撤销该次编辑，请刷新');
  }
  const restored = restoreMemory(agent, previousId);
  try { forgetMemory(agent, id, `撤销编辑，恢复为 ${restored.record.id}`); }
  catch { throw problem(503, 'undo_partial_save', `原内容已恢复为 ${restored.record.id}，编辑版本未能忘记，请刷新后处理`, { id: restored.record.id }); }
  return { record: restored.record };
}

/** 由作者 agent 将经验记忆 id 设为不自动注入，返回目标 id 与本次操作编号。 */
export function muteRecord(agent, id) {
  const old = getMemory(id);
  if (old.kind !== 'memory' || old.forgotten) throw problem(409, 'memory_not_mutable', '该记忆已被忘记或不是可静音的经验记忆，请刷新');
  const { record } = muteMemory(agent, id);
  return { id, muted: true, operationId: record.id, ts: record.ts };
}

/** 由作者 agent 恢复经验记忆 id 的自动注入，返回目标 id 与本次操作编号。 */
export function unmuteRecord(agent, id) {
  const old = getMemory(id);
  if (old.kind !== 'memory' || old.forgotten) throw problem(409, 'memory_not_mutable', '该记忆已被忘记或不是可静音的经验记忆，请刷新');
  const { record } = unmuteMemory(agent, id);
  return { id, muted: false, operationId: record.id, ts: record.ts };
}
