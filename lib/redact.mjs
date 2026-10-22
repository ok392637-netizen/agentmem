// ============================================================================
// 统一脱敏：修改历史的上下文摘要、回源显示的参数、会话事实的正文和摘段，落盘或显示前都过这一遍。
//
// **先脱敏、再截短**（clip）：反过来会把密钥的前缀或后半截切掉，剩下的半截就认不出来了。
// 规则宁可多抹（`tokens: 1200` 这种也会被抹掉），不可少抹 —— 显示时 `--raw` 能看原文。
// 诚实的上限：没有特征的密码、拆开或编码过的值识别不了。
// ============================================================================

const R = '[REDACTED]';

// 键名里出现这些词，就把它的值抹掉。pass / pwd / auth 单独出现时要求后面不再跟字母，
// 免得 passthrough、author 这种普通键名被误伤。
const KEY = '(?:password|passwd|pass(?![a-z])|pwd(?![a-z])|secret|token|api[_-]?key|access[_-]?key|private[_-]?key'
  + '|auth(?:orization)?(?![a-z])|cookie|session[_-]?id(?![a-z])|credential)';

const RULES = [
  // 私钥整块；只有 BEGIN 没有 END（被截断）的抹到文本末尾
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, `${R}(private key)`],
  // 请求头。Digest 的参数是一串 key="value"，response 等字段在后面：整行抹掉
  [/\b(Authorization\s*[:=]\s*["']?Digest)\s+[^\r\n]+/gi, `$1 ${R}`],
  [/\b(Authorization\s*[:=]\s*["']?)(Bearer|Basic|Token)\s+[^\s"',;]+/gi, `$1$2 ${R}`],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, `Bearer ${R}`],
  [/\b((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi, `$1${R}`],
  [/\b(X-API-Key\s*:\s*)\S+/gi, `$1${R}`],
  // 带前缀的令牌
  [/\bsk-[A-Za-z0-9_-]{16,}/g, R],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, R],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, R],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, R],
  [/\bxox[abpr]-[A-Za-z0-9-]{10,}/g, R],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, R],          // JWT
  // URL 里的账号密码、查询参数里的令牌和签名
  [/\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+@/gi, `$1${R}@`],
  [/([?&](?:token|access_token|api_key|apikey|key|sig|signature|X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential)=)[^&#\s"']+/gi, `$1${R}`],
  // JSON：键名含敏感词、值是字符串
  [new RegExp(`("[^"\\\\]*${KEY}[^"\\\\]*"\\s*:\\s*")((?:[^"\\\\]|\\\\.){4,})(")`, 'gi'), `$1${R}$3`],
  // 命令行参数用空格隔开值：--token VALUE、--api-key "两个 词"。值以 - 开头的是下一个参数，不动
  [new RegExp(`((?:^|\\s)--?[A-Za-z0-9_-]*${KEY}[A-Za-z0-9_-]*\\s+)(?:(["'])([^"'\\r\\n]+)\\2|(?!-)([^\\s"']+))`, 'gim'),
    (m, k, q, qv, v) => (q ? `${k}${q}${R}${q}` : (/^\*+$/.test(v) ? m : `${k}${R}`))],
  // YAML 的多行块（password: | 或 >，后面缩进的几行才是值）：整块抹掉。放在短值规则前面 —— 不然短值规则只把 | 当成值抹了，
  // 下面的内容原样留着（修改历史第四稿复核 G）
  [new RegExp(`^([ \\t]*[A-Za-z0-9_.-]*${KEY}[A-Za-z0-9_.-]*\\s*:[ \\t]*[|>][+-]?[ \\t]*\\r?\\n)((?:[ \\t]+[^\\r\\n]*(?:\\r?\\n|$))+)`, 'gim'),
    (m, k) => `${k}  ${R}\n`],
  // 引号里带空格的值：PASSWORD="correct horse battery staple"、password: '两个 词'（下面那条遇到空格就停了）。
  // 引号里可以有另一种引号（"correct horse's staple"）：按起始的那种引号找结尾（原来两种引号都当结尾，遇到撇号就停了）
  [new RegExp(`((?:^|[^A-Za-z0-9_.-])[A-Za-z0-9_.-]*${KEY}[A-Za-z0-9_.-]*["']?\\s*[:=]\\s*)(["'])((?:(?!\\2)[^\\r\\n])+)\\2`, 'gim'),
    (m, k, q, v) => (/^\*+$/.test(v) ? m : `${k}${q}${R}${q}`)],
  // 1–3 个字符的短值（password=abc）：只在键名正好以敏感词结尾时抹，免得 tokenizer: bpe 这种被误伤。
  // 值里可以有 *（ab* 照抹），全是 * 的才算别处打过码、原样留着
  [new RegExp(`((?:^|[^A-Za-z0-9_.-])[A-Za-z0-9_.-]*${KEY}["']?\\s*[:=]\\s*)(["']?)([^\\s"',;})，；。]{1,3})\\2(?=$|[\\s"',;})，；。])`, 'gim'),
    (m, k, q, v) => (/^\*+$/.test(v) ? m : `${k}${q}${R}${q}`)],
  // YAML / .env / 命令行 / 代码里的 key: value、key=value（值可带引号）
  // 键名前面只要求「不是键名字符」：原来列举空白和英文标点，中文逗号后面的 token=… 就漏了（修改历史验收 C1a 发现）
  // 值已经是一串 * 的（别处打过码）原样留着：抹成 [REDACTED] 只会让摘段和正文对不上（真 haiku 审事实时因此误驳过）
  [new RegExp(`((?:^|[^A-Za-z0-9_.-])[A-Za-z0-9_.-]*${KEY}[A-Za-z0-9_.-]*["']?\\s*[:=]\\s*)(["']?)([^\\s"',;})，；。]{4,})\\2`, 'gim'),
    (m, k, q, v) => (/^\*+$/.test(v) ? m : `${k}${q}${R}${q}`)],
];

export function redact(text) {
  let s = String(text ?? '');
  for (const [re, to] of RULES) s = s.replace(re, to);
  return s;
}

// 先脱敏、再截到 n 个字符（超出的用 … 标出）
export function clip(text, n) {
  const s = redact(text);
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
