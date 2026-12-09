// dsh 召回插件的安装与路径验收，由开发者直接运行；不加载真实 dsh，也不访问用户配置。
// 数据流：仓库临时副本 → 安装器 → 带 dsh 桩模块的插件处理函数 → 路径、日志和配置哈希断言。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(import.meta.dirname, '..');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-dsh-test-'));
const CLONE = path.join(TEMP, 'clone with spaces');
const PROFILE = path.join(TEMP, 'fake user');
const DSH = path.join(TEMP, 'dsh home');
const DEST = path.join(TEMP, 'installed plugin', 'agentmem-dsh-recall');
const PATCH = path.join(DSH, 'profiles', 'web', 'cordis.patch.yml');
const PRELOAD = path.join(TEMP, 'isolate-home.mjs');
const PROBE = path.join(TEMP, 'probe.mjs');
const results = [];

// 执行临时副本的 Node 入口；args 是待测入口及参数，extra 是本次用例环境覆盖。
// 返回完整子进程结果；连旧安装器忽略 --dest 时也隔离 homedir，避免红灯阶段写入真实 dsh。
function node(args, extra = {}) {
  return spawnSync(process.execPath, ['--import', pathToFileURL(PRELOAD).href, ...args], {
    cwd: CLONE, encoding: 'utf8', windowsHide: true, timeout: 30000,
    env: { ...process.env, USERPROFILE: PROFILE, HOME: PROFILE, TEST_OS_HOME: PROFILE,
      AGENTMEM_HOME: path.join(TEMP, 'memo home'), AGENTMEM_RECALL_HOOK: '', ...extra },
  });
}

// 运行一次安装，无参数；返回安装输出，所有默认位置和显式位置都落在 TEMP 内。
function install() {
  const r = node([path.join(CLONE, 'scripts', 'install-dsh-plugin.mjs'), '--dest', DEST, '--dsh-home', DSH]);
  assert.equal(r.status, 0, r.stderr || '安装器未正常退出');
  return r.stdout + r.stderr;
}

// 加载装好的插件并调用处理函数；mode 决定捕获 hook 调用还是实际测试缺失脚本，hook 是环境覆盖路径。
// 返回子进程观测值；旧安装器的默认目标仅供其他断言继续运行，D1 仍要求显式目标安装成功。
function probe(mode, hook = '', extra = {}) {
  const legacyDest = path.join(PROFILE, '.dsh', 'profiles', 'web', 'node_modules', 'agentmem-dsh-recall');
  const target = fs.existsSync(path.join(DEST, 'lib', 'index.js')) ? DEST : legacyDest;
  const r = node([PROBE, path.join(target, 'lib', 'index.js'), mode], { AGENTMEM_RECALL_HOOK: hook, ...extra });
  assert.equal(r.status, 0, r.stderr || '插件探针未正常退出');
  return JSON.parse(r.stdout.trim());
}

// 记录独立验收；label 是用户规定的编号，check 执行业务断言，无返回值。
// 分别捕获失败，让旧代码上的 D1 和 D3 红灯都能在同一轮显示。
function check(label, check) {
  try { check(); results.push(true); console.log(`PASS  ${label}`); }
  catch (e) { results.push(false); console.log(`FAIL  ${label}\n      ${e.message}`); }
}

// 对配置原始字节做快照，无参数；返回哈希或不存在标记，避免用文本比较漏掉编码或换行改写。
function patchHash() {
  return fs.existsSync(PATCH) ? createHash('sha256').update(fs.readFileSync(PATCH)).digest('hex') : null;
}

