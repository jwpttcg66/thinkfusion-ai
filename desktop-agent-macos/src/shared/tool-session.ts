/** 原生工具传输契约，不是执行授权；execute 一律由正式网关提供。 */
import type { ModelUsage } from '../main/providers/types';
import type { CliNativeEvidence } from './cli-events';
export interface NativeTool { name: string; tool: string; description: string; inputSchema: Record<string, unknown> }
export interface NativeMessage { role: 'user' | 'assistant' | 'tool'; content: string; reasoning_content?: string; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>; tool_call_id?: string; name?: string }
export type NativeTurnOutput = (chunk: { text?: string; reasoning?: string }) => void;
/** 一次原生模型回合可由应用核对的来源与送达信息。 */
export interface NativeTurnEvidence {
  providerId?: string;
  modelId?: string;
  /** Provider 从本次自己拼装的 messages 反抽出的 L3。 */
  systemHash?: string;
  /** Provider 是否声明支持 L3；不支持时只能记 injected。 */
  supportsSystemHash?: boolean;
}
export interface NativeTurn extends NativeTurnEvidence { text: string; reasoning?: string; calls: Array<{ id: string; name: string; args: unknown; argumentError?: string }>; usage?: ModelUsage | null; rawAssistant?: NativeMessage }
export interface ToolSession {
  /** 当前任务 id；CLI 原生会话按它隔离用户级配置与历史会话。 */
  taskId?: string;
  /** 本轮 id；只用于事件归属，不参与授权。 */
  roundId?: string;
  question: string; rootDir: string; tools: NativeTool[]; signal: AbortSignal;
  /** 结构化 system 段；Provider 原生工具循环用它接收记忆等数据。 */
  system?: string[];
  history?: NativeMessage[]; sessionId?: string;
  /** CLI 私有 MCP 配置；Provider 路径不使用。 */
  mcpConfig?: string;
  /**
   * 本次工具会话的权限档。CLI 源端执行按它选择**已实测**的权限参数；
   * 缺这个字段的来源（Provider）不使用。
   */
  permissionPreset?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /**
   * CLI 源端执行的事实回执。源端不经过应用网关，执行事实只能由执行器交回；
   * Provider 路径与 MCP 桥路径不调用它。
   */
  cliEvidence?: (evidence: CliNativeEvidence) => void;
  execute: (name: string, args: unknown, sourceCallId?: string, argumentError?: string) => Promise<unknown>;
  modelStarted: (id: string, modelId?: string) => void;
  modelFinished: (id: string, usage?: ModelUsage | null, error?: string, evidence?: NativeTurnEvidence) => void;
  output: (text: string, reasoning?: string, modelId?: string) => void;
  saveHistory: (history: NativeMessage[]) => void;
  saveSession: (sessionId: string) => void;
}
