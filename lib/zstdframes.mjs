// ============================================================================
// 按 zstd 的帧结构（RFC 8878）读 dsh 的 session.v3.jsonl.zstd：一个文件是很多帧首尾相接，
// Node 的 zstdDecompressSync 一次只解第一帧，所以要自己找出每一帧的确切边界、逐帧交给解码器。
//
// **不按魔数切**：压缩数据（尤其 raw 块）里可以出现魔数 28 B5 2F FD，按它切会把一帧切成两半
// （修改历史设计第一稿复核的合成反例）。边界只由帧头、各块的块头、最后一块和校验和决定。
//
// 帧不等于行：一帧可以有多行，一行也可以跨帧。位置用两个数表示：
//   { frame: 这一行开始的那一帧在压缩文件里的字节偏移, off: 在那一帧解压后的第几个字节 }。
// 水位只推进到「最后一个完整行的末尾」；不完整的那一行只记起点、不存正文（可能含改动内容）。
// ============================================================================

import crypto from 'node:crypto';
import zlib from 'node:zlib';

const ZSTD_MAGIC = 0xFD2FB528;
const SKIP_MIN = 0x184D2A50;           // skippable frame 的魔数是 0x184D2A50 到 0x184D2A5F
const SKIP_MAX = 0x184D2A5F;
const BLOCK_MAX = 128 * 1024;          // 块的最大长度（Block_Maximum_Size 的上限）
const FCS_SIZES = [0, 2, 4, 8];        // Frame_Content_Size_flag → 字段字节数（flag=0 且单段时是 1）
const DID_SIZES = [0, 1, 2, 4];        // Dictionary_ID_flag → 字段字节数

// 从 p 开始找出一帧的边界。返回：
//   { kind: 'zstd' | 'skippable', start, end, dictId, checksum }
//   { stop: 'torn', at }      —— 结构还没写完（可能正在写，也可能永久截断，一次读分不出来）
//   { stop: 'corrupt', at, why } —— 结构本身不合法：没有可信的下一个边界
//   { stop: 'end', at }       —— 正好读完
function frameAt(buf, p) {
  const n = buf.length;
  if (p >= n) return { stop: 'end', at: p };
  if (n - p < 4) return { stop: 'torn', at: p };
  const magic = buf.readUInt32LE(p);
  if (magic >= SKIP_MIN && magic <= SKIP_MAX) {
    if (n - p < 8) return { stop: 'torn', at: p };
    const end = p + 8 + buf.readUInt32LE(p + 4);
    return end > n ? { stop: 'torn', at: p } : { kind: 'skippable', start: p, end, dictId: 0, checksum: false };
  }
  if (magic !== ZSTD_MAGIC) return { stop: 'corrupt', at: p, why: `帧起点不是 zstd 魔数（0x${magic.toString(16)}）` };
  let q = p + 4;
  if (q >= n) return { stop: 'torn', at: p };
  const fhd = buf[q++];
  if (fhd & 0x08) return { stop: 'corrupt', at: p, why: '帧头的保留位不为 0' };
  const single = (fhd >> 5) & 1;
  const fcsFlag = fhd >> 6;
  const checksum = !!((fhd >> 2) & 1);
  const didSize = DID_SIZES[fhd & 3];
  const fcsSize = fcsFlag === 0 ? (single ? 1 : 0) : FCS_SIZES[fcsFlag];
  const headLen = (single ? 0 : 1) + didSize + fcsSize;
  if (q + headLen > n) return { stop: 'torn', at: p };
  q += single ? 0 : 1;                  // Window_Descriptor：只有不是单段时才有
  let dictId = 0;
  for (let i = 0; i < didSize; i++) dictId += buf[q + i] * 2 ** (8 * i);
  q += didSize + fcsSize;
  for (;;) {
    if (q + 3 > n) return { stop: 'torn', at: p };
    const bh = buf[q] | (buf[q + 1] << 8) | (buf[q + 2] << 16);
    q += 3;
    const last = bh & 1;
    const type = (bh >> 1) & 3;
    const size = bh >>> 3;
    if (type === 3) return { stop: 'corrupt', at: p, why: '块类型是保留值 3' };
    if (size > BLOCK_MAX) return { stop: 'corrupt', at: p, why: `块长 ${size} 超过上限` };
    q += type === 1 ? 1 : size;         // RLE 块的载荷只有 1 个字节（size 是重复次数）
    if (q > n) return { stop: 'torn', at: p };
    if (last) break;
  }
  if (checksum) {
    q += 4;
    if (q > n) return { stop: 'torn', at: p };
  }
  return { kind: 'zstd', start: p, end: q, dictId, checksum };
}

