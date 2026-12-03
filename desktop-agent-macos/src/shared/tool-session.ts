/** 原生工具传输契约，不是执行授权；execute 一律由正式网关提供。 */
import type { ModelUsage } from '../main/providers/types';
export interface NativeTool { name: string; tool: string; description: string; inputSchema: Record<string, unknown> }
export interface NativeMessage { role: 'user' | 'assistant' | 'tool'; content: string; reasoning_content?: string; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>; tool_call_id?: string; name?: string }
export interface NativeTurn { text: string; reasoning?: string; calls: Array<{ id: string; name: string; args: unknown; argumentError?: string }>; usage?: ModelUsage | null; modelId?: string; rawAssistant?: NativeMessage }
export interface ToolSession {
  /** 当前任务 id；CLI 原生会话按它隔离用户级配置与历史会话。 */
  taskId?: string;
  question: string; rootDir: string; tools: NativeTool[]; signal: AbortSignal;
  history?: NativeMessage[]; sessionId?: string;
  /** CLI 私有 MCP 配置；Provider 路径不使用。 */
  mcpConfig?: string;
  execute: (name: string, args: unknown, sourceCallId?: string, argumentError?: string) => Promise<unknown>;
  modelStarted: (id: string, modelId?: string) => void;
  modelFinished: (id: string, usage?: ModelUsage | null, error?: string) => void;
  output: (text: string, reasoning?: string, modelId?: string) => void;
  saveHistory: (history: NativeMessage[]) => void;
  saveSession: (sessionId: string) => void;
}
