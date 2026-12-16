import fs from 'node:fs';
import path from 'node:path';

export function insideHome(root, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  const base = fs.realpathSync.native(root);
  const relative = path.relative(path.resolve(root), path.resolve(file));
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return false;
  try {
    const real = fs.realpathSync.native(file);
    const rel = path.relative(base, real);
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch { return false; }
}

// 路径字段只是文本；真正会读写的库文件不允许通过 junction / symlink 跑出数据目录。
export function assertDataBoundary(root) {
  root = path.resolve(root);
  const visited = new Set();
  const visit = (dir) => {
    const real = fs.realpathSync.native(dir);
    if (visited.has(real)) return;
    visited.add(real);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      if (!insideHome(root, file)) throw Object.assign(new Error('数据目录含指向库外的路径，服务拒绝访问'), { status: 403 });
      if (e.isDirectory()) visit(file);
      else if (e.isSymbolicLink() && fs.statSync(file).isDirectory()) visit(file);
    }
  };
  for (const name of fs.readdirSync(root)) {
    const file = path.join(root, name);
    if (!insideHome(root, file)) throw Object.assign(new Error('数据目录含指向库外的路径，服务拒绝访问'), { status: 403 });
    if (['log', 'facts', 'presence', 'pending', 'rejected', 'chain', 'model-cache', 'models', 'mutes'].includes(name) && fs.statSync(file).isDirectory()) visit(file);
  }
}

export function assertUIDataBoundary(root) {
  if (process.env.AGENTMEM_UI === '1') assertDataBoundary(root);
}

export function validUIModel(model) {
  if (typeof model !== 'string') return false;
  // 加载器把不合法的 HF 名当成本地路径；UI 只接受上游合法名称的保守子集。
  const parts = model.split('/');
  const segment = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,94}[A-Za-z0-9])?$/;
  return parts.length === 2 && parts.every((part) => segment.test(part))
    && !model.includes('..') && !model.includes('--')
    && !model.endsWith('.git') && !model.endsWith('.ipynb');
}
