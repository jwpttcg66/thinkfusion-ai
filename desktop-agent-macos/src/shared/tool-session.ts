/** 原生工具传输草稿，不是执行授权；生产入口尚未接入，execute 回调必须由正式网关提供。 */
import type { ModelUsage } from '../main/providers/types';
export interface NativeTool { name: string; tool: string; description: string; inputSchema: Record<string, unknown> }
export interface NativeMessage { role: 'user' | 'assistant' | 'tool'; content: string; reasoning_content?: string; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>; tool_call_id?: string; name?: string }
export interface NativeTurn { text: string; reasoning?: string; calls: Array<{ id: string; name: string; args: unknown }>; usage?: ModelUsage | null; modelId?: string; rawAssistant?: NativeMessage }
export interface ToolSession {
  question: string; rootDir: string; tools: NativeTool[]; signal: AbortSignal;
  history?: NativeMessage[]; sessionId?: string;
  execute: (name: string, args: unknown, sourceCallId?: string) => Promise<unknown>;
  modelStarted: (id: string, modelId?: string) => void;
  modelFinished: (id: string, usage?: ModelUsage | null, error?: string) => void;
  output: (text: string, reasoning?: string, modelId?: string) => void;
  saveHistory: (history: NativeMessage[]) => void;
  saveSession: (sessionId: string) => void;
}
