/**
 * CLI 源端执行的事实 → 可验收的步骤。
 *
 * 单独成模块而不是留在 `orchestrator.ts` 里：这里是「CLI 干的事算不算证据」的
 * 唯一判据，必须能被守检测试直接覆盖，也必须在报告、评审、时间线三处读同一份。
 *
 * 三条刻意的边界：
 *
 * 1. **CLI 的 shell 调用就是跑过的命令**，记成 `shell.run`：命令原文进
 *    `args.command`，工具状态折成退出码。折成 `agent.exec` 时口径读不出
 *    「运行」这类证据，`node hello.js` 跑一百遍也不算验证过——2026-12-04
 *    真机里正是这样连开 9 轮、每轮评审都写「外部 Agent 改了文件但没有运行
 *    断言」。这里不伪造命令：命令原文、输出、失败状态都来自 CLI 自己的
 *    工具事件，`result.source='cli-tool'` 标明来源。
 * 2. 非 shell 的工具调用（Read/Edit/Write…）仍记 `agent.exec`，参数里保留
 *    真实工具名与输入；它们没有自己的命令，不该被记成「跑过一条命令」。写文件
 *    的那几次调用保留写入目标。运行时快照为每个工具边界补充磁盘事实。
 * 3. 进程汇总保留净变更和最终回读指纹。验证层使用工具边界及进程尾部的
 *    磁盘观测判断命令是否过期。
 */
import path from 'node:path';
import { realpathSync } from 'node:fs';
import type { StepResult } from '../../shared/contracts';
import type { CliNativeEvidence } from '../../shared/cli-events';
import { isCodePath } from '../../agent/verification';

const CLI_SHELL_TOOL = /^(?:bash|shell|sh|zsh|run_command|runcommand|execute|execute_command|exec_command|terminal)$/i;
/** CLI 自己的写文件工具名（Qoder/Claude 一族），用来把「这次调用写了哪个文件」按真实顺序记下。 */
const CLI_WRITE_TOOL = /^(?:write|write_file|create_file|edit|multi_?edit|str_replace|apply_patch|notebook_?edit)$/i;

