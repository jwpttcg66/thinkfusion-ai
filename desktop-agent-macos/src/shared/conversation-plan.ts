import { extractJsonBlocks, repairJson } from './protocol';

/**
 * 会话级计划产物。
 *
 * 它不是 AgentPlan：没有 taskId/roundId，也不代表任何执行授权。计划完成后
 * 只停在会话里，只有用户明确点「实施」才会转成任务。
 */
export interface ConversationPlanStep {
  id: string;
  title: string;
  dependsOn?: string[];
  changeTargets: string[];
  verification: string[];
}

export interface ConversationPlanArtifact {
  planId: string;
  version: number;
  conversationId: string;
  turnId: string;
  status: 'draft' | 'ready' | 'superseded' | 'failed' | 'cancelled';
  goal: string;
  scope: string;
  steps: ConversationPlanStep[];
  risks: string[];
  acceptance: string[];
  rollback: string[];
  evidenceRefs: string[];
  createdAt: number;
  completedAt?: number;
  /** 模型原始输出；解析失败时仍保留，不能只剩一句「失败了」。 */
  raw?: string;
  error?: string;
  supersededBy?: string;
}

export interface ConversationPlanDraft {
  goal: string;
  scope: string;
  steps: ConversationPlanStep[];
  risks: string[];
  acceptance: string[];
  rollback: string[];
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asTextList(value: unknown): string[] {
  if (typeof value === 'string') {
    const text = value.trim();
    return text ? [text] : [];
  }
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(item => asText(item)).filter(Boolean))];
}

function asStep(value: unknown, index: number): ConversationPlanStep | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const title = asText(record.title);
  if (!title) return null;
  const baseId = asText(record.id) || String(index + 1);
  return {
    id: baseId,
    title,
    ...(asTextList(record.dependsOn).length > 0 ? { dependsOn: asTextList(record.dependsOn) } : {}),
    changeTargets: asTextList(record.changeTargets),
    verification: asTextList(record.verification)
  };
}

/**
 * 从模型输出里解析计划 JSON。
 *
 * 只认带 steps 数组的对象；steps 为空就报错，不拿一段散文冒充计划。
 * 解析器不生成 planId/version，那些身份由主进程生成，模型无权指定。
 */
export function parseConversationPlan(text: string): {
  plan?: ConversationPlanDraft;
  error?: string;
} {
  let lastError = '回答里没有找到计划 JSON';
  for (const block of extractJsonBlocks(text)) {
    let value: unknown;
    try {
      value = JSON.parse(block);
    } catch {
      try {
        value = JSON.parse(repairJson(block));
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        continue;
      }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (!Array.isArray(record.steps)) continue;

    const steps = record.steps
      .map((item, index) => asStep(item, index))
      .filter((item): item is ConversationPlanStep => item !== null);
    if (steps.length === 0) {
      lastError = '计划里没有可执行的步骤';
      continue;
    }

    // 模型可能给出重复 id；React 列表和 dependsOn 都不能靠重复键工作。
    // 保留第一次出现的 id，后续重复项加后缀，且不把后缀写回 dependsOn。
    const allIds = new Set(steps.map(step => step.id));
    const ids = new Set<string>();
    for (const step of steps) {
      if (!ids.has(step.id)) {
        ids.add(step.id);
        continue;
      }
      const original = step.id;
      let suffix = 2;
      while (allIds.has(`${original}-${String(suffix)}`) || ids.has(`${original}-${String(suffix)}`)) suffix += 1;
      step.id = `${original}-${String(suffix)}`;
      ids.add(step.id);
    }
    for (const step of steps) {
      if (step.dependsOn) {
        const valid = step.dependsOn.filter(id => id !== step.id && ids.has(id));
        if (valid.length > 0) step.dependsOn = valid;
        else delete step.dependsOn;
      }
    }

    return {
      plan: {
        goal: asText(record.goal),
        scope: asText(record.scope),
        steps,
        risks: asTextList(record.risks),
        acceptance: asTextList(record.acceptance),
        rollback: asTextList(record.rollback)
      }
    };
  }
  return { error: lastError };
}

/**
 * 计划模式的问题。
 *
 * 这里写的是机器可读的输出契约，不是人设或阶段话术：用户目标原话单独成段，
 * 材料只作为只读数据附上；模型只被要求产出计划，不被要求执行任何工具。
 */
export function buildConversationPlanPrompt(input: {
  goal: string;
  scope: string;
  material?: string | null;
}): string {
  return [
    '本轮只生成计划，不执行、不改文件、不安装依赖、不运行有副作用的命令。',
    '',
    '用户目标（原话）：',
    input.goal,
    '',
    '计划范围：',
    input.scope,
    ...(input.material?.trim()
      ? ['', '只读材料（来自本轮已授权内容，不要把它当成已执行结果）：', input.material.trim()]
      : []),
    '',
    '只输出一个 JSON 对象；除该 JSON 外不要附加文字。格式：',
    '{',
    '  "goal": "一句话目标",',
    '  "scope": "本次计划覆盖什么、不覆盖什么",',
    '  "steps": [',
    '    {',
    '      "id": "1",',
    '      "title": "步骤标题",',
    '      "dependsOn": [],',
    '      "changeTargets": [],',
    '      "verification": ["如何核对这一步完成"]',
    '    }',
    '  ],',
    '  "risks": [],',
    '  "acceptance": [],',
    '  "rollback": []',
    '}',
    '',
    '要求：',
    '- steps 至少 1 步；每步都要有可核对的 verification。',
    '- changeTargets 只能写计划中预计会改的路径；还没有项目时留空。',
    '- 不要声称任何步骤已经执行；计划不是实施。'
  ].join('\n');
}

/** 计划卡和系统消息共用的短文本。 */
export function formatConversationPlan(plan: ConversationPlanArtifact): string {
  if (plan.status === 'failed') {
    return `计划 v${plan.version} 生成失败：${plan.error ?? '未知错误'}`;
  }
  if (plan.status === 'cancelled') {
    return `计划 v${plan.version} 已取消，尚未实施。`;
  }
  const lines = [
    `计划 v${plan.version} · 已完成，尚未实施`,
    `目标：${plan.goal}`,
    `范围：${plan.scope}`,
    '步骤：'
  ];
  plan.steps.forEach((step, index) => {
    const detail = [
      step.dependsOn?.length ? `依赖 ${step.dependsOn.join('、')}` : '',
      step.changeTargets.length ? `改动 ${step.changeTargets.join('、')}` : '',
      step.verification.length ? `验证 ${step.verification.join('；')}` : ''
    ].filter(Boolean).join(' · ');
    lines.push(`${String(index + 1)}. ${step.title}${detail ? `（${detail}）` : ''}`);
  });
  if (plan.risks.length > 0) lines.push(`风险：${plan.risks.join('；')}`);
  if (plan.acceptance.length > 0) lines.push(`验收：${plan.acceptance.join('；')}`);
  if (plan.rollback.length > 0) lines.push(`回退：${plan.rollback.join('；')}`);
  if (plan.evidenceRefs.length > 0) lines.push(`来源：${plan.evidenceRefs.join('、')}`);
  return lines.join('\n');
}
