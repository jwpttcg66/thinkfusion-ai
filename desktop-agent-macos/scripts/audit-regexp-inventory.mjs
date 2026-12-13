/**
 * 编程 Agent 整体计划 A 工作包：全库正则台账扫描器。
 *
 * 用法：
 *   node scripts/audit-regexp-inventory.mjs            # 打印到 stdout
 *   node scripts/audit-regexp-inventory.mjs > docs/delivery/audits/ENGINEERING-AGENT-REGEXP-INVENTORY.tsv
 *
 * 覆盖 git 跟踪的 .ts/.tsx/.mjs/.cjs/.js（TypeScript AST：正则字面量、
 * new RegExp 字面量与动态构造）以及 .sh/.py（逐行扫描）。为每项记录
 * 文件/行/写法/表达式/消费者/是否影响决策/处置/理由/状态。
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import ts from 'typescript';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);

const CODE = /\.(ts|tsx|mjs|cjs|js)$/;
const TEXT = /\.(sh|py)$/;

/** 决策关键模块：这些文件的判断直接进入验收、审核、轮次或终态。 */
const DECISION_MODULES = new Set([
  'desktop-agent-macos/src/shared/verification-evidence.ts',
  'desktop-agent-macos/src/agent/verification.ts',
  'desktop-agent-macos/src/main/engineering/goal-contract-runtime.ts',
  'desktop-agent-macos/src/main/engineering/review.ts',
  'desktop-agent-macos/src/shared/repair-loop.ts',
  'desktop-agent-macos/src/shared/cycle-decision.ts',
  'desktop-agent-macos/src/shared/completion-decision.ts',
  'desktop-agent-macos/src/shared/check-failures.ts',
  'desktop-agent-macos/src/shared/explicit-commands.ts',
  'desktop-agent-macos/src/shared/acceptance.ts',
  'desktop-agent-macos/src/main/orchestrator.ts'
]);

const srcRoot = path.join(root, 'desktop-agent-macos/src');

/** 从 import/require 语句抽依赖边。 */
function importsOf(file, text) {
  const deps = [];
  const patterns = [
    /import\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g,
    /export\s+[^'"]*?\s+from\s+['"](\.[^'"]+)['"]/g,
    /require\(\s*['"](\.[^'"]+)['"]\s*\)/g,
    /import\(\s*['"](\.[^'"]+)['"]\s*\)/g
  ];
  const dir = path.dirname(file);
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const base = path.normalize(path.join(dir, match[1]));
      deps.push(base);
    }
  }
  return deps;
}

