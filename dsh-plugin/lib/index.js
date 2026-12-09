// ============================================================================
// agentmem-dsh-recall —— 给 dsh 补上「自动唤起记忆」与「回合结束自动记录」。
// 由 dsh 的 Cordis 容器调用；读取安装器的路径记录，再调用 recall-hook.mjs / auto.mjs。
// 数据流：用户提问 → 召回 hook → 下游 user message；回合结束 → 后台 auto worker。
//
// 为什么不用官方的 dsh-hooks-claude-code：
// 它把 Claude Code 的 UserPromptSubmit 挂在 `agent/pre-step` 上，开头有一行
//     if (messages.length === 0) return next();
// 而 dsh 自己的代码里写明了 `messages` 是「offered continuation」**不是用户的 prompt**
// （dsh-agent/lib/index.js:163 附近，注释原文 "The loop skips an empty first step
// and an emptied offered continuation."）。用户发第一句话时 messages 正好是空的，
// 于是唯一需要它的那一次被跳过了 —— hook 一次都不触发，而且不报错。
//
// 这个插件走同一个 seam，但自己去找用户那句话，找到了才调 agentmem 的召回 hook，
// 把命中的记忆作为一条 user message 追加到下游消息里（和官方桥接注入的方式一致）。
//
// Stop 同理：官方桥接的 hook 进程能执行、退出 0，但在 DSH 的 shell 沙箱里拉不起
// 脱离的 worker，auto.log 一行都没有。这里直接由 DSH 主进程 spawn auto worker，
// 绕开那层进程隔离；auto 自己的进程锁保证重复触发只跑一个。
//
// 失败一律吞掉：它挡在用户和模型之间，宁可不注入，不可挡路。
// ============================================================================

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';

export const name = 'agentmem-dsh-recall';

const ROOT = process.env.AGENTMEM_HOME || path.join(os.homedir(), '.agentmem');
const HOOK_CONFIG = path.join(import.meta.dirname, '..', 'recall-hook.json');
const HOOK = process.env.AGENTMEM_RECALL_HOOK || installedHook();
const AUTO = HOOK ? path.join(path.dirname(HOOK), 'auto.mjs') : '';
const LOG = path.join(ROOT, 'dsh-recall.log');
let missingHookLogged = false;
let missingAutoLogged = false;

// 读取安装器写在插件旁的仓库路径，无参数；返回绝对脚本路径，配置缺失或损坏时返回空串。
// 不从用户目录猜仓库位置：插件被复制后，import.meta.dirname 已经不在源仓库里。
function installedHook() {
  try {
    const { hook } = JSON.parse(fs.readFileSync(HOOK_CONFIG, 'utf8'));
    return typeof hook === 'string' && path.isAbsolute(hook) ? hook : '';
  } catch { return ''; }
}

// 检查已解析的脚本，无参数；返回能否尝试召回，并在本进程第一次缺失时记录路径和修复方法。
// 在原消息处理之前短路，避免每轮触发失败子进程和重复日志；日志失败也不影响 dsh 继续。
function hookAvailable() {
  try { if (HOOK && fs.statSync(HOOK).isFile()) return true; } catch { /* 缺失或不可访问都按不可用处理 */ }
  if (!missingHookLogged) {
    missingHookLogged = true;
    const target = (HOOK || `未配置；路径记录 ${HOOK_CONFIG}`).replace(/[\r\n]/g, ' ');
    log(`召回脚本不可用：${target}；`
      + '请重跑 node scripts/install-dsh-plugin.mjs，或设置 AGENTMEM_RECALL_HOOK 指向 bin/recall-hook.mjs。');
  }
  return false;
}

// 检查 auto.mjs 是否与召回脚本同目录；返回能否在回合结束时启动自动记录。
// 缺失时本进程只提示一次，不重复写日志，也不影响用户继续对话。
function autoAvailable() {
  try { if (AUTO && fs.statSync(AUTO).isFile()) return true; } catch { /* 缺失或不可访问 */ }
  if (!missingAutoLogged) {
    missingAutoLogged = true;
    const target = (AUTO || `未配置；召回脚本 ${HOOK || '未找到'}`).replace(/[\r\n]/g, ' ');
    log(`自动记录脚本不可用：${target}；请重跑 node scripts/install-dsh-plugin.mjs。`);
  }
  return false;
}

