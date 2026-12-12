/** Provider 原生工具循环：模型决定动作，执行与拒绝统一由 ToolGateway 判定。 */
import { randomUUID } from 'node:crypto';
import type { ToolSession, NativeMessage, NativeTurn, NativeTurnOutput } from '../../shared/tool-session';

export async function runNativeProviderSession(
  session: ToolSession,
  turn: (history: NativeMessage[], system?: string[], onOutput?: NativeTurnOutput) => Promise<NativeTurn>
): Promise<string> {
  const history: NativeMessage[] = session.history?.length ? [...session.history] : [];
  if (history.length === 0) {
    history.push({ role: 'user', content: session.question });
  } else {
    // 续轮/修复轮必须把这一轮的问题交给模型。
    // 原来 history 非空时把 question 整个丢掉：修复轮的失败依据、
    // 「继续修复」的用户指令都没送到模型，模型只能重放上一轮历史，
    // 于是重复旧回答或空转（真机 2026-12-09）。只有 history 末尾已经是
    // 同一条用户消息时才跳过，避免恢复时重复提问。
    const lastUser = [...history].reverse().find(message => message.role === 'user');
    const question = session.question.trim();
    if (question.length > 0 && (!lastUser || String(lastUser.content ?? '').trim() !== question)) {
      history.push({ role: 'user', content: session.question });
    }
  }
  for (;;) {
    if (session.signal.aborted) throw new Error('任务已停止');
    // 模型回合不设固定次数上限：停不停由应用侧的取消、工具授权、
    // 任务预算和模型的真实推进决定，不再用 80 回合把一个长任务掐死。
    const id = randomUUID();
    session.modelStarted(id);
    let response: NativeTurn;
    let text = '';
    let reasoning = '';
    let lastOutputAt = -Infinity;
    let sentText = '';
    let sentReasoning = '';
    const publish = (modelId?: string) => {
      if (sentText === text && sentReasoning === reasoning) return;
      session.output(text, reasoning || undefined, modelId);
      sentText = text;
      sentReasoning = reasoning;
      lastOutputAt = Date.now();
    };
    try {
      response = await turn(history, session.system, chunk => {
        text += chunk.text ?? '';
        reasoning += chunk.reasoning ?? '';
        if (Date.now() - lastOutputAt >= 90) publish();
      });
    } catch (error) {
      publish();
      session.modelFinished(id, null, String(error));
      throw error;
    }
    text = response.text;
    reasoning = response.reasoning ?? '';
    publish(response.modelId);
    session.modelFinished(id, response.usage, undefined, {
      ...(response.providerId ? { providerId: response.providerId } : {}),
      ...(response.modelId ? { modelId: response.modelId } : {}),
      ...(response.systemHash ? { systemHash: response.systemHash } : {}),
      supportsSystemHash: response.supportsSystemHash ?? response.systemHash !== undefined
    });
    history.push(response.rawAssistant ?? {role:'assistant',content:response.text,...(response.calls.length?{tool_calls:response.calls.map(call=>({id:call.id,type:'function' as const,function:{name:call.name,arguments:JSON.stringify(call.args)}}))}:{})});
    session.saveHistory([...history]);
    if(!response.calls.length)return response.text;
    for(const call of response.calls){
      if(session.signal.aborted)throw new Error('任务已停止');
      let result: unknown;
      try {
        result = await session.execute(call.name, call.args, call.id, call.argumentError);
      } catch (error) {
        if (session.signal.aborted) throw error;
        result = { error: error instanceof Error ? error.message : String(error) };
      }
      history.push({role:'tool',content:JSON.stringify(result),tool_call_id:call.id,name:call.name});
      session.saveHistory([...history]);
      // 应用已在结果落库后确认当前目标证据满足。后续工具不再授权，
      // 也不把这条收口信号记成普通工具失败：本轮直接转报告与验收。
      if (
        result
        && typeof result === 'object'
        && (result as { errorCode?: unknown }).errorCode === 'GOAL_EVIDENCE_SATISFIED'
      ) {
        return response.text || '目标证据已满足，已转入报告与验收。';
      }
    }
  }
}
