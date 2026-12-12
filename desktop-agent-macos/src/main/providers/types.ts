/**
 * 统一模型 Provider 的接口。
 *
 * 这是早期升级提案的落地，但有两处按仓库
 * 现状改了写法，理由写在字段旁边：
 *
 * 1. `supportsCancellation: boolean` 换成三态的 `cancellation`。网页通道能
 *    「不等了」，但不能「让它别写了」——第一问答已经在页面里生成。把这两种
 *    能力压成一个 `true`，上层就会以为取消能省下 token 和配额。
 * 2. `available` 从能力描述挪到 `health()`。能力是静态的（这个 Provider 会不会
 *    流式），可用性是动态的（这一秒登没登录）。放一起，每次判断可用性都要
 *    重新拿一遍能力。
 *
 * 还有一个刻意的缺失：接口里没有 `newConversation`。那是网页特有的生命周期
 * （页面里得先点「新对话」），本地和云端每次请求本来就是新的。把它放进统一
 * 接口，等于要求另外两种 Provider 去实现一个对它们没有意义的方法。
 */

export type ProviderType = 'web' | 'local' | 'cloud';

/** 不同网关对“输出因长度停止”的写法；没有结束原因时不能推断为 false。 */
export function isLengthFinishReason(reason: string | null | undefined): boolean {
  return reason === 'length' || reason === 'max_tokens' || reason === 'max_completion_tokens';
}

/**
 * 取消的三种语义。
 *
 * - `abort`：真的中止请求，服务端不再计费。
 * - `give-up`：本地不再等，但对方还在生成。网页通道就是这个。
 * - `none`：连放弃都做不到。
 */
export type CancellationMode = 'abort' | 'give-up' | 'none';

/** 模型列表是怎么来的。`static` 是配置里写死的，`unknown` 是问不出来。 */
export type DiscoveryMode = 'listed' | 'static' | 'unknown';

export interface ModelMetadata {
  id: string;
  label: string;
  providerId: string;
  /**
   * 上下文长度。不知道就是 `null`——网页通道不会告诉你，写 8192 是编的，
   * 而调用方会拿这个数字去切上下文。
   */
  contextTokens: number | null;
}

export interface ProviderCapabilities {
  streaming: boolean;
  cancellation: CancellationMode;
  modelDiscovery: DiscoveryMode;
  /** 同时能发几个请求。网页通道是 1：一个页面只有一个输入框。 */
  maxConcurrency: number;
  structuredOutput: boolean;
  toolCalling: boolean;
}

/** Agentic Search 的工具调用能力；与旧的 boolean toolCalling 分开，避免同名冲突。 */
export type ProviderToolCallingMode = 'native' | 'web_only';
export type ProviderCapabilityStatus = 'verified' | 'unsupported' | 'unknown';

export interface ProviderToolCapabilities {
  toolCalling: {
    mode: ProviderToolCallingMode;
    status: ProviderCapabilityStatus;
  };
  usage: ProviderCapabilityStatus;
  outputTokenLimit: ProviderCapabilityStatus;
  streaming: ProviderCapabilityStatus;
}

export interface ModelRequest {
  /** 用户的原话。这一层不做任何包装，理由见 MasterAgent 的注释。 */
  question: string;
  modelId?: string;
  timeoutMs?: number;
  /**
   * 是否接着同一个会话问。网页通道靠它决定要不要先点「新对话」；
   * 本地和云端可以忽略。
   */
  continuation?: boolean;
  /**
   * 这次请求的名字，用来调 `cancel(requestId)`。
   *
   * 不传就内部生成一个：调用方通常靠 `AbortSignal` 取消，这个字段是给
   * 「手上只有 ID、拿不到 signal」的场景留的（例如界面上的「停止」）。
   */
  requestId?: string;
  /**
   * 前序回答，按发生顺序。用于 Sequential 协作；网页通道忽略。
   * 刻意不叫 prompt/prefix：它不会被拼进用户问题里。
   */
  context?: string[];
  /** 结构化指令（辩论角色、裁判规则）。不拼进 question，网页通道忽略。 */
  system?: string[];
  /**
   * 采样温度。只有回归链路会显式传，产品默认不传——不同网关对
   * temperature 的支持不一致，不能替用户改默认行为。
   */
  temperature?: number;
  /**
   * 随机种子。Provider 接受时才传；是否真正生效无法从响应证明，
   * 调用方要在报告里如实标「accepted / unsupported」。
   */
  seed?: number;
}

