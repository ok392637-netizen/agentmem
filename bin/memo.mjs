#!/usr/bin/env node
// ============================================================================
// memo CLI 入口：解析子命令和身份，把实际工作交给 lib/。
//
// 谁调用它：用户、recall hook、auto worker 和验收脚本；它调用 lib/memo（记忆与检索）、
// lib/scribe（自动记忆）、lib/chain（修改历史）和 lib/handoff（交接点）。
// 核心数据流：argv -> 身份校验 -> ensureDirs/presence -> 对应 cmd*；
// flywheel 只读 signals/*.jsonl，不经过索引，也不写任何状态。
// ============================================================================
import fs from 'node:fs';
import { ROOT, ensureDirs, touchPresence, cmdAdd, cmdForget, cmdMute, cmdUnmute, cmdRecall, cmdWho, cmdReindex, cmdFlywheel, SCRIBE_CTX } from '../lib/memo.mjs';
import { cmdScribe, cmdReview, cmdPending } from '../lib/scribe.mjs';
import { cmdHistoryScan, cmdHistoryQuery, cmdHistoryProbe, cmdHistoryRedact } from '../lib/chain.mjs';
import { cmdHandoff, nextDue } from '../lib/handoff.mjs';

// ---------------------------------------------------------------- 参数解析
// 不引入 CLI 框架：四个命令、六七个选项，手写比依赖便宜。
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

function die(msg) {
  process.stderr.write(`memo: ${msg}\n`);
  process.exit(1);
}

// 归属错了比没有更糟：缺身份一律拒绝，绝不默认成某个 agent。
function resolveAgent(args) {
  const name = (typeof args.agent === 'string' && args.agent.trim())
    || (process.env.AGENTMEM_AGENT || '').trim();
  if (!name) {
    die('缺少 agent 身份。设置环境变量 AGENTMEM_AGENT，或传 --agent <名字>。'
      + '\n     不提供默认值是刻意的：记错归属比没有归属更糟。');
  }
  if (!/^[\w.:-]+$/.test(name)) die(`agent 名只允许字母数字和 . : _ -，收到：${name}`);
  return name;
}

// ---------------------------------------------------------------- 入口
async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));

  if (!cmd || cmd === '--help' || cmd === '-h') {
    process.stdout.write(`${[
      'memo —— 多 agent 共享记忆（本地）',
      '',
      '  memo add --title "…" [--text "…"] [--type …] [--tags a,b] [--scene …] [--scope …] [--search-keys k1,k2]   写一条',
      '      正文从管道进来时加 --stdin：  echo "…" | memo add --title "…" --stdin',
      '  memo recall <查询词> [--limit 8] [--no-rerank] [--exclude-muted] 检索（默认带交叉编码器精排）',
      '  memo mute <id> | --list                                        不自动注入某条记忆 / 查看已静音列表',
      '  memo unmute <id>                                               恢复自动注入',
      '  memo ui [--port 7777] [--no-open]                              本机网页界面',
      '  memo who                                                      谁在线 + 撞车预警',
      '  memo reindex                                                  从日志重建索引',
      '',
      '  memo scribe [--agent X] [--init] [--probe]   扫会话记录，自动产出候选记忆',
      '      首次务必先跑 --init：把水位对到当前末尾，否则会回溯全部历史会话',
      '  memo review [--limit N]                      交给**另一个家族**的模型审，通过才进库',
      '  memo pending                                 看待审的和被驳回的',
      '  memo history <路径> [--grep 文本] [--by agent] [--since 日期] [--limit N] [--diff] [--raw] [--unknown]',
      '                                               这个文件被哪个 agent、什么时候、在什么上下文里改过（只读）',
      '  memo history --scan | --probe | --redact <id>  扫各家会话记录建索引 / 自检覆盖 / 清掉一条误存的摘要',
      '  memo handoff --scan | --now                   给停下来的会话写交接点（--now 不等两小时）',
      '  memo recall --facts [--repo 路径] [--by agent] [--since 日期] [--limit N]',
      '                                               这个仓库最近的交接点：已做 / 没做完 / 下一步（默认当前目录所在仓库）',
      '  memo flywheel --report [--json]              注入尝试/确认的诊断统计（只做诊断，不是效果指标）',
      '',
      '  身份来自环境变量 AGENTMEM_AGENT，或 --agent <名字>。没有默认值。',
      `  数据在 ${ROOT}`,
    ].join('\n')}\n`);
    return;
  }

  if (cmd === 'ui') {
    const agent = resolveAgent({ agent: (process.env.AGENTMEM_AGENT || '').trim() || 'human' });
    const { startUI } = await import('../lib/ui.mjs');
    return await startUI({ agent, port: args.port ?? 7777, noOpen: args['no-open'] === true });
  }

  const agent = resolveAgent(args);
  // 报告是只读命令：必须在 ensureDirs / touchPresence 之前分派，
  // 否则跑一次统计就会创建目录、刷新在线状态，污染它声称只观察的数据。
  if (cmd === 'flywheel') {
    if (!args.report) return die('flywheel 需要 --report。');
    return cmdFlywheel(args);
  }
  ensureDirs();
  touchPresence(agent, typeof args.task === 'string' ? args.task : '');

  switch (cmd) {
    case 'add': return cmdAdd(agent, args);
    case 'recall': return await cmdRecall(agent, args);
    case 'who': return cmdWho(agent);
    case 'forget': return cmdForget(agent, args);
    case 'mute': return cmdMute(agent, args);
    case 'unmute': return cmdUnmute(agent, args);
    case 'reindex': return await cmdReindex();
    // scribe/review 只用到这几样，单独传进去而不是反过来 import：
    // lib 不依赖 bin，就不会有循环引用。
    case 'scribe': return await cmdScribe(SCRIBE_CTX, args);
    case 'review': return await cmdReview(SCRIBE_CTX, args);
    case 'pending': return cmdPending(SCRIBE_CTX);
    case 'handoff':
      if (args.due) {   // 最早什么时候有会话停够 2 小时（计时器用的那个算法，见 bin/handoff-timer.mjs）
        const d = nextDue(ROOT);
        process.stdout.write(d === null ? '没有等着到期的会话\n' : `${JSON.stringify({ due: new Date(d).toISOString(), inMs: d - Date.now() })}\n`);
        return;
      }
      return await cmdHandoff(SCRIBE_CTX, args);
    case 'history':
      if (args.scan) return await cmdHistoryScan(ROOT);
      if (args.probe) return cmdHistoryProbe(ROOT);
      if (typeof args.redact === 'string') return await cmdHistoryRedact(ROOT, args.redact);
      return cmdHistoryQuery(ROOT, args);
    default: return die(`未知命令 ${cmd}。可用：add / recall / forget / mute / unmute / who / reindex / scribe / review / pending / history / handoff / flywheel`);
  }
}

main().catch((e) => die(String(e && e.message ? e.message : e)));
