/**
 * Behavioural tests for the desktop-agent/v1 protocol parser.
 *
 * Runs against the compiled output (out/shared/protocol.js), so it tests the
 * same code the main process uses. No Electron, no DeepSeek page needed.
 *
 *   npm run build:agent && node scripts/check-protocol.mjs
 */
import assert from 'node:assert/strict';
import { parseAnswer, buildInitialPrompt, buildPlanRepairPrompt, buildReportPrompt, describePlanIssues } from '../out/shared/protocol.js';
import { ExecutionReportSchema } from '../out/shared/schemas.js';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${error.message}`);
    process.exitCode = 1;
  }
}

const TASK = 'task-abc';
const ROUND = 'round-123';

function plan(overrides = {}) {
  return {
    protocol: 'desktop-agent/v1',
    type: 'plan',
    taskId: TASK,
    roundId: ROUND,
    title: '检查项目结构',
    description: '读取目录并生成报告',
    steps: [
      { id: 'step-1', tool: 'fs.list', args: { path: '.' } },
      { id: 'step-2', tool: 'fs.writeFile', args: { path: 'reports/a.md', content: '# report' } }
    ],
    completion: { condition: '报告已生成' },
    ...overrides
  };
}

const fenced = value => '这是计划：\n```json\n' + JSON.stringify(value, null, 2) + '\n```\n请确认。';

console.log('protocol parser');

test('valid plan is accepted', () => {
  const result = parseAnswer(fenced(plan()), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
  assert.equal(result.plan.steps.length, 2);
});

test('步骤带 acceptance / acceptanceCriteria 时计划仍有效（2026-11-26 曾整份判非法）', () => {
  const candidate = plan({
    steps: [
      { id: 'step-1', tool: 'fs.list', args: { path: '.' }, acceptance: '列出根目录' },
      {
        id: 'step-2',
        tool: 'fs.writeFile',
        args: { path: 'reports/a.md', content: '# report' },
        acceptanceCriteria: ['文件存在', '首行是标题']
      }
    ]
  });
  const result = parseAnswer(fenced(candidate), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
  assert.equal(result.plan.steps[0].acceptance, '列出根目录');
  assert.deepEqual(result.plan.steps[1].acceptanceCriteria, ['文件存在', '首行是标题']);
});

test('prose without a protocol block yields none', () => {
  const result = parseAnswer('我先解释一下思路，稍后再给计划。', { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'none');
});

// 2026-12-03 真机原文：Qoder 的 thinking 完整，最终 assistant text 只剩 369 字符，
// 停在一句描述中间，但 stop_reason 仍是 end_turn。不能报成「没有找到协议块」。
const TRUNCATED_QODER_PLAN = `\`\`\`json
{
  "protocol": "desktop-agent/v1",
  "type": "plan",
  "taskId": "3b1dfed2-0de9-4202-88f5-587c81de5453",
  "roundId": "b872b698-b41e-4881-b3c4-7be2431579ac",
  "title": "在工作区写入 test.txt（Java Hello World 源码）并真实编译运行验证",
  "description": "在当前工作区根目录创建 test.txt，写入标准 Java Hello World 源码；随后回读确认内容落盘，并把同一份代码复制成 HelloWorld.java 用 javac 编译、java 运行，拿到真实的编译与输出证据。本机确实没有 J`;

test('真机 369 字符的半截计划识别为截断，不报「没有协议块」', () => {
  assert.equal(TRUNCATED_QODER_PLAN.length, 369, '回归样本必须保持真机原文长度');
  const result = parseAnswer(TRUNCATED_QODER_PLAN, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'truncated');
  assert.match(result.error, /计划输出被截断/);
  assert.match(result.error, /369 字符/);
  assert.doesNotMatch(result.error, /没有找到/);
});

test('封闭代码围栏里仍未闭合的 JSON 也识别为截断', () => {
  const result = parseAnswer(
    '```json\n{"protocol":"desktop-agent/v1","type":"plan","steps":[\n```',
    { taskId: TASK, roundId: ROUND }
  );
  assert.equal(result.kind, 'truncated');
  assert.match(result.error, /JSON 没有闭合/);
});

test('protocol 不是第一个字段时，未闭合对象同样识别为截断', () => {
  const result = parseAnswer(
    '```json\n{"type":"plan","protocol":"desktop-agent/v1","steps":[\n```',
    { taskId: TASK, roundId: ROUND }
  );
  assert.equal(result.kind, 'truncated');
  assert.match(result.error, /计划输出被截断/);
});

