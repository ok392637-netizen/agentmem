// dsh 召回插件安装入口，由用户在源仓库运行；复制插件并记录本仓库的 hook 绝对路径。
// 数据流：脚本位置 → 插件副本及路径记录；只读检查 web profile 的 cordis.patch.yml，输出启用提醒。
//
// 为什么需要这个脚本：插件必须待在 profile 的 node_modules 里才被 cordis 解析到，
// 而那个目录是 pnpm 管的 —— `dsh plugin add/remove` 或一次 pnpm install 就可能把它抹掉，
// 而且抹掉之后**不报错**，只是自动唤起悄悄停了。源码放仓库里，用这个脚本重新装。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 解析安装位置；argv 是命令行中的目标目录和 dsh 根目录选项，返回解析后的安装配置。
// 拒绝未知选项和缺值，避免参数拼错后意外安装到默认用户目录。
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!['--dest', '--dsh-home'].includes(key) || !argv[i + 1] || argv[i + 1].startsWith('--')) {
      throw new Error('用法：node scripts/install-dsh-plugin.mjs [--dest <插件目录>] [--dsh-home <dsh 根目录>]');
    }
    out[key] = path.resolve(argv[++i]);
  }
  return out;
}

// 判断配置是否启用了插件；text 是 cordis 补丁原文，返回是否存在有效启用项。
// 坑：真实 dsh 使用 insert 列表里的 name，不能只匹配文档里的单行形式，也不能把注释当启用。
// 只识别启用项所需的标量和直属列表，不引入 YAML 依赖；块文本与其他插件的深层配置不参与匹配。
function hasRecallInsert(text) {
  let scalarIndent = null;
  const lines = text.split(/\r?\n/).map((line) => {
    if (!line.trim() || line.trimStart().startsWith('#')) return '';
    const indent = line.search(/\S/);
    if (scalarIndent !== null && indent > scalarIndent) return '';
    scalarIndent = null;
    if (/:\s*[|>][1-9+-]*\s*(?:#.*)?$/.test(line)) scalarIndent = indent;
    return line;
  });
  const plugin = /^(?:agentmem-dsh-recall|'agentmem-dsh-recall'|"agentmem-dsh-recall")\s*(?:#.*)?$/;
  for (let i = 0; i < lines.length; i++) {
    const insert = lines[i].match(/^(\s*)(?:-\s*)?insert:\s*(.*)$/);
    if (!insert) continue;
    if (plugin.test(insert[2])) return true;
    if (insert[2] && !insert[2].startsWith('#')) continue;
    const indent = lines[i].indexOf('insert:');
    let itemIndent = null;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j]) continue;
      const depth = lines[j].search(/\S/);
      const item = /^\s*-\s+/.test(lines[j]);
      if (itemIndent === null) {
        if (!item || depth < indent) break;
        itemIndent = depth;
      }
      if (depth < itemIndent || (depth === itemIndent && !item)) break;
      if (depth !== itemIndent && depth !== itemIndent + 2) continue;
      const name = lines[j].match(depth === itemIndent ? /^\s*-\s+name:\s*(.*)$/ : /^\s*name:\s*(.*)$/);
      if (name && plugin.test(name[1])) return true;
    }
  }
  return false;
}

const args = parseArgs(process.argv.slice(2));
const REPO = path.resolve(import.meta.dirname, '..');
const SRC = path.join(REPO, 'dsh-plugin');
const DSH_HOME = args['--dsh-home'] || path.join(os.homedir(), '.dsh');
const DST = args['--dest'] || path.join(DSH_HOME, 'profiles', 'web', 'node_modules', 'agentmem-dsh-recall');
const hook = fs.realpathSync(path.join(REPO, 'bin', 'recall-hook.mjs'));
fs.mkdirSync(path.join(DST, 'lib'), { recursive: true });
for (const rel of ['package.json', path.join('lib', 'index.js')]) {
  fs.copyFileSync(path.join(SRC, rel), path.join(DST, rel));
  console.log(`  已装 ${rel}`);
}
fs.writeFileSync(path.join(DST, 'recall-hook.json'), `${JSON.stringify({ hook })}\n`, 'utf8');
console.log(`装到 ${DST}`);
const patch = path.join(DSH_HOME, 'profiles', 'web', 'cordis.patch.yml');
try {
  if (!hasRecallInsert(fs.readFileSync(patch, 'utf8'))) {
    console.warn(`⚠️ 警告：${patch} 缺少召回插件启用项；请添加：insert: agentmem-dsh-recall`);
  }
} catch (e) {
  console.warn(`⚠️ 警告：${patch} ${e.code === 'ENOENT' ? '不存在' : '无法读取'}；请检查并添加：insert: agentmem-dsh-recall`);
}
