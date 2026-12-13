/**
 * 技能 / 插件真实参与本轮上下文的一等事件。
 *
 * 这里只说已经发生的事：
 * - 技能正文真的被拼进本轮 system 时才发 `context.skill.loaded`；
 * - 插件贡献的技能真的加载，或插件的 MCP 工具真的开始调用时才发
 *   `context.plugin.used`。
 *
 * 「已安装」「已勾选」都不是使用，不能拿它们生成事件。
 */

export type ContextSkillStatus = 'loaded' | 'failed' | 'skipped';
export type ContextPluginStatus = 'used' | 'failed' | 'skipped';
export type ContextComponentTone = 'info' | 'ok' | 'warn' | 'error' | 'muted';

export interface ContextSkillRef {
  id: string;
  name: string;
  version?: string;
  /** builtin / user / project / plugin 等来源说明。 */
  source?: string;
  sourceKind?: string;
  pluginId?: string;
  pluginName?: string;
  pluginVersion?: string;
  /** 为什么这一轮加载了它。 */
  trigger?: string;
}

export interface ContextPluginRef {
  id: string;
  name: string;
  version?: string;
  connectionId?: string;
  tool?: string;
}

interface ContextEventIdentity {
  /** 单次参与事件的稳定 id，用于 IPC 与回放去重。 */
  contextEventId: string;
  at: number;
  conversationId?: string;
  taskId?: string;
  runId?: string;
  roundId?: string;
  stepId?: string;
  callId?: string;
  sequence?: number;
}

export interface ContextSkillLoadedEvent extends ContextEventIdentity {
  type: 'context.skill.loaded';
  status: ContextSkillStatus;
  skill: ContextSkillRef;
  detail?: string;
}

export interface ContextPluginUsedEvent extends ContextEventIdentity {
  type: 'context.plugin.used';
  status: ContextPluginStatus;
  plugin: ContextPluginRef;
  detail: string;
}

export type ContextComponentEvent = ContextSkillLoadedEvent | ContextPluginUsedEvent;

export function isContextComponentType(type: string): type is ContextComponentEvent['type'] {
  return type === 'context.skill.loaded' || type === 'context.plugin.used';
}

export function isContextComponentEvent(value: unknown): value is ContextComponentEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Record<string, unknown>;
  return typeof event.type === 'string'
    && isContextComponentType(event.type)
    && typeof event.contextEventId === 'string'
    && typeof event.at === 'number';
}

export interface ContextComponentMarker {
  key: string;
  /** 同一事件经 IPC 与落盘回放出现两次时按它去重。 */
  dedupeKey: string;
  at: number;
  component: 'skill' | 'plugin';
  status: ContextSkillStatus | ContextPluginStatus;
  tone: ContextComponentTone;
  title: string;
  detail: string;
}

function versionText(version: string | undefined): string {
  return version?.trim() ? ` v${version.trim()}` : '';
}

function identityLines(event: ContextComponentEvent): string[] {
  return [
    `事件：${event.contextEventId}`,
    event.conversationId ? `会话：${event.conversationId}` : '',
    event.taskId ? `任务：${event.taskId}` : '',
    event.runId ? `运行：${event.runId}` : '',
    event.roundId ? `轮次：${event.roundId}` : '',
    event.stepId ? `步骤：${event.stepId}` : '',
    event.callId ? `调用：${event.callId}` : '',
    event.sequence !== undefined ? `序号：${String(event.sequence)}` : ''
  ].filter(Boolean);
}

function skillDetail(event: ContextSkillLoadedEvent): string {
  const skill = event.skill;
  const status = event.status === 'loaded'
    ? '已加载到本轮上下文'
    : event.status === 'failed'
      ? '加载失败，本轮没有注入'
      : '本轮未加载';
  return [
    `状态：${status}`,
    `技能：${skill.name}${versionText(skill.version)}（${skill.id}）`,
    skill.source ? `来源：${skill.source}` : '',
    skill.sourceKind ? `来源类型：${skill.sourceKind}` : '',
    skill.pluginId
      ? `插件：${skill.pluginName ?? skill.pluginId}${versionText(skill.pluginVersion)}（${skill.pluginId}）`
      : '',
    skill.trigger ? `触发：${skill.trigger}` : '',
    event.detail ?? '',
    ...identityLines(event)
  ].filter(Boolean).join('\n');
}

function pluginDetail(event: ContextPluginUsedEvent): string {
  const plugin = event.plugin;
  const status = event.status === 'used'
    ? '已参与本轮'
    : event.status === 'failed'
      ? '调用失败'
      : '本轮未参与';
  return [
    `状态：${status}`,
    `插件：${plugin.name}${versionText(plugin.version)}（${plugin.id}）`,
    plugin.connectionId ? `连接：${plugin.connectionId}` : '',
    plugin.tool ? `工具：${plugin.tool}` : '',
    event.detail,
    ...identityLines(event)
  ].filter(Boolean).join('\n');
}

/** 对话流与详情面板共用同一份措辞，避免两处对同一条事实各写一套。 */
export function contextComponentMarker(
  event: ContextComponentEvent,
  fallbackKey?: string
): ContextComponentMarker {
  if (event.type === 'context.skill.loaded') {
    const pluginPrefix = event.skill.pluginId
      ? `插件「${event.skill.pluginName ?? event.skill.pluginId}」的`
      : '';
    const title = event.status === 'loaded'
      ? `${pluginPrefix}技能「${event.skill.name}」已加载到本轮上下文`
      : event.status === 'failed'
        ? `${pluginPrefix}技能「${event.skill.name}」未加载`
        : `${pluginPrefix}技能「${event.skill.name}」本轮未参与`;
    return {
      key: fallbackKey ?? event.contextEventId,
      dedupeKey: event.contextEventId,
      at: event.at,
      component: 'skill',
      status: event.status,
      tone: event.status === 'failed' ? 'error' : event.status === 'skipped' ? 'muted' : 'info',
      title,
      detail: skillDetail(event)
    };
  }

  return {
    key: fallbackKey ?? event.contextEventId,
    dedupeKey: event.contextEventId,
    at: event.at,
    component: 'plugin',
    status: event.status,
    tone: event.status === 'failed' ? 'error' : event.status === 'skipped' ? 'muted' : 'info',
    title: `插件「${event.plugin.name}」${event.status === 'used' ? '参与' : '未参与'} · ${event.detail}`,
    detail: pluginDetail(event)
  };
}