test('只提到协议名、没有 JSON 对象的回答仍是 none', () => {
  const result = parseAnswer('我无法输出 desktop-agent/v1 协议块。', { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'none');
});

test('json without protocol field is ignored, not executed', () => {
  const result = parseAnswer('```json\n{"hello":"world"}\n```', { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'none');
});

test('missing protocol is rejected', () => {
  const result = parseAnswer(fenced({ ...plan(), protocol: 'other/v9' }), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'none');
});

test('unknown type is rejected', () => {
  const result = parseAnswer(fenced({ ...plan(), type: 'shell' }), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
});

test('taskId mismatch is rejected', () => {
  const result = parseAnswer(fenced(plan({ taskId: 'someone-else' })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
  assert.match(result.error, /taskId/);
});

test('roundId mismatch is rejected', () => {
  const result = parseAnswer(fenced(plan({ roundId: 'round-old' })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
  assert.match(result.error, /roundId/);
});

test('duplicate step ids are rejected', () => {
  const result = parseAnswer(
    fenced(plan({ steps: [{ id: 'x', tool: 'fs.list', args: { path: '.' } }, { id: 'x', tool: 'fs.list', args: { path: '.' } }] })),
    { taskId: TASK, roundId: ROUND }
  );
  assert.equal(result.kind, 'invalid');
});

test('unknown tool is rejected', () => {
  const result = parseAnswer(fenced(plan({ steps: [{ id: 's', tool: 'process.exec', args: { cmd: 'rm -rf /' } }] })), {
    taskId: TASK,
    roundId: ROUND
  });
  assert.equal(result.kind, 'invalid');
});

test('wrong argument type is rejected', () => {
  const result = parseAnswer(fenced(plan({ steps: [{ id: 's', tool: 'fs.readFile', args: { path: 42 } }] })), {
    taskId: TASK,
    roundId: ROUND
  });
  assert.equal(result.kind, 'invalid');
});

test('more than 30 steps is rejected', () => {
  const steps = Array.from({ length: 31 }, (_, i) => ({ id: `s${i}`, tool: 'fs.list', args: { path: '.' } }));
  const result = parseAnswer(fenced(plan({ steps })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
});

test('two conflicting plans are rejected', () => {
  const text = `${fenced(plan())}\n\n另一个方案：\n${fenced(plan({ title: '另一个方案' }))}`;
  const result = parseAnswer(text, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'conflict');
});

test('identical duplicate blocks are tolerated', () => {
  const text = `${fenced(plan())}\n\n${fenced(plan())}`;
  const result = parseAnswer(text, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
});

test('clarification request is parsed', () => {
  const text = fenced({
    protocol: 'desktop-agent/v1',
    type: 'clarification_required',
    taskId: TASK,
    roundId: ROUND,
    questions: ['是否允许创建 reports 目录？']
  });
  const result = parseAnswer(text, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'clarification');
  assert.equal(result.questions.length, 1);
});

test('task_complete is parsed', () => {
  const text = fenced({
    protocol: 'desktop-agent/v1',
    type: 'task_complete',
    taskId: TASK,
    roundId: ROUND,
    summary: '报告已生成'
  });
  const result = parseAnswer(text, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'complete');
  assert.equal(result.summary, '报告已生成');
});

test('task_complete 带 reason/verification 等证据字段仍能解析', () => {
  const text = JSON.stringify({
    protocol: 'desktop-agent/v1', type: 'task_complete', taskId: TASK, roundId: ROUND,
    status: 'completed', reason: 'mvn test 已通过 6 个测试', verification: { testsRun: 6 }
  });
  const result = parseAnswer(text, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'complete');
  assert.match(result.summary, /mvn test/);
});

test('task_complete 少写 protocol 字段也认（真机 2026-11-22 因此判失败）', () => {
  const text = JSON.stringify({ type: 'task_complete', taskId: TASK, roundId: ROUND });
  const result = parseAnswer(text, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'complete');
});

test('计划只给 steps、没给 type 时按 plan 解析，不再报「未知的协议 type：undefined」', () => {
  const text = JSON.stringify({
    protocol: 'desktop-agent/v1', taskId: TASK, roundId: ROUND,
    title: '写一个 Java 类', description: '真机运行',
    steps: [{ tool: 'shell.run', args: { command: 'javac A.java && java A' } }],
    completion: { condition: '输出 hello' }
  });
  const result = parseAnswer(text, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
  assert.equal(result.plan.steps.length, 1);
});

test('带 steps 但 taskId 对不上的 JSON 不会被执行', () => {
  const text = JSON.stringify({
    protocol: 'desktop-agent/v1', type: 'plan', taskId: 'someone-else', roundId: ROUND,
    steps: [{ tool: 'shell.run', args: { command: 'rm -rf /' } }],
    title: 'x', description: 'x', completion: { condition: 'x' }
  });
  const result = parseAnswer(text, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
});

test('legacy <AGENT_PLAN> wrapper still works', () => {
  const text = `<AGENT_PLAN>${JSON.stringify(plan())}</AGENT_PLAN>`;
  const result = parseAnswer(text, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
});

console.log('prompt templates');

test('initial prompt carries ids, tools and workspace', () => {
  const prompt = buildInitialPrompt({
    prompt: '分析项目',
    taskId: TASK,
    roundId: ROUND,
    permissionPreset: 'workspace-write',
    workspaceRoot: '/tmp/ws',
    allowedTools: ['fs.list'],
    maxSteps: 30
  });
  assert.match(prompt, /task-abc/);
  assert.match(prompt, /round-123/);
  assert.match(prompt, /fs\.writeFile/);
  assert.match(prompt, /\/tmp\/ws/);
  // The runtime only accepts paths relative to the workspace, and the prompt is
  // the only place the model can learn that. When it was unstated, DeepSeek
  // prefixed the workspace root itself and burned a whole round on a rejected
  // step before trying again with ".".
  assert.match(prompt, /相对路径/);
  assert.match(prompt, /不要写绝对路径/);
  assert.match(prompt, /基准目录/);
});

test('只读档提示明确禁止写入计划，避免模型按规则 2 规划写步骤后被门禁拒绝', () => {
  const prompt = buildInitialPrompt({
    prompt: '只读列出 src 的文件', taskId: TASK, roundId: ROUND,
    permissionPreset: 'read-only', workspaceRoot: '/tmp/ws',
    allowedTools: ['fs.list', 'fs.readFile'], maxSteps: 30
  });
  assert.match(prompt, /当前权限：read-only/);
  assert.match(prompt, /只读档.*(禁止|不要).*(写入|修改|删除|创建)/,
    '必须明确告诉模型只读档不能规划写步骤，而不是只靠「列表外的别写」');
});

test('报告轮与修复轮的只读档同样禁止越权写入计划', () => {
  // GDC 判定 REPLAN 后走的是 buildReportPrompt，计划不合规修复走 buildPlanRepairPrompt；
  // 这两条路径此前完全没有权限档，只读任务的重规划轮于是又产出写入计划被门禁拒绝。
  const report = buildReportPrompt({
    taskId: TASK, roundId: ROUND,
    report: { protocol: 'desktop-agent/v1', type: 'execution_report', taskId: TASK, roundId: ROUND,
      planId: 'p', status: 'completed', createdAt: 1, nextAction: 'continue', errors: [], results: [] },
    permissionPreset: 'read-only',
    allowedTools: ['fs.list', 'fs.readFile']
  });
  assert.match(report, /只读档.*(禁止|不要).*(写入|修改|删除|创建)/, '报告轮必须带只读硬约束');
  assert.match(report, /当前权限：read-only/);

  const repair = buildPlanRepairPrompt({
    taskId: TASK, roundId: ROUND, error: '缺 completion', userPrompt: '只读列出文件',
    permissionPreset: 'read-only', allowedTools: ['fs.list', 'fs.readFile']
  });
  assert.match(repair, /只读档.*(禁止|不要).*(写入|修改|删除|创建)/, '修复轮必须带只读硬约束');
});

test('计划提示把主导模型回复作为数据，保留用户原话与协议契约', () => {
  const prompt = buildInitialPrompt({
    prompt: '用户原话', taskId: TASK, roundId: ROUND,
    permissionPreset: 'read-only', workspaceRoot: '/tmp/ws',
    allowedTools: ['fs.readFile'], maxSteps: 30,
    leadResponse: '主导模型先理解了目标，建议读取 README。'
  });
  assert.match(prompt, /主导模型回复/);
  assert.match(prompt, /主导模型先理解了目标，建议读取 README。/);
  assert.match(prompt, /用户任务：\n用户原话/);
  assert.match(prompt, /desktop-agent\/v1/);
});

test('计划提示允许同计划读后写，不再要求只读一轮再等下一轮', () => {
  const prompt = buildInitialPrompt({
    prompt: '把 src/value.js 的 OLD 改成 READY',
    taskId: TASK,
    roundId: ROUND,
    permissionPreset: 'danger-full-access',
    workspaceRoot: '/tmp/ws',
    allowedTools: ['fs.readFile', 'fs.edit', 'test.run'],
    maxSteps: 30
  });
  assert.match(prompt, /同一份计划里先安排同一路径的 fs\.readFile/);
  assert.match(prompt, /"step:<读取步骤 id>"/);
  assert.doesNotMatch(prompt, /这一轮\*\*只规划 fs\.readFile\*\*/);
});

test('report prompt embeds the structured report', () => {
  const prompt = buildReportPrompt({
    taskId: TASK,
    roundId: ROUND,
    report: {
      protocol: 'desktop-agent/v1',
      type: 'execution_report',
      taskId: TASK,
      roundId: 'round-0',
      planId: 'plan-1',
      status: 'completed',
      results: [{ stepId: 's1', tool: 'fs.list', status: 'completed', verified: true, durationMs: 3 }],
      errors: [],
      nextAction: 'continue',
      createdAt: 1
    }
  });
  assert.match(prompt, /execution_report/);
  assert.match(prompt, /"verified": true/);
});

// 任务书 Phase F：「发现问题形成修复任务，修复后重新验证」。评审结论不进这条
// 提示时，下一轮只会看到「测试失败」，然后把同一个计划再生成一遍——那不是修复。
test('report prompt 带上评审问题，并明确要求重新验证', () => {
  const report = {
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: TASK,
    roundId: 'round-0',
    planId: 'plan-1',
    status: 'completed',
    results: [],
    errors: [],
    nextAction: 'continue',
    createdAt: 1
  };
  const prompt = buildReportPrompt({
    taskId: TASK,
    roundId: ROUND,
    report,
    review: {
      reviewer: '本地模型',
      verdict: '改动只写了一半',
      issues: ['notes/ 目录不存在，写入被拒绝', '没有跑测试'],
      needsFix: true
    }
  });
  assert.match(prompt, /修复任务/);
  assert.match(prompt, /notes\/ 目录不存在/);
  assert.match(prompt, /没有跑测试/);
  assert.match(prompt, /重新验证/);
  // 没有评审时一个字都不能多出来：老路径的输出必须保持原样。
  const plain = buildReportPrompt({ taskId: TASK, roundId: ROUND, report });
  assert.doesNotMatch(plain, /修复任务/);
});


// 真机第一次「改已有文件」：模型在同一份计划里给 expectedHash 填了占位值，
// 用户看到一串 zod 路径，任务当场失败。这类错误必须说得出「下一步做什么」。
test('占位 expectedHash 的报错能指导下一步：用真实哈希或前序读取步骤引用', () => {
  const bad = plan({
    steps: [
      { id: 's1', tool: 'fs.writeFile', args: { path: 'README.md', content: 'x', overwrite: true, expectedHash: '读取后回填' } }
    ]
  });
  const result = parseAnswer(JSON.stringify(bad), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
  assert.match(result.error, /64 位十六进制/);
  assert.match(result.error, /step:<读取步骤 id>/);
  assert.doesNotMatch(result.error, /invalid_string/);
});

test('同一计划里可以读后写：expectedHash 引用前面的同路径读取步骤', () => {
  const candidate = plan({
    steps: [
      { id: 'read-1', tool: 'fs.readFile', args: { path: 'README.md' } },
      {
        id: 'write-1',
        tool: 'fs.edit',
        args: {
          path: './README.md',
          oldString: 'old',
          newString: 'new',
          expectedHash: 'step:read-1'
        }
      }
    ]
  });
  const result = parseAnswer(fenced(candidate), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
  assert.equal(result.plan.steps[1].args.expectedHash, 'step:read-1');
});

test('expectedHash 引用必须指向更早的同路径读取步骤', () => {
  const forward = plan({
    steps: [
      {
        id: 'write-1',
        tool: 'fs.edit',
        args: { path: 'README.md', oldString: 'old', newString: 'new', expectedHash: 'step:read-1' }
      },
      { id: 'read-1', tool: 'fs.readFile', args: { path: 'README.md' } }
    ]
  });
  const wrongPath = plan({
    steps: [
      { id: 'read-1', tool: 'fs.readFile', args: { path: 'src/a.ts' } },
      {
        id: 'write-1',
        tool: 'fs.applyPatch',
        args: { path: 'README.md', patch: '@@ -1 +1 @@\n-a\n+b\n', expectedHash: 'step:read-1' }
      }
    ]
  });
  const wrongTool = plan({
    steps: [
      { id: 'list-1', tool: 'fs.list', args: { path: '.' } },
      {
        id: 'write-1',
        tool: 'fs.edit',
        args: { path: 'README.md', oldString: 'old', newString: 'new', expectedHash: 'step:list-1' }
      }
    ]
  });
  for (const candidate of [forward, wrongPath, wrongTool]) {
    const result = parseAnswer(fenced(candidate), { taskId: TASK, roundId: ROUND });
    assert.equal(result.kind, 'invalid');
    assert.match(result.error, /同一路径|之前/);
  }
});

test('修复计划的 blocking/severity 只作标注：并入 note 后继续解析', () => {
  const candidate = plan({
    steps: [
      {
        id: 'step-2',
        tool: 'fs.readFile',
        args: { path: 'sm03-live2/Main.java' },
        blocking: true,
        severity: 'high'
      },
      {
        id: 'step-5',
        tool: 'fs.writeFile',
        args: { path: 'sm03-live2/Main.java', content: 'x', overwrite: true, expectedHash: 'step:step-2' },
        blocking: false
      }
    ]
  });
  const result = parseAnswer(fenced(candidate), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
  assert.match(result.plan.steps[0].note, /blocking: true/);
  assert.match(result.plan.steps[0].note, /severity: high/);
  assert.equal(result.plan.steps[1].args.expectedHash, 'step:step-2');
});

test('expectedHash 写错 id 前缀时按同路径读取步骤机械修正', () => {
  const candidate = plan({
    steps: [
      { id: 'step-2', tool: 'fs.readFile', args: { path: 'sm03-live2/Main.java' } },
      {
        id: 'step-5',
        tool: 'fs.writeFile',
        args: { path: './sm03-live2/Main.java', content: 'x', overwrite: true, expectedHash: 'step:2' }
      }
    ]
  });
  const result = parseAnswer(fenced(candidate), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
  assert.equal(result.plan.steps[1].args.expectedHash, 'step:step-2');
  assert.match(result.plan.steps[1].note, /自动引用步骤 step-2/);
});

test('漏写 expectedHash 但同路径已有读取步骤时自动引用，不再多问一轮', () => {
  const candidate = plan({
    steps: [
      { id: 'read-main', tool: 'fs.readFile', args: { path: 'Main.java' } },
      {
        id: 'write-main',
        tool: 'fs.writeFile',
        args: { path: 'Main.java', content: 'x', overwrite: true }
      }
    ]
  });
  const result = parseAnswer(fenced(candidate), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
  assert.equal(result.plan.steps[1].args.expectedHash, 'step:read-main');
});

test('计划修复提示带着失败原因和新 id，不夹带上一轮的 id', () => {
  const prompt = buildPlanRepairPrompt({
    taskId: 'task-new',
    roundId: 'round-new',
    error: '覆盖已有文件必须带 sha256',
    userPrompt: '把 README.md 改掉'
  });
  assert.match(prompt, /覆盖已有文件必须带 sha256/);
  assert.match(prompt, /taskId：task-new/);
  assert.match(prompt, /roundId：round-new/);
  assert.match(prompt, /把 README\.md 改掉/);
  assert.match(prompt, /desktop-agent\/v1/);
});

test('计划修复提示必须带完整 JSON 结构模板，避免再次产出缺字段的计划', () => {
  const prompt = buildPlanRepairPrompt({
    taskId: 'task-fix',
    roundId: 'round-fix',
    error: 'steps.0.args.content: Required',
    userPrompt: '改一下配置'
  });
  // 首轮提示词带 PLAN_SHAPE，修复轮此前只有 TOOL_SPEC，模型看不到 completion/step 结构，
  // 于是重复产出缺 content/path、多写 intent/contract 的计划 → plan.invalid 循环。
  assert.match(prompt, /"completion"\s*:\s*\{\s*"condition"/, '修复提示必须给出完成条件结构');
  assert.match(prompt, /"steps"\s*:\s*\[/, '修复提示必须给出 steps 数组结构');
  assert.match(prompt, /"tool"\s*:\s*"fs\.list"/, '修复提示必须给出步骤的 tool/args 结构');
  assert.match(prompt, /最多 \d+ 步/, '修复提示必须重申步骤上限');
});

// ---------------------------------------------------------------------------
// Rendered-page shapes
//
// The answer arrives as *displayed* markdown, so the fences never reach
// innerText and the JSON body is all that is left. These cases come from a real
// captured answer, not from imagination.
// ---------------------------------------------------------------------------

test('a code block whose fences are gone still parses', () => {
  // Exactly what .ds-markdown.innerText yields: the block toolbar labels, then
  // the JSON with no ``` markers anywhere.
  const rendered = `json
复制
下载
{
  "protocol": "desktop-agent/v1",
  "type": "task_complete",
  "taskId": "${TASK}",
  "roundId": "${ROUND}",
  "summary": "不需要文件系统操作"
}`;
  const result = parseAnswer(rendered, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'complete');
  assert.match(result.summary, /不需要/);
});

test('a plan whose strings contain raw newlines still parses', () => {
  // Models emit literal newlines inside JSON strings; JSON.parse rejects that,
  // and rejecting the plan would strand the task on a fixable mistake.
  const broken = `{
  "protocol": "desktop-agent/v1",
  "type": "plan",
  "taskId": "${TASK}",
  "roundId": "${ROUND}",
  "title": "整理",
  "description": "第一行
第二行",
  "steps": [{ "id": "s1", "tool": "fs.list", "description": "列目录", "args": { "path": "." } }],
  "completion": { "condition": "完成" }
}`;
  const result = parseAnswer(broken, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
  assert.match(result.plan.description, /第一行\n第二行/);
});

test('a trailing comma does not invalidate the plan', () => {
  const broken = `{
  "protocol": "desktop-agent/v1",
  "type": "task_complete",
  "taskId": "${TASK}",
  "roundId": "${ROUND}",
  "summary": "好了",
}`;
  assert.equal(parseAnswer(broken, { taskId: TASK, roundId: ROUND }).kind, 'complete');
});

test('braces inside a string do not truncate the object', () => {
  const tricky = `{
  "protocol": "desktop-agent/v1",
  "type": "task_complete",
  "taskId": "${TASK}",
  "roundId": "${ROUND}",
  "summary": "写入 {a: 1} 这样的片段"
}`;
  const result = parseAnswer(tricky, { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'complete');
  assert.match(result.summary, /\{a: 1\}/);
});

test('prose containing braces is not mistaken for a protocol message', () => {
  const prose = '我认为 {这} 不是一个计划，也没有 {JSON}。';
  assert.equal(parseAnswer(prose, { taskId: TASK, roundId: ROUND }).kind, 'none');
});

test('completion 写成一句话、一个数组或 criteria 都能收敛成完成条件', () => {
  // 这三种写法在真机上都出现过：网页模型把「怎样算做完」写成了列表或换了键名。
  // 语义完全一样，拒绝的代价是整条任务失败，所以这里收敛而不是报错。
  const variants = [
    '文件已写入并且代码打印出条数',
    ['文件已写入', '代码打印出条数'],
    { criteria: ['文件已写入', '代码打印出条数'] },
    { conditions: '文件已写入并且代码打印出条数' }
  ];
  for (const completion of variants) {
    const result = parseAnswer(fenced(plan({ completion })), { taskId: TASK, roundId: ROUND });
    assert.equal(result.kind, 'plan', `completion=${JSON.stringify(completion)} 应当被接受`);
    assert.match(result.plan.completion.condition, /文件已写入/);
  }
});

test('completion 缺失时用可读默认值收敛，不拒绝', () => {
  const broken = plan();
  delete broken.completion;
  const result = parseAnswer(fenced(broken), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan');
  assert.match(result.plan.completion.condition, /完成/);
});

test('a protocol block that cannot be parsed reports why', () => {
  const broken = '{ "protocol": "desktop-agent/v1", "type": "plan", }';
  const result = parseAnswer(broken, { taskId: TASK, roundId: ROUND });
  // Either it is repaired into a rejected plan or it reports a parse failure;
  // silence would be the one unacceptable outcome.
  assert.notEqual(result.kind, 'none');
});

test('执行报告的 verification.fullyVerified 不再被拒绝', () => {
  const report = {
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: 't1',
    roundId: '',
    planId: '',
    status: 'failed',
    results: [],
    errors: [],
    nextAction: 'stop',
    createdAt: 1,
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 0
    }
  };
  assert.equal(ExecutionReportSchema.safeParse(report).success, true);
});

test('shell 诊断带 command/exitCode 的执行报告必须通过 schema', () => {
  const report = {
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: 't-diag',
    roundId: 'r1',
    planId: 'p1',
    status: 'completed',
    results: [],
    errors: [],
    nextAction: 'complete',
    createdAt: 1,
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: ['编译通过', '运行通过'],
      changedFiles: 1,
      changedPaths: ['main.go'],
      checks: {
        compile: { status: 'passed', exitCode: 0, command: 'go build .' },
        run: { status: 'passed', exitCode: 0, command: './server', output: 'Hello World' },
        tests: { status: 'skipped' },
        diagnostics: {
          status: 'passed',
          errors: 0,
          warnings: 0,
          source: 'shell',
          command: 'go vet ./...',
          exitCode: 0,
          detail: 'go vet ./...'
        },
        changedFiles: ['main.go']
      }
    }
  };
  const parsed = ExecutionReportSchema.safeParse(report);
  assert.equal(parsed.success, true, parsed.success ? '' : parsed.error.message);
});

/**
 * 续跑报告的复用条目必须过 schema（2026-11-28 真机命中）。
 *
 * Runtime 对被复用的那一步发的是 `status:'skipped' + reusedFrom`
 * （src/agent/index.ts 的 reuse 分支），而 `side-effects.ts` 靠这个字段区分
 * 「上轮真写过」和「跳过没做」。schema 里漏了它，`.strict()` 会把整份报告判无效，
 * `task:resume` 直接抛「执行报告无效：unrecognized_keys reusedFrom」，续跑路径整体走不通。
 */
test('续跑报告带 reusedFrom 的复用步骤必须通过 schema', () => {
  const report = {
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: 't-reuse',
    roundId: 'r1',
    planId: 'p1',
    status: 'completed',
    results: [
      {
        stepId: 'write-1',
        tool: 'fs.writeFile',
        status: 'skipped',
        verified: false,
        durationMs: 0,
        args: { path: '/tmp/x/f1.txt', content: 'a' },
        reusedFrom: { checkpointId: 'cp_1', executedAt: 1795831763786 }
      },
      // 老检查点没有 id 时 Runtime 补的是空串，不能因此判非法。
      {
        stepId: 'write-2',
        tool: 'fs.writeFile',
        status: 'skipped',
        verified: false,
        durationMs: 0,
        reusedFrom: { checkpointId: '', executedAt: 0 }
      },
      { stepId: 'final-gate', tool: 'shell.run', status: 'completed', verified: true, durationMs: 12 }
    ],
    errors: [],
    nextAction: 'complete',
    createdAt: 1
  };
  const parsed = ExecutionReportSchema.safeParse(report);
  assert.equal(parsed.success, true, parsed.success ? '' : parsed.error.message);
  // 严格性不能因为补字段就丢掉：未知键仍然要拒，否则写错字段名会静默通过。
  assert.equal(
    ExecutionReportSchema.safeParse({
      ...report,
      results: [{ ...report.results[0], reused: { checkpointId: 'cp_1' } }]
    }).success,
    false,
    'StepResult 出现未知键时必须拒绝（.strict() 被削弱）'
  );
});

// P0-D 真机证据：一个「只读列目录」的简单任务连开三轮 plan_repair，每轮等 2–3 分钟模型，
// 最后停在 blocked——三轮的失败原因都是 `maxDepth` / `maxEntries` 这类数值越界。
// 越界的数夹回上限不改变「要跑什么」，白烧的却是整轮。
test('数值越界按 schema 上限夹回，不再为「扫多深」作废整份计划', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.tree', args: { path: '.', maxDepth: 10, maxEntries: 5000 } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.steps[0].args.maxDepth, 6, 'fs.tree.maxDepth 的上限是 6');
  assert.equal(result.plan.steps[0].args.maxEntries, 500, 'fs.tree.maxEntries 的上限是 500');
});

test('夹回必须留下改了什么：原值、新值、字段名都要说得出', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.tree', args: { path: '.', maxDepth: 10 } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.ok(Array.isArray(result.planNotes) && result.planNotes.length === 1,
    `planNotes=${JSON.stringify(result.planNotes)}`);
  assert.match(result.planNotes[0], /s1/);
  assert.match(result.planNotes[0], /maxDepth/);
  assert.match(result.planNotes[0], /10/);
  assert.match(result.planNotes[0], /6/);
});

test('低于下限同样夹回（maxDepth: 0 → 1），不因此多问模型一次', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.tree', args: { path: '.', maxDepth: 0 } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.steps[0].args.maxDepth, 1);
});

// 夹数只治「越界」这一个病。下面四种都必须照旧严格，否则等于把计划校验关掉。
test('未知键不夹：写错字段名不能静默放行', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.tree', args: { path: '.', depth: 3 } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
});

test('字符串越界不夹：截断查询词会改变要搜什么', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.search', args: { query: 'x'.repeat(300) } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
});

test('缺必填不夹：没有 path 就是执行不了', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.tree', args: { maxDepth: 99 } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
});

test('越界和真错误混在一起时整份仍判非法：不能一边夹数一边放行未知键', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.tree', args: { path: '.', maxDepth: 99, bogus: 1 } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
});

test('工具名与路径不被改动：夹数只动 args 里的越界数值', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.readFile', args: { path: 'src/a.ts', limit: 99999 } },
    { id: 's2', tool: 'shell.run', args: { command: 'npm test' } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.deepEqual(result.plan.steps.map(s => [s.tool, s.args.path ?? s.args.command]),
    [['fs.readFile', 'src/a.ts'], ['shell.run', 'npm test']]);
  assert.equal(result.plan.steps[0].args.limit, 2000);
});

test('没有越界时不产 planNotes：干净计划不该带一条假警告', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.tree', args: { path: '.', maxDepth: 3 } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.planNotes, undefined, JSON.stringify(result.planNotes));
});

// 真机 P0-D 第二轮：普通场景 5 次 plan.invalid 有 3 次整份只报「计划里出现了不受支持的工具名」，
// 一步一句、不给名字也不给真名，模型每轮照写，四轮 1437 秒后夹具里的 bug 一个字没改。回原始报文
// 数名字：shell.exec 24 处、proc.exec 9 处、fs.listDir 4 处、fs.read 36 处（simple.events.json）。
// 同义别名按真名接住，没得对映的照旧拒绝。
test('工具同义别名按真名接住（shell.exec → shell.run），不再为名字作废整份计划', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'shell.exec', args: { command: 'npm test' } },
    { id: 's2', tool: 'proc.exec', args: { command: 'node -v' } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.deepEqual(result.plan.steps.map(step => step.tool), ['shell.run', 'shell.run']);
  assert.equal(result.plan.steps[0].args.command, 'npm test', '改名不得动 args，否则就是换了一条命令');
});

test('别名同样要留痕：写错的名字、改成的真名、哪一步都得说得出', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'shell.exec', args: { command: 'npm test' } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.planNotes?.length, 1, JSON.stringify(result.planNotes));
  assert.match(result.planNotes[0], /s1/);
  assert.match(result.planNotes[0], /shell\.exec/);
  assert.match(result.planNotes[0], /shell\.run/);
});

test('简单场景的真名同样接住：fs.read → fs.readFile、fs.listDir → fs.list，参数字段一个不动', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.read', args: { path: 'src/wordcount.js', limit: 50 } },
    { id: 's2', tool: 'fs.listDir', args: { path: 'src' } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.deepEqual(result.plan.steps.map(step => step.tool), ['fs.readFile', 'fs.list']);
  assert.deepEqual(result.plan.steps[0].args, { path: 'src/wordcount.js', limit: 50 });
  assert.equal(result.planNotes?.length, 2, JSON.stringify(result.planNotes));
});

test('别名指向的真名参数对不上时照旧整份拒绝：改名不等于改语义', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.read', args: { file: 'src/wordcount.js' } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
  assert.match(result.error, /fs\.read/, '报错里要还是模型自己写的那个名字');
});

test('没有对应真名的工具名照旧拒绝，且报错必须念出写错的名字', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'deploy.now', args: { target: 'prod' } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
  assert.match(result.error, /deploy\.now/, '不念出名字模型下一轮还是照写');
  assert.match(result.error, /shell\.run/, '要给出真名所在的范围');
});

test('别名和真错误混在一起时整份仍判非法：不能一边改名一边放行未知键', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'shell.exec', args: { command: 'npm test', timeout: 5 } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
});

test('别名不改路径也不提权：只把名字改对，能不能跑仍由权限档决定', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'proc.exec', args: { command: 'rm -rf /tmp/x' } },
    { id: 's2', tool: 'fs.readFile', args: { path: 'src/a.ts' } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.deepEqual(result.plan.steps.map(step => [step.tool, step.args.path ?? step.args.command]),
    [['shell.run', 'rm -rf /tmp/x'], ['fs.readFile', 'src/a.ts']]);
});

// 真机 2026-11-29 设计任务 280eb6d3：连续三轮 plan.invalid 同类死法（>6 条、kind 写成
// 工具名 'fs.tree'、缺必填 reason、混入步骤的 tool/args），每轮规划 ~9 分钟，最后
// task.fault.stopped。contextRequests 只决定「系统替模型去读哪些证据」，条目级写歪
// 按同一条 schema 机械修正（截断/丢弃/剥未知键）并留痕，不再作废整份计划。
const goodRequest = paths => ({ kind: 'FILE_READ', reason: '核对工程事实', paths });

test('contextRequests 超 6 条截断，不再作废整份计划', () => {
  const result = parseAnswer(fenced(plan({
    contextRequests: [1, 2, 3, 4, 5, 6, 7].map(n => goodRequest([`src/f${n}.ts`]))
  })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.contextRequests?.length, 6);
  assert.ok(result.planNotes?.some(note => /超出上限 6/.test(note)), JSON.stringify(result.planNotes));
});

test('kind 写成工具名或缺 reason 的条目丢弃留痕，合法条目保留', () => {
  const result = parseAnswer(fenced(plan({
    contextRequests: [
      { kind: 'fs.tree', tool: 'fs.tree', args: { path: '.' } },
      goodRequest(['src/a.ts'])
    ]
  })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.contextRequests?.length, 1, '只剩合法的那条');
  assert.deepEqual(result.plan.contextRequests?.[0].paths, ['src/a.ts']);
  const dropNote = result.planNotes?.find(note => /已丢弃/.test(note));
  assert.ok(dropNote, JSON.stringify(result.planNotes));
  assert.match(dropNote, /fs\.tree/, '丢弃原因要念出模型写的值');
});

test('混入步骤字段的条目剥掉未知键后保留', () => {
  const result = parseAnswer(fenced(plan({
    contextRequests: [
      { ...goodRequest(['package.json']), tool: 'fs.readFile', args: { path: 'package.json' } }
    ]
  })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.deepEqual(result.plan.contextRequests?.[0], goodRequest(['package.json']),
    '剥完之后就是 schema 认的那条');
  assert.ok(result.planNotes?.some(note => /多余字段（tool、args）已剥离/.test(note)),
    JSON.stringify(result.planNotes));
});

test('全部条目都被丢弃时计划照常通过，contextRequests 收敛为空', () => {
  const result = parseAnswer(fenced(plan({
    contextRequests: [{ kind: 'fs.readFile', paths: ['src/a.ts'] }]
  })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.deepEqual(result.plan.contextRequests, []);
  assert.ok(result.planNotes?.some(note => /已丢弃/.test(note)), JSON.stringify(result.planNotes));
});

test('截断、剥离、丢弃混合发生时逐条留痕', () => {
  const result = parseAnswer(fenced(plan({
    contextRequests: [
      { kind: 'fs.tree', paths: ['x'] },
      goodRequest(['a.ts']),
      { ...goodRequest(['b.ts']), optional: true },
      { kind: 'FILE_READ', paths: ['c.ts'] },
      goodRequest(['d.ts']),
      goodRequest(['e.ts']),
      goodRequest(['f.ts']),
      goodRequest(['g.ts'])
    ]
  })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.contextRequests?.length, 4, '只有前 6 条被处理，其中 2 条被丢弃');
  const notes = result.planNotes ?? [];
  assert.ok(notes.some(note => /超出上限 6/.test(note)), JSON.stringify(notes));
  assert.ok(notes.some(note => /已丢弃/.test(note)), JSON.stringify(notes));
  assert.ok(notes.some(note => /已剥离/.test(note)), JSON.stringify(notes));
});

test('合法的 contextRequests 不产假警告', () => {
  const result = parseAnswer(fenced(plan({
    contextRequests: [goodRequest(['src/a.ts'])]
  })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.planNotes, undefined, JSON.stringify(result.planNotes));
});

// 真机 run4（v4-p0-flow-20261128）：14 份被拒草稿的步骤键统计里，模型最爱在步骤上回吐
// 描述性键——expect ×14、dependsOn ×12、check ×8、checkType ×7、title ×6、expected ×6、
// checkCategory ×5、note ×5、satisfiesCriteria ×4、dynamic ×2。其中 expect / dependsOn /
// note / checksCategory schema 本来就认（contracts.ts 的 stepNotes，M3-4d 与 P0-D 二轮补的），
// 照 .strict() 原样放行；真正把 complex 那份 fs.writeFile ×2 + proc.exec ×4 的草稿顶掉的
// 是下面这七个非法回声键——写盘轮因此一次都没进过被接受的计划，四批真机数据零写盘。
// 删掉它们不改变任何一步会执行什么；args 一个字段都不许动。
test('步骤上的非法描述回声键不再顶掉整份计划（run4 真机统计里的七个）', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.writeFile', args: { path: 'src/a.js', content: 'x' },
      title: '改文件', expected: '改完', check: { type: 'manual' },
      checkType: 'manual', checkCategory: 'io', satisfiesCriteria: ['task-1'], dynamic: true }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.steps[0].tool, 'fs.writeFile');
  assert.deepEqual(result.plan.steps[0].args, { path: 'src/a.js', content: 'x' },
    '回声键只准从步骤上删，不准动 args');
});

// run6 normal 真机：模型换了新花样——步骤上回吐 `category`（4 步各一份），不在上面的清单里，
// 一份带写盘的草稿整份作废，写盘轮再一次没被接受（run6 normal 仍 writeStepRounds=0）。
test('run6 真机新回声键 category 删掉即可，不顶掉带写盘的整份计划', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.readFile', args: { path: 'src/wordcount.js' }, category: 'investigate' },
    { id: 's2', tool: 'fs.writeFile', args: { path: 'src/wordcount.js', content: 'x' }, category: 'fix' },
    { id: 's3', tool: 'shell.run', args: { command: 'npm test' }, category: 'verify' }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.steps[1].tool, 'fs.writeFile');
  assert.equal(result.plan.steps[1].category, undefined);
});

// run6 同一份草稿 4 个步骤各带一份 category，汇总报错把同一句话逐字重复 4 遍——
// 零信息量还稀释真正不同的拦点。逐字重复的片段只留第一份，不同的照旧并列。
test('汇总报错去重逐字重复的片段', () => {
  const message = describePlanIssues({ issues: [
    { path: ['steps', 0], code: 'unrecognized_keys', keys: ['category'] },
    { path: ['steps', 1], code: 'unrecognized_keys', keys: ['category'] },
    { path: ['steps', 2], code: 'unrecognized_keys', keys: ['optional'] }
  ] });
  assert.equal(message.split('步骤里多出的字段（category）').length - 1, 1,
    '逐字重复的片段只留一份');
  assert.match(message, /optional/, '不同的拦点照旧并列');
});

// run6c 真机：模型把步骤 id 写成数字（steps.0.id Expected string, received number）。
// id 只是个标识符，数字转字符串不改变任何一步会执行什么——机械修正掉，不顶掉整份计划。
test('数字步骤 id 机械转字符串，不再作废整份计划（run6c 真机）', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 1, tool: 'fs.readFile', args: { path: 'src/a.js' } },
    { id: 2, tool: 'fs.writeFile', args: { path: 'src/a.js', content: 'x' } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.steps[0].id, '1');
  assert.equal(result.plan.steps[1].tool, 'fs.writeFile');
});

// run6c 真机又抓到三个零语义回声键：why（纯注释）、expectedExitCode（shell.run 执行器
// 不校验退出码，删=无变化）、createDirs（fs 写工具本就自动建父目录，删=无变化）。
// 删掉它们不改变任何一步会执行什么；args 一个字段都不许动。
test('run6c 零语义回声键 why/expectedExitCode/createDirs 删掉即可，不顶掉写盘步骤', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.writeFile', args: { path: 'src/a.js', content: 'x' },
      why: '按验收条件改', expectedExitCode: 0, createDirs: true }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.steps[0].tool, 'fs.writeFile');
  assert.deepEqual(result.plan.steps[0].args, { path: 'src/a.js', content: 'x' },
    '回声键只准从步骤上删，不准动 args');
});

// Qoder 真机：步骤上回吐 intent / unverified / successCriteria / passCriteria /
// successWhen / path。它们只是模型给自己的说明，执行器不读；删掉后写盘步骤照常执行。
test('Qoder 的说明性回声键删掉即可，不顶掉整份计划', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.writeFile', args: { path: 'src/a.js', content: 'x' },
      intent: 'create', unverified: true, successCriteria: ['test passes'],
      passCriteria: 'ok', successWhen: 'exit 0', path: 'src/a.js' }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.deepEqual(result.plan.steps[0].args, { path: 'src/a.js', content: 'x' },
    '回声键只从步骤上删，args 不改');
  for (const key of ['intent', 'unverified', 'successCriteria', 'passCriteria', 'successWhen', 'path']) {
    assert.equal(result.plan.steps[0][key], undefined, `${key} 不应进入已接受计划`);
  }
});

// 同一真机还用了编辑器参数名。oldString/newString/expectedHash 才是执行器契约；
// 这三个同义名只改名，不替模型补缺失值。
test('fs.edit 的 oldText/newText/expectSha256 同义参数按协议名接住', () => {
  const hash = 'a'.repeat(64);
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.edit', args: {
      path: 'src/a.js', oldText: 'before', newText: 'after', expectSha256: hash
    } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.deepEqual(result.plan.steps[0].args, {
    path: 'src/a.js', oldString: 'before', newString: 'after', expectedHash: hash
  });
});

