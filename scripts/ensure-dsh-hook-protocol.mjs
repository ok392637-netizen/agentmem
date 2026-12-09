// 修复 dsh hooks 桥接的依赖版本：桥接包（@deepseek-ai/dsh-hooks-claude-code）不把
// @deepseek-ai/dsh-hook-protocol 写进 dependencies，运行时按 Node 的向上查找解析，
// 于是会拿到共享 profiles/node_modules 里的旧版 → import 时缺导出，插件静默不注册，
// Stop 钩子整条失效（2026-10-26 实测：auto.log 里只有 codex 触发，DSH 一次都没有）。
//
// 这个脚本检查「桌面 profile 的桥接能不能 import」，不行就按桥接版本把 protocol 装到
// profile 自己的 node_modules 里（优先于共享目录）。只动 node_modules，不改配置。
//
// 用法：
//   node scripts/ensure-dsh-hook-protocol.mjs [--profile <profile 目录>] [--version <protocol 版本>]
// 默认 profile = ~/.dsh/profiles/desktop；默认 protocol 版本 = 桥接包自己的版本。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NEEDED_EXPORTS = ['selectHookGroups', 'appendHookInvoked', 'createDetachedRuns', 'runHook'];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!['--profile', '--version'].includes(key) || !argv[i + 1] || argv[i + 1].startsWith('--')) {
      throw new Error('用法：node scripts/ensure-dsh-hook-protocol.mjs [--profile <profile 目录>] [--version <protocol 版本>]');
    }
    out[key.slice(2)] = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const PROFILE = path.resolve(args.profile || path.join(os.homedir(), '.dsh', 'profiles', 'desktop'));
const BRIDGE = path.join(PROFILE, 'node_modules', '@deepseek-ai', 'dsh-hooks-claude-code');
const PROTO_DIR = path.join(PROFILE, 'node_modules', '@deepseek-ai', 'dsh-hook-protocol');

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

function bridgeVersion() {
  const p = path.join(BRIDGE, 'package.json');
  if (!fs.existsSync(p)) throw new Error(`找不到桥接包：${p}`);
  return readJson(p).version;
}

// 静态检查导出：不 import（import 失败会抛进程级异常，还得靠正则兜底），直接看源码里有没有。
function hasExports(dir) {
  const lib = path.join(dir, 'lib');
  if (!fs.existsSync(lib)) return false;
  const text = fs.readdirSync(lib)
    .filter((n) => n.endsWith('.js'))
    .map((n) => fs.readFileSync(path.join(lib, n), 'utf8'))
    .join('\n');
  return NEEDED_EXPORTS.every((name) => text.includes(name));
}

// 桥接实际会解析到哪个 protocol：从它自己的目录向上找，和 Node 的解析顺序一致。
function resolveProtocolFromBridge() {
  let dir = BRIDGE;
  while (true) {
    const candidate = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-hook-protocol');
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function installProtocol(version) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-protocol-'));
  try {
    console.log(`  下载 @deepseek-ai/dsh-hook-protocol@${version} …`);
    execFileSync('npm', ['pack', `@deepseek-ai/dsh-hook-protocol@${version}`, '--pack-destination', tmp], {
      stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32',
    });
    const tgz = fs.readdirSync(tmp).find((n) => n.endsWith('.tgz'));
    if (!tgz) throw new Error('npm pack 没产出 tgz');
    execFileSync('tar', ['-xzf', path.join(tmp, tgz), '-C', tmp], { stdio: 'inherit' });
    const src = path.join(tmp, 'package');
    fs.rmSync(PROTO_DIR, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(PROTO_DIR), { recursive: true });
    fs.cpSync(src, PROTO_DIR, { recursive: true });
    console.log(`  已装到 ${PROTO_DIR}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const version = args.version || bridgeVersion();
console.log(`profile   = ${PROFILE}`);
console.log(`桥接版本   = ${version}`);

const current = resolveProtocolFromBridge();
if (current && hasExports(current)) {
  const v = readJson(path.join(current, 'package.json')).version;
  console.log(`protocol  = ${current}（${v}）→ 导出齐全，无需处理`);
  console.log('结论：OK（若 Stop 钩子仍不跑，说明不是依赖问题，去查 hook 配置/事件名）');
  process.exit(0);
}

if (current) {
  const v = readJson(path.join(current, 'package.json')).version;
  console.log(`protocol  = ${current}（${v}）→ 缺 ${NEEDED_EXPORTS.join('/')} 中的某些导出，需要重装`);
} else {
  console.log('protocol  = 未找到，需要安装');
}

installProtocol(version);
const check = hasExports(PROTO_DIR);
console.log(`自检：${check ? 'PASS 导出齐全' : 'FAIL 仍缺导出（检查 npm 包版本是否匹配桥接）'}`);
console.log(check ? '结论：已修复，重启 DSH 生效。' : '结论：未修复，请手动核对版本。');
process.exit(check ? 0 : 1);
