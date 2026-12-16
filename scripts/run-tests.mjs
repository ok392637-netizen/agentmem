#!/usr/bin/env node
// Unified acceptance test runner for agentmem (`npm test`, `npm run test:fast`, `npm run test:all`).
// Auto-discovers `scripts/acceptance-*.mjs` so newly added suites are always gated.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const SCRIPTS_DIR = path.join(REPO, 'scripts');

// Suites that do NOT require downloading/loading the ONNX embedding/rerank models
// and do NOT depend on Windows interactive desktop focus / WMI job-object tests.
const FAST_SUITES = new Set([
  'acceptance-chain.mjs',
  'acceptance-dsh-plugin.mjs',
  'acceptance-history.mjs',
]);

// Suites that only have meaning on an interactive Windows host.
const WINDOWS_ONLY_SUITES = new Set([
  'acceptance-detach.mjs',
  'acceptance-nowindow.mjs',
]);

function parseArgs(argv) {
  const opts = { fast: false, ci: false, filter: '', jsonReport: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fast') opts.fast = true;
    else if (a === '--ci') opts.ci = true;
    else if (a === '--filter') opts.filter = String(argv[++i] || '');
    else if (a === '--json-report') opts.jsonReport = String(argv[++i] || '');
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const allSuites = fs.readdirSync(SCRIPTS_DIR)
  .filter((f) => /^acceptance-.*\.mjs$/.test(f))
  .sort();

let selected = allSuites;
if (opts.fast) {
  const missingFast = [...FAST_SUITES].filter((f) => !allSuites.includes(f));
  if (missingFast.length > 0) {
    console.error(`run-tests: required fast suites missing: ${missingFast.join(', ')}`);
    process.exit(2);
  }
  selected = selected.filter((f) => FAST_SUITES.has(f));
}
if (opts.ci && process.platform !== 'win32') {
  selected = selected.filter((f) => !WINDOWS_ONLY_SUITES.has(f));
}
if (opts.filter) {
  selected = selected.filter((f) => f.includes(opts.filter));
}

if (selected.length === 0) {
  console.error('run-tests: no matching acceptance suites found.');
  process.exit(2);
}

console.log(`agentmem test runner (${opts.fast ? 'fast' : 'full'}, ${selected.length} suites)\n`);

const summary = [];
const tTotal = Date.now();
let failed = 0;

for (const file of selected) {
  const full = path.join(SCRIPTS_DIR, file);
  const t0 = Date.now();
  process.stdout.write(`[RUN ] ${file} ... `);
  const r = spawnSync(process.execPath, [full], {
    cwd: REPO,
    env: process.env,
    encoding: 'utf8',
    timeout: 300_000,
    windowsHide: true,
  });
  const ms = Date.now() - t0;
  const ok = r.status === 0 && !r.error;
  const skipped = ok && /^SKIP\b/m.test(r.stdout || '');
  const status = ok ? (skipped ? 'SKIP' : 'PASS') : 'FAIL';
  console.log(`${status} (${(ms / 1000).toFixed(1)}s)`);

  // Extract last concise summary line if present
  const outLines = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const tail = outLines[outLines.length - 1] || '';
  if (!ok) {
    failed++;
    console.error(`--- ${file} stdout (tail) ---\n${outLines.slice(-15).join('\n')}`);
    if (r.stderr) console.error(`--- ${file} stderr (tail) ---\n${String(r.stderr).trim().slice(-1500)}`);
    if (r.error) console.error(`--- ${file} spawn error ---\n${r.error.message}`);
  }
  summary.push({ suite: file, status, code: r.status, ms, tail });
}

const totalSec = ((Date.now() - tTotal) / 1000).toFixed(1);
const passed = summary.filter((s) => s.status === 'PASS').length;
const skipped = summary.filter((s) => s.status === 'SKIP').length;
console.log(`\n=== Summary: ${passed} passed, ${skipped} skipped, ${failed} failed (${selected.length} suites, ${totalSec}s) ===`);

if (opts.jsonReport) {
  fs.mkdirSync(path.dirname(path.resolve(opts.jsonReport)), { recursive: true });
  fs.writeFileSync(path.resolve(opts.jsonReport), JSON.stringify({
    timestamp: new Date().toISOString(),
    mode: opts.fast ? 'fast' : 'full',
    platform: process.platform,
    node: process.version,
    passed,
    skipped,
    failed,
    totalMs: Date.now() - tTotal,
    suites: summary,
  }, null, 2) + '\n', 'utf8');
}

if (passed === 0) {
  console.error('run-tests: 0 suites passed (all skipped or failed).');
  process.exit(1);
}
process.exit(failed === 0 ? 0 : 1);
