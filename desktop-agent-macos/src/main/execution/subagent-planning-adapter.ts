/**
 * 把任意 `SubAgent` 包成 `PlanningAdapter`。
 *
 * 为什么需要它：工程任务的并行成员里既有 Provider 模型（已有
 * `ProviderPlanningAdapter`），也有 CLI（`CliAnswerAgent` 只实现 `SubAgent`，
 * 没有流式）。工作台要按成员分列，就必须让所有成员都从编排器那一个入口被问，
 * 而不是「模型走一条路、CLI 走另一条路」——两条路最终会有一处漏了身份字段，
 * 界面就把那个成员算成主导。
 *
 * 这里不伪造流式：SubAgent 没有 `askStream` 时只在拿到全文后发一次 snapshot
 * 增量。卡片会显示「未提供 reasoning / Token」，这是事实，不是缺陷。
 */
import type { DeepSeekStatus, ModelCallSourceType } from '../../shared/contracts';
import type {
  MessageSnapshot,
  PlanningAdapter,
  PlanningCallMeta,
  PlanningContext,
  SendOutcome
} from '../adapters/browser/page-driver';
import type { SubAgent, SubAgentAnswer } from '../agents/types';

export class SubAgentPlanningAdapter implements PlanningAdapter {
  readonly siteLabel: string;
  /** CLI 与 Provider 一样可以并发：它们各自是独立进程/HTTP 请求，不共享页面。 */
  readonly concurrent = true;
  /** CLI 没有增量，按总时限等待，不能套「连续静默」看门狗。 */
  readonly streamIdleTimeout = true;

  private readonly pending = new Map<string, Promise<string>>();
  private readonly callMetas = new Map<string, PlanningCallMeta>();

  constructor(
    private readonly agent: SubAgent,
    private readonly timeoutMs = 600_000,
    /** CLI 没有 system 轮次；上下文作为数据随提示传入，不改用户原话。 */
    private readonly planningContext: PlanningContext = {}
  ) {
    this.siteLabel = agent.label;
  }

  get sourceType(): ModelCallSourceType {
    return this.agent.sourceType ?? 'web';
  }

  get contextMeta(): { providerId: string; modelId: string } {
    return { providerId: this.agent.sourceType === 'cli' ? 'cli' : 'unknown', modelId: this.agent.id };
  }

  withContext(context: PlanningContext): PlanningAdapter {
    return new SubAgentPlanningAdapter(this.agent, this.timeoutMs, context);
  }

  callMeta(requestId: string): PlanningCallMeta | undefined {
    const meta = this.callMetas.get(requestId);
    this.callMetas.delete(requestId);
    return meta;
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

  async runToolSession(session: import('../../shared/tool-session').ToolSession): Promise<string> {
    if(!this.agent.runToolSession)throw new Error(`${this.siteLabel} 没有可授权的原生工具调用接口，不会回退旧链路`);
    return this.agent.runToolSession(session);
  }

  /** CLI 源端执行能力由真正的成员回答；没有这个方法就表示不支持。 */
  nativeExecutionReady(preset: 'read-only' | 'workspace-write' | 'danger-full-access'): { ok: boolean; reason?: string } {
    const agent = this.agent as {
      nativeExecutionReady?: (value: 'read-only' | 'workspace-write' | 'danger-full-access') => { ok: boolean; reason?: string };
    };
    return agent.nativeExecutionReady?.(preset) ?? { ok: false, reason: '这个成员不支持源端执行' };
  }

  async getStatus(): Promise<DeepSeekStatus> {
    const status = await this.agent.health();
    return {
      url: `subagent://${this.agent.id}`,
      pageReady: status.available,
      loggedIn: status.available,
      hasInput: true,
      hasSendButton: true,
      generating: false,
      messageCount: 0,
      ...(status.detail ? { detail: status.detail } : {})
    };
  }

  async sendMessage(
    text: string,
    requestId: string,
    onDelta?: (chunk: { text?: string; reasoning?: string; reset?: boolean; mode?: 'snapshot' | 'delta'; providerId?: string; modelId?: string }) => void
  ): Promise<SendOutcome> {
    this.callMetas.delete(requestId);
    const promise = this.agent
      .ask({
        question: text,
        stage: 'initial',
        requestId,
        timeoutMs: this.timeoutMs,
        ...(this.planningContext.system && this.planningContext.system.length > 0
          ? { system: this.planningContext.system }
          : {}),
        ...(this.planningContext.context && this.planningContext.context.length > 0
          ? { context: this.planningContext.context }
          : {})
      })
      .then(answer => {
        if (!this.pending.has(requestId)) return '';
        this.callMetas.set(requestId, this.metaOf(answer));
        // 一次性给全文：这个来源没有增量可透传，不能把一次全文拆成假 delta。
        onDelta?.({ text: answer.text, reset: true, mode: 'snapshot' });
        return answer.text;
      });
    this.pending.set(requestId, promise);
    const snapshot: MessageSnapshot = {
      messageCount: 0,
      lastText: '',
      url: `subagent://${this.agent.id}`,
      capturedAt: Date.now(),
      conversationText: '',
      composerText: ''
    };
    return { submitted: true, snapshotBefore: snapshot, method: 'subagent', signals: [], waitedMs: 0 };
  }

  async waitForAnswer(requestId: string): Promise<string> {
    const promise = this.pending.get(requestId);
    if (!promise) throw new Error('没有找到这次规划请求');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.cancelWait(requestId);
            reject(new Error(`等待模型响应超时（${String(Math.round(this.timeoutMs / 1000))} 秒）`));
          }, this.timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      this.pending.delete(requestId);
    }
  }

  async newConversation(): Promise<{ ok: boolean; method: string }> {
    return { ok: true, method: 'subagent' };
  }

  cancelWait(requestId: string): void {
    this.pending.delete(requestId);
    this.callMetas.delete(requestId);
    // SubAgent 的取消签名是 requestId；CLI 代理按它掐进程。
    (this.agent as { cancel?: (id: string) => void }).cancel?.(requestId);
  }
}
