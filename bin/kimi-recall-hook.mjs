#!/usr/bin/env node
// Kimi Code 的 UserPromptSubmit 把纯文本 stdout 附加到上下文。
// agentmem 的通用 recall-hook 输出 Claude/Codex JSON，这里只转换输出形状；
// 检索、去重、时间预算和 inject_attempt 仍由原来的 hook 负责。

import path from 'node:path';
import { spawn } from 'node:child_process';

let input = '';
try {
  for await (const chunk of process.stdin) input += chunk;
} catch {
  process.exit(0);
}

const target = process.env.AGENTMEM_RECALL_HOOK
  || path.join(import.meta.dirname, 'recall-hook.mjs');
const child = spawn(process.execPath, [target, '--agent', 'kimi'], {
  stdio: ['pipe', 'pipe', 'ignore'],
  windowsHide: true,
});

let output = '';
let finished = false;
const finish = (text = '') => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  if (!text) process.exit(0);
  process.stdout.write(text, () => process.exit(0));
};

// 留给宿主一点收尾余量；原 hook 自身默认有 8 秒预算。
const timer = setTimeout(() => {
  child.kill();
  finish();
}, 9000);

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => { output += chunk; });
child.on('error', () => finish());
child.on('close', (code) => {
  if (code !== 0) finish();
  try {
    const payload = JSON.parse(output.trim());
    const text = payload?.hookSpecificOutput?.additionalContext;
    finish(typeof text === 'string' && text ? `${text}\n` : '');
  } catch {
    // 记忆 hook 的任何异常都不能挡住用户提问。
    finish();
  }
});
child.stdin.on('error', () => finish());
child.stdin.end(input);