test('dependsOn 写成单个 id 时归一成数组，verification 说明键删除', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.list', args: { path: '.' } },
    { id: 's2', tool: 'fs.readFile', args: { path: 'a.txt' },
      dependsOn: 's1', verification: 'read after list' }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.deepEqual(result.plan.steps[1].dependsOn, ['s1']);
  assert.equal(result.plan.steps[1].verification, undefined);
});

// 意图键拒绝面扩大一档：run6c 里模型还发明了 allowMissing（读不到就跳过）与
// fallback（失败了换命令）——删掉等于把「有条件执行」改成「必然执行」，照旧整份拒绝。
test('执行意图键照旧拒绝：allowMissing / fallback', () => {
  for (const [key, value] of [['allowMissing', true], ['fallback', 'npm run build']]) {
    const result = parseAnswer(fenced(plan({ steps: [
      { id: 's1', tool: 'fs.list', args: { path: '.' }, [key]: value }
    ] })), { taskId: TASK, roundId: ROUND });
    assert.equal(result.kind, 'invalid', `${key} 不该被悄悄放行`);
    assert.match(result.error, new RegExp(key), `拒绝 ${key} 时要念出键名`);
  }
});

// schema 认的说明性键照原样保留（评审材料能看到），这正是 stepNotes 存在的意义；
// 抽查 run4 频次最高的三个，防止有人把「删回声键」扩大成「删一切多余键」。
test('合法说明键保留：note / expect / dependsOn 原样过，不被删也不被判非法', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.writeFile', args: { path: 'src/a.js', content: 'x' },
      note: '先备份', expect: { exitCode: 0 }, dependsOn: [] }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.steps[0].note, '先备份');
  assert.deepEqual(result.plan.steps[0].expect, { exitCode: 0 });
  assert.deepEqual(result.plan.steps[0].dependsOn, []);
});

