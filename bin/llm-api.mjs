#!/usr/bin/env node
// scribe / review 直接调模型 API 用的最小客户端（OpenAI 兼容的 /chat/completions）。
//
//   node llm-api.mjs --base <URL> --key-env <环境变量名> --model <模型>   提示从标准输入读，回答打到标准输出
//
// 为什么不用 dsh / kimi 这些命令行工具：它们都是带工具的 agent（shell、改文件、MCP），
// 送进来的会话片段是不可信输入 —— 2026-10-12 scribe 叫的 claude -p 就对着片段里的一份复核报告改了代码。
// 直接调 API 没有任何工具，从构造上就做不了这件事，不用再去一个个关开关。
// 也不经命令行传提示：命令行有长度上限，dsh 那条路为此带出了一整套长度估算（第十七到十九轮复核）。
//
// 失败一律非零退出、原因写 stderr：HTTP 状态码 + 响应开头，调用方（runModel）据此判运行故障。
// 密钥只从 --key-env 指定的环境变量读，不接受命令行传入（命令行同一用户的进程都看得到）；
// 所有输出（包括错误）都先抹掉密钥：有的服务在 401 的响应里会把收到的 Authorization 原样回显（第二十轮复核）。
// 代理：调用方（runModel）起这个进程时设 NODE_USE_ENV_PROXY=1，Node 自带的 fetch 才会照 HTTPS_PROXY / NO_PROXY 走。
import process from 'node:process';
import { applyModelKeys } from '../lib/model-keys.mjs';

const argOf = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};

// 不用 process.exit：fetch 的连接还没关时直接退出，Windows 上 libuv 会断言失败
// （实测退出码 127、多一行 Assertion failed）。抛出去，最外层设退出码、让事件循环自己收尾。
class Fail extends Error {}
const fail = (msg) => { throw new Fail(msg); };

let key = '';
// 这次用的密钥可能以几种写法出现在错误响应里：原文、URL 编码（逐字节 %xx）、JSON 的 \uXXXX 转义。
// 按**每个字符**认：每个字符可以是原文、%xx 或 \uXXXX 中任一种，十六进制大小写不限，可以混着来。
// 第二十一轮复核：编码写法原来原样进了 stderr；第二十二轮复核：原来只枚举整串小写 / 整串大写，
// 大小写混排、只转义了一部分的照样漏。
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const keyPattern = (k) => new RegExp([...k].map((c) => {
  const pct = [...Buffer.from(c, 'utf8')].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('');
  const u = `\\\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
  return `(?:${reEsc(c)}|${pct}|${u})`;
}).join(''), 'gi');
// 超长的密钥不按字符建正则：几千个字符的分支会把正则引擎的栈撑爆，Node 抛出来的错误里带着整个正则，能还原出密钥
// （第二十三轮复核 P3：8192 字符的 key 实测溢出）。这种长度只认几种整串写法（原文、%xx、\uXXXX 的大小写），按字面替换
const KEY_PATTERN_MAX = 512;
const keyForms = (k) => {
  const pct = [...Buffer.from(k, 'utf8')].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('');
  const u = [...k].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  return [...new Set([k, encodeURIComponent(k), pct, pct.toUpperCase(), u, u.replace(/[0-9a-f]{4}/g, (h) => h.toUpperCase())])]
    .sort((a, b) => b.length - a.length);
};
// 抹掉这次用的密钥（各种写法）和任何 Bearer 凭据（带不带引号都算，JSON 里转义过的引号 \" 也算 —— 第二十三轮复核 P2；
// 密钥太短时不按原文抹，免得把正常文字抹成一片）。
// **必须在截短之前调用**：先截短的话，密钥被截断点切开，剩下的半截就认不出来了（第二十一轮复核实测）。
// 脱敏自己出错时整段不要，绝不把原文或正则原样吐出去。
const scrub = (t) => {
  try {
    let s = String(t);
    if (key.length > KEY_PATTERN_MAX) for (const f of keyForms(key)) s = s.split(f).join('[REDACTED]');
    else if (key.length >= 8) s = s.replace(keyPattern(key), '[REDACTED]');
    return s.replace(/Bearer\s+(?:\\?["'])?[A-Za-z0-9._~+/=-]+(?:\\?["'])?/gi, 'Bearer [REDACTED]');
  } catch {
    return '[REDACTED：这段输出脱敏时出错，整段省略]';
  }
};

async function main() {
  const base = argOf('--base');
  const keyEnv = argOf('--key-env');
  const model = argOf('--model');
  if (!base || !keyEnv || !model) fail('用法：--base <URL> --key-env <环境变量名> --model <模型>');
  // 环境里没有时从 <AGENTMEM_HOME>/model-keys.json 补（桌面端 hook 的环境继承不到用户变量，见 lib/model-keys.mjs）
  applyModelKeys();
  key = process.env[keyEnv] || '';
  if (!key) fail(`环境变量 ${keyEnv} 没有设`);

  let prompt = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) prompt += chunk;
  if (!prompt.trim()) fail('标准输入里没有提示');

  let res;
  try {
    res = await fetch(`${base.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      // 推理模型（kimi-k2.x、deepseek 的推理档）会先花一部分额度在推理上，上限给足，不然正文被截掉
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 8192, stream: false }),
    });
  } catch (e) {
    fail(`连不上 ${base}（${e.cause?.code || e.code || e.message}）`);
  }
  const body = await res.text();
  // 先抹再截：截断点可能正好切开密钥
  if (!res.ok) fail(`HTTP ${res.status}：${scrub(body).replace(/\s+/g, ' ').slice(0, 200)}`);
  let j;
  try { j = JSON.parse(body); } catch { fail(`返回的不是 JSON：${scrub(body).slice(0, 200)}`); }
  const choice = j && Array.isArray(j.choices) ? j.choices[0] : null;
  const content = choice && choice.message && choice.message.content;
  // 没有正文就是失败（不能当成「模型说了空话」交回去 —— 那会被当成判不出、悄悄留着，看不出是被截断了）
  if (typeof content !== 'string' || !content.trim()) fail(`没有回答正文（finish_reason=${choice && choice.finish_reason}）`);
  // 输出到上限被截断：正文可能是半截的 JSON / 半句判词，不能当结论用（第二十轮复核）
  if (choice.finish_reason === 'length') fail('回答被截断（finish_reason=length）');
  process.stdout.write(content);
}

try {
  await main();
} catch (e) {
  process.stderr.write(`llm-api: ${scrub(e instanceof Fail ? e.message : (e && e.stack) || e)}\n`);
  process.exitCode = 1;
}
