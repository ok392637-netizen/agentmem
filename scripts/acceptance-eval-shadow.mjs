// Acceptance test for `scripts/eval-shadow.mjs` using a purely synthetic fixture home.
// Guarantees:
//   (1) recursive SHA-256 immutability of source shadow home, sentinel OS home, and sentinel model-cache,
//   (2) guardrails reject `--out` inside source home, hard-linked `--out`, junction/symlink `--out`, and direct `--__worker`,
//   (3) top1/top3, near-duplicate, and tag-metadata cross-repo leak metrics compute accurately.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const EVAL = path.join(REPO, 'scripts', 'eval-shadow.mjs');
const REAL_MODEL_CACHE = process.env.AGENTMEM_MODEL_CACHE || path.join(os.homedir(), '.agentmem', 'model-cache');

function snapshotTree(dir) {
  const out = [];
  const walk = (cur) => {
    const entries = fs.readdirSync(cur).sort();
    for (const name of entries) {
      const full = path.join(cur, name);
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        out.push({ rel, type: 'symlink', target: fs.readlinkSync(full) });
      } else if (st.isDirectory()) {
        out.push({ rel, type: 'dir' });
        walk(full);
      } else if (st.isFile()) {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        out.push({ rel, type: 'file', sha256: hash });
      }
    }
  };
  walk(dir);
  return JSON.stringify(out);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmem-eval-test-'));
const srcHome = path.join(tmp, 'src-home');
const fakeUserHome = path.join(tmp, 'fake-user-home');
const fakeLiveHome = path.join(fakeUserHome, '.agentmem');
const fakeLiveCache = path.join(fakeLiveHome, 'model-cache');
const alphaDir = path.join(tmp, 'repo-alpha');
const betaDir = path.join(tmp, 'repo-beta');
for (const d of [path.join(srcHome, 'log'), path.join(fakeLiveHome, 'log'), fakeLiveCache, alphaDir, betaDir]) {
  fs.mkdirSync(d, { recursive: true });
}

// Seed synthetic OS-home model-cache with real e5 weights if available locally (so test stays offline & fast),
// then verify recursive SHA-256 of fakeUserHome/.agentmem (including model-cache!) never changes.
const realE5 = path.join(REAL_MODEL_CACHE, 'Xenova', 'multilingual-e5-small');
if (fs.existsSync(realE5)) {
  fs.cpSync(realE5, path.join(fakeLiveCache, 'Xenova', 'multilingual-e5-small'), { recursive: true });
}
fs.writeFileSync(path.join(fakeLiveCache, 'sentinel-cache.txt'), 'untouched-cache\n', 'utf8');
fs.writeFileSync(path.join(fakeLiveHome, 'log', 'sentinel.jsonl'), '{"id":"sentinel-1","ts":"2026-12-01T00:00:00Z","agent":"tester","title":"sentinel","text":"untouched"}\n', 'utf8');

