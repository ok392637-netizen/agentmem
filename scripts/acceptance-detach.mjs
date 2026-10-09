// 闸：hook 拉起的 worker 要能活过宿主退出。
//
// 2026-10-09 实测：codex 的 Stop hook 拉起的 worker 会在 codex exec 退出时被一起强杀 ——
// 自动记忆约 17 小时一次都没跑完，auto.log 里只剩一串开头行，没有任何报错。
// 这条闸不依赖 codex：scripts/jobhost.ps1 自己造一个带 KILL_ON_JOB_CLOSE 的 Job，把自己放进去，
// 在里面调用 hook（bin/auto.mjs），然后退出 —— Job 里所有进程跟着被杀，和 codex 退出时一样。
//
// 两件事都要断言，缺一条就是假绿：
//   · 对照组：同一个宿主里用普通 detached 起的进程**必须被杀** —— 否则这个宿主根本没复现问题，闸是空的；
//   · 实验组：auto.mjs 起的 worker 活过宿主、真的跑完 scribe（桩模型睡 15 秒，宿主 2 秒后就退了），
//     而且读到了宿主的环境变量（AGENTMEM_HOME 指向临时库 —— 读不到的话它会去写真实的 ~/.agentmem）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

if (process.platform !== 'win32') { console.log('SKIP  只在 Windows 上有意义'); process.exit(0); }

