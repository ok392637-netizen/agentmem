#!/usr/bin/env node
// Shadow recall evaluation harness for agentmem.
// Always copies the source AGENTMEM_HOME (and any pre-warmed model cache) into an isolated temp directory
// before indexing/querying, rejects symlinks/hardlinks and overlapping output paths, and NEVER mutates
// live `~/.agentmem`, live model-cache, or source snapshots.
//
// Usage:
//   node scripts/eval-shadow.mjs --home <dir> --queries <queries.json> [--out <report.json>] [--limit 30] [--inject-k 2] [--timeout-ms 180000] [--no-rerank]
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.mjs');
const HOOK = path.join(REPO, 'bin', 'recall-hook.mjs');
const LIVE_HOME = path.resolve(os.homedir(), '.agentmem');

function parseArgs(argv) {
  const out = {
    home: '',
    queries: '',
    outFile: '',
    limit: 30,
    injectK: 2,
    timeoutMs: 180_000,
    noRerank: false,
    keepTmp: false,
    worker: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--home') out.home = argv[++i] || '';
    else if (a === '--queries') out.queries = argv[++i] || '';
    else if (a === '--out') out.outFile = argv[++i] || '';
    else if (a === '--limit') out.limit = Math.max(1, Number(argv[++i]) || 30);
    else if (a === '--inject-k') out.injectK = Math.max(1, Number(argv[++i]) || 2);
    else if (a === '--timeout-ms') out.timeoutMs = Math.max(5_000, Number(argv[++i]) || 180_000);
    else if (a === '--no-rerank') out.noRerank = true;
    else if (a === '--keep-tmp') out.keepTmp = true;
    else if (a === '--__worker') out.worker = true;
  }
  return out;
}

export function charTrigrams(text) {
  const s = String(text || '').toLowerCase().replace(/\s+/g, '');
  const out = new Set();
  for (let i = 0; i <= s.length - 3; i++) out.add(s.slice(i, i + 3));
  return out;
}

export function trigramJaccard(a, b) {
  const sa = charTrigrams(a);
  const sb = charTrigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

function normPath(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

// Resolves canonical realpath through the nearest existing ancestor so external symlinks/junctions
// cannot disguise an output path pointing inside a protected directory.
export function resolveCanonical(targetPath) {
  let cur = path.resolve(targetPath);
  const tail = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const base = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return tail.length ? path.join(base, ...tail) : base;
}

function isInsideOrSame(target, parent) {
  const t = normPath(resolveCanonical(target));
  const p = normPath(resolveCanonical(parent));
  return t === p || t.startsWith(p + path.sep);
}

function validateOutFile(outFile, protectedRoots) {
  const outAbs = path.resolve(outFile);
  if (fs.existsSync(outAbs)) {
    const st = fs.lstatSync(outAbs);
    if (st.isSymbolicLink()) throw new Error(`Refusing symlink --out target: ${outAbs}`);
    if (st.isDirectory()) throw new Error(`Refusing directory --out target: ${outAbs}`);
    if (st.nlink > 1) throw new Error(`Refusing hard-linked --out target (nlink=${st.nlink}): ${outAbs}`);
  }
  const canonicalOut = resolveCanonical(outAbs);
  for (const root of protectedRoots) {
    if (isInsideOrSame(canonicalOut, root)) {
      throw new Error(`Refusing --out path resolving inside protected directory (${root}): ${canonicalOut}`);
    }
  }
  return canonicalOut;
}

function writeFileAtomicSafe(outPath, content, protectedRoots) {
  const canonicalOut = validateOutFile(outPath, protectedRoots);
  const dir = path.dirname(canonicalOut);
  fs.mkdirSync(dir, { recursive: true });
  const realDir = fs.realpathSync(dir);
  for (const root of protectedRoots) {
    if (isInsideOrSame(realDir, root)) {
      throw new Error(`Refusing output directory inside protected directory (${root}): ${realDir}`);
    }
  }
  const finalPath = path.join(realDir, path.basename(canonicalOut));
  if (fs.existsSync(finalPath)) {
    const st = fs.lstatSync(finalPath);
    if (st.isSymbolicLink() || st.nlink > 1) {
      throw new Error(`Refusing linked --out target: ${finalPath}`);
    }
  }
  const tmpFile = path.join(realDir, `.${path.basename(finalPath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmpFile, content, { encoding: 'utf8', flag: 'wx' });
  try {
    fs.renameSync(tmpFile, finalPath);
  } catch (err) {
    try { fs.unlinkSync(tmpFile); } catch {}
    throw err;
  }
}

function assertNoSymlinks(rootDir) {
  const stack = [rootDir];
  while (stack.length) {
    const cur = stack.pop();
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link inside shadow home: ${cur}`);
    }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(cur)) {
        stack.push(path.join(cur, name));
      }
    }
  }
}

