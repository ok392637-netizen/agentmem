#!/usr/bin/env node
// ============================================================================
// 交接点的到期计时器。设计见 docs/design-session-facts.md 的「什么时候写一条」。
//
// 为什么要有它：交接点要等会话**停够 2 小时**才写，而原来只有 Stop / SessionEnd 拉起的那一次扫描会去看 ——
// 最后一次 Stop 时文件刚写完，不到 2 小时；两小时后要是没有任何会话再触发，这一段就永远没有交接点
// （交接点复核第二稿 B：本机 10-07～10-20 的停顿里，claude 4/12、codex 4/7 在到期之后根本没有扫描的机会）。
//
// 做法：auto worker 每次跑完，还有没到期的会话就起一个计时器（已经有一个在跑就让路，见进程锁）。
// 它睡到最早的到期时刻，跑一遍 auto（history → scribe → handoff → review），再看下一个到期的；没有了就退出。
// - 分段睡（最多 POLL_MS 一段）：机器睡眠时计时器会停，醒来按墙钟重新算，过期的当场补上。
// - 跑完没有进展（交接水位和待审数都没变：模型挂了、auto 被别人占着）：间隔翻倍重试，连续 6 次就退出，交给下一次会话事件。积压多、每轮都在推进时不算卡住。
// - 机器重启会把它弄没：下一次任何会话事件拉起 auto 时重新起一个。
// 输出写进 auto.log（[timer] 开头）。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { holdLock } from '../lib/oslock.mjs';
import { nextDue, handoffProgress } from '../lib/handoff.mjs';

const argOf = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const ROOT = argOf('--home') || process.env.AGENTMEM_HOME || path.join(os.homedir(), '.agentmem');
process.env.AGENTMEM_HOME = ROOT;
const AUTO = path.join(import.meta.dirname, 'auto.mjs');
const POLL_MS = Number(process.env.AGENTMEM_TIMER_POLL_MS) > 0 ? Number(process.env.AGENTMEM_TIMER_POLL_MS) : 5 * 60 * 1000;
const GAP_MS = Number(process.env.AGENTMEM_TIMER_GAP_MS) > 0 ? Number(process.env.AGENTMEM_TIMER_GAP_MS) : 10 * 60 * 1000;
const GAP_MAX = 4 * 60 * 60 * 1000;
const GIVE_UP = 6;

const stamp = (t = Date.now()) => new Date(t).toISOString().replace('T', ' ').slice(0, 19);
const log = (s) => { try { fs.appendFileSync(path.join(ROOT, 'auto.log'), `[timer ${stamp()}] ${s}\n`, 'utf8'); } catch { /* 写不了就算了 */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const due = () => { try { return nextDue(ROOT); } catch (e) { log(`算不出到期时刻（${String(e.message).split('\n')[0]}），退出`); return null; } };

const lock = await holdLock(ROOT, 'handoff-timer');
if (!lock.ok) process.exit(0);   // 已经有一个计时器在跑：它会看到最早的到期时刻

let gap = GAP_MS;
let stuck = 0;
for (;;) {
  const t = due();
  if (t === null) { log('没有等着到期的会话了，退出'); break; }
  if (t > Date.now()) { await sleep(Math.min(t - Date.now(), POLL_MS)); continue; }
  log(`到期（${stamp(t)}），跑一遍 auto`);
  const before = handoffProgress(ROOT);
  // 直接以 worker 身份跑（--worker）：不带它的话 auto 会经 WMI 把自己转到后台、马上退出 ——
  // 这里就以为跑完了、立刻再判一次到期；后台那个 worker 的来源也变成 wmi，跑完又起一个计时器（验收 H17 实测）。
  // 计时器本身已经是脱离会话的后台进程，不需要再转一次
  const r = spawnSync(process.execPath, [AUTO, '--worker', '--via', 'timer', '--agent', 'timer', '--home', ROOT], {
    env: process.env, stdio: 'ignore', windowsHide: true, timeout: 2 * 60 * 60 * 1000,
  });
  if (r.error || r.status !== 0) log(`auto 没正常结束（${r.error ? r.error.message : `退出码 ${r.status}`}）`);
  const after = due();
  // 「没进展」= 跑完还到期，**而且**交接水位和待审数都没变：积压多时每轮都在推进，不算卡住（第三稿复核 G1）
  if (after !== null && after <= Date.now() && handoffProgress(ROOT) === before) {
    stuck += 1;
    if (stuck >= GIVE_UP) { log(`连续 ${stuck} 次跑完没有进展（多半模型调用失败），退出，交给下一次会话事件`); break; }
    log(`跑完没有进展，${gap >= 60000 ? `${Math.round(gap / 60000)} 分钟` : `${Math.round(gap / 1000)} 秒`}后再试`);
    await sleep(gap);
    gap = Math.min(gap * 2, GAP_MAX);
  } else { stuck = 0; gap = GAP_MS; }
}
process.exit(0);