const records = [
  { id: 'mem-alpha-1', ts: '2026-12-01T00:00:00Z', agent: 'tester', type: 'pitfall', title: 'Service uses port 8810', text: 'Runs on 8810 behind reverse proxy.', tags: ['repo-alpha-only'], cwd: alphaDir },
  { id: 'mem-dup-1', ts: '2026-12-01T00:01:00Z', agent: 'tester', type: 'decision', title: 'Always pin Redis connection pool max retries', text: 'Pool exhaustion requires explicit max retries.', tags: ['redis'] },
  { id: 'mem-dup-2', ts: '2026-12-01T00:02:00Z', agent: 'tester', type: 'decision', title: 'Always pin Redis connection pool max retry', text: 'Pool exhaustion must set explicit max retries.', tags: ['redis'] },
  { id: 'mem-beta-1', ts: '2026-12-01T00:03:00Z', agent: 'tester', type: 'pitfall', title: 'Beta database requires UTF8MB4 charset', text: 'Beta MySQL 5.7 tables need utf8mb4.', tags: ['repo-beta-only'], cwd: betaDir },
  { id: 'mem-beta-2', ts: '2026-12-01T00:04:00Z', agent: 'tester', type: 'solution', title: 'Beta charset verification uses MySQL UTF8MB4 schema check', text: 'Verify utf8mb4 charset in Beta migration.', tags: ['repo-beta-only'], cwd: betaDir },
  { id: 'mem-muted-1', ts: '2026-12-01T00:05:00Z', agent: 'tester', type: 'pitfall', title: 'Muted noisy rule for quantum widgets', text: 'This noisy rule is muted and must not appear in eval-shadow injections.', tags: ['noisy'] },
];
fs.writeFileSync(path.join(srcHome, 'log', 'tester.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
fs.mkdirSync(path.join(srcHome, 'mutes'), { recursive: true });
fs.writeFileSync(
  path.join(srcHome, 'mutes', 'tester.jsonl'),
  `${JSON.stringify({ id: 'mute-op-1', kind: 'mute', target: 'mem-muted-1', ts: '2026-12-02T00:00:00Z', by: 'tester' })}\n`,
  'utf8',
);

const queriesPath = path.join(tmp, 'queries.json');
const outPath = path.join(tmp, 'report.json');
fs.writeFileSync(queriesPath, JSON.stringify({
  dupClusters: [['mem-dup-1', 'mem-dup-2']],
  queries: [
    { id: 'q1', category: 'lexical', query: 'port 8810', expectedIds: ['mem-alpha-1'] },
    { id: 'q2', category: 'near-duplicate', query: 'redis connection pool max retries', expectedIds: ['mem-dup-1', 'mem-dup-2'] },
    { id: 'q3', category: 'scoped', cwd: betaDir, query: 'Beta MySQL UTF8MB4 charset', expectedIds: ['mem-beta-1'], forbiddenRepoPatterns: ['repo-alpha-only'] },
    { id: 'q4', category: 'scoped', cwd: betaDir, query: 'port 8810 reverse proxy', expectedIds: ['mem-beta-1'], forbiddenRepoPatterns: ['repo-alpha-only'] },
    { id: 'q5', category: 'negative', query: 'quantum widgets muted noisy rule' },
  ],
}, null, 2), 'utf8');

let failed = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`);
  if (!cond) failed++;
};

try {
  const beforeSrc = snapshotTree(srcHome);
  const beforeFakeLive = snapshotTree(fakeLiveHome);
  const runEnv = {
    ...process.env,
    HOME: fakeUserHome,
    USERPROFILE: fakeUserHome,
    AGENTMEM_HOME: fakeLiveHome,
    AGENTMEM_MODEL_CACHE: fakeLiveCache,
  };

  const r = spawnSync(process.execPath, [EVAL, '--home', srcHome, '--queries', queriesPath, '--out', outPath, '--timeout-ms', '45000', '--no-rerank'], {
    cwd: REPO,
    env: runEnv,
    encoding: 'utf8',
    timeout: 90_000,
    windowsHide: true,
  });
  check('E1 eval-shadow exits 0', r.status === 0, `exit=${r.status} stderr=${String(r.stderr || '').trim().slice(0, 200)}`);

  check('E2 recursive SHA-256 immutability of srcHome and synthetic OS live home + model-cache',
    snapshotTree(srcHome) === beforeSrc && snapshotTree(fakeLiveHome) === beforeFakeLive,
    `srcUnchanged=${snapshotTree(srcHome) === beforeSrc} fakeLiveAndCacheUnchanged=${snapshotTree(fakeLiveHome) === beforeFakeLive}`);

  const report = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  const q1 = report.queries.find((x) => x.id === 'q1');
  const q3 = report.queries.find((x) => x.id === 'q3');
  const q4 = report.queries.find((x) => x.id === 'q4');
  check('E3 top1 and top3 hits computed on synthetic corpus',
    q1?.top1Hit === true && q1?.top3Hit === true && q3?.top1Hit === true && q3?.top3Hit === true,
    `q1=(${q1?.top1Hit},${q1?.top3Hit}) q3=(${q3?.top1Hit},${q3?.top3Hit})`);
  check('E4 near-duplicate top-2 pair detected',
    report.metrics.nearDupStressCount === 1,
    `nearDupStressCount=${report.metrics.nearDupStressCount}`);
  check('E5 scoped detector uses log tag metadata fallback (q3 clean, q4 leak via tag)',
    q3?.crossRepoLeak === false && q4?.crossRepoLeak === true && report.metrics.crossRepoLeakCount === 1,
    `q3.leak=${q3?.crossRepoLeak} q4.leak=${q4?.crossRepoLeak} total=${report.metrics.crossRepoLeakCount}`);
  const q5 = report.queries.find((x) => x.id === 'q5');
  const q5HasInjectedArr = Array.isArray(q5?.injectedIds) && Array.isArray(q5?.topIds);
  const q5HasMuted = Boolean(
    q5?.injectedIds?.includes('mem-muted-1')
    || q5?.topIds?.some((x) => x.id === 'mem-muted-1'),
  );
  check('E6 cold CLI smoke check measured and muted memories excluded from shadow eval',
    typeof report.metrics.coldCliMs === 'number' && report.metrics.coldCliReturned >= 1 && q5HasInjectedArr && !q5HasMuted,
    `coldCliMs=${report.metrics.coldCliMs} returned=${report.metrics.coldCliReturned} q5HasInjectedArr=${q5HasInjectedArr} q5HasMuted=${q5HasMuted}`);

  // Guardrail checks: --out inside srcHome, hard-linked --out, junction alias into srcHome, and direct --__worker bypass
  const badOut = spawnSync(process.execPath, [EVAL, '--home', srcHome, '--queries', queriesPath, '--out', path.join(srcHome, 'bad.json'), '--no-rerank'], {
    cwd: REPO, env: runEnv, encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
  const hardTarget = path.join(tmp, 'hard-target.json');
  const hardAlias = path.join(tmp, 'hard-alias.json');
  fs.writeFileSync(hardTarget, 'orig\n', 'utf8');
  fs.linkSync(hardTarget, hardAlias);
  const badHard = spawnSync(process.execPath, [EVAL, '--home', srcHome, '--queries', queriesPath, '--out', hardAlias, '--no-rerank'], {
    cwd: REPO, env: runEnv, encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
  const junctionDir = path.join(tmp, 'dir-alias');
  fs.symlinkSync(srcHome, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
  const badAlias = spawnSync(process.execPath, [EVAL, '--home', srcHome, '--queries', queriesPath, '--out', path.join(junctionDir, 'escape.json'), '--no-rerank'], {
    cwd: REPO, env: runEnv, encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
  const badWorker = spawnSync(process.execPath, [EVAL, '--__worker', '--queries', queriesPath, '--no-rerank'], {
    cwd: REPO, env: runEnv, encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
  const customCacheDir = path.join(tmp, 'custom-external-cache');
  fs.mkdirSync(customCacheDir, { recursive: true });
  fs.writeFileSync(path.join(customCacheDir, 'config.json'), '{"ok":true}\n', 'utf8');
  const beforeCustomCache = snapshotTree(customCacheDir);
  const badCacheOut = spawnSync(process.execPath, [EVAL, '--home', srcHome, '--queries', queriesPath, '--out', path.join(customCacheDir, 'config.json'), '--no-rerank'], {
    cwd: REPO, env: { ...runEnv, AGENTMEM_MODEL_CACHE: customCacheDir }, encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
  const customLiveHome = path.join(tmp, 'custom-live-agentmem-home');
  fs.mkdirSync(path.join(customLiveHome, 'log'), { recursive: true });
  fs.writeFileSync(path.join(customLiveHome, 'log', 'live.jsonl'), '{"id":"live-1"}\n', 'utf8');
  const beforeCustomLive = snapshotTree(customLiveHome);
  const badCustomLiveOut = spawnSync(process.execPath, [EVAL, '--home', srcHome, '--queries', queriesPath, '--out', path.join(customLiveHome, 'log', 'live.jsonl'), '--no-rerank'], {
    cwd: REPO, env: { ...runEnv, AGENTMEM_HOME: customLiveHome }, encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
  check('E7 guardrails reject direct/alias/hardlink/custom-cache/custom-AGENTMEM_HOME --out and unauthorized --__worker bypass',
    badOut.status !== 0 && badHard.status !== 0 && badAlias.status !== 0 && badWorker.status !== 0 && badCacheOut.status !== 0 && badCustomLiveOut.status !== 0
      && fs.readFileSync(hardTarget, 'utf8') === 'orig\n' && !fs.existsSync(path.join(srcHome, 'escape.json'))
      && snapshotTree(customCacheDir) === beforeCustomCache
      && snapshotTree(customLiveHome) === beforeCustomLive,
    `badOut=${badOut.status} badHard=${badHard.status} badAlias=${badAlias.status} badCacheOut=${badCacheOut.status} badCustomLiveOut=${badCustomLiveOut.status} badWorker=${badWorker.status}`);
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\n=== ${7 - failed}/7 通过 ===`);
process.exit(failed === 0 ? 0 : 1);
