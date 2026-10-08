#!/usr/bin/env node
// ============================================================================
// 自动记忆的触发入口：扫一遍 → 审一遍。挂在 claude 的 SessionEnd 上，后台跑。
//
// **一个 hook 就够覆盖两个 agent。**
// scribe 是从磁盘读 transcript 的，不需要跑在被扫的那个 agent 进程里 ——
// 所以 codex 的 hooks.json 一个字都不用改（那文件被 oh-my-codex 占着，
// config.toml 里还有 trusted_hash 校验，动它风险不对等）。
// 代价：codex 的会话要等下一次 claude 会话结束才被扫到。可以接受，因为
// transcript 是 append-only 的，晚扫不会丢，水位会补上。
//
// 输出全部落 ~/.agentmem/auto.log：hook 的 stdout 不会有人看，
// 而「闸挡掉了什么」只能靠日志回答。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const ROOT = process.env.AGENTMEM_HOME || path.join(os.homedir(), '.agentmem');
const CLI = path.join(import.meta.dirname, 'memo.mjs');
const LOG = path.join(ROOT, 'auto.log');

// 身份走参数：hooks.json 只能写命令字符串，设不了环境变量。
// scribe/review 的归属其实来自 scribes.json，这里只是满足 CLI 的「必须有身份」检查，
// 但写对了日志才看得出是谁触发的。
const AGENT = (() => {
  const i = process.argv.indexOf('--agent');
  return (i > 0 && process.argv[i + 1]) || process.env.AGENTMEM_AGENT || 'claude';
})();

fs.mkdirSync(ROOT, { recursive: true });
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = (s) => fs.appendFileSync(LOG, s.endsWith('\n') ? s : `${s}\n`, 'utf8');

// ---- 脱离父进程
// 不用 cmd 的 `start /b`：实测从 hook 那条调用链里它根本没把进程起起来，而且不报错。
// 自己 spawn 自己是跨平台的，且失败看得见。
if (!process.argv.includes('--worker')) {
  // 把 --agent 一起传下去：不传的话 worker 丢身份，日志看不出是谁触发的。
  const child = spawn(process.execPath, [import.meta.filename, '--worker', '--agent', AGENT], {
    detached: true, stdio: 'ignore', env: process.env,
  });
  child.unref();
  process.exit(0);
}

// ---- 安全联锁：没跑过 --init 就不许扫
// 水位文件不存在 = 所有 transcript 的水位都是 0 = 会把全部历史会话重扫一遍。
// 光一个会话就上万行，那是几百次模型调用。这个错我自己差点犯，所以做成硬拦截而不是文档里的一句话。
if (!fs.existsSync(path.join(ROOT, 'scribemark.json'))) {
  log(`\n===== ${stamp()} =====\n[跳过] 还没建水位。先跑一次 `
    + `memo scribe --init，否则会回溯全部历史会话。`);
  process.exit(0);
}

// ---- 进程锁
// SessionEnd 可能几秒内连开两次（多个会话同时退出），两个 auto 并跑会把同一批窗口
// 各算一遍，白烧一倍额度。mkdir 是原子的：建不出来说明有人在跑，直接退。
// 超过 30 分钟视为上一个进程已死（崩了没清锁），抢过来。
const LOCK = path.join(ROOT, 'auto.lock');
try {
  fs.mkdirSync(LOCK);
} catch {
  const age = Date.now() - (fs.statSync(LOCK).mtimeMs || 0);
  if (age < 30 * 60 * 1000) {
    log(`\n===== ${stamp()} =====\n[跳过] 已有一个 auto 在跑（锁 ${Math.round(age / 1000)}s 前建立）。`);
    process.exit(0);
  }
  log(`\n===== ${stamp()} =====\n[提示] 抢占了 ${Math.round(age / 60000)} 分钟前的陈旧锁。`);
}
const unlock = () => { try { fs.rmdirSync(LOCK); } catch { /* 已经没了 */ } };
process.on('exit', unlock);

log(`\n===== ${stamp()} =====`);
for (const step of ['scribe', 'review']) {
  const t0 = Date.now();
  try {
    const out = execFileSync(process.execPath, [CLI, step], {
      // 身份对 scribe/review 无关紧要（归属来自 scribes.json），但 CLI 要求必须有。
      env: { ...process.env, AGENTMEM_AGENT: AGENT },
      encoding: 'utf8',
      timeout: 30 * 60 * 1000,
      stdio: ['pipe', 'pipe', 'pipe'],
      // ⚠️ 必须有。上面 detached 起的 worker 在 Windows 上是 DETACHED_PROCESS ——
      //    **没有控制台**。它起的子进程是控制台程序、又无控制台可继承，Windows 就新建一个
      //    **可见的**；Win11 默认交给 Windows Terminal → 每一步弹一个窗口并抢走焦点。
      //    实测（2026-10-08，用户报告「每次对话结束弹窗打断其他应用」）：一次会话结束
      //    弹 2 个、抢 2 次焦点，而 codex/dsh 的 Stop 每轮回复都触发。
      //    windowsHide + stdio 全走管道 → libuv 给 CREATE_NO_WINDOW：子进程有控制台但没窗口，
      //    它再往下起的 claude/codex/dsh 都继承这个隐藏控制台，所以只需要在这一层设。
      //    闸：scripts/acceptance-nowindow.mjs（枚举真实窗口，不查这行代码在不在）。
      windowsHide: true,
    });
    log(`[${step}] ${Math.round((Date.now() - t0) / 1000)}s\n${out.trim()}`);
  } catch (e) {
    // 一步失败不拖累另一步，也绝不让 hook 非零退出 —— 记忆系统不该能弄坏会话收尾。
    log(`[${step}] 失败 ${Math.round((Date.now() - t0) / 1000)}s: `
      + `${String(e.message).split('\n')[0]}\n${String(e.stdout || '').trim()}\n${String(e.stderr || '').trim()}`);
  }
}

// 日志超过 1MB 就截掉前半，避免无人看管地长成几百兆。
try {
  const st = fs.statSync(LOG);
  if (st.size > 1024 * 1024) {
    const keep = fs.readFileSync(LOG, 'utf8').slice(-512 * 1024);
    fs.writeFileSync(LOG, `（旧日志已截断）\n${keep}`, 'utf8');
  }
} catch { /* 截不了就算了，不值得为此失败 */ }