export interface ModelUsage {
  /**
   * 网页通道拿不到 token 数。`null` 不是「0」，是「不知道」。
   * 费用估算必须能区分这两种，否则界面上会出现「本次花费 ¥0.00」。
   */
  inputTokens: number | null;
  outputTokens: number | null;
  /**
   * 提示词里命中/写入缓存的 token。不是每个服务都报；没报就是 `undefined`，
   * 统计显示 `—`，不写 0。
   */
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  /**
   * 本次调用的费用。只有云端 Provider 会填，而且必须有可编辑的单价配置
   * 才算得出来；没有单价时是 `null`，不是 0。
   */
  cost?: { amount: number; currency: string } | null;
}

/**
 * 流式的一块：正文、推理、或最后的用量。
 *
 * 分开传而不是拼成一个字符串，是因为推理要折叠显示、用量要进统计——混在
 * 一起就再也分不出来了。
 */
export interface ModelStreamChunk {
  text?: string;
  reasoning?: string;
  usage?: ModelUsage;
  /** Provider 实际解析/使用的模型；默认模型也能留身份。 */
  modelId?: string;
  finishReason?: string;
  truncated?: boolean;
}

export interface ModelResponse {
  text: string;
  /** 模型给出的推理内容（DeepSeek 的 reasoning_content / Ollama 的 thinking）；没有就是没有。 */
  reasoning?: string;
  providerId: string;
  modelId: string;
  usage: ModelUsage;
  latencyMs: number;
  /** Provider 明确回报的停止原因；缺失表示未知。 */
  finishReason?: string;
  /** Provider 明确回报输出因长度停止时为 true；缺失表示未判定。 */
  truncated?: boolean;
  /**
   * L3 送达指纹：Provider 从**自己拼好的 messages** 反抽 system 段算出。
   * 不是把入参哈希回显；不支持的通道不填（`undefined`）。
   */
  systemHash?: string;
}

export interface ProviderHealth {
  available: boolean;
  /** 不可用时给人看的一句话。可用时通常为空。 */
  detail?: string;
  checkedAt: number;
}

export interface ModelProvider {
  readonly id: string;
  readonly label: string;
  readonly type: ProviderType;

  /**
   * 声明「我能从自己拼好的 messages 反抽 system 段算 L3」。
   * 这个声明是送达判定的输入：声明 true 却没有 L3 视为适配器缺陷，
   * 不能与「本来就不支持」混为一谈（`GLOBAL_MEMORY.md` §1.1）。
   */
  readonly supportsSystemHash?: boolean;
  /** 从与 `generate()` 相同的组装逻辑反抽 L3；流式路径没有 ModelResponse 时用它。 */
  systemHashFor?(request: ModelRequest): string | undefined;

  capabilities(): Promise<ProviderCapabilities>;
  listModels(): Promise<ModelMetadata[]>;
  health(): Promise<ProviderHealth>;
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
  /** 原生工具调用；参数仅包含业务工具，不接受模型执行计划。 */
  toolTurn?(history: import('../../shared/tool-session').NativeMessage[], tools: import('../../shared/tool-session').NativeTool[], modelId: string | undefined, signal: AbortSignal, system?: string[], onOutput?: import('../../shared/tool-session').NativeTurnOutput): Promise<import('../../shared/tool-session').NativeTurn>;

  /**
   * 流式输出。不支持就不实现这个方法——返回一个空的可迭代对象比抛错更难查：
   * 调用方会以为自己在流式接收，实际上一个字都没来。
   */
  stream?(request: ModelRequest, signal?: AbortSignal): AsyncIterable<string>;
  /**
   * 结构化流：正文、推理、用量分开。实现不了就不提供，调用方退回 `generate()`。
   */
  streamChunks?(request: ModelRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk>;

  /** 放弃某个请求。语义取决于 `capabilities().cancellation`。 */
  cancel(requestId: string): void;
}

export type ProviderErrorCode =
  | 'unavailable'
  | 'busy'
  | 'timeout'
  | 'cancelled'
  | 'auth'
  | 'bad-request'
  /**
   * 服务在，但找不到这个模型。
   *
   * 和 `bad-request` 分开是因为处理方式完全不同：前者要做的是
   * `ollama pull <tag>` 或去设置里改模型名，后者要改的是请求内容。
   * 混在一起，界面只能提示一句「请求有误」。
   */
  | 'model-not-found'
  /** 主动停在本地预算闸门，不是服务端拒绝。 */
  | 'budget-exceeded'
  | 'unknown';

/**
 * 统一的错误。
 *
 * `cause` 保留原始错误：网页通道的 `PageBusyError` 里有页面阶段，本地通道的
 * `ECONNREFUSED` 里有端口号，这两样在 `code` 里都装不下，丢了就查不出来。
 */
export class ProviderError extends Error {
  constructor(
    readonly code: ProviderErrorCode,
    message: string,
    readonly providerId: string,
    readonly cause?: unknown,
    /** 429/503 的 Retry-After 换算成毫秒；没有就是 undefined。 */
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
