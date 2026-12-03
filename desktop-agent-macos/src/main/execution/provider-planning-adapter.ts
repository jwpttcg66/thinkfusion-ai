/** 用云端/本地 Provider 承担执行规划，不再依赖网页登录。 */
import type { DeepSeekStatus, ModelCallSourceType } from '../../shared/contracts';
import type { PlanningAdapter, PlanningCallMeta, PlanningContext } from '../adapters/browser/page-driver';
import type { MessageSnapshot, SendOutcome } from '../adapters/browser/page-driver';
import type { SubAgentAnswer } from '../agents/types';
import type { ProviderBackedSubAgent } from './provider-sub-agent';

export class ProviderPlanningAdapter implements PlanningAdapter {
  readonly siteLabel: string;
  readonly concurrent = true;
  readonly streamIdleTimeout = true;
  private readonly pending = new Map<string, Promise<string>>();
  private readonly progress = new Map<string, { text: number; reasoning: number }>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly callMetas = new Map<string, PlanningCallMeta>();

  constructor(
    private readonly agent: ProviderBackedSubAgent,
    /** 规划阶段总上限：默认与 AgentTask.timeoutMs 一致，避免长推理被 120s 误杀。 */
    private readonly planTimeoutMs = 600_000,
    /** LT-P4-02：Engineering 规划上下文；Web/CLI 没有这条路径。 */
    private readonly planningContext: PlanningContext = {}
  ) {
    this.siteLabel = agent.label;
  }

  get sourceType(): ModelCallSourceType {
    return this.agent.sourceType ?? this.agent.provider.type;
  }

  get contextMeta(): { providerId: string; modelId: string } {
    return {
      providerId: this.agent.provider.id,
      modelId: this.agent.modelId ?? 'unknown'
    };
  }

  callMeta(requestId: string): PlanningCallMeta | undefined {
    const meta = this.callMetas.get(requestId);
    this.callMetas.delete(requestId);
    return meta;
  }

  withContext(context: PlanningContext): PlanningAdapter {
    return new ProviderPlanningAdapter(this.agent, this.planTimeoutMs, context);
  }

  async runToolSession(session: import('../../shared/tool-session').ToolSession): Promise<string> {
    if(!this.agent.runToolSession)throw new Error(`${this.siteLabel} 没有可授权的原生工具调用接口，不会回退旧链路`);
    return this.agent.runToolSession(session);
  }

  async getStatus(): Promise<DeepSeekStatus> {
    const status = await this.agent.health();
    return {
      url: `provider://${this.agent.id}`,
      pageReady: status.available,
      loggedIn: status.available,
      hasInput: true,
      hasSendButton: true,
      generating: false,
      messageCount: 0,
      ...(status.detail ? { detail: status.detail } : {})
    };
  }

  private metaOf(answer: SubAgentAnswer): PlanningCallMeta {
    return {
      usage: answer.usage ?? null,
      ...(answer.reasoning ? { reasoning: answer.reasoning } : {}),
      ...(answer.providerId ? { providerId: answer.providerId } : {}),
      ...(answer.modelId ? { modelId: answer.modelId } : {}),
      ...(answer.finishReason ? { finishReason: answer.finishReason } : {}),
      ...(answer.truncated !== undefined ? { truncated: answer.truncated } : {})
    };
  }

