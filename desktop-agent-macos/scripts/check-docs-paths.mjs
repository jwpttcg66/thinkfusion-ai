/**
 * 脚本读写 docs/ 的路径必须落在真实存在的目录里。
 *
 * 为什么需要这条：docs 目录重整过（spec/evidence、implementation/acceptance、
 * docs/reports 都搬走了），但脚本里的默认输出路径没跟着改，跑一次就会在旁边
 * 新建一个同名死目录，证据从此有两个家。这类错不会让测试变红——脚本自己
 * mkdirSync(recursive) 就把路径造出来了——所以只能靠静态断言挡。
 *
 * 规则：
 *   1. `docs` 后面第一段必须是 docs/ 下真实存在的目录（挡 docs/implementation、docs/reports）。
 *   2. `spec` 目录里不许有 `evidence`（契约规范与验收证据分开）。
 *   3. `delivery/verification/{reports,evidence}` 下面必须再有一层主题目录，
 *      不许把证据直接写到这两层根上，且主题目录必须已经存在。
 *   4. `reports/` 只放人写的 `.md`：脚本的默认产物必须写 `evidence/<场景>/`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SCRIPTS = path.join(import.meta.dirname);
const DOCS = path.resolve(SCRIPTS, '..', '..', 'docs');
const SELF = 'check-docs-paths.mjs';

/**
 * 只看「指向仓库 docs/」的调用：`path.join(ROOT, '..', 'docs', ...)` 或
 * `path.resolve('../docs/...')`。夹具工作区里的 `join(work, 'docs', ...)`
 * 和提示词句子都不是仓库文档路径。
 */
const CALL = /(?:path\.)?(?:join|resolve)\(([^()]*)\)/g;
/** `'../docs/delivery/verification/evidence/x.json'` —— 一整串写死的路径。 */
const INLINE = /['"](\.\.\/docs\/[^'"\n]*)['"]/;
/** `path.join(ROOT, '..', 'docs', 'delivery', 'verification', 'reports', 'x')` —— 分段。 */
const SEGMENTED = /\bROOT\s*,\s*'\.\.'\s*,\s*'docs'((?:\s*,\s*'[^']+')+)(\s*,\s*[^'"\s][^,)]*)?/;

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function lineAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

/** 返回 [{ file, line, segments, dynamic }]，dynamic 表示主题名是变量拼的。 */
export function collectDocsPaths(files = walk(SCRIPTS)) {
  const found = [];
  for (const file of files) {
    if (path.basename(file) === SELF) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const call of text.matchAll(CALL)) {
      const args = call[1];
      const line = lineAt(text, call.index);
      const segmented = args.match(SEGMENTED);
      if (segmented) {
        const segments = [...segmented[1].matchAll(/'([^']+)'/g)].map(part => part[1]);
        found.push({ file, line, segments, dynamic: Boolean(segmented[2]) });
        continue;
      }
      const inline = args.match(INLINE);
      if (!inline) continue;
      // 提示词里会写「写 docs/design.md、用 fs.stat 核验」这类句子，不是路径，跳过。
      if (/[\s\u4e00-\u9fff、；，。：]/.test(inline[1])) continue;
      const segments = inline[1].replace(/\\/g, '/').slice('../docs/'.length).split('/').filter(Boolean);
      found.push({ file, line, segments, dynamic: false });
    }
  }
  return found;
}

export function violations(entries, docsDir = DOCS) {
  const top = new Set(fs.readdirSync(docsDir));
  const problems = [];
  for (const entry of entries) {
    const [first, second, third] = entry.segments;
    const where = `${path.relative(path.resolve(docsDir, '..'), entry.file)}:${entry.line}`;
    if (!first) continue;
    if (!top.has(first)) {
      problems.push(`${where} → docs/${first} 不存在（重整前的旧目录？）`);
      continue;
    }
    if (first === 'spec' && second === 'evidence') {
      problems.push(`${where} → docs/spec/evidence 不该存在：规范目录不放验收证据`);
      continue;
    }
    if (first === 'delivery' && second === 'verification' && (third === 'reports' || third === 'evidence')) {
      const theme = entry.segments[3];
      const isThemeDir = Boolean(theme) && !/\.(json|md|png|log|txt)$/i.test(theme);
      if (!isThemeDir && !entry.dynamic) {
        problems.push(`${where} → 直接写到 verification/${third} 根上，缺少主题目录`);
        continue;
      }
      if (isThemeDir && !fs.existsSync(path.join(docsDir, 'delivery', 'verification', third, theme))) {
        problems.push(`${where} → verification/${third}/${theme} 不存在，先建目录再指过来`);
        continue;
      }
      const tail = entry.segments.slice(3).join('/');
      if (third === 'reports' && /\.(json|png|log|diff|txt)$/i.test(tail)) {
        problems.push(`${where} → reports/ 只放人写的 .md，产物写 evidence/${theme}/`);
      }
    }
  }
  return problems;
}

test('脚本里写死的 docs 路径都指向真实目录', () => {
  const entries = collectDocsPaths();
  // 断言扫到了足够多的引用，避免正则失效后空跑全绿。
  assert.ok(entries.length >= 20, `只扫到 ${entries.length} 条 docs 路径引用，正则可能失效`);
  const problems = violations(entries);
  assert.deepEqual(problems, [], `发现 ${problems.length} 条失效路径：\n${problems.join('\n')}`);
});

test('守卫能抓住旧目录、spec/evidence、证据根写入和主题名拼错', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tf-docs-'));
  fs.mkdirSync(path.join(root, 'delivery', 'verification', 'reports', 'theme'), { recursive: true });
  fs.mkdirSync(path.join(root, 'delivery', 'verification', 'evidence', 'theme'), { recursive: true });
  fs.mkdirSync(path.join(root, 'spec'), { recursive: true });
  const cases = [
    [{ segments: ['implementation', 'acceptance', 'x'] }, '不存在'],
    [{ segments: ['reports', 'X.md'] }, '不存在'],
    [{ segments: ['spec', 'evidence', 'x'] }, 'spec/evidence'],
    [{ segments: ['delivery', 'verification', 'evidence', 'X.json'], dynamic: false }, '缺少主题目录'],
    [{ segments: ['delivery', 'verification', 'evidence', 'typo'], dynamic: false }, '先建目录'],
    [{ segments: ['delivery', 'verification', 'reports', 'theme', 'live.json'], dynamic: false }, '只放人写的 .md'],
    [{ segments: ['delivery', 'verification', 'reports', 'theme', 'README.md'], dynamic: false }, null],
    [{ segments: ['delivery', 'verification', 'evidence', 'theme', 'X.json'], dynamic: false }, null],
    [{ segments: ['delivery', 'verification', 'reports'], dynamic: true }, null],
  ];
  for (const [entry, expected] of cases) {
    const problems = violations([{ file: 'x.mjs', line: 1, ...entry }], root);
    if (expected === null) assert.deepEqual(problems, [], `不该报错：${JSON.stringify(entry)}`);
    else assert.ok(problems.some(item => item.includes(expected)), `该报「${expected}」：${JSON.stringify(entry)}`);
  }
  fs.rmSync(root, { recursive: true, force: true });
});
