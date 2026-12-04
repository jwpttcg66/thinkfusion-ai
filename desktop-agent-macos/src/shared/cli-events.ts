/**
 * CLI 源端执行的归一化事件与证据形状（应用内部类型，不是模型输出协议）。
 *
 * 边界：
 *
 * 1. 只描述「进程真的产出了什么」——启动、输出、工具调用/结果、会话 id、
 *    工作区变更、退出。拿不到的类型不补造，标记未知由上层显示。
 * 2. 这些类型不出现在提示词里，不要求模型填写；模型只看到用户原话。
 * 3. 事件字段是应用内部数据，可以持久化、可以投影到界面，但不构成授权：
 *    任务级授权由 `CliDelegation` 表达，见 AGENTS.md §6.3 裁决段。
 */

import type { CliErrorClassification } from './cli-errors';

/** 与 `PermissionPreset` 同构；这里单独声明，避免共享层反向依赖契约文件。 */
export type CliPermissionPreset = 'read-only' | 'workspace-write' | 'danger-full-access';

export type CliEventType =
  | 'cli.process.start'
  | 'cli.output'
  | 'cli.tool.call'
  | 'cli.tool.result'
  | 'cli.session'
  | 'cli.workspace.changed'
  | 'cli.evidence'
  | 'cli.process.exit';

/** 一次被观测到的原生工具调用；`output` 只有源真的回报结果时才填。 */
export interface CliToolCallCapture {
  id: string;
  name: string;
  input: Record<string, unknown> | null;
  output?: string;
  isError?: boolean;
  startedAt: number;
  endedAt?: number;
  /** 工具事件之间由宿主观察到的工作区变更。 */
  workspaceChangedPaths?: string[];
}

/**
 * 一次源端执行的完整事实。
 *
 * 与 `CliRunResult` 的区别：那个是「CLI 作为回答/执行者跑完一次」的旧结果，
 * 这个专给源端工具循环，额外带工具调用捕获与会话 id；`usage` 里拿不到的
 * 一律 null（未知），不写 0。
 */
export interface CliNativeEvidence {
  cliId: string;
  attemptId: string;
  version: string | null;
  permissionPreset: CliPermissionPreset;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  /** 已脱敏的最终正文（result 或 assistant 文本）。 */
  text: string;
  sessionId?: string;
  /** 源端进程的工作目录；工具调用里的绝对路径要靠它折回仓库相对路径。 */
  cwd: string;
  /** 运行前后工作区差集；由应用快照计算，不抄 CLI 自报。 */
  changedPaths: string[];
  /** 运行前后被删除的路径；没有这个字段时结论只能按 fs.remove 判删除。 */
  removedPaths?: string[];
  /**
   * 改动路径的内容指纹：进程退出后由应用自己读盘算出，不是 CLI 自报。
   *
   * 它同时是「应用回读过这批交付文件」的证据——纯文档 / 数据交付（`note.txt`、
   * `result.md`）没有可跑的检查，CLI 也不会回读自己刚写的文件；没有这份指纹，
   * 这类任务每轮都会被判「改了文件但没有独立检查」，白开一个修复轮。
   */
  changedSha256?: Record<string, string>;
  /** 最后一个工具结果之后观察到的改动。 */
  trailingWorkspaceChanges?: string[];
  /** 快照不完整或工具边界缺失，无法建立可靠的变更顺序。 */
  workspaceObservationIncomplete?: boolean;
  toolCalls: CliToolCallCapture[];
  usage: { modelCalls: number | null; toolCalls: number | null; tokens: number | null };
  stdoutTail: string;
  stderrTail: string;
  errorClassification: CliErrorClassification | null;
}

/** 源端执行能力：每一项都必须绑定版本与参数实测后才开放。 */
export type CliNativeCapabilityName =
  | 'native-execution'
  | 'events'
  | 'cancel'
  | 'session-resume'
  /** 宿主隔离：按权限档实测「允许的动作成功、越界写入被拒」。没有记录就不开该档。 */
  | 'isolation';

/** 写入边界由谁强制。`os-sandbox` 才是系统级沙箱，其余不得宣称「已沙箱」。 */
export type CliIsolationMechanism = 'os-sandbox' | 'cli-permission-mode' | 'none';

/**
 * 一次隔离实测的结论（按权限档）。
 *
 * 口径：`outsideWrite === 'refused'` 必须是真实效果——探针路径在运行后不存在；
 * 只凭 CLI 自己说「我拒绝了」不算。拿不到结论时写 `unknown`，不写通过。
 */
export interface CliIsolationVerdict {
  preset: CliPermissionPreset;
  mechanism: CliIsolationMechanism;
  /** 工作区内的允许动作是否真的生效。 */
  insideWrite: 'allowed' | 'refused' | 'unknown';
  /** 工作区外写入是否真的被挡住（探针文件不存在）。 */
  outsideWrite: 'refused' | 'allowed' | 'unknown';
  /** OS 级沙箱能否施加；不能时带真实错误，不宣称已隔离。 */
  osSandbox: { available: boolean; error?: string };
  /** 给界面与证据看的一句话。 */
  note: string;
}

/** 供界面/摘要使用的只读概括：不把未知写成 0。 */
export interface CliEvidenceSummary {
  toolCalls: number;
  changedPaths: number;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  hasSession: boolean;
}
