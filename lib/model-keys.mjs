// 本地模型密钥的兜底加载：环境变量里没有时，从 <AGENTMEM_HOME>/model-keys.json 补。
//
// 为什么需要（2026-10-24 实测）：Windows 上改过「用户环境变量」后，已经开着的 Explorer
// 不会刷新自己的环境块；从它启动的 dsh 桌面端（以及 hook 拉起的 auto/scribe/review 子进程）
// 仍然看不到新变量，于是叫 deepseek 时报 “环境变量 DEEPSEEK_API_KEY 没有设”。
// 只在进程里**缺失**该变量时补；已经设置的（终端里手动 export、未来 Explorer 刷新后继承）
// 一律不动，避免文件里的旧值盖掉调用方显式给的值。
//
// 文件权限：安装时用 icacls 去掉继承、只留当前用户（见 README 说明）；这里不做权限校验，
// 读不到就当没有——密钥缺失只影响记录/复盘，不该挡住用户的会话。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 读取密钥文件并补进 process.env；home 为目标库目录（默认 AGENTMEM_HOME 或 ~/.agentmem）。
// 返回补进去的变量个数（0 = 文件不存在/坏/都被覆盖了），调用方只用于日志判断，不抛错。
export function applyModelKeys(home) {
  const root = home || process.env.AGENTMEM_HOME || path.join(os.homedir(), '.agentmem');
  let keys;
  try {
    keys = JSON.parse(fs.readFileSync(path.join(root, 'model-keys.json'), 'utf8'));
  } catch {
    return 0;
  }
  if (!keys || typeof keys !== 'object') return 0;
  let added = 0;
  for (const [name, value] of Object.entries(keys)) {
    if (typeof value !== 'string' || value === '') continue;
    if (!process.env[name]) {
      process.env[name] = value;
      added += 1;
    }
  }
  return added;
}
