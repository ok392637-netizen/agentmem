// ============================================================================
// append-only JSONL 的两个小工具：安全追加一行、找一个 id 有没有**完整**地写进去过。
//
// 为什么单独成文件：memo.mjs 的 add/forget 和 scribe.mjs 的 review 都往同一批 log/<agent>.jsonl
// 里追加，规则必须一致。add 刻意不拿任何锁（它被 agent 高频调用，绝不能被一个跑几分钟的
// review 挡住），所以「半截行」这种状态是真实存在的，两边都得认。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';

// 追加一条记录。文件末尾若是半截行（上次写到一半被杀、断电），先补一个换行把它隔开 ——
// 不补的话新记录会接在半截行后面，两条一起变成解析不了的垃圾（Codex 第三轮复核指出）。
// 半截行本身留着：它是「当时发生过什么」的唯一痕迹，索引会跳过它（解析不了）。
//
// 「看文件尾」和「追加」之间不是原子的，可能和不拿锁的 `memo add` 交错（Codex 第四轮复核指出）。
// 推演过后果：两边都看到半截尾、都补了换行 → 两条记录之间多一个空行；空行在 completeLines 里
// 被滤掉，idInLogs 也不认它。所以没加锁 —— 为了一个空行让 add 去等跑几分钟的 review，不值。
export function appendRecord(file, rec) {
  let lead = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const { size } = fs.fstatSync(fd);
      if (size > 0) {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) lead = '\n';
      }
    } finally { fs.closeSync(fd); }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;   // 文件还不存在是正常的；别的读错误不能当没事继续写
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${lead}${JSON.stringify(rec)}\n`, 'utf8');
}

// log/ 下任何一个文件里，有没有一行**能完整解析**且 id 等于它。
//
// ⚠️ 必须解析，不能查子串。原来查 `"id":"<uuid>"` 子串，Codex 第三轮复核注入了一个只写了
//    `{"id":"<uuid>",` 的半截行 —— 子串照样命中，review 判「已进库」、删掉了完整的候选，
//    而 log 里那半行谁也解析不了：候选彻底丢了。
// 扫整个 log/ 而不是只看 `${agent}.jsonl`：文件名和 agent 名不总是一一对应
// （迁移进来的旧记忆，agent 是 `legacy:claude-memo`，文件却叫 `legacy_claude-memo.jsonl`）。
// 读失败（ENOENT 以外）**直接抛**：读不了就判断不了，判断不了就不能接着提交 ——
// 原来吞掉读错误当成「没结论」，实测会让同一个 id 进库两次。
export function idInLogs(logDir, id) {
  let names;
  try { names = fs.readdirSync(logDir).filter((f) => f.endsWith('.jsonl')); } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
  for (const f of names) {
    const text = fs.readFileSync(path.join(logDir, f), 'utf8');
    if (!text.includes(id)) continue;                       // 绝大多数文件在这一步就跳过
    for (const line of text.split('\n')) {
      if (!line.includes(id)) continue;
      try { if (JSON.parse(line).id === id) return true; } catch { /* 半截行不算 */ }
    }
  }
  return false;
}

// 取完整的行。并发的 add 正写到一半时，文件尾是半截行 —— 原来 syncIndex 会把它数进「已索引行数」，
// 等那一行写完，它就再也不会被索引了（Codex 第三轮复核复现）。
// 文件尾没有换行、但**能完整解析**的那一行也算：JSON 对象的前缀不可能是合法 JSON，能解析就是写全了，
// 只差最后那个换行（写到换行之前被杀）。不算它的话，idInLogs 说「已进库」、索引却永远看不见它，
// 两边对「完整」的定义不一致（Codex 第四轮复核指出）。现在两边都是「能解析 = 完整」。
export function completeLines(text) {
  const cut = text.lastIndexOf('\n') + 1;
  const lines = text.slice(0, cut).split('\n').filter((l) => l.trim());
  const tail = text.slice(cut);
  if (tail.trim()) {
    try { JSON.parse(tail); lines.push(tail); } catch { /* 半截行：等它写完再算 */ }
  }
  return lines;
}
