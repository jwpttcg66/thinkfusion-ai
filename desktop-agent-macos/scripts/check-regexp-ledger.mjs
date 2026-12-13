/**
 * A 工作包防回归守卫：正则台账必须是最新扫描结果，且决策关键路径的
 * 「待替换」数量不得悄悄增加。
 *
 * 新增会影响任务终态的文本启发式时：
 *   1. node scripts/audit-regexp-inventory.mjs > ../../docs/delivery/audits/ENGINEERING-AGENT-REGEXP-INVENTORY.tsv
 *   2. 在台账里给新行写明消费者与处置理由；
 *   3. node scripts/check-regexp-ledger.mjs --update 显式更新基线计数。
 *
 * Run with: npm run test:regexp-ledger
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const tsvPath = path.join(root, 'docs/delivery/audits/ENGINEERING-AGENT-REGEXP-INVENTORY.tsv');
const baselinePath = path.join(root, 'docs/delivery/audits/ENGINEERING-AGENT-REGEXP-BASELINE.json');
const update = process.argv.includes('--update');

const current = execFileSync('node', ['scripts/audit-regexp-inventory.mjs'], {
  cwd: path.join(root, 'desktop-agent-macos'),
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024
}).trimEnd();
const committed = fs.readFileSync(tsvPath, 'utf8').trimEnd();
if (current !== committed) {
  const currentLines = new Set(current.split('\n'));
  const committedLines = new Set(committed.split('\n'));
  const added = [...currentLines].filter(line => !committedLines.has(line)).slice(0, 10);
  const removed = [...committedLines].filter(line => !currentLines.has(line)).slice(0, 10);
  console.error('正则台账与当前源码不一致：');
  for (const line of added) console.error(`  + ${line}`);
  for (const line of removed) console.error(`  - ${line}`);
  console.error('请重新生成台账并逐条写明处置理由后再提交。');
  process.exit(1);
}

const rows = current.split('\n').slice(1).map(line => line.split('\t'));
const replaceCount = rows.filter(row => row[7] === 'replace').length;
const baseline = fs.existsSync(baselinePath)
  ? JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
  : { replaceCount: 0 };
if (update) {
  fs.writeFileSync(baselinePath, `${JSON.stringify({ replaceCount }, null, 2)}\n`);
  console.log(`基线已更新：replaceCount=${replaceCount}`);
  process.exit(0);
}
if (replaceCount > baseline.replaceCount) {
  console.error(
    `决策关键路径的待替换文本推断从 ${baseline.replaceCount} 增加到 ${replaceCount}。` +
    '新增启发式必须写明归属与测试；确认后运行 npm run test:regexp-ledger -- --update。'
  );
  process.exit(1);
}
console.log(`正则台账一致：${rows.length} 项，待替换 ${replaceCount}（基线 ${baseline.replaceCount}）。`);
