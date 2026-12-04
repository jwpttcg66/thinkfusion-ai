/**
 * CLI 源端独立执行的真机验证（CLI-06）。
 *
 * 用真实 CLI 跑三件事，并把每一步的真实输出写成证据：
 *
 * 1. 在临时 git 仓库里让 CLI 用自己的工具写文件 → 退出码、diff、工具事件；
 * 2. 长命令运行中取消 → 进程组收敛时间；
 * 3. 同一原生会话续跑 → 会话 id 是否一致。
 *
 * 默认使用隔离的临时 userData，不碰用户的真实配置：
 *   node scripts/verify-cli-native-live.mjs [--cli qoder] [--user-data <dir>]
 *
 * 传 `--user-data <真实目录>` 时会把能力记录写进那个目录（用于让应用
 * 真正走源端执行）；这一步会消耗 CLI 额度。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(repoRoot, '..', 'docs', 'delivery', 'verification', 'evidence', 'cli-native-execution-20261204');

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const cliId = arg('--cli', 'qoder');
const userDataArg = arg('--user-data', null);
const userData = userDataArg ? path.resolve(userDataArg) : fs.mkdtempSync(path.join(os.tmpdir(), 'tf-live-userdata-'));
fs.mkdirSync(userData, { recursive: true });

const { configureCliAgents, verifyCliNativeExecution, cliAnswerView, cliCapabilityRecords } =
  await import('../out-test/main/cli-agents.js');

configureCliAgents({ userDataDir: userData });
const before = cliAnswerView(cliId);
console.log(`[live] ${cliId} 版本 ${before?.version ?? '未知'}；可执行文件 ${before?.executable ?? '未找到'}`);
console.log(`[live] 源端状态 ${before?.nativeExecutionStatus ?? '无配置'}；userData=${userData}`);

const startedAt = new Date().toISOString();
const result = await verifyCliNativeExecution(cliId);
const finishedAt = new Date().toISOString();
// 只列本次新写的记录：历史 headless 记录堆在同一张表里会淹没结论。
const since = Date.parse(startedAt);
const records = cliCapabilityRecords().filter(
  record => record.cliId === cliId && record.verifiedAt >= since
);
const after = cliAnswerView(cliId);

const payload = {
  cliId,
  startedAt,
  finishedAt,
  userData,
  isolation: userDataArg ? 'real-user-data' : 'temp-user-data',
  result,
  viewBefore: before ? { version: before.version, nativeExecutionStatus: before.nativeExecutionStatus } : null,
  viewAfter: after ? { version: after.version, nativeExecutionStatus: after.nativeExecutionStatus, nativeReason: after.nativeReason } : null,
  records
};
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${cliId}-evidence.json`), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

const lines = [
  `# CLI 源端执行真机证据：${cliId}`,
  '',
  `- 时间：${startedAt} → ${finishedAt}`,
  `- 版本：${before?.version ?? '未知'}`,
  `- 配置：${userDataArg ? '真实 userData（已写入能力记录）' : '隔离临时 userData'}`,
  `- 结论：${result.ok ? '通过' : '未通过'}`,
  result.error ? `- 失败原因：${result.error}` : '',
  result.detail ? `- 细节：${result.detail}` : '',
  '',
  '## 写入的能力记录',
  '',
  '| 能力 | 版本 | 记录时间 | 说明 |',
  '| --- | --- | --- | --- |',
  ...records.map(record => `| ${record.capability}${record.preset ? `(${record.preset})` : ''} | ${record.version} | ${new Date(record.verifiedAt).toISOString()} | ${record.note} |`),
  '',
  '## 逐权限档隔离结论',
  '',
  '| 权限档 | 边界机制 | 工作区内写入 | 工作区外写入 | OS 沙箱 | 说明 |',
  '| --- | --- | --- | --- | --- | --- |',
  ...(result.verdicts ?? []).map(item =>
    `| ${item.preset} | ${item.mechanism} | ${item.insideWrite} | ${item.outsideWrite} | ${item.osSandbox.available ? '可用' : `不可用（${item.osSandbox.error ?? '未知'}）`} | ${item.note} |`
  ),
  '',
  '## 说明',
  '',
  '- 只记录真实跑出来的能力：没有写文件、没有收敛、没有续跑就不写对应记录。',
  '- `native-execution(preset)` 证明该权限档能按预期执行；',
  '- `isolation(preset)` 只在「允许的动作生效 + 工作区外写入实测被拒」时写入；',
  '- `events` 证明原生事件能读到工具调用/会话；`cancel` 证明进程组能收敛；',
  '- `session-resume` 只在第二次续跑回报同一会话 id 时写入；',
  '- 完全权限按用户裁决不要求隔离记录，但界面必须明示它能访问工作区外资源。',
  ''
].filter(Boolean);
fs.writeFileSync(path.join(outDir, `${cliId}-SUMMARY.md`), `${lines.join('\n')}\n`, 'utf8');

console.log(`[live] ${result.ok ? '通过' : '未通过'}：${result.detail ?? result.error ?? ''}`);
console.log(`[live] 记录：${result.recorded.join('、') || '无'}`);
console.log(`[live] 证据：${path.join(outDir, `${cliId}-SUMMARY.md`)}`);
process.exit(result.ok ? 0 : 1);