try {
  fs.cpSync(REPO, CLONE, { recursive: true,
    filter: (src) => !['.git', 'node_modules', '.omx'].includes(path.basename(src)) });
  fs.mkdirSync(PROFILE, { recursive: true });
  fs.mkdirSync(path.dirname(PATCH), { recursive: true });
  fs.writeFileSync(PATCH, 'insert: agentmem-dsh-recall\n');
  fs.writeFileSync(PRELOAD, "import os from 'node:os';\nimport { syncBuiltinESMExports } from 'node:module';\n"
    + "os.homedir = () => process.env.TEST_OS_HOME;\nsyncBuiltinESMExports();\n");
  const stub = path.join(TEMP, 'node_modules', '@deepseek-ai', 'dsh-llm');
  fs.mkdirSync(stub, { recursive: true });
  fs.writeFileSync(path.join(stub, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }));
  fs.writeFileSync(path.join(stub, 'index.js'), 'export const createUserMessage = (m) => ({ role: "user", ...m });\n');
  fs.writeFileSync(PROBE, `
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
const mode = process.argv[3];
let hook = null;
if (mode === 'capture') {
  cp.execFileSync = (_exe, args) => {
    hook = args[0];
    return JSON.stringify({ hookSpecificOutput: { additionalContext: '合成召回结果' } });
  };
  syncBuiltinESMExports();
}
const plugin = await import(pathToFileURL(process.argv[2]).href);
let handler;
let autoHandler;
const events = [];
plugin.apply({ on(event, fn) {
  events.push(event);
  if (event === 'agent/pre-step') handler = fn;
  else if (event === 'agent/turn-stopping') autoHandler = fn;
  else throw new Error('未预期事件 ' + event);
} }, { agent: 'dsh', autoRecord: mode === 'auto' });
let nextCalls = 0;
const downstream = { kind: 'enter', messages: [] };
if (mode === 'auto') {
  // 子会话（delegationDepth>0）不能触发；顶层会话必须触发一次。
  autoHandler({ agent: { session: { header: { delegationDepth: 1 } } } });
  autoHandler({ agent: { session: { header: { delegationDepth: 0 } } } });
  const marker = process.env.AGENTMEM_AUTO_MARKER;
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(marker) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  const text = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '';
  console.log(JSON.stringify({ hook, nextCalls, events, autoMarker: text }));
  process.exit(0);
}
for (let i = 0; i < 2; i++) {
  const result = await handler({ agent: { session: { id: 'synthetic-' + i } },
    messages: [{ role: 'user', content: '合成测试问题：如何定位数据库锁的占用进程' }] },
    async () => { nextCalls++; return downstream; });
  if (mode === 'missing') assert.equal(result, downstream);
  else {
    const injected = result.messages.at(-1);
    assert.equal(injected?.content[0].text, '合成召回结果');
    assert.deepEqual(injected?.source, { kind: 'agentmem-dsh-recall' });
  }
}
console.log(JSON.stringify({ hook, nextCalls, events }));
`);
  install();

  check('D1 任意位置的副本安装后使用该副本的 hook', () => {
    const r = probe('capture');
    assert.equal(fs.realpathSync(r.hook), fs.realpathSync(path.join(CLONE, 'bin', 'recall-hook.mjs')),
      '实际调用的 hook 不是安装脚本所在副本的 bin/recall-hook.mjs');
    assert.ok(fs.existsSync(path.join(DEST, 'lib', 'index.js')), '--dest 没有安装到指定目标');
  });
  check('D2 环境变量优先于安装时记录的路径', () => {
    const override = path.join(TEMP, 'override hook.mjs');
    fs.writeFileSync(override, '// 合成 hook 占位文件\n');
    assert.equal(fs.realpathSync(probe('capture', override).hook), fs.realpathSync(override));
  });
  check('D3 缺失 hook 不挡路、提示路径与修法且进程内只记一次', () => {
    const log = path.join(TEMP, 'memo home', 'dsh-recall.log');
    fs.rmSync(log, { force: true });
    const missing = path.join(TEMP, 'missing hook.mjs');
    assert.equal(probe('missing', missing).nextCalls, 2);
    const lines = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    const warnings = lines.filter((s) => s.includes(missing)
      && s.includes('install-dsh-plugin.mjs') && s.includes('AGENTMEM_RECALL_HOOK'));
    assert.equal(warnings.length, 1, `缺失脚本的可操作提示应恰好 1 行，实际 ${warnings.length} 行`);
    assert.equal(lines.length, 1, '缺失 hook 时不应每次提问继续刷日志');
  });
  check('D4 检查启用项并警告，配置文件始终只读', () => {
    const cases = [
      ['缺少启用项', '# synthetic patch\n', true],
      ['已有单行启用项', 'insert: agentmem-dsh-recall\n', false],
      ['已有 dsh 列表启用项', "- insert:\n    - id: synthetic-recall\n      name: 'agentmem-dsh-recall'\n", false],
      ['只有注释中的启用项', '# insert: agentmem-dsh-recall\n', true],
      ['其他插件配置中的同名值', '- insert:\n    - name: another-plugin\n      config:\n        name: agentmem-dsh-recall\n', true],
      ['块文本中的启用行', 'notes: |\n  insert: agentmem-dsh-recall\n', true],
      ['省略缩进的插件列表', 'insert:\n- name: agentmem-dsh-recall\n', false],
      ['文件不存在', null, true],
    ];
    for (const [label, content, warning] of cases) {
      if (content === null) fs.rmSync(PATCH, { force: true });
      else fs.writeFileSync(PATCH, content);
      const before = patchHash();
      const out = install();
      assert.equal(patchHash(), before, `${label}：安装器修改了配置`);
      assert.equal(/警告|WARNING|⚠/i.test(out), warning, `${label}：警告状态不符`);
      if (warning) {
        assert.ok(out.includes(PATCH), `${label}：没有说明检查的配置路径`);
        assert.ok(out.includes('insert: agentmem-dsh-recall'), `${label}：没有给出启用行`);
        if (content === null) assert.match(out, /不存在|缺失/);
      }
    }
  });
  check('D5 desktop profile 的 protocol 导出齐全时只检查、不重装', () => {
    const repairProfile = path.join(TEMP, 'desktop profile');
    const bridge = path.join(repairProfile, 'node_modules', '@deepseek-ai', 'dsh-hooks-claude-code');
    const protocol = path.join(repairProfile, 'node_modules', '@deepseek-ai', 'dsh-hook-protocol');
    fs.mkdirSync(bridge, { recursive: true });
    fs.mkdirSync(path.join(protocol, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(bridge, 'package.json'), JSON.stringify({ version: '0.2.1' }), 'utf8');
    fs.writeFileSync(path.join(protocol, 'package.json'), JSON.stringify({ version: '0.2.1' }), 'utf8');
    const protocolLib = path.join(protocol, 'lib', 'index.js');
    const source = 'export const selectHookGroups = 1;\nexport const appendHookInvoked = 1;\n'
      + 'export const createDetachedRuns = 1;\nexport const runHook = 1;\n';
    fs.writeFileSync(protocolLib, source, 'utf8');
    const r = node([path.join(CLONE, 'scripts', 'ensure-dsh-hook-protocol.mjs'), '--profile', repairProfile]);
    assert.equal(r.status, 0, r.stderr || 'protocol 检查脚本未正常退出');
    assert.match(r.stdout, /导出齐全，无需处理/);
    assert.equal(fs.readFileSync(protocolLib, 'utf8'), source, '无需处理时改写了 protocol');
  });
  check('D6 顶层 turn-stopping 启动 auto worker；子会话不触发', () => {
    const bin = path.join(TEMP, 'fake bin');
    const hookFile = path.join(bin, 'recall-hook.mjs');
    const autoFile = path.join(bin, 'auto.mjs');
    const marker = path.join(TEMP, 'auto-started.jsonl');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(hookFile, '// synthetic hook\n', 'utf8');
    fs.writeFileSync(autoFile, "import fs from 'node:fs';\n"
      + "fs.appendFileSync(process.env.AGENTMEM_AUTO_MARKER, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');\n", 'utf8');
    const r = probe('auto', hookFile, { AGENTMEM_AUTO_MARKER: marker });
    const calls = fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(r.events.includes('agent/turn-stopping'), '没有注册 turn-stopping');
    assert.equal(calls.length, 1, `应只启动一次，实际 ${calls.length} 次`);
    assert.deepEqual(calls[0].slice(0, 5), ['--worker', '--agent', 'dsh', '--via', 'dsh-plugin']);
  });
} finally {
  fs.rmSync(TEMP, { recursive: true, force: true });
}
console.log(`\n=== ${results.filter(Boolean).length}/${results.length} 通过 ===`);
process.exitCode = results.every(Boolean) ? 0 : 1;