const edges = new Map(); // file -> Set(dependency file without extension)
const texts = new Map();
for (const file of files) {
  if (!CODE.test(file) && !TEXT.test(file)) continue;
  let text;
  try {
    text = execFileSync('cat', [path.join(root, file)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch {
    continue;
  }
  texts.set(file, text);
  if (!CODE.test(file)) continue;
  const deps = new Set();
  for (const dep of importsOf(file, text)) {
    for (const ext of ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js']) {
      const candidate = dep + ext;
      if (texts.has(candidate) || files.includes(candidate)) { deps.add(candidate); break; }
      if (edges.has(candidate)) { deps.add(candidate); break; }
    }
  }
  edges.set(file, deps);
}
// 反向边：谁 import 了我。
const importers = new Map();
for (const [file, deps] of edges) {
  for (const dep of deps) {
    if (!importers.has(dep)) importers.set(dep, new Set());
    importers.get(dep).add(file);
  }
}
/** 传递消费者（最多 4 层），返回排序后的列表。 */
function consumersOf(file) {
  const seen = new Set([file]);
  let frontier = [file];
  for (let depth = 0; depth < 4 && frontier.length > 0; depth += 1) {
    const next = [];
    for (const current of frontier) {
      for (const importer of importers.get(current) ?? []) {
        if (seen.has(importer)) continue;
        seen.add(importer);
        next.push(importer);
      }
    }
    frontier = next;
  }
  seen.delete(file);
  return [...seen].sort();
}

const DECISION_WORDS = /exit|退出码|PIPESTATUS|\$\?|pass|fail|通过|失败|完成|blocked|status|success|error|ok\b|done|测试|验证|验收/i;
const PATH_FORMAT = /\\\\|\\\/|\.\(ts\||\.js|\.md|README|png|jpe?g|webp|\.json|\.log|\.txt|^\^?\.\\\/|\/\+\$/;
const FIXED_FORMAT = /HTTP\/|<testcase|junit|xml|\r\?\\n|JSON\.parse|^\^\s*\{/i;

function categoryOf(expression) {
  if (DECISION_WORDS.test(expression)) return 'decision-inference';
  if (PATH_FORMAT.test(expression)) return 'path-format';
  if (FIXED_FORMAT.test(expression)) return 'fixed-format';
  return 'unclassified';
}

function dispositionOf(file, consumers, kind, expression = '') {
  const critical = DECISION_MODULES.has(file) || consumers.some(c => DECISION_MODULES.has(c));
  if (/(^|\/)(scripts|examples|fixtures|test|tests)\//.test(file) || /\.(test|spec)\./.test(file) || file.includes('/scripts/')) {
    return { impact: 'no', disposition: 'keep', reason: '测试/工具脚本：登记即可', status: 'done' };
  }
  if (/(path|permission|policy|sanitize|redact|security|approval)/i.test(file)) {
    return { impact: 'maybe', disposition: 'keep', reason: '路径/安全/输入校验：保留前核对边界与反例', status: 'todo' };
  }
  if (kind === 'dynamic') {
    return { impact: 'maybe', disposition: 'keep', reason: '动态构造：人工确认输入来源后再定', status: 'todo' };
  }
  if (critical) {
    const category = categoryOf(expression);
    if (category === 'decision-inference') {
      return { impact: 'yes', disposition: 'replace', reason: '决策关键路径的文本推断：改消费执行事实/模型验收结果', status: 'todo' };
    }
    if (category === 'path-format') {
      return { impact: 'yes', disposition: 'keep', reason: '决策路径中的路径/格式处理：保留并核对归属边界', status: 'todo' };
    }
    if (category === 'fixed-format') {
      return { impact: 'yes', disposition: 'keep', reason: '固定格式解析：优先正式接口，保留版本化解析器', status: 'todo' };
    }
    return { impact: 'yes', disposition: 'keep-review', reason: '决策路径中未归类：逐条确认是否影响终态', status: 'todo' };
  }
  return { impact: 'maybe', disposition: 'keep-review', reason: '未归类的文本匹配：逐条确认消费者', status: 'todo' };
}

const rows = [];
const seenKeys = new Set();
function push(scope, file, line, kind, expression, text) {
  const key = `${file}\t${line}\t${expression}`;
  if (seenKeys.has(key)) return;
  seenKeys.add(key);
  const consumers = consumersOf(file);
  const { impact, disposition, reason, status } = dispositionOf(file, consumers, kind, expression);
  const clean = (value) => String(value).replace(/\t/g, ' ').replace(/\n/g, ' ');
  rows.push([scope, file, line, kind, clean(expression), clean(consumers.slice(0, 5).join(',')), impact, disposition, reason, status]);
}

for (const file of files) {
  if (!texts.has(file)) continue;
  const scope = file.startsWith('desktop-agent-macos/src/')
    ? 'desktop-src'
    : file.startsWith('desktop-agent-macos/scripts/') || file.startsWith('scripts/')
      ? 'scripts'
      : 'other';
  const text = texts.get(file);
  if (CODE.test(file)) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const visit = (node) => {
      if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
        push(scope, file, lineOf(node.getStart(sf)), 'literal', node.text, text);
      } else if (ts.isNewExpression(node) && node.expression.getText(sf) === 'RegExp') {
        const arg = node.arguments?.[0];
        if (arg && ts.isStringLiteralLike(arg)) {
          push(scope, file, lineOf(node.getStart(sf)), 'constructor', `/new RegExp(${arg.text})/`, text);
        } else if (arg) {
          push(scope, file, lineOf(node.getStart(sf)), 'dynamic', `/new RegExp(${arg.getText(sf).slice(0, 80)})/`, text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  } else {
    const lines = text.split('\n');
    const patterns = file.endsWith('.sh')
      ? [/\bgrep\s+[^|;]*?['"]?(-[EeG]+)?\s*['"]?([^'"\n|;]+)['"]?/g, /\bsed\s+[^|;]*?['"]s[^'"\n]*['"]/g]
      : [/\bre\.(?:compile|match|search|fullmatch)\(\s*r?['"]([^'"]+)['"]/g, /\.(?:match|search)\(\s*r?['"]([^'"]+)['"]/g];
    for (const [index, line] of lines.entries()) {
      for (const pattern of patterns) {
        for (const match of line.matchAll(pattern)) {
          push(scope, file, index + 1, 'text', match[0].slice(0, 120), text);
        }
      }
    }
  }
}

rows.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : Number(a[2]) - Number(b[2])));
const header = ['范围', '文件', '行', '写法', '表达式', '消费者', '影响决策', '处置', '理由', '状态'];
console.log([header, ...rows].map(row => row.join('\t')).join('\n'));
