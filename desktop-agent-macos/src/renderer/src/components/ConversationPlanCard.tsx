import type { ConversationPlanArtifact } from '../../../shared/conversation-plan';

const STATUS_LABEL: Record<ConversationPlanArtifact['status'], string> = {
  draft: '生成中',
  ready: '计划已完成，尚未实施',
  superseded: '已被新版本替换',
  failed: '计划生成失败',
  cancelled: '计划已取消'
};

export function ConversationPlanCard({ plan, handedOff }: { plan?: ConversationPlanArtifact; handedOff?: boolean }) {
  if (!plan) return null;
  return (
    <section className="card conversation-plan" aria-label="会话计划">
      <div className="card-head">
        <h2>计划 v{plan.version}</h2>
        <span className={`plan-status is-${plan.status}`}>{handedOff ? '已转交实施' : STATUS_LABEL[plan.status]}</span>
      </div>
      <p className="plan-goal">{plan.goal}</p>
      <p className="muted">范围：{plan.scope}</p>

      {plan.status === 'failed' ? (
        <>
          <p className="plan-error">{plan.error ?? '计划解析失败'}</p>
          {plan.raw && (
            <details className="plan-raw">
              <summary>模型原始输出</summary>
              <pre>{plan.raw}</pre>
            </details>
          )}
        </>
      ) : plan.status === 'cancelled' ? (
        <p className="muted">这一版计划没有生成完成，也没有进入实施。</p>
      ) : (
        <>
          <ol className="plan-steps">
            {plan.steps.map(step => (
              <li key={step.id}>
                <div className="plan-step-title">{step.title}</div>
                {step.dependsOn?.length ? (
                  <div className="plan-step-meta">依赖：{step.dependsOn.join('、')}</div>
                ) : null}
                {step.changeTargets.length > 0 && (
                  <div className="plan-step-meta">改动：{step.changeTargets.join('、')}</div>
                )}
                {step.verification.length > 0 && (
                  <div className="plan-step-meta">验证：{step.verification.join('；')}</div>
                )}
              </li>
            ))}
          </ol>
          {plan.risks.length > 0 && <p className="plan-line">风险：{plan.risks.join('；')}</p>}
          {plan.acceptance.length > 0 && <p className="plan-line">验收：{plan.acceptance.join('；')}</p>}
          {plan.rollback.length > 0 && <p className="plan-line">回退：{plan.rollback.join('；')}</p>}
        </>
      )}

      {plan.evidenceRefs.length > 0 && (
        <p className="muted">来源：{plan.evidenceRefs.join('、')}</p>
      )}
      {plan.status === 'ready' && (
        <p className="plan-stop">计划到此为止；需要执行时请明确选择「实施」。</p>
      )}
    </section>
  );
}
