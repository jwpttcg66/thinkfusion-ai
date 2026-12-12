/**
 * 单次请求的来源覆盖。
 *
 * 只产出一份用于本轮选人的执行配置，不写回会话。发送成功后下一轮仍读会话
 * 原配置；失败时也保持原配置不变。
 */

import {
  normalizeExecutionConfig,
  type ConversationExecutionConfig,
  type TurnSource
} from '../../shared/conversation';

export function applyTurnSource(
  config: ConversationExecutionConfig,
  source: TurnSource
): ConversationExecutionConfig {
  const base = normalizeExecutionConfig(config);
  if (source.kind === 'web') {
    return {
      ...base,
      executionMode: 'web',
      leadAgentId: source.id,
      selectedWebChannels: [source.id],
      selectedCliAgents: [],
      selectedCloudModels: [],
      selectedLocalModels: []
    };
  }
  if (source.kind === 'cli') {
    return {
      ...base,
      executionMode: 'cloud',
      leadAgentId: source.id,
      selectedWebChannels: [],
      selectedCliAgents: [source.id],
      selectedCloudModels: [],
      selectedLocalModels: []
    };
  }
  if (source.kind === 'cloud') {
    return {
      ...base,
      executionMode: 'cloud',
      leadAgentId: source.id,
      selectedWebChannels: [],
      selectedCliAgents: [],
      selectedCloudModels: [source.id],
      selectedLocalModels: []
    };
  }
  return {
    ...base,
    executionMode: 'local',
    leadAgentId: source.id,
    selectedWebChannels: [],
    selectedCliAgents: [],
    selectedCloudModels: [],
    selectedLocalModels: [source.id]
  };
}
