#!/usr/bin/env node
// ============================================================================
// Antigravity（App 2.0 / CLI / IDE）生命周期钩子桥接器：
//   --event PreInvocation  首轮提问（invocationNum === 0）调用现有 recall-hook.mjs，
//                          转换成严格 PreInvocationHookResult protojson 注入 systemMessage；
//                          后续工具循环（invocationNum > 0）直接回 {}，零模型加载开销。
//   --event Stop           正常回合结束（NO_TOOL_CALL 且 fullyIdle）拉起 auto.mjs --agent antigravity，
//                          stdout 固定回严格 StopHookResult：{"decision":""}。
//
// 三个实测坑（2026-12-11 本机 agy -p 探针核实）：
//   1) Windows 上 Antigravity 经 Go exec.Command("cmd", "/c", command) 起钩子，Go 会把命令里的 "
//      转义成 \"，而 cmd.exe 不把 \" 当引号脱敏，导致带引号路径一律报 MODULE_NOT_FOUND。
//      因此 hooks.json 的 command 严禁出现双引号，统一走插件目录下的相对路径脚本。
//   2) Antigravity 的 stdin JSON 不一定带 hookEventName 和顶层 cwd（工作区在 workspacePaths 数组里），
//      事件名必须由命令行 --event 显式传入。
//   3) stdout 由宿主按严格 protojson 解析，塞入任何契约外字段（如 additionalContext）都会整包作废。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { unwrapAntigravityUserInput } from '../lib/edits.mjs';

const argOf = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : '';
};

const EVENT = argOf('--event');
const AGENT = argOf('--agent') || 'antigravity';
const NO_AUTO = process.argv.includes('--no-auto');

let emitted = false;
const emitAndExit = (obj) => {
  if (emitted) return;
  emitted = true;
  process.stdout.write(`${JSON.stringify(obj)}\n`, () => process.exit(0));
};
const fallbackOut = () => (EVENT === 'Stop' ? { decision: '' } : {});

// 增量读取 stdin：凑齐一个配平的顶层 JSON 对象即结束，不等管道 EOF（防 Windows 管道未及时关闭卡满超时）
function readHookStdin(maxWaitMs = 1500) {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    let started = false;
    let inStr = false;
    let esc = false;
    let depth = 0;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { resolve(JSON.parse(buf.trim() || '{}')); } catch { resolve(null); }
    };
    const timer = setTimeout(finish, maxWaitMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      if (done) return;
      buf += chunk;
      if (buf.length > 2 * 1024 * 1024) { resolve(null); done = true; clearTimeout(timer); return; }
      for (const ch of chunk) {
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (!started) {
          if (/\s/.test(ch)) continue;
          if (ch !== '{') return;
          started = true;
          depth = 1;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) { finish(); return; }
        }
      }
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

const hook = await readHookStdin();
if (!hook || typeof hook !== 'object') {
  emitAndExit(fallbackOut());
} else if (EVENT === 'Stop') {
  const reason = String(hook.terminationReason || 'NO_TOOL_CALL');
  const idle = hook.fullyIdle !== false;
  if (!NO_AUTO && reason === 'NO_TOOL_CALL' && idle && !hook.continuationActive) {
    try {
      const autoScript = path.join(import.meta.dirname, 'auto.mjs');
      // auto.mjs 在 Windows 上经 WMI 拉起独立后台 worker（约 3.5s 内退出 0），这里同步等它完成交接即可
      spawnSync(process.execPath, [autoScript, '--agent', AGENT], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 15000,
      });
    } catch { /* 记忆系统任何异常都不能影响宿主收尾 */ }
  }
  emitAndExit({ decision: '' });
} else if (EVENT === 'PreInvocation') {
  // PreInvocation 在同一轮对话的每次工具返回后都会再触发（invocationNum = 1, 2, ...），只在 0 时做一次召回
  if (Number.isInteger(hook.invocationNum) && hook.invocationNum > 0) {
    emitAndExit({});
  } else {
    const sid = String(hook.conversationId || '').trim();
    const ws = Array.isArray(hook.workspacePaths) && hook.workspacePaths.length ? String(hook.workspacePaths[0] || '') : '';
    const cwd = String(hook.cwd || ws || process.cwd());
    const prompt = unwrapAntigravityUserInput(hook.lastUserInput || '');

    // 顺手在会话自己的 scratch/ 里记下工作区路径，供 chain / handoff 解析相对路径与所属仓库
    if (typeof hook.artifactDirectoryPath === 'string' && hook.artifactDirectoryPath && (hook.cwd || ws)) {
      try {
        const scratchDir = path.join(hook.artifactDirectoryPath, 'scratch');
        fs.mkdirSync(scratchDir, { recursive: true });
        fs.writeFileSync(path.join(scratchDir, 'agentmem-session.json'),
          `${JSON.stringify({ conversationId: sid, cwd: hook.cwd || ws })}\n`, 'utf8');
      } catch { /* 写不进去也不挡召回 */ }
    }

    if (!prompt) {
      emitAndExit({});
    } else {
      const target = process.env.AGENTMEM_RECALL_HOOK || path.join(import.meta.dirname, 'recall-hook.mjs');
      const child = spawn(process.execPath, [target, '--agent', AGENT], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });

      let output = '';
      let settled = false;
      const settle = (text = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        if (!text) emitAndExit({});
        else emitAndExit({
          injectSteps: [{ systemMessage: { systemMessage: text } }],
          terminationBehavior: '',
        });
      };

      const killTimer = setTimeout(() => {
        try { child.kill(); } catch {}
        settle('');
      }, 9500);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => { output += c; });
      child.on('error', () => settle(''));
      child.on('close', (code) => {
        if (code !== 0) { settle(''); return; }
        try {
          const parsed = JSON.parse(output.trim());
          const text = parsed?.hookSpecificOutput?.additionalContext;
          settle(typeof text === 'string' && text.trim() ? text : '');
        } catch {
          settle('');
        }
      });
      child.stdin.on('error', () => settle(''));
      child.stdin.end(JSON.stringify({ prompt, session_id: sid, cwd }));
    }
  }
} else {
  emitAndExit(fallbackOut());
}
