/** 草稿：未接入生产协调链。启用前必须完成工具网关、预算、授权、事件与恢复验收。 */
import { randomUUID } from 'node:crypto';
import type { ToolSession, NativeMessage, NativeTurn } from '../../shared/tool-session';
export async function runNativeProviderSession(session: ToolSession, turn: (history: NativeMessage[]) => Promise<NativeTurn>): Promise<string> {
  const history: NativeMessage[] = session.history?.length ? [...session.history] : [{role:'user',content:session.question}];
  for (;;) {
    if (session.signal.aborted) throw new Error('任务已停止');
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
      if(!session.tools.some(tool=>tool.name===call.name))throw new Error(`未登记的原生工具：${call.name}`);
      const result=await session.execute(call.name,call.args,call.id);
      history.push({role:'tool',content:JSON.stringify(result),tool_call_id:call.id,name:call.name});
      session.saveHistory([...history]);
    }
  }
}
