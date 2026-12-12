import type { ChannelStatus } from '../../shared/conversation';
import type { DeleteThreadResult, NewSessionResult } from '../adapters/browser/types';
import type { SubAgent, SubAgentAnswer, SubAgentIdentity, SubAgentTask } from '../agents/types';
import type { ModelProvider, ModelRequest } from '../providers/types';

/**
 * 把 `ModelProvider` 包成 `SubAgent`。
 *
 * 这是 Phase E 选的最小改动路径：现有 `MasterAgent` 只认 `SubAgentPool`，
 * 而项目书决策 3 要求不能为了统一 Provider 重写 Web Channel。把新来源往
 * 旧接口上适配，`MasterAgent`、`ConversationRunner`、综合、事件、删除流程
 * 一行都不用改，网页通道继续走原来的 `ProviderSubAgent`。
 *
 * 两个网页特有的方法故意不实现：`newConversation` / `deleteConversation`。
 * 本地和云端每次请求本来就是新会话，也没有「站点侧栏里那一行」可删。
 * `ExecutionPool` 遇到它们会返回「无事可做」而不是伪造一个成功删除。
 */
export class ProviderBackedSubAgent implements SubAgent {
  readonly identity: SubAgentIdentity;
  readonly id: string;
  readonly label: string;

  private seq = 0;

  constructor(
    readonly provider: ModelProvider,
    /** 一个 Provider 可以有多个模型；不给就用它的默认模型。 */
    readonly modelId?: string
  ) {
    this.id = modelId ? `${provider.id}:${modelId}` : provider.id;
    this.label = modelId ? `${provider.label} · ${modelId}` : provider.label;
    this.identity = {
      id: this.id,
      label: this.label,
      kind: 'provider',
      role: provider.type === 'local' ? '本地模型' : provider.type === 'cloud' ? '云端模型' : '模型来源'
    };
  }

  /** 真正的来源类型，选人策略靠它区分，不用 instanceof 猜。 */
  get sourceType(): 'web' | 'local' | 'cloud' {
    return this.provider.type;
  }

  async runToolSession(session: import('../../shared/tool-session').ToolSession): Promise<string> {
    if(!this.provider.toolTurn)throw new Error(`${this.label} 没有原生工具接口，不支持实施`);
    const {runNativeProviderSession}=await import('./native-provider-session');
    return runNativeProviderSession(session, async (history, system, onOutput) => {
      const turn = await this.provider.toolTurn!(
        history,
        session.tools,
        this.modelId,
        session.signal,
        system,
        onOutput
      );
      return {
        ...turn,
        providerId: this.provider.id,
        supportsSystemHash: this.provider.supportsSystemHash ?? false
      };
    });
  }

  async health(): Promise<ChannelStatus> {
    const status = await this.provider.health();
    return {
      id: this.id,
      label: this.label,
      available: status.available,
      // 本地/云端没有「登录」和「页面」这两个概念。这里写的是「不缺这两样」，
      // 不是假装它们有网页；detail 会把真正的原因带上来。
      loggedIn: status.available,
      pageReady: status.available,
      generating: false,
      detail: status.detail
    };
  }

  /** 请求身份沿用 task 上已冻结的值，保证 answer / trace / usage 同值。 */
  private requestOf(task: SubAgentTask): { requestId: string; request: ModelRequest } {
    const requestId = task.requestId ?? `${this.id}-${++this.seq}`;
    return {
      requestId,
      request: {
        question: task.question,
        modelId: this.modelId,
        timeoutMs: task.timeoutMs,
        requestId,
        continuation: task.stage === 'followup',
        context: task.context,
        system: task.system
      }
    };
  }

  async ask(task: SubAgentTask): Promise<SubAgentAnswer> {
    const { requestId, request } = this.requestOf(task);
    if (task.signal?.aborted) {
      this.provider.cancel(requestId);
      throw new Error('这次提问被取消了');
    }
    const onAbort = () => this.provider.cancel(requestId);
    task.signal?.addEventListener('abort', onAbort, { once: true });
    let response;
    try {
      response = await this.provider.generate(request);
    } finally {
      task.signal?.removeEventListener('abort', onAbort);
    }
    const supportsSystemHash = this.provider.supportsSystemHash ?? false;
    const systemHash = response.systemHash ?? this.provider.systemHashFor?.(request);
    return {
      agentId: this.id,
      text: response.text,
      ...(response.reasoning ? { reasoning: response.reasoning } : {}),
      receivedAt: Date.now(),
      attribution: {
        requestId,
        note: `${this.provider.type}:${response.modelId}`
      },
      stage: task.stage,
      usage: response.usage,
      providerId: this.provider.id,
      ...(this.modelId ? { modelId: this.modelId } : { modelId: response.modelId }),
      ...(response.finishReason ? { finishReason: response.finishReason } : {}),
      ...(response.truncated !== undefined ? { truncated: response.truncated } : {}),
      latencyMs: response.latencyMs,
      requestId,
      supportsSystemHash,
      ...(systemHash ? { systemHash } : {})
    };
  }

  async askStream(
    task: SubAgentTask,
    onDelta: (chunk: { text?: string; reasoning?: string; reset?: boolean }) => void
  ): Promise<SubAgentAnswer> {
    if (!this.provider.streamChunks) return this.ask(task);

    const { requestId, request } = this.requestOf(task);
    const started = Date.now();
    let text = '';
    let reasoning = '';
    let usage: SubAgentAnswer['usage'] = null;
    let finishReason: string | undefined;
    let truncated: boolean | undefined;
    let resolvedModelId: string | undefined;
    let firstTokenAt: number | undefined;
    // 流式没有 ModelResponse，L3 由 Provider 用同一套 messages 组装逻辑给出。
    const supportsSystemHash = this.provider.supportsSystemHash ?? false;
    const systemHash = this.provider.systemHashFor?.(request);

    for await (const chunk of this.provider.streamChunks(request, task.signal)) {
      if (chunk.reasoning) {
        reasoning += chunk.reasoning;
        onDelta({ reasoning: chunk.reasoning });
      }
      if (chunk.text) {
        text += chunk.text;
        firstTokenAt ??= Date.now();
        onDelta({ text: chunk.text });
      }
      if (chunk.usage) usage = chunk.usage;
      if (chunk.modelId) resolvedModelId = chunk.modelId;
      if (chunk.finishReason !== undefined) finishReason = chunk.finishReason;
      if (chunk.truncated !== undefined) truncated = chunk.truncated;
    }

    const modelId = resolvedModelId ?? this.modelId;
    return {
      agentId: this.id,
      text,
      ...(reasoning.trim() ? { reasoning } : {}),
      receivedAt: Date.now(),
      attribution: {
        requestId,
        note: `${this.provider.type}:${modelId ?? 'unknown-model'}`
      },
      stage: task.stage,
      usage,
      providerId: this.provider.id,
      ...(modelId ? { modelId } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(truncated !== undefined ? { truncated } : {}),
      latencyMs: Date.now() - started,
      ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
      requestId,
      supportsSystemHash,
      ...(systemHash ? { systemHash } : {})
    };
  }

  cancel(requestId: string): void {
    this.provider.cancel(requestId);
  }

  /** 供 `ExecutionPool` 用：这两个操作对非网页来源没有对应物。 */
  static noSession(): NewSessionResult {
    return { ok: true, detail: '本地/云端每次请求本身就是新会话' };
  }

  static noThread(): DeleteThreadResult {
    return { ok: true, detail: '本地/云端没有站点侧栏会话可删' };
  }
}