const REPO = path.resolve(import.meta.dirname, '..');
const HOST = path.join(REPO, 'scripts', 'jobhost.ps1');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-detach-'));
const results = [];
const ok = (n, pass, detail) => { results.push(pass); console.log(`${pass ? 'PASS' : 'FAIL'}  ${n}\n      ${detail}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond, ms) => { const t = Date.now(); while (!cond() && Date.now() - t < ms) await sleep(250); return cond(); };
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const runHost = (script, extra = []) => spawnSync('powershell.exe',
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HOST, '-Node', process.execPath, '-Script', script, '-Wait', '2', ...extra], {
    env: { ...process.env, AGENTMEM_HOME: HOME, AGENTMEM_MODEL_CACHE: '~/.agentmem/model-cache' },
    encoding: 'utf8', windowsHide: true, timeout: 60000,
  });

// ---- 对照组：普通 detached 子进程（auto.mjs 原来的起法）必须被宿主连带杀掉
const BEAT = path.join(HOME, 'plain-beat.log');
const SPAWNER = path.join(HOME, 'plain-spawner.mjs');
fs.writeFileSync(SPAWNER, `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
if (process.argv[2] === 'child') {
  const t = Date.now(); const nap = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() - t < 15000) { fs.appendFileSync(${JSON.stringify(BEAT)}, 'beat\\n'); Atomics.wait(nap, 0, 0, 500); }
  fs.appendFileSync(${JSON.stringify(BEAT)}, 'done\\n');
} else {
  spawn(process.execPath, [process.argv[1], 'child'], { detached: true, stdio: 'ignore' }).unref();
}
`, 'utf8');
const hostPlain = runHost(SPAWNER);
await sleep(17000);                                          // 子进程不被杀的话 15 秒后会写 done
const plainKilled = read(BEAT).includes('beat') && !read(BEAT).includes('done');
ok('对照：kill-on-close 宿主确实会杀掉普通 detached 子进程', hostPlain.status === 0 && plainKilled,
  `宿主退出码 ${hostPlain.status}；子进程起来过=${read(BEAT).includes('beat')}、被杀（没写到 done）=${!read(BEAT).includes('done')}`
  + `${hostPlain.status !== 0 ? `；宿主输出：${String(hostPlain.stdout + hostPlain.stderr).trim().slice(0, 200)}` : ''}`);

// ---- 实验组：auto.mjs 起的 worker 要活过宿主
// 临时库：一段有写操作的会话 + 一个睡 15 秒的桩模型，worker 跑 scribe 时一定会叫到它
const CT = path.join(HOME, 'ct');
fs.mkdirSync(CT, { recursive: true });
const STUB_LOG = path.join(HOME, 'stub.log');
const STUB = path.join(HOME, 'slow-stub.cjs');
fs.writeFileSync(STUB, `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(STUB_LOG)}, 'start\\n');
const t = Date.now(); const nap = new Int32Array(new SharedArrayBuffer(4));
while (Date.now() - t < 15000) Atomics.wait(nap, 0, 0, 200);
fs.appendFileSync(${JSON.stringify(STUB_LOG)}, 'end\\n');
process.stdout.write(JSON.stringify({ worth: false, type: '', title: '', text: '', quotes: [] }) + '\\n');
`, 'utf8');
fs.writeFileSync(path.join(HOME, 'scribes.json'), JSON.stringify({
  claude: { model: 'stub', format: 'claude', transcripts: [path.join(CT, '*.jsonl')], run: ['node', STUB, '--no-session-persistence'] },
}, null, 2), 'utf8');
fs.writeFileSync(path.join(HOME, 'scribemark.json'), '{}', 'utf8');   // 有水位表，auto 才肯跑
const filler = '我先复现了一下，然后逐个排查了调用链上的几个位置，确认问题不在参数解析那一层。'.repeat(8);
fs.writeFileSync(path.join(CT, 'probe.jsonl'), `${[
  JSON.stringify({ type: 'user', message: { role: 'user', content: '探针：hook 拉起的 worker 能不能活过宿主退出' } }),
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: filler }, { type: 'tool_use', name: 'Edit', input: {} }] } }),
].join('\n')}\n`, 'utf8');

const t0 = Date.now();
const host = runHost(path.join(REPO, 'bin', 'auto.mjs'), ['-Agent', 'detachprobe']);
const hostSecs = Math.round((Date.now() - t0) / 1000);
const LOG = path.join(HOME, 'auto.log');
const finished = await waitFor(() => /\[review\]/.test(read(LOG)), 90000);
const log = read(LOG);
const header = (log.match(/=====[^\n]*触发[^\n]*/) || [''])[0];
ok('hook 拉起的 worker 活过 kill-on-close 宿主，跑完 scribe 和 review',
  host.status === 0 && finished && /\[scribe\] \d+s/.test(log) && read(STUB_LOG).includes('end') && !fs.existsSync(path.join(HOME, 'auto.running')),
  `宿主 ${hostSecs}s 后退出（退出码 ${host.status}）；worker 跑完=${finished}；桩模型睡满 15 秒=${read(STUB_LOG).includes('end')}；`
  + `auto.running 已清掉=${!fs.existsSync(path.join(HOME, 'auto.running'))}`);
ok('worker 经 WMI 起、拿到了宿主的环境变量', /detachprobe 触发，经 wmi 起/.test(header) && /\[scribe\]/.test(log),
  `开头行：${header || '（没有）'}；日志写进了临时库（说明 AGENTMEM_HOME 传到了）=${/\[scribe\]/.test(log)}`);
const leftovers = (() => { try { return fs.readdirSync(path.join(os.tmpdir(), 'agentmem-launch')).length; } catch { return 0; } })();
ok('交接环境变量的临时文件被 worker 删掉', leftovers === 0, `%TEMP%\\agentmem-launch 里残留 ${leftovers} 个（应为 0：里面是完整环境变量，含 API key）`);

// ---- 环境文件读不到：worker 不跑，在 --home 指的库里记一笔，不去碰默认的库
// Codex 第十一轮复核：上一版读不到时用 WMI 给的默认环境接着跑 —— 少了 AGENTMEM_HOME 就写进另一个库。
// 直接起 worker（不经 WMI），把用户目录指到一个临时目录，这样「默认的库」也是临时的、看得见有没有被碰。
const HOME2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-envlost-'));
const FAKE_PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-profile-'));
const env2 = { ...process.env, USERPROFILE: FAKE_PROFILE, HOME: FAKE_PROFILE };
delete env2.AGENTMEM_HOME;
const r2 = spawnSync(process.execPath, [path.join(REPO, 'bin', 'auto.mjs'), '--worker', '--agent', 'envlost', '--via', 'wmi',
  '--home', HOME2, '--agentmem-env', path.join(HOME2, 'no-such-env.json')], { env: env2, encoding: 'utf8', windowsHide: true, timeout: 60000 });
const log2 = read(path.join(HOME2, 'auto.log'));
const defaultTouched = fs.existsSync(path.join(FAKE_PROFILE, '.agentmem'));
ok('环境文件读不到：worker 不跑、在指定的库里报出来、不碰默认的库',
  r2.status === 0 && /读不到启动方交来的环境变量/.test(log2) && !/\[scribe\]/.test(log2) && !defaultTouched,
  `退出码 ${r2.status}；指定的库里报出=${/读不到启动方交来的环境变量/.test(log2)}；没跑 scribe=${!/\[scribe\]/.test(log2)}；`
  + `默认的库被碰了=${defaultTouched}（应为 false）`);
fs.rmSync(HOME2, { recursive: true, force: true });
fs.rmSync(FAKE_PROFILE, { recursive: true, force: true });

console.log(`\n=== ${results.filter(Boolean).length}/${results.length} 通过 ===`);
if (results.every(Boolean)) fs.rmSync(HOME, { recursive: true, force: true });
else console.log(`测试数据目录（未删）：${HOME}`);
process.exit(results.every(Boolean) ? 0 : 1);
