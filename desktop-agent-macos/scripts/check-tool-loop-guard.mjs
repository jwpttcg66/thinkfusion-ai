/**
 * 硬替换静态守卫。
 *
 * 目标不是「测试某段逻辑」，而是让已经删除的执行控制协议不能悄悄回流：
 * - Runtime 不再接受整份计划（task.run / runPlan）；
 * - 生产源码不再导出/调用旧提示模板与解析器；
 * - 原生执行链不解析正文里的 desktop-agent/v1 / JSON 计划；
 * - 裁判与完整性复核不再为「JSON 解析失败」二次调用模型重写；
 * - 不再声明 json_protocol 这类正文协议执行模式。
 *
 * 历史只读投影（task-conversation）与协作 runner 的同名 runPlan 是另一条
 * 业务线，不在本守卫范围。
 *
 * Run: npm run test:tool-loop-guard
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(root, rel), 'utf8');

function forbid(file, patterns) {
  const source = read(file);
  for (const [pattern, why] of patterns) {
    assert.doesNotMatch(source, pattern, `${file}：${why}`);
  }
}

test('Runtime 不再接受整份计划执行 IPC', () => {
  forbid('src/agent/index.ts', [
    [/\bmessage\.type === 'task\.run'/, 'task.run 分支仍在'],
    [/\basync function runTask\s*\(/, 'runTask() 仍在'],
    [/\bPlanSchema\b/, 'Runtime 仍解析整份计划']
  ]);
  forbid('src/main/agent-manager.ts', [
    [/\bexport function runPlan\s*\(/, 'agent-manager 仍导出 runPlan()'],
    [/\bpendingRuns\b/, '旧批跑等待表仍在'],
    [/\btype: 'task\.run'/, '主进程仍下发 task.run']
  ]);
});

test('旧提示模板与正文解析器不能回到 protocol 模块', () => {
  forbid('src/shared/protocol.ts', [
    [/\bbuildInitialPrompt\b/, '初始计划提示模板仍在'],
    [/\bbuildReportPrompt\b/, '报告轮提示模板仍在'],
    [/\bbuildPlanRepairPrompt\b/, '计划修复提示模板仍在'],
    [/\bbuildClarificationAnswerPrompt\b/, '澄清提示模板仍在'],
    [/\bparseAnswer\b/, '正文协议解析器仍在'],
    [/\bdescribePlanIssues\b/, '协议计划诊断仍在'],
    [/<AGENT_PLAN>/, '旧协议包装仍在']
  ]);
});

test('orchestrator 不再保留整份计划执行方法', () => {
  forbid('src/main/orchestrator.ts', [
    [/\bprivate\s+async\s+executeApprovedPlan\s*\(/, 'executeApprovedPlan() 仍在'],
    [/\bprivate\s+async\s+dispatchPlan\s*\(/, 'dispatchPlan() 仍在'],
    [/\bprivate\s+async\s+repairPlan\s*\(/, 'repairPlan() 仍在'],
    [/\bprivate\s+async\s+driveRound\s*\(/, 'driveRound() 仍在'],
    [/\bprivate\s+async\s+continueFromCheckpoint\s*\(/, 'continueFromCheckpoint() 仍在']
  ]);
});

test('原生执行链不解析正文协议', () => {
  for (const file of [
    'src/main/execution/native-task-runner.ts',
    'src/main/execution/tool-gateway.ts',
    'src/main/execution/cli-tool-bridge.ts'
  ]) {
    forbid(file, [
      [/\bextractJsonBlocks\b/, '仍从正文提取 JSON'],
      [/\bparseAnswer\b/, '仍解析旧协议回答'],
      [/desktop-agent\/v1/, '仍依赖正文协议标识'],
      [/\bexecution_report\b/, '仍从正文读取执行报告'],
      [/\bjson_protocol\b/, '仍声明 json_protocol 模式']
    ]);
  }
});

test('裁判与完整性复核不再二次要求模型重写 JSON', () => {
  for (const file of [
    'src/main/judge/engine.ts',
    'src/main/debate/standard-rubric.ts',
    'src/main/debate/completeness.ts'
  ]) {
    forbid(file, [
      [/上一次输出不是可解析的 JSON/, '仍在追加「重写 JSON」提示'],
      [/\battempts\s*\+=\s*1\b/, '仍有第二次模型调用计数'],
      [/\battempts\s*=\s*2\b/, '仍有第二次模型调用计数']
    ]);
  }
});

test('生产源码不再声明 json_protocol 工具调用模式', () => {
  for (const file of [
    'src/main/providers/types.ts',
    'src/main/research/agentic-search.ts'
  ]) {
    forbid(file, [[/json_protocol/, 'json_protocol 仍被声明/使用']]);
  }
  assert.doesNotMatch(read('src/shared/protocol.ts'), /json_protocol/);
});

test('构建产物里也不残留旧入口', () => {
  const built = [
    ['out/agent/index.js', /task\.run/],
    ['out-test/main/agent-manager.js', /\brunPlan\b/],
    ['out-test/shared/protocol.js', /\bparseAnswer\b/],
    ['out-test/shared/protocol.js', /\bbuildInitialPrompt\b/]
  ];
  for (const [file, pattern] of built) {
    const full = path.join(root, file);
    if (!existsSync(full)) continue;
    assert.doesNotMatch(read(file), pattern, `${file} 里仍有旧入口`);
  }
});