// 「这一步可以不做」「满足什么条件才做」是执行意图：删掉等于把模型的话
// 改成必然执行，所以照旧整份拒绝，且拒绝文案要念出键名（说清该放哪儿）。
// 注意 dependsOn 不是这类：schema 认它，只是执行器不强制依赖（M3-4d）。
test('执行意图键照旧拒绝：optional / skipIfMissing / condition', () => {
  for (const [key, value] of [['optional', true], ['skipIfMissing', true],
    ['condition', '若文件存在']]) {
    const result = parseAnswer(fenced(plan({ steps: [
      { id: 's1', tool: 'fs.list', args: { path: '.' }, [key]: value }
    ] })), { taskId: TASK, roundId: ROUND });
    assert.equal(result.kind, 'invalid', `${key} 不该被悄悄放行`);
    assert.match(result.error, new RegExp(key), `拒绝 ${key} 时要念出键名`);
  }
});

// 真机 run4 simple 第 604e0f8e 轮：10 步的坏名全在别名表里（fs.read ×6、shell.exec ×3），
// 模型实际收到的 plan.invalid 只念这 9 个名字——根因是坏名让整个步骤在判别器处失败，
// zod 根本没走到未知键检查，修复轮照着旧文案改名字、下一轮撞上同一个键，白烧。
// 整改后这条草稿不再需要任何修复轮：别名改完、回声键删掉，直接成为合法计划。
test('run4 simple 的 604e0f8e 草稿形状（别名 + checkType）整改后直接收下', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.read', args: { path: 'src/a.ts' }, checkType: 'manual' },
    { id: 's2', tool: 'shell.exec', args: { command: 'npm test' } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.steps[0].tool, 'fs.readFile');
  assert.equal(result.plan.steps[0].checkType, undefined);
});

