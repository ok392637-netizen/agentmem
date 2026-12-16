// ============================================================================
// Workspace, Git branch, and Hy Memory optional schema helpers.
// Leaf module (node:fs, node:path, node:os only) to avoid circular imports.
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';

const gitRoots = new Map();
const MAX_GIT_META_BYTES = 64 * 1024;
const VALID_SCHEMA_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const VALID_STATUSES = new Set(['active', 'superseded', 'conflict']);

function isUncOrDevicePath(p) {
  if (typeof p !== 'string') return true;
  const t = p.trim();
  return !t || /^[\\/]{2}/.test(t);
}

/**
 * Normalize a workspace path for consistent cross-platform comparison.
 * Converts backslashes to forward slashes, trims trailing slashes, and lowercases Windows paths.
 */
export function normalizeWorkspace(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return '';
  const resolved = path.resolve(dir.trim()).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' || /^[A-Za-z]:\//.test(resolved) || resolved.startsWith('//')
    ? resolved.toLowerCase()
    : resolved;
}

/**
 * Walk upward from `dir` to locate the nearest `.git` file or directory (handles worktrees and submodules).
 */
export function gitRootOf(dir) {
  if (!dir || typeof dir !== 'string' || isUncOrDevicePath(dir)) return null;
  if (gitRoots.has(dir)) return gitRoots.get(dir);
  let d = dir;
  let root = null;
  for (let i = 0; i < 64; i++) {
    if (isUncOrDevicePath(d)) break;
    try {
      if (fs.existsSync(path.join(d, '.git'))) {
        root = d;
        break;
      }
    } catch { /* ignore stat errors */ }
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  gitRoots.set(dir, root);
  return root;
}

/**
 * Resolve the current git branch name by reading `.git/HEAD` directly (supports git worktrees).
 * Returns empty string if `dir` is not in a git repository or HEAD is detached.
 */
export function gitBranchOf(dir) {
  if (isUncOrDevicePath(dir)) return '';
  const root = gitRootOf(dir);
  if (!root) return '';
  try {
    const dotGit = path.join(root, '.git');
    const st = fs.lstatSync(dotGit);
    let gitDir = dotGit;
    if (st.isFile()) {
      if (st.size > MAX_GIT_META_BYTES) return '';
      const text = fs.readFileSync(dotGit, 'utf8');
      const m = text.match(/^gitdir:\s*(.+)$/mi);
      if (!m) return '';
      const target = m[1].trim();
      if (isUncOrDevicePath(target)) return '';
      gitDir = path.resolve(root, target);
      if (isUncOrDevicePath(gitDir)) return '';
    } else if (!st.isDirectory()) {
      return '';
    }
    const headPath = path.join(gitDir, 'HEAD');
    const hst = fs.lstatSync(headPath);
    if (!hst.isFile() || hst.size > MAX_GIT_META_BYTES) return '';
    const head = fs.readFileSync(headPath, 'utf8').trim();
    if (!head.startsWith('ref:')) return '';
    const ref = head.slice(4).trim();
    return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
  } catch {
    return '';
  }
}

/**
 * Derive normalized `{ workspace, branch }` from a working directory.
 * Uses the enclosing git root when inside a repo, otherwise the directory itself.
 */
export function resolveWorkspaceMeta(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return { workspace: '', branch: '' };
  const root = gitRootOf(dir);
  return {
    workspace: normalizeWorkspace(root || dir),
    branch: gitBranchOf(dir),
  };
}

/**
 * Normalize a string-list field (`search_keys`, `applies_when`) from an array or delimited string.
 */
export function normalizeStringArray(val) {
  let raw = [];
  if (Array.isArray(val)) raw = val;
  else if (typeof val === 'string') raw = val.split(/[\r\n,，]+/);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const s = String(item ?? '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * Normalize provenance `sources` array, keeping only non-null objects or non-empty strings.
 */
export function normalizeSources(val) {
  if (!Array.isArray(val)) return [];
  const out = [];
  for (const item of val) {
    if (typeof item === 'string') {
      const s = item.trim();
      if (s) out.push(s);
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const clean = {};
      for (const k of ['agent', 'session', 'file', 'hash']) {
        if (typeof item[k] === 'string' && item[k].trim()) clean[k] = item[k].trim();
      }
      if (Array.isArray(item.range) && item.range.length === 2
        && Number.isInteger(item.range[0]) && Number.isInteger(item.range[1])) {
        clean.range = [item.range[0], item.range[1]];
      }
      if (Object.keys(clean).length > 0) out.push(clean);
    }
  }
  return out;
}

/**
 * Normalize optional Hy Memory fields on a memory record or input args, supplying safe defaults
 * so legacy JSONL records replay cleanly without migration.
 */
export function normalizeHyFields(rec = {}) {
  const rawSchema = typeof rec.schema === 'string'
    ? rec.schema.trim()
    : (typeof rec.schema === 'number' && Number.isFinite(rec.schema) ? String(rec.schema) : '');
  const schema = rawSchema && VALID_SCHEMA_RE.test(rawSchema) ? rawSchema : '';
  const scene = typeof rec.scene === 'string' ? rec.scene.trim() : '';
  const scope = typeof rec.scope === 'string' ? rec.scope.trim() : '';
  const workspace = typeof rec.workspace === 'string' ? normalizeWorkspace(rec.workspace) : '';
  const branch = typeof rec.branch === 'string' ? rec.branch.trim() : '';
  const rawStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
  const status = VALID_STATUSES.has(rawStatus) ? rawStatus : 'active';
  const supersedes = typeof rec.supersedes === 'string' ? rec.supersedes.trim() : '';
  const search_keys = normalizeStringArray(rec.search_keys !== undefined ? rec.search_keys : rec['search-keys']);
  const applies_when = normalizeStringArray(rec.applies_when !== undefined ? rec.applies_when : rec['applies-when']);
  const sources = normalizeSources(rec.sources);
  return { schema, scene, scope, workspace, branch, status, supersedes, search_keys, applies_when, sources };
}