function writtenPathOf(input: Record<string, unknown> | null | undefined): string | null {
  if (!input) return null;
  for (const key of ['file_path', 'filePath', 'path', 'notebook_path']) {
    const value = input[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function realOrSelf(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * 工具调用里的路径折回**仓库相对路径**。
 *
 * CLI 报的是绝对路径（`/private/var/…/hello.js`），工作区差集是相对路径
 * （`hello.js`）；不折回来，同一处改动会算成两个文件，评审就会读到「改了 4 个
 * 文件」而实际只改了 2 个。cwd 与实际路径可能差一层软链（macOS `/var` →
 * `/private/var`），所以两种 cwd 都试。
 */
function relativeTo(rootDir: string, target: string): string {
  if (!path.isAbsolute(target)) return target.replace(/^\.\//, '');
  // macOS 的 `/var` 是 `/private/var` 的软链：CLI 报的路径和应用拿到的 cwd 常常
  // 各站一边，只看字面量永远对不上。这里把两种写法都列出来比一遍。
  const alias = (value: string): string[] => {
    const list = [value];
    if (value.startsWith('/var/')) list.push(`/private${value}`);
    if (value.startsWith('/private/var/')) list.push(value.slice('/private'.length));
    return list;
  };
  for (const base of [...alias(rootDir), realOrSelf(rootDir)]) {
    if (!base) continue;
    for (const candidate of alias(target)) {
      const rel = path.relative(base, candidate);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
    }
  }
  return target;
}

export function cliEvidenceSteps(evidence: CliNativeEvidence): StepResult[] {
  const codeChanges = [...evidence.changedPaths, ...(evidence.removedPaths ?? [])].filter(isCodePath);
  const legacyCodeChanges = evidence.trailingWorkspaceChanges === undefined && codeChanges.length > 0;
  const steps: StepResult[] = evidence.toolCalls.map(call => {
    const workspaceObservation = call.workspaceChangedPaths === undefined
      ? {}
      : { workspaceChangedPaths: call.workspaceChangedPaths };
    const base = {
      stepId: `cli-tool-${call.id}`,
      status: (call.isError ? 'failed' : call.endedAt === undefined ? 'skipped' : 'completed') as StepResult['status'],
      verified: false,
      durationMs: call.endedAt ? Math.max(0, call.endedAt - call.startedAt) : 0
    };
    const command = typeof call.input?.command === 'string' ? call.input.command : null;
    if (CLI_SHELL_TOOL.test(call.name) && command) {
      // CLI 只报「这个工具成功/失败」，没有单独给退出码：命令里用
      // `echo "exit=$?"` 回显时，验证层会从 stdout 读回真实值（maskedExitCode）。
      return {
        ...base,
        tool: 'shell.run' as StepResult['tool'],
        args: { command },
        result: {
          ...(call.endedAt === undefined ? {} : { exitCode: call.isError ? 1 : 0 }),
          stdout: call.output ?? '',
          source: 'cli-tool',
          ...workspaceObservation,
          ...(legacyCodeChanges ? { cliMayHaveWrittenAfterEarlierCheck: true } : {})
        },
        ...(call.isError ? { error: `${call.name} 返回错误` } : {})
      };
    }
    // 旧报告没有边界快照，保留显式源码写入的时序证据。
    const written = CLI_WRITE_TOOL.test(call.name) ? writtenPathOf(call.input) : null;
    const writtenRelative = written ? relativeTo(evidence.cwd, written) : null;
    const attributed = call.workspaceChangedPaths === undefined && writtenRelative && isCodePath(writtenRelative)
      ? writtenRelative
      : null;
    return {
      ...base,
      tool: 'agent.exec' as StepResult['tool'],
      args: { tool: call.name, ...(call.input ?? {}) },
      result: {
        ...workspaceObservation,
        ...(call.output !== undefined ? { output: call.output } : {}),
        ...(attributed ? { changedPaths: [attributed] } : {})
      },
      ...(call.isError ? { error: `${call.name} 返回错误` } : {})
    };
  });
  const unattributedLegacyChanges = legacyCodeChanges && codeChanges.some(file =>
    !steps.some(step => {
      const result = step.result as { changedPaths?: string[] } | null;
      return result?.changedPaths?.includes(file);
    })
  );
  const processFailed = evidence.timedOut || (evidence.exitCode !== null && evidence.exitCode !== 0);
  // 进程级汇总放在**最前**：它带的是整轮结束时算出来的 diff（`changedPaths`），
  // 一旦排在工具调用之后，验证层会认为「跑完之后又改了文件」，同轮的运行/测试
  // 证据全部过期——2026-12-04 真机上正是这样每轮都不算验证。单次写入的先后由
  // 上面的工具步骤承担，这里只声明「这一轮整体动了哪些文件」。
  steps.unshift({
    stepId: `cli-run-${evidence.attemptId}`,
    tool: 'agent.exec' as StepResult['tool'],
    status: evidence.cancelled ? 'skipped' : processFailed ? 'failed' : 'completed',
    verified: false,
    durationMs: evidence.durationMs,
    args: {
      cli: evidence.cliId,
      permission: evidence.permissionPreset,
      ...(evidence.version ? { version: evidence.version } : {})
    },
    result: {
      exitCode: evidence.exitCode,
      ...(evidence.signal ? { signal: evidence.signal } : {}),
      timedOut: evidence.timedOut,
      cancelled: evidence.cancelled,
      changedPaths: evidence.changedPaths,
      workspaceObservationIncomplete: evidence.workspaceObservationIncomplete === true,
      cliTrailingCodeChanges: unattributedLegacyChanges ||
        evidence.trailingWorkspaceChanges?.some(isCodePath) === true,
      ...(evidence.removedPaths && evidence.removedPaths.length > 0
        ? { removedPaths: evidence.removedPaths }
        : {}),
      ...(evidence.changedSha256 && Object.keys(evidence.changedSha256).length > 0
        ? { changedSha256: evidence.changedSha256 }
        : {}),
      stdout: evidence.stdoutTail,
      stderr: evidence.stderrTail,
      ...(evidence.sessionId ? { sessionId: evidence.sessionId } : {})
    },
    ...(evidence.cancelled
      ? { error: '执行已取消，进程组已回收' }
      : processFailed
        ? { error: evidence.timedOut ? '执行超时，进程组已终止' : `执行退出码 ${String(evidence.exitCode)}` }
        : {})
  });
  return steps;
}