// 从 DSH 主进程启动独立的 auto worker；agent 是记忆归属，无返回值。
// 用 detached + ignore + unref，避免把会话收尾卡在这轮扫描上；auto 自己的进程锁负责去重。
// process.execPath 在 Electron 里是桌面程序，显式 ELECTRON_RUN_AS_NODE 才能当 node 跑脚本。
function startAuto(agent) {
  if (!autoAvailable()) return;
  try {
    const child = spawn(process.execPath, [AUTO, '--worker', '--agent', agent, '--via', 'dsh-plugin'], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      cwd: os.homedir(),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child.on('error', (e) => log(`自动记录启动失败（已忽略）：${String(e && e.message).split('\n')[0].slice(0, 120)}`));
    child.unref();
    log(`turn-stopping：已启动 auto worker pid=${child.pid ?? '?'}`);
  } catch (e) {
    log(`自动记录启动失败（已忽略）：${String(e && e.message).split('\n')[0].slice(0, 120)}`);
  }
}

// 追加插件诊断；line 是本次运行状态或修复提示，无返回值；写盘失败不能阻断用户提问。
function log(line) {
  try {
    fs.mkdirSync(ROOT, { recursive: true });
    fs.appendFileSync(LOG, `${new Date().toISOString()}  ${line}\n`, 'utf8');
  } catch { /* 日志写不了也不能挡路 */ }
}

// 提取消息文字；content 是 dsh 的原始消息正文，返回拼接文本；兼容字符串与块数组以覆盖不同消息来源。
function blocksToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n');
}

// 找到最近的用户提问；payload 是本步事件，downstream 是后续处理器提供的消息，返回提问或空串。
// 坑：dsh 在不同步骤把提问放在不同位置，只查 offered continuation 会漏掉会话第一问。
function findUserPrompt(payload, downstream) {
  const pools = [
    payload && payload.messages,
    downstream && downstream.messages,
    payload && payload.agent && payload.agent.session && payload.agent.session.messages,
  ];
  for (const pool of pools) {
    if (!Array.isArray(pool)) continue;
    // 续聊必须优先使用最新问题，避免用会话开头的问题召回。
    for (let i = pool.length - 1; i >= 0; i--) {
      const m = pool[i];
      if (!m || typeof m !== 'object') continue;
      if (m.role && m.role !== 'user') continue;
      const t = blocksToText(m.content).trim();
      if (t) return t;
    }
  }
  return '';
}

// 注册召回处理器；ctx 是 Cordis 事件上下文，config 决定记忆归属，无返回值。
// 每会话只尝试注入一次；处理器中的 next 负责取得下游结果，召回失败仍让它继续。
export function apply(ctx, config = {}) {
  const agent = config.agent || 'dsh';
  const seen = new Set();   // 每会话只注入一次，和 claude/codex 的纪律一致

  ctx.on('agent/pre-step', async (payload, next) => {
    if (!hookAvailable()) return next();
    const downstream = await next();
    try {
      if (!downstream || downstream.kind !== 'enter') return downstream;

      const sid = String(payload?.agent?.session?.id || payload?.agent?.id || '');
      const step = payload?.step;
      const prompt = findUserPrompt(payload, downstream);

      log(`pre-step step=${step} sid=${sid.slice(0, 8)} `
        + `payload.messages=${payload?.messages?.length ?? '-'} `
        + `downstream.messages=${downstream.messages?.length ?? '-'} `
        + `prompt=${prompt ? `${prompt.length}字「${prompt.slice(0, 40).replace(/\s+/g, ' ')}」` : '(没找到)'}`);

      if (!prompt || prompt.length < 12) return downstream;
      if (sid && seen.has(sid)) return downstream;
      // 别把自己注入的块又当成用户提问
      if (prompt.startsWith('【相关记忆')) return downstream;
      if (sid) seen.add(sid);

      const out = execFileSync(process.execPath, [HOOK, '--agent', agent], {
        input: JSON.stringify({ session_id: sid, prompt }),
        encoding: 'utf8',
        timeout: 60000,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      if (!out) { log('  召回无命中，不注入'); return downstream; }

      const text = JSON.parse(out)?.hookSpecificOutput?.additionalContext;
      if (!text) { log('  hook 输出里没有 additionalContext'); return downstream; }

      log(`  注入 ${text.length} 字`);
      return {
        ...downstream,
        messages: [...(downstream.messages ?? []),
          createUserMessage({ content: [{ type: 'text', text }], source: { kind: name } })],
      };
    } catch (e) {
      log(`  失败（已忽略）：${String(e && e.message).split('\n')[0].slice(0, 120)}`);
      return downstream;
    }
  });

  // 回合即将结束时启动自动记录；config.autoRecord=false 只用于隔离测试，
  // 生产默认开启。这里不 await 扫描，任何启动错误只写 dsh-recall.log。
  if (config.autoRecord !== false) {
    ctx.on('agent/turn-stopping', ({ agent: stoppedAgent }) => {
      // 只给顶层会话跑自动记录：子 agent 每轮 Stop 也走这个事件，不能每个子任务都抢一次 auto 锁。
      if (Number(stoppedAgent?.session?.header?.delegationDepth || 0) > 0) return;
      startAuto(agent);
    });
  }
}