// 从 from 开始列出所有帧，直到读完、遇到残尾或遇到坏结构。
export function scanFrames(buf, from = 0) {
  const frames = [];
  let p = from;
  for (;;) {
    const f = frameAt(buf, p);
    if (f.stop) return { frames, stop: f };
    frames.push(f);
    p = f.end;
  }
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// 从位置 mark = { frame, off } 开始读出完整的行。返回：
//   lines: [{ text, hash, at: { frame, off } }]   —— hash 是这一行 UTF-8 字节（去掉行尾 \r）的 sha256
//   next:  { frame, off }  —— 下一轮从这里接着读（最后一个完整行之后；有不完整的行时是它的起点）
//   stop:  frameAt 的停止原因（end / torn / corrupt）
//   gaps:  [{ frame, why }] —— 结构可信但解不出来的帧（校验和错、带字典 id）：隔离这一帧、往后读，
//          跨过缺口的半行丢掉（拼不起来），在 gaps 里报出来
//   unsupported: 带字典 id 的帧数（没有字典解不了）
// limits：{ maxLine, maxFrame } —— 一行 / 一帧解压后超过上限就停在它前面，stop 为 { stop: 'overlong', at: 那一行或那一帧所在的帧 }，
//          不越过、不攒进内存（第三稿复核：dsh 这边原来没有任何上限）
export function readFrameLines(buf, mark = { frame: 0, off: 0 }, { maxLine = Infinity, maxFrame = Infinity } = {}) {
  const { frames, stop } = scanFrames(buf, mark.frame);
  const lines = [];
  const gaps = [];
  let unsupported = 0;
  let parts = [];                       // 当前这一行已经攒下的字节片段
  let partLen = 0;
  let origin = null;                    // 当前这一行从哪里开始
  let lastEnd = { frame: mark.frame, off: mark.off };   // 最后一个完整行之后的位置
  let resync = false;                   // 刚越过一个解不出来的帧：下一段字节要丢到换行为止
  const overlong = (at, why) => ({ lines, next: lastEnd, stop: { stop: 'overlong', at, why }, gaps, unsupported });
  for (const f of frames) {
    if (f.kind === 'skippable') { if (!parts.length) lastEnd = { frame: f.end, off: 0 }; continue; }
    let data;
    if (f.dictId) { unsupported += 1; data = null; } else {
      try {
        data = zlib.zstdDecompressSync(buf.subarray(f.start, f.end), Number.isFinite(maxFrame) ? { maxOutputLength: maxFrame } : undefined);
      } catch (e) {
        if (e.code === 'ERR_BUFFER_TOO_LARGE') return overlong(f.start, `一帧解压后超过 ${maxFrame} 字节`);
        data = null; gaps.push({ frame: f.start, why: String(e.code || e.message).slice(0, 80) });
      }
    }
    if (f.dictId) gaps.push({ frame: f.start, why: `带字典 id ${f.dictId}，没有字典解不了` });
    if (!data) {
      // 这一帧解不出来：之前攒的半行拼不完整，丢掉；水位越过这一帧（结构可信，长度可信）
      parts = []; partLen = 0; origin = null;
      lastEnd = { frame: f.end, off: 0 };
      resync = true;
      continue;
    }
    let i = f.start === mark.frame ? mark.off : 0;
    if (resync) {
      // 缺口之后的第一段字节：它所在那一行的开头在解不出来的那一帧里，不知道这一行从哪开始 ——
      // 丢到下一个换行为止，不能把一段 JSON 后缀当成完整的一行（第三稿复核 S4：后缀被当成了一次新调用）。
      // 代价：缺口那一帧如果正好结束在行尾，这里会多丢一整行；在 gaps 里报出来。
      const nl = data.indexOf(0x0a, i);
      gaps.push({ frame: f.start, why: '缺口之后的半行已丢弃（行首在解不出来的那一帧里）' });
      if (nl < 0) { lastEnd = { frame: f.end, off: 0 }; continue; }   // 整帧都在那半行里
      i = nl + 1;
      resync = false;
      lastEnd = { frame: f.start, off: i };
    }
    while (i < data.length) {
      const nl = data.indexOf(0x0a, i);
      if (!origin) origin = { frame: f.start, off: i };
      const piece = data.subarray(i, nl < 0 ? data.length : nl);
      if (partLen + piece.length > maxLine) return overlong(origin.frame, `一行超过 ${maxLine} 字节`);
      if (nl < 0) { parts.push(piece); partLen += piece.length; break; }
      parts.push(piece);
      let bytes = Buffer.concat(parts);
      if (bytes.length && bytes[bytes.length - 1] === 0x0d) bytes = bytes.subarray(0, bytes.length - 1);
      lines.push({ text: bytes.toString('utf8'), hash: sha(bytes), at: origin });
      parts = []; partLen = 0; origin = null;
      i = nl + 1;
      lastEnd = { frame: f.start, off: i };
    }
    if (!origin) lastEnd = { frame: f.end, off: 0 };   // 这一帧的字节全部落进了完整的行（或是空帧）
  }
  // lastEnd 就是不完整的那一行（如果有）的起点：它只在一行结束、一帧被整个消费、或越过缺口 / skippable 帧时前进
  return { lines, next: lastEnd, stop, gaps, unsupported };
}