function copyDirStrict(srcDir, dstDir) {
  assertNoSymlinks(srcDir);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const st = fs.lstatSync(srcPath);
    if (st.isSymbolicLink()) throw new Error(`Refusing symbolic link: ${srcPath}`);
    if (st.isDirectory()) copyDirStrict(srcPath, dstPath);
    else if (st.isFile()) fs.copyFileSync(srcPath, dstPath);
  }
}

function readRrMin() {
  const text = fs.readFileSync(HOOK, 'utf8');
  const m = text.match(/^const RR_MIN = ([\d.-]+)/m);
  const n = Number(m?.[1]);
  if (!Number.isFinite(n)) throw new Error('Failed to parse RR_MIN from bin/recall-hook.mjs');
  return n;
}

function copyShadowHome(srcHome) {
  const srcStat = fs.lstatSync(srcHome);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`Shadow home must be a real directory: ${srcHome}`);
  }
  const logSrc = path.join(srcHome, 'log');
  if (!fs.existsSync(logSrc)) throw new Error(`Missing log/ directory in shadow home: ${srcHome}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-shadow-eval-'));
  try {
    copyDirStrict(logSrc, path.join(tmp, 'log'));
    for (const optional of ['mutes', 'signals']) {
      const p = path.join(srcHome, optional);
      if (fs.existsSync(p)) copyDirStrict(p, path.join(tmp, optional));
    }
    const scribes = path.join(srcHome, 'scribes.json');
    if (fs.existsSync(scribes)) {
      if (fs.lstatSync(scribes).isSymbolicLink()) throw new Error(`Refusing symbolic link: ${scribes}`);
      fs.copyFileSync(scribes, path.join(tmp, 'scribes.json'));
    }
    return tmp;
  } catch (err) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

// Copies pre-warmed model files into an isolated writable cache under workHome so live model-cache
// is NEVER written to during evaluation.
function prepareIsolatedModelCache(workHome, noRerank) {
  const dstCache = path.join(workHome, 'model-cache');
  fs.mkdirSync(dstCache, { recursive: true });
  const seedCache = process.env.AGENTMEM_MODEL_CACHE
    ? path.resolve(process.env.AGENTMEM_MODEL_CACHE)
    : path.join(LIVE_HOME, 'model-cache');
  if (!fs.existsSync(seedCache) || fs.lstatSync(seedCache).isSymbolicLink()) {
    return dstCache;
  }
  // In --no-rerank mode, only e5 embedding weights are needed; skip copying large cross-encoder weights.
  if (noRerank) {
    const e5Sub = path.join(seedCache, 'Xenova', 'multilingual-e5-small');
    if (fs.existsSync(e5Sub)) {
      copyDirStrict(e5Sub, path.join(dstCache, 'Xenova', 'multilingual-e5-small'));
      return dstCache;
    }
  }
  copyDirStrict(seedCache, dstCache);
  return dstCache;
}

function loadLogMeta(workHome) {
  const meta = new Map();
  const dir = path.join(workHome, 'log');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (o.id && !o.forget) {
          meta.set(o.id, { cwd: o.cwd || '', workspace: o.workspace || '', tags: Array.isArray(o.tags) ? o.tags : [] });
        }
      } catch {}
    }
  }
  return meta;
}

function parseJsonArrayOutput(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
  } catch {}
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  throw new Error('Failed to parse JSON array from CLI output');
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function matchesPrefix(id, prefixes) {
  return (prefixes || []).some((p) => String(id || '').startsWith(String(p)));
}

function isNearDuplicatePair(a, b, dupClusters) {
  if (!a || !b) return false;
  if (trigramJaccard(a.title, b.title) >= 0.45) return true;
  if (Array.isArray(dupClusters)) {
    for (const group of dupClusters) {
      if (matchesPrefix(a.id, group) && matchesPrefix(b.id, group)) return true;
    }
  }
  return false;
}

function isWrongRepoItem(item, q, metaMap) {
  const extra = metaMap.get(item.id) || {};
  const mergedTags = Array.isArray(item.tags) && item.tags.length > 0 ? item.tags : (extra.tags || []);
  const mergedCwd = item.cwd || extra.cwd || '';
  const mergedWorkspace = item.workspace || extra.workspace || '';
  const hay = `${item.title || ''} ${mergedCwd} ${mergedWorkspace} ${mergedTags.join(' ')}`.toLowerCase();
  const forbidden = q.forbiddenRepoPatterns || [];
  if (forbidden.length === 0) return false;
  return forbidden.some((pat) => hay.includes(String(pat).toLowerCase()));
}

async function runWorker(opts) {
  const workHome = process.env.AGENTMEM_HOME ? path.resolve(process.env.AGENTMEM_HOME) : '';
  const tmpBase = path.resolve(os.tmpdir());
  const origLiveHome = process.env.AGENTMEM_SHADOW_ORIG_HOME ? path.resolve(process.env.AGENTMEM_SHADOW_ORIG_HOME) : '';
  if (
    process.env.AGENTMEM_SHADOW_WORKER !== '1'
    || !workHome
    || !isInsideOrSame(workHome, tmpBase)
    || isInsideOrSame(workHome, LIVE_HOME)
    || (origLiveHome && isInsideOrSame(workHome, origLiveHome))
  ) {
    throw new Error('Worker mode may only be invoked by eval-shadow coordinator inside an isolated temp home');
  }

  const rrMin = readRrMin();
  const suite = JSON.parse(fs.readFileSync(path.resolve(opts.queries), 'utf8'));
  const queries = Array.isArray(suite) ? suite : suite.queries;
  const dupClusters = Array.isArray(suite) ? [] : (suite.dupClusters || []);
  const metaMap = loadLogMeta(workHome);

  const { recallMemories, ensureDirs } = await import(pathToFileURL(path.join(REPO, 'lib', 'memo.mjs')).href);
  ensureDirs();

  const tIndex0 = Date.now();
  await recallMemories('index warmup', { limit: 1, 'no-rerank': opts.noRerank });
  const indexBuildMs = Date.now() - tIndex0;

  const origCwd = process.cwd();
  const perQuery = [];
  for (const q of queries) {
    const runCwd = (q.cwd && fs.existsSync(q.cwd)) ? q.cwd : origCwd;
    try { process.chdir(runCwd); } catch {}
    const t0 = Date.now();
    const rawRows = await recallMemories(q.query, {
      limit: opts.limit,
      'no-rerank': opts.noRerank,
      workspace: q.cwd || undefined,
      excludeMuted: true,
    });
    const ms = Date.now() - t0;
    try { process.chdir(origCwd); } catch {}

    const rows = rawRows.map((x) => ({
      id: x.row.id,
      title: x.row.title,
      type: x.row.type,
      cwd: x.row.cwd || '',
      workspace: x.row.workspace || '',
      tags: Array.isArray(x.row.tags) ? x.row.tags : [],
      score: x.score ?? null,
      sim: x.sim ?? null,
      rr: typeof x.rr === 'number' ? x.rr : null,
    }));

    const injected = opts.noRerank
      ? rows.slice(0, opts.injectK)
      : rows.filter((r) => typeof r.rr === 'number' && r.rr > rrMin).slice(0, opts.injectK);

    const hasExpected = Array.isArray(q.expectedIds) && q.expectedIds.length > 0;
    const rank = hasExpected ? rows.findIndex((r) => matchesPrefix(r.id, q.expectedIds)) + 1 : 0;
    const top1Hit = hasExpected && rank === 1;
    const top3Hit = hasExpected && rank > 0 && rank <= 3;
    const injectHit = hasExpected && injected.some((r) => matchesPrefix(r.id, q.expectedIds));
    const nearDupInTop2 = injected.length >= 2 && isNearDuplicatePair(injected[0], injected[1], dupClusters);
    const crossRepoLeak = q.category === 'scoped' && injected.some((r) => isWrongRepoItem(r, q, metaMap));
    const falsePositive = q.category === 'negative' && injected.length > 0;

    perQuery.push({
      id: q.id || '',
      category: q.category || 'general',
      rank: rank || null,
      top1Hit,
      top3Hit,
      injectHit,
      injectedCount: injected.length,
      injectedIds: injected.map((r) => r.id),
      nearDupInTop2,
      crossRepoLeak,
      falsePositive,
      topIds: rows.slice(0, 3).map((r) => ({ id: r.id, rr: r.rr, score: r.score })),
      ms,
    });
  }

  const positives = perQuery.filter((x) => x.category !== 'negative');
  const scoped = perQuery.filter((x) => x.category === 'scoped');
  const nearDupCat = perQuery.filter((x) => x.category === 'near-duplicate');
  const negatives = perQuery.filter((x) => x.category === 'negative');
  const multiInjected = perQuery.filter((x) => x.injectedCount >= 2);
  const latencies = perQuery.map((x) => x.ms);

  const rate = (num, den) => (den > 0 ? Number((num / den).toFixed(4)) : null);
  const byCategory = {};
  for (const cat of [...new Set(perQuery.map((x) => x.category))]) {
    const group = perQuery.filter((x) => x.category === cat);
    byCategory[cat] = {
      count: group.length,
      top1HitRate: cat === 'negative' ? null : rate(group.filter((x) => x.top1Hit).length, group.length),
      top3HitRate: cat === 'negative' ? null : rate(group.filter((x) => x.top3Hit).length, group.length),
      injectHitRate: cat === 'negative' ? null : rate(group.filter((x) => x.injectHit).length, group.length),
      nearDupTop2Count: group.filter((x) => x.nearDupInTop2).length,
      crossRepoLeakCount: group.filter((x) => x.crossRepoLeak).length,
      falsePositiveCount: group.filter((x) => x.falsePositive).length,
    };
  }

  const report = {
    timestamp: new Date().toISOString(),
    mode: opts.noRerank ? 'no-rerank' : 'rerank',
    rrMin,
    limit: opts.limit,
    injectK: opts.injectK,
    indexBuildMs,
    totalQueries: perQuery.length,
    metrics: {
      positiveCount: positives.length,
      top1HitRate: rate(positives.filter((x) => x.top1Hit).length, positives.length),
      top3HitRate: rate(positives.filter((x) => x.top3Hit).length, positives.length),
      injectHitRate: rate(positives.filter((x) => x.injectHit).length, positives.length),
      nearDupTop2Count: perQuery.filter((x) => x.nearDupInTop2).length,
      nearDupTop2RateAllMulti: rate(multiInjected.filter((x) => x.nearDupInTop2).length, multiInjected.length),
      nearDupStressCount: nearDupCat.filter((x) => x.nearDupInTop2).length,
      nearDupStressTotal: nearDupCat.length,
      crossRepoLeakCount: scoped.filter((x) => x.crossRepoLeak).length,
      crossRepoLeakRate: rate(scoped.filter((x) => x.crossRepoLeak).length, scoped.length),
      falsePositiveCount: negatives.filter((x) => x.falsePositive).length,
      falsePositiveRate: rate(negatives.filter((x) => x.falsePositive).length, negatives.length),
      warmLatencyMs: {
        mean: Math.round(latencies.reduce((a, b) => a + b, 0) / Math.max(latencies.length, 1)),
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
        max: Math.max(0, ...latencies),
      },
    },
    byCategory,
    queries: perQuery,
  };

  process.stdout.write(JSON.stringify(report));
}

function runCoordinator(opts) {
  if (!opts.home || !opts.queries) {
    console.error('Usage: node scripts/eval-shadow.mjs --home <shadow-home> --queries <queries.json> [--out <report.json>] [--limit 30] [--inject-k 2] [--timeout-ms 180000] [--no-rerank]');
    process.exit(2);
  }
  const srcHome = path.resolve(opts.home);
  const envLiveHome = process.env.AGENTMEM_HOME ? path.resolve(process.env.AGENTMEM_HOME) : '';
  const seedCache = process.env.AGENTMEM_MODEL_CACHE
    ? path.resolve(process.env.AGENTMEM_MODEL_CACHE)
    : path.join(LIVE_HOME, 'model-cache');
  const protectedRoots = [srcHome, LIVE_HOME, seedCache, ...(envLiveHome ? [envLiveHome] : [])];
  if (opts.outFile) {
    validateOutFile(opts.outFile, protectedRoots);
  }

  const workHome = copyShadowHome(srcHome);
  const cleanup = () => {
    if (!opts.keepTmp) {
      try { fs.rmSync(workHome, { recursive: true, force: true }); } catch {}
    }
  };
  const onSignal = (sig) => { cleanup(); process.exit(sig === 'SIGINT' ? 130 : 143); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const isolatedCache = prepareIsolatedModelCache(workHome, opts.noRerank);
    const baseEnv = {
      ...process.env,
      AGENTMEM_HOME: workHome,
      AGENTMEM_SHADOW_ORIG_HOME: envLiveHome,
      AGENTMEM_AGENT: 'shadow-eval',
      AGENTMEM_MODEL_CACHE: isolatedCache,
      AGENTMEM_SHADOW_WORKER: '1',
    };

    const workerTimeout = Math.max(5_000, Math.floor(opts.timeoutMs * 0.75));
    const cliTimeout = Math.max(5_000, Math.min(60_000, Math.floor(opts.timeoutMs * 0.25)));

    const workerArgs = [
      path.resolve(import.meta.filename),
      '--__worker',
      '--queries', path.resolve(opts.queries),
      '--limit', String(opts.limit),
      '--inject-k', String(opts.injectK),
    ];
    if (opts.noRerank) workerArgs.push('--no-rerank');

    const raw = execFileSync(process.execPath, workerArgs, {
      cwd: REPO,
      env: baseEnv,
      encoding: 'utf8',
      timeout: workerTimeout,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const report = JSON.parse(raw.trim());

    const suite = JSON.parse(fs.readFileSync(path.resolve(opts.queries), 'utf8'));
    const firstQuery = (Array.isArray(suite) ? suite : suite.queries)[0]?.query || 'smoke';
    const cliArgs = [CLI, 'recall', firstQuery, '--limit', '5', '--json'];
    if (opts.noRerank) cliArgs.push('--no-rerank');
    const tCli0 = Date.now();
    const cliOut = execFileSync(process.execPath, cliArgs, {
      cwd: REPO,
      env: { ...baseEnv, AGENTMEM_SHADOW_WORKER: '' },
      encoding: 'utf8',
      timeout: cliTimeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const coldCliMs = Date.now() - tCli0;
    const cliRows = parseJsonArrayOutput(cliOut);
    report.metrics.coldCliMs = coldCliMs;
    report.metrics.coldCliReturned = cliRows.length;

    if (opts.outFile) {
      writeFileAtomicSafe(opts.outFile, JSON.stringify(report, null, 2) + '\n', protectedRoots);
    }

    console.log(JSON.stringify({
      totalQueries: report.totalQueries,
      indexBuildMs: report.indexBuildMs,
      metrics: report.metrics,
      byCategory: report.byCategory,
    }, null, 2));
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.worker) {
    await runWorker(opts);
  } else {
    runCoordinator(opts);
  }
}