  async sendMessage(
    text: string,
    requestId: string,
    onDelta?: (chunk: { text?: string; reasoning?: string; reset?: boolean; mode?: 'snapshot' | 'delta'; providerId?: string; modelId?: string }) => void
  ): Promise<SendOutcome> {
    this.progress.set(requestId, { text: 0, reasoning: 0 });
    this.callMetas.delete(requestId);
    const controller = new AbortController();
    this.controllers.set(requestId, controller);
    const promise = (async () => {
      let answer: SubAgentAnswer;
      if (!onDelta) {
        answer = await this.agent.ask({
          question: text,
          stage: 'initial',
          requestId,
          timeoutMs: 180_000,
          signal: controller.signal,
          ...(this.planningContext.system && this.planningContext.system.length > 0
            ? { system: this.planningContext.system }
            : {}),
          ...(this.planningContext.context && this.planningContext.context.length > 0
            ? { context: this.planningContext.context }
            : {})
        });
      } else {
        let accumulated = '';
        let reasoning = '';
        let lastEmitAt = 0;
        let lastEmittedText = '';
        let lastEmittedReasoning = '';
        answer = await this.agent.askStream(
          {
            question: text,
            stage: 'initial',
            requestId,
            timeoutMs: 180_000,
            signal: controller.signal,
            ...(this.planningContext.system && this.planningContext.system.length > 0
              ? { system: this.planningContext.system }
              : {}),
            ...(this.planningContext.context && this.planningContext.context.length > 0
              ? { context: this.planningContext.context }
              : {})
          },
          chunk => {
            if (controller.signal.aborted) return;
            if (chunk.reset) {
              accumulated = '';
              reasoning = '';
            }
            if (chunk.text) accumulated += chunk.text;
            if (chunk.reasoning) reasoning += chunk.reasoning;
            this.progress.set(requestId, { text: accumulated.length, reasoning: reasoning.length });
            const now = Date.now();
            if (now - lastEmitAt < 150) return;
            lastEmitAt = now;
            lastEmittedText = accumulated;
            lastEmittedReasoning = reasoning;
            onDelta({
              text: accumulated,
              reasoning,
              reset: false,
              mode: 'snapshot',
              providerId: this.agent.provider.id,
              ...(this.agent.modelId ? { modelId: this.agent.modelId } : {})
            });
          }
        );
        if (!controller.signal.aborted && (lastEmittedText !== accumulated || lastEmittedReasoning !== reasoning)) {
          onDelta({
            text: accumulated,
            reasoning,
            reset: false,
            mode: 'snapshot',
            providerId: this.agent.provider.id,
            ...(this.agent.modelId ? { modelId: this.agent.modelId } : {})
          });
        }
      }
      if (this.pending.has(requestId) && !controller.signal.aborted) {
        this.callMetas.set(requestId, this.metaOf(answer));
      }
      return answer.text;
    })();
    this.pending.set(requestId, promise);
    const snapshot: MessageSnapshot = {
      messageCount: 0,
      lastText: '',
      url: `provider://${this.agent.id}`,
      capturedAt: Date.now(),
      conversationText: '',
      composerText: ''
    };
    return {
      submitted: true,
      snapshotBefore: snapshot,
      method: 'provider',
      signals: [],
      waitedMs: 0
    };
  }

  async waitForAnswer(
    requestId: string,
    _snapshot: MessageSnapshot,
    timeoutMs: number,
    _sentText?: string
  ): Promise<string> {
    const promise = this.pending.get(requestId);
    if (!promise) throw new Error('没有找到这次规划请求');
    // 流式调用由 Provider 自己处理「连续静默」，但适配器仍必须保留总上限；
    // 调用方传 0 只表示不再叠加一个 Orchestrator 总超时，不代表可以无限输出。
    const effective = timeoutMs > 0 ? Math.min(timeoutMs, this.planTimeoutMs) : this.planTimeoutMs;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          this.controllers.get(requestId)?.abort();
          this.agent.cancel?.(requestId);
          const progress = this.progress.get(requestId);
          const detail = progress
            ? `模型只输出了 ${progress.reasoning} 字符推理，没有计划文本。请换一个非推理模型，或取消后重试。`
            : '模型没有返回计划文本。请重试或换模型。';
          reject(new Error(`等待模型响应超时（${Math.round(effective / 1000)} 秒）：${detail}`));
        }, effective);
      });
      try {
        return await Promise.race([promise, timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } finally {
      this.pending.delete(requestId);
      this.progress.delete(requestId);
      this.controllers.delete(requestId);
    }
  }

  async newConversation(): Promise<{ ok: boolean; method: string }> {
    return { ok: true, method: 'provider' };
  }

  cancelWait(requestId: string): void {
    this.controllers.get(requestId)?.abort();
    this.controllers.delete(requestId);
    this.pending.delete(requestId);
    this.callMetas.delete(requestId);
    this.agent.cancel?.(requestId);
  }
}
