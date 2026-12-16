// 代码修改历史（docs/design-edit-history.md）的验收。目前只有 zstd 按帧读取这一块。
// 真实数据只读；合成数据在系统临时目录之外不落盘（全在内存里）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(import.meta.dirname, '..');
const { scanFrames, readFrameLines } = await import(pathToFileURL(path.join(REPO, 'lib', 'zstdframes.mjs')).href);

const results = [];
const ok = (n, pass, detail) => { results.push({ n, pass }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${n}\n      ${detail}`); };

// ---- 合成帧的工具
const u24 = (v) => Buffer.from([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff]);
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
// 单段、内容大小 1 字节、无字典、无校验和、一个 raw 块（内容 < 256 字节）
function rawFrame(content) {
  const c = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([MAGIC, Buffer.from([0x20, c.length]), u24(1 | (0 << 1) | (c.length << 3)), c]);
}
// 一个 RLE 块：把 byte 重复 n 次
function rleFrame(byte, n) {
  return Buffer.concat([MAGIC, Buffer.from([0x20, n]), u24(1 | (1 << 1) | (n << 3)), Buffer.from([byte])]);
}
const skippable = (payload) => Buffer.concat([Buffer.from([0x50, 0x2a, 0x4d, 0x18]), Buffer.from(new Uint32Array([payload.length]).buffer), payload]);
const withChecksum = (s) => zlib.zstdCompressSync(Buffer.from(s), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
const texts = (r) => r.lines.map((l) => l.text);

// ---- H1 合成多帧 dsh 会话（默认，CI/干净环境稳定可复现）；若显式设 AGENTMEM_TEST_REAL_DSH=1 额外扫描本机 ~/.dsh/sessions
// seq 是会话事件序号，和切帧逻辑无关 —— 切错一帧、丢一行，seq 就会断。
function makeSyntheticDshSession(sessionId) {
  const frame1 = zlib.zstdCompressSync(Buffer.from([
    JSON.stringify({ type: 'session', id: sessionId, version: 3 }),
    JSON.stringify({ seq: 1, type: 'user/message', data: { role: 'user', content: 'first synthetic prompt' } }),
    JSON.stringify({ seq: 2, type: 'assistant/text', data: { text: 'first synthetic reply' } }),
  ].join('\n') + '\n'));
  const frame2 = zlib.zstdCompressSync(Buffer.from([
    JSON.stringify({ seq: 3, type: 'tool/call', data: { name: 'edit', path: 'src/demo.mjs' } }),
    JSON.stringify({ seq: 4, type: 'tool/result', data: { ok: true } }),
    JSON.stringify({ seq: 5, type: 'assistant/text', data: { text: 'done' } }),
  ].join('\n') + '\n'), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
  const frame3 = zlib.zstdCompressSync(Buffer.from(
    JSON.stringify({ seq: 6, type: 'turn/end', data: {} }) + '\n',
  ));
  return Buffer.concat([frame1, frame2, frame3]);
}

const dshSamples = [
  { label: 'synthetic/session-a.v3.jsonl.zstd', buf: makeSyntheticDshSession('syn-dsh-a') },
  { label: 'synthetic/session-b.v3.jsonl.zstd', buf: makeSyntheticDshSession('syn-dsh-b') },
];
if (process.env.AGENTMEM_TEST_REAL_DSH === '1') {
  const dshRoot = path.join(os.homedir(), '.dsh', 'sessions');
  (function walk(d) {
    let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === 'session.v3.jsonl.zstd') dshSamples.push({ label: path.relative(dshRoot, p), buf: fs.readFileSync(p) });
    }
  })(dshRoot);
}
let frames = 0; let linesN = 0; let broken = []; let multiLine = 0;
for (const sample of dshSamples) {
  const buf = sample.buf;
  const r = readFrameLines(buf);
  frames += scanFrames(buf).frames.length;
  linesN += r.lines.length;
  const frameStarts = new Map();
  for (const l of r.lines) frameStarts.set(l.at.frame, (frameStarts.get(l.at.frame) || 0) + 1);
  multiLine += [...frameStarts.values()].filter((v) => v > 1).length;
  let prev = null; let bad = r.stop.stop !== 'end' || r.gaps.length > 0 || r.next.frame !== buf.length;
  for (const l of r.lines) {
    let o; try { o = JSON.parse(l.text); } catch { bad = true; break; }
    if (o.type === 'session') continue;
    if (!Number.isInteger(o.seq)) { bad = true; break; }
    if (prev !== null && o.seq !== prev + 1) { bad = true; break; }
    prev = o.seq;
  }
  if (bad) broken.push(sample.label);
}
ok('H1 dsh 多帧 zstd 会话按帧读完：无残尾无坏帧，seq 连续，下一轮水位停在文件末尾',
  dshSamples.length > 0 && frames >= 6 && multiLine >= 2 && broken.length === 0,
  `${dshSamples.length} 个会话、${frames} 帧、${linesN} 行（${multiLine} 帧含多行）；不连续或读不完的 ${broken.length} 个${broken.length ? `：${broken.slice(0, 3).join(', ')}` : ''}`);

// ---- H2 raw 块里出现魔数：边界不能被它切开
const trap = rawFrame(Buffer.concat([Buffer.from('{"x":"'), MAGIC, Buffer.from('"}\n')]));
const h2buf = Buffer.concat([trap, rawFrame('{"y":2}\n')]);
const h2 = scanFrames(h2buf);
ok('H2 载荷里有魔数也不切开', h2.frames.length === 2 && h2.frames[0].end === trap.length && h2.stop.stop === 'end',
  `帧数 ${h2.frames.length}（应为 2）；第一帧终点 ${h2.frames[0] && h2.frames[0].end} / ${trap.length}`);

// ---- H3 skippable frame 跳过、不当事件；RLE 块按 1 字节载荷前进
const h3buf = Buffer.concat([rawFrame('{"a":1}\n'), skippable(Buffer.from('ignore me\n')), rleFrame(0x41, 5), rawFrame('\n{"b":2}\n')]);
const h3 = readFrameLines(h3buf);
ok('H3 skippable 帧跳过；RLE 块按 1 字节前进', JSON.stringify(texts(h3)) === JSON.stringify(['{"a":1}', 'AAAAA', '{"b":2}']) && h3.stop.stop === 'end',
  `读出 ${JSON.stringify(texts(h3))}；停止 ${h3.stop.stop}`);

// ---- H4 带字典 id 的帧：算得出边界，但解不了 —— 报出来、不当成读过
const dictFrame = Buffer.concat([MAGIC, Buffer.from([0x21, 0x07, 3]), u24(1 | (3 << 3)), Buffer.from('ab\n')]);
// 缺口之后的第一段字节丢到换行为止（行首在解不出来的那一帧里，不知道这一行从哪开始，见 H10）；再往后的行照读
const h4 = readFrameLines(Buffer.concat([rawFrame('{"a":1}\n'), dictFrame, rawFrame('{"c":3}\n'), rawFrame('{"d":4}\n')]));
ok('H4 带字典 id 的帧报「解不了」；缺口后的第一行丢掉并报出，再往后照读', h4.unsupported === 1 && h4.gaps.length === 2 && JSON.stringify(texts(h4)) === '["{\\"a\\":1}","{\\"d\\":4}"]',
  `unsupported=${h4.unsupported}；gaps=${h4.gaps.length}；读出 ${JSON.stringify(texts(h4))}`);

// ---- H5 尾帧没写完：停在它的起点，前面的行照读；下一轮从它的起点接着
const full = Buffer.concat([rawFrame('{"a":1}\n'), rawFrame('{"b":2}\n')]);
const cut = full.subarray(0, full.length - 3);
const h5 = readFrameLines(cut);
const firstLen = rawFrame('{"a":1}\n').length;
ok('H5 残尾：停在尾帧起点，下一轮从那里接着读', h5.stop.stop === 'torn' && h5.stop.at === firstLen && h5.next.frame === firstLen && h5.next.off === 0
  && JSON.stringify(texts(readFrameLines(full, h5.next))) === '["{\\"b\\":2}"]',
  `停止 ${h5.stop.stop}@${h5.stop.at}；next=${JSON.stringify(h5.next)}`);

// ---- H6 一行跨两帧：只读到第一帧时不出这一行、水位停在它的起点；读全了从那里出完整的一行
const f1 = rawFrame('{"k":1}\n{"long":"aa');
const f2 = rawFrame('bb"}\n');
const h6a = readFrameLines(f1);
const h6b = readFrameLines(Buffer.concat([f1, f2]), h6a.next);
ok('H6 跨帧的一行：先停在它的起点，下一轮读出完整的一行', JSON.stringify(texts(h6a)) === '["{\\"k\\":1}"]'
  && h6a.next.frame === 0 && h6a.next.off === 8 && JSON.stringify(texts(h6b)) === '["{\\"long\\":\\"aabb\\"}"]' && h6b.lines[0].at.off === 8,
  `第一轮 ${JSON.stringify(texts(h6a))} next=${JSON.stringify(h6a.next)}；第二轮 ${JSON.stringify(texts(h6b))}`);

// ---- H7 中间一帧的帧头坏了（保留位置 1）：没有可信的下一个边界，停在那里报坏结构，不往后猜
const badHead = Buffer.concat([MAGIC, Buffer.from([0x28, 3]), u24(1 | (3 << 3)), Buffer.from('xx\n')]);
const h7buf = Buffer.concat([rawFrame('{"a":1}\n'), badHead, rawFrame('{"z":9}\n')]);
const h7 = readFrameLines(h7buf);
ok('H7 帧头坏了：停在它的起点报坏结构，不跳过去猜下一帧', h7.stop.stop === 'corrupt' && h7.stop.at === rawFrame('{"a":1}\n').length
  && JSON.stringify(texts(h7)) === '["{\\"a\\":1}"]' && h7.next.frame === h7.stop.at,
  `停止 ${h7.stop.stop}@${h7.stop.at}（${h7.stop.why}）；读出 ${JSON.stringify(texts(h7))}`);

// ---- H8 校验和错（结构可信）：隔离这一帧、记缺口，往后照读；跨过缺口的半行丢掉
const good = withChecksum('{"m":1}\n{"half":');
const bad = Buffer.from(withChecksum('"x"}\n{"n":2}\n'));
bad[bad.length - 1] ^= 0xff;
const h8 = readFrameLines(Buffer.concat([good, bad, rawFrame('{"p":3}\n{"q":4}\n')]));
ok('H8 校验和错：这一帧记缺口、往后照读；跨缺口的半行和缺口后的第一行都丢掉', h8.gaps.length === 2 && h8.stop.stop === 'end'
  && JSON.stringify(texts(h8)) === '["{\\"m\\":1}","{\\"q\\":4}"]',
  `gaps=${JSON.stringify(h8.gaps)}；读出 ${JSON.stringify(texts(h8))}`);

// ---- H10 第三稿复核 S4 的反例：A 半行 + B 校验和错 + C 一段能解析的 JSON 后缀到换行 + 一行真的新记录
//      后缀不能被当成一行（它的行首在 B 里），真的新记录照读，缺口要报出来
const sA = withChecksum('{"m":1}\n{"type":"tool/call","data":');
const sB = Buffer.from(withChecksum('{"callId":"real","name":"edit"'));
sB[sB.length - 1] ^= 0xff;
const sC = rawFrame('{"callId":"fake","name":"edit","arguments":"{}"}\n{"real":"next"}\n');
const h10 = readFrameLines(Buffer.concat([sA, sB, sC]));
ok('H10 缺口之后能解析的 JSON 后缀不当成一行；后面真的记录照读；缺口报出来', !texts(h10).some((t) => t.includes('fake'))
  && texts(h10).includes('{"real":"next"}') && h10.gaps.length === 2,
  `读出 ${JSON.stringify(texts(h10))}；gaps ${h10.gaps.length}`);

// ---- H9 多字节字符跨帧、行尾 \r：按字节拼，哈希是去掉 \r 之后的 UTF-8 字节
const zh = Buffer.from('{"t":"中文"}\r\n');
const cutAt = 9;   // 切在「中」的三个字节中间
const h9 = readFrameLines(Buffer.concat([rawFrame(zh.subarray(0, cutAt)), rawFrame(zh.subarray(cutAt))]));
const want = (await import('node:crypto')).createHash('sha256').update(Buffer.from('{"t":"中文"}')).digest('hex');
ok('H9 多字节字符跨帧按字节拼；哈希不含行尾 \\r', h9.lines.length === 1 && h9.lines[0].text === '{"t":"中文"}' && h9.lines[0].hash === want,
  `读出 ${JSON.stringify(texts(h9))}；哈希相符=${h9.lines[0] && h9.lines[0].hash === want}`);

// ---- H11 上限（第三稿复核：dsh 原来没有任何上限）：一帧解压后超过上限、一行跨帧超过上限 ——
//      停在它前面（前面的完整行照读），stop 报 overlong，水位不越过它
const f11 = rawFrame('{"a":1}\n');
const h11a = readFrameLines(Buffer.concat([f11, zlib.zstdCompressSync(Buffer.from(`{"big":"${'z'.repeat(3000)}"}\n`)), rawFrame('{"c":3}\n')]), undefined, { maxFrame: 1000 });
const longLine = `{"long":"${'w'.repeat(120)}"}\n`;
const h11b = readFrameLines(Buffer.concat([rawFrame(`{"a":1}\n${longLine.slice(0, 50)}`), rawFrame(longLine.slice(50, 100)), rawFrame(`${longLine.slice(100)}{"d":4}\n`)]), undefined, { maxLine: 80 });
const h11c = readFrameLines(Buffer.concat([rawFrame(`{"a":1}\n${longLine.slice(0, 50)}`), rawFrame(longLine.slice(50, 100)), rawFrame(`${longLine.slice(100)}{"d":4}\n`)]));
ok('H11 一帧解压超过上限、一行跨帧超过上限：停在它前面，前面的行照读，不越过；不设上限时照常读完',
  JSON.stringify(texts(h11a)) === '["{\\"a\\":1}"]' && h11a.stop.stop === 'overlong' && h11a.next.frame === f11.length && h11a.next.off === 0
  && JSON.stringify(texts(h11b)) === '["{\\"a\\":1}"]' && h11b.stop.stop === 'overlong' && h11b.stop.at === 0 && h11b.next.frame === 0 && h11b.next.off === 8
  && texts(h11c).length === 3,
  `帧超限：读出 ${JSON.stringify(texts(h11a))}，stop ${h11a.stop.stop}，next ${JSON.stringify(h11a.next)}；行超限：读出 ${JSON.stringify(texts(h11b))}，stop ${h11b.stop.stop}@${h11b.stop.at}，next ${JSON.stringify(h11b.next)}；不设上限读出 ${texts(h11c).length} 行`);

// ---- R 脱敏（lib/redact.mjs）
const { redact, clip } = await import(pathToFileURL(path.join(REPO, 'lib', 'redact.mjs')).href);
// 每条样本里含 SECRET 的那一段是要被抹掉的；抹完之后整条文本里不许再有 SECRET
const SECRETS = [
  '-----BEGIN RSA PRIVATE KEY-----\nMIIEowSECRETBODYline1\nline2SECRET\n-----END RSA PRIVATE KEY-----',
  'key file:\n-----BEGIN PRIVATE KEY-----\nMIIEvSECRETBODY（被截断，没有 END）',
  'Authorization: Basic SECRETdXNlcjpwYXNz',
  'curl -H "Authorization: Bearer abcdefSECRET123456" https://x',
  'Cookie: sid=SECRETCOOKIE; other=1',
  // 下面三条只有专门的请求头规则抹得掉（通用的「键名=值」规则够不着）：变异验证时去掉那条规则必须红
  'the header value is Bearer abcdefSECRET123456',
  'Cookie: a=1; sid=SECRETCOOKIE2',
  'X-API-Key: abc,SECRETXAPI',
  'Set-Cookie: SESSION=SECRETSET; Path=/',
  'X-API-Key: SECRETXAPI123',
  'key is sk-proj-SECRETabcdefghijklmnop ok',
  'ghp_SECRETabcdefghijklmnopqrstu',
  'github_pat_SECRET_abcdefghijklmnopqrstuv',
  'aws AKIASECRETABCDEFGHIJ here',
  'xoxb-1234-SECRETslack',
  'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTRUNSRVQifQ.SECRETsignature123',
  'postgres://admin:SECRETPW@db.example.com:5432/app',
  'https://x.blob.core.windows.net/c?sv=2020&sig=SECRETSIG&se=1',
  'https://api.example.com/v1?access_token=SECRETAT&x=1',
  '{"db_password": "SECRETJSON", "user": "a"}',
  'api_key: "SECRETYAML"',
  'export OPENAI_API_KEY=SECRETENV123',
  'Server=x;User Id=sa;Password=SECRETADO;',
  'client_secret=SECRETCS',
  'MY_TOKEN="SECRETTOK"',
  '请把端口改成 3001，token=SECRETZH1，然后重启',   // 中文标点挨着键名
  // 第三稿复核实测漏掉的写法：引号里带空格、命令行空格隔开的值、Digest 头后面的字段
  'PASSWORD="correct horse SECRET staple"',
  'password: "correct horse SECRETYAML2 staple"',
  "db_pass: 'two words SECRETSQ'",
  'curl --token SECRETCLI1 https://x',
  'tool --api-key "SECRET CLI2" --verbose',
  'Authorization: Digest username="a", realm="r", response="SECRETDIGEST"',
  // 第四稿复核：引号里有另一种引号、YAML 的多行块
  "password: \"correct horse's SECRETQ staple\"",
  'password: |\n  SECRETBLOCK multiline value\n  more',
  'api_key: >-\n  SECRETFOLD',
];
const leaks = SECRETS.filter((s) => redact(s).includes('SECRET'));
ok('R1 各类密钥格式都被抹掉', leaks.length === 0,
  `${SECRETS.length} 条样本，没抹干净 ${leaks.length} 条${leaks.length ? `：${leaks.map((s) => JSON.stringify(redact(s)).slice(0, 80)).join(' | ')}` : ''}`);
const PLAIN = ['author: Alice Zhang', 'passthrough: true', 'SMTP_PASS=**** / PORT=25（别处已经打过码）', 'the token budget is large', 'password reset flow is broken', 'tokenizer: bpe', 'C:\\Users\\a\\secret-notes\\readme.md 打不开',
  'run with --password --verbose', 'PASSWORD="****"（别处已经打过码）'];
const hurt = PLAIN.filter((s) => redact(s) !== s);
ok('R2 普通文本不被误伤（作者名、passthrough、句子里的 token / password、路径）', hurt.length === 0,
  `${PLAIN.length} 条，被改动 ${hurt.length} 条${hurt.length ? `：${hurt.map((s) => JSON.stringify(redact(s))).join(' | ')}` : ''}`);
// 1–3 个字符的短值（第三稿复核：原来要求至少 4 个字符，password=abc 原样留着）
const SHORT = [['password=abc', 'abc'], ['{"password":"abc"}', 'abc'], ['pwd: xy', 'xy'], ["passwd='q1'", 'q1'], ['password=ab*', 'ab*']];
const shortLeaks = SHORT.filter(([s, v]) => redact(s).includes(v));
ok('R4 短值也抹（键名正好以敏感词结尾时）', shortLeaks.length === 0,
  `${SHORT.length} 条，没抹掉 ${shortLeaks.length} 条${shortLeaks.length ? `：${shortLeaks.map(([s]) => JSON.stringify(redact(s))).join(' | ')}` : ''}`);
// 先脱敏再截短：密钥正好跨在截断点上，截完不能剩下半截
const edge = `${'x'.repeat(190)} sk-SECRETabcdefghijklmnop 后面还有`;
const c = clip(edge, 200);
ok('R3 先脱敏再截短：跨在截断点上的密钥不留半截', !c.includes('SECRET') && !c.includes('sk-S') && c.endsWith('…') && c.length === 201,
  `截后 ${c.length} 字；尾部 ${JSON.stringify(c.slice(-20))}`);

console.log(`\n=== ${results.filter((r) => r.pass).length}/${results.length} 通过 ===`);
process.exit(results.every((r) => r.pass) ? 0 : 1);
