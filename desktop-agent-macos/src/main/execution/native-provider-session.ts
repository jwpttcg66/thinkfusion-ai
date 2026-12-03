/** Provider 原生工具循环：模型决定动作，执行与拒绝统一由 ToolGateway 判定。 */
import { randomUUID } from 'node:crypto';
import type { ToolSession, NativeMessage, NativeTurn } from '../../shared/tool-session';

export interface NativeLoopLimits {
  /** 工具请求总数上限；失败、拒绝也计数，模型不能自己修改。 */
  maxToolCalls?: number;
  /** 模型回合上限，防止只聊天不出工具时无限转。 */
  maxTurns?: number;
}

const DEFAULT_MAX_TOOL_CALLS = 200;
const DEFAULT_MAX_TURNS = 80;

export async function runNativeProviderSession(
  session: ToolSession,
  turn: (history: NativeMessage[]) => Promise<NativeTurn>,
  limits: NativeLoopLimits = {}
): Promise<string> {
  const history: NativeMessage[] = session.history?.length ? [...session.history] : [{role:'user',content:session.question}];
  const maxToolCalls = Math.max(1, limits.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS);
  const maxTurns = Math.max(1, limits.maxTurns ?? DEFAULT_MAX_TURNS);
  let toolCalls = 0;
  let turns = 0;
  for (;;) {
    if (session.signal.aborted) throw new Error('任务已停止');
    turns += 1;
    if (turns > maxTurns) throw new Error(`模型回合超过上限（${String(maxTurns)}），已停止`);
    const id=randomUUID(); session.modelStarted(id);
    let response: NativeTurn;
    try { response=await turn(history); session.modelFinished(id,response.usage); }
    catch(error){session.modelFinished(id,null,String(error));throw error;}
    session.output(response.text,response.reasoning,response.modelId);
    history.push(response.rawAssistant ?? {role:'assistant',content:response.text,...(response.calls.length?{tool_calls:response.calls.map(call=>({id:call.id,type:'function' as const,function:{name:call.name,arguments:JSON.stringify(call.args)}}))}:{})});
    session.saveHistory([...history]);
    if(!response.calls.length)return response.text;
    for(const call of response.calls){
      if(session.signal.aborted)throw new Error('任务已停止');
      toolCalls += 1;
      if (toolCalls > maxToolCalls) {
        throw new Error(`工具请求超过上限（${String(maxToolCalls)}），已停止`);
      }
      let result: unknown;
      try {
        result = await session.execute(call.name, call.args, call.id, call.argumentError);
      } catch (error) {
        if (session.signal.aborted) throw error;
        result = { error: error instanceof Error ? error.message : String(error) };
      }
      history.push({role:'tool',content:JSON.stringify(result),tool_call_id:call.id,name:call.name});
      session.saveHistory([...history]);
    }
  }
}