// 别名修完仍过不了时（真正无解的未知键），报错必须念「还差的那件事」+ 已代改的名字。
// 一旦机械修正全做完还是非法，模型看到的不能只是修正前的别名清单。
test('别名修完仍过不了时，报错念的是还差的那件事，也要提自己写错的名字', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.read', args: { path: 'src/a.ts' }, weather: 'sunny' },
    { id: 's2', tool: 'shell.exec', args: { command: 'npm test' } }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
  assert.match(result.error, /weather/, '模型要能看到真拦点，否则下一轮还撞同一个键');
  assert.match(result.error, /fs\.read/, '也要提模型自己写的名字，否则对不上是哪一步');
});

// 同一轮报文的另一半病因：模型给步骤加说明用的是单数 `note`，还回吐了 `status` / `step` 序号。
// 三类都是注释或回声，不该顶掉整份计划；但「这步可以不做」执行器没有对应概念，仍要拒。
test('步骤上的单数 note 接住为注释，不再作废整份计划', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'test.run', args: { command: 'npm test' }, note: '运行全部测试以覆盖回归' }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.steps[0].note, '运行全部测试以覆盖回归');
  assert.equal(result.planNotes, undefined, 'note 是接住不是修正，不该编出一条修正记录');
});

test('回吐的运行态字段（status / step 序号）删掉即可，不顶掉整份计划', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.list', args: { path: '.' }, status: 'planned', step: 1 },
    { id: 's2', tool: 'fs.readFile', args: { path: 'a.js' }, status: 'completed', step: 2 }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'plan', result.error ?? '');
  assert.equal(result.plan.steps[0].status, undefined, '步骤状态归运行时，不能让模型回吐的字段带进来');
  assert.equal(result.plan.steps[1].step, undefined);
});

test('「这一步可以跳过」仍判非法，且报错要给出下一步怎么写', () => {
  const result = parseAnswer(fenced(plan({ steps: [
    { id: 's1', tool: 'fs.list', args: { path: '.' }, optional: true, skipIfMissing: true }
  ] })), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
  assert.match(result.error, /optional/, '要念出模型写的字段名');
  assert.match(result.error, /note/, '要告诉它说明该放哪儿，否则下一轮只是换个键');
});

console.log('');
if (process.exitCode) {  console.error(`Protocol tests failed.`);
} else {
  console.log(`All ${passed} protocol tests passed.`);
}
