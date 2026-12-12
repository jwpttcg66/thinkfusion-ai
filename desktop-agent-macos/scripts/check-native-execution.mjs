import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeTools} from '../out-test/shared/native-tools.js';
import {runNativeProviderSession} from '../out-test/main/execution/native-provider-session.js';
test('原生工具只暴露业务参数，不让模型填身份和 hash',()=>{
 const tools=nativeTools(['fs.writeFile','fs.readFile']);assert.equal(tools.length,2);
 assert.equal(new Set(tools.map(t=>t.name)).size,2);
 const s=JSON.stringify(tools);for(const k of ['taskId','roundId','grantVersion','expectedHash'])assert.ok(!s.includes(k));
 assert.equal(tools.find(t=>t.tool==='fs.writeFile').inputSchema.properties.content.type,'string');
});
test('工具结果先真实执行并保存，再回模型；没有整份计划输出解析',async()=>{
 const order=[],saved=[];let n=0;
 const session={question:'原话',rootDir:'/tmp',tools:[{name:'fs_readFile'}],signal:new AbortController().signal,modelStarted(){},modelFinished(){},output(){},saveSession(){},saveHistory(h){saved.push(structuredClone(h));},execute:async(name,args)=>{order.push('execute');assert.equal(name,'fs_readFile');return {content:'真实内容'};}};
 const result=await runNativeProviderSession(session,async(history)=>{if(n++===0){assert.equal(history[0].content,'原话');return {text:'读取文件',calls:[{id:'external',name:'fs_readFile',args:{path:'a'}}]};}order.push('next');assert.equal(JSON.parse(history.at(-1).content).content,'真实内容');return {text:'回答',calls:[]};});
 assert.equal(result,'回答');assert.deepEqual(order,['execute','next']);assert.ok(saved.some(h=>h.at(-1).role==='tool'));
});

const basicSession = (overrides={}) => ({question:'原话',rootDir:'/tmp',tools:[],signal:new AbortController().signal,modelStarted(){},modelFinished(){},output(){},saveSession(){},saveHistory(){},execute:async()=>{throw Error('不应执行');},...overrides});
test('普通正文中的旧协议不触发工具或解析回退',async()=>{
 const text='正文：{"protocol":"desktop-agent/v1","type":"plan","steps":[{"tool":"shell.run"}]}';
 const answer=await runNativeProviderSession(basicSession(),async()=>({text,calls:[]}));assert.equal(answer,text);
});
test('未登记工具统一交给网关拒绝，不绕过执行入口',async()=>{
 let turns=0,executed=0;
 const answer=await runNativeProviderSession(basicSession({execute:async()=>{executed+=1;return {error:'未登记的原生工具：unknown',errorCode:'TOOL_NOT_REGISTERED'};}}),async(history)=>{
  turns+=1;
  if(turns===1)return {text:'',calls:[{id:'x',name:'unknown',args:{}}]};
  assert.match(history.at(-1).content,/未登记/);
  return {text:'改用已登记工具',calls:[]};
 });
 assert.equal(answer,'改用已登记工具');assert.equal(executed,1);assert.equal(turns,2);
});
test('取消后不再调用源，源失败只结算一次不要求修协议',async()=>{
 const controller=new AbortController();controller.abort();
 await assert.rejects(runNativeProviderSession(basicSession({signal:controller.signal}),async()=>{throw Error('不应发请求');}),/停止/);
 let finished=0;
 await assert.rejects(runNativeProviderSession(basicSession({modelFinished(id,usage,error){finished++;assert.match(error,/源失败/);}}),async()=>{throw Error('源失败');}),/源失败/);
 assert.equal(finished,1);
});
test('非法 JSON 参数把真实原因交给网关，不重新要求模型写协议',async()=>{
 let turns=0;
 let observed='';
 const answer=await runNativeProviderSession(basicSession({
  execute:async(_name,_args,_id,argumentError)=>{
   observed=argumentError??'';
   return {error:`工具参数不是合法 JSON：${observed}`,errorCode:'TOOL_ARGS_INVALID'};
  }
 }),async(history)=>{
  turns+=1;
  if(turns===1)return {text:'',calls:[{id:'x',name:'fs_writeFile',args:{},argumentError:'Unexpected end of JSON input'}]};
  assert.match(history.at(-1).content,/不是合法 JSON/);
  return {text:'参数错误已收到',calls:[]};
 });
 assert.equal(answer,'参数错误已收到');
 assert.match(observed,/Unexpected end/);
 assert.equal(turns,2);
});

test('history 非空时，这一轮的问题仍会进入模型上下文（续轮/修复）',async()=>{
 let seen=null;
 await runNativeProviderSession(basicSession({
  question:'修正 src/calc.js 的 multiply，并重新运行测试',
  history:[{role:'user',content:'原话'},{role:'assistant',content:'上一轮已完成'}]
 }),async(history)=>{seen=structuredClone(history);return {text:'修好了',calls:[]};});
 assert.equal(seen.at(-1).role,'user');
 assert.equal(seen.at(-1).content,'修正 src/calc.js 的 multiply，并重新运行测试');
 assert.equal(seen[0].content,'原话');
});
test('history 末尾已经是同一条用户消息时不重复追加（恢复）',async()=>{
 let seen=null;
 await runNativeProviderSession(basicSession({
  question:'原话',
  history:[{role:'user',content:'原话'},{role:'assistant',content:'正在执行'}]
 }),async(history)=>{seen=structuredClone(history);return {text:'继续',calls:[]};});
 assert.equal(seen.filter(message=>message.role==='user').length,1);
});


test('Provider 工具循环单轮可以执行 201 次并返回最终回答', async () => {
  const calls = Array.from({ length: 201 }, (_, index) => ({
    id: `call-${index}`, name: 'fs_list', args: { path: '.' }
  }));
  const executed = [];
  const session = basicSession({
    execute: async (_name, _args, id) => {
      executed.push(id);
      return { ok: true };
    }
  });
  const answer = await runNativeProviderSession(session, async history => {
    if (executed.length === 0) return { text: '', calls };
    assert.equal(history.filter(message => message.role === 'tool').length, 201);
    return { text: '完成', calls: [] };
  });
  assert.equal(answer, '完成');
  assert.deepEqual(executed, calls.map(call => call.id));
});

test('模型回合不再有固定次数上限（原来 80 回合被掐死）', async () => {
  let turns = 0;
  const session = basicSession({ execute: async () => ({ ok: true }) });
  const answer = await runNativeProviderSession(session, async () => {
    turns += 1;
    // 连续 120 个回合都在调工具：旧实现第 81 回合就抛「模型回合超过上限」。
    if (turns <= 120) {
      return { text: '', calls: [{ id: `turn-${String(turns)}`, name: 'fs_list', args: { path: '.' } }] };
    }
    return { text: '长任务完成', calls: [] };
  });
  assert.equal(answer, '长任务完成');
  assert.equal(turns, 121);
});

test('目标证据已满足直接退出工具循环，不把收口信号记成工具失败', async () => {
  let turns = 0;
  const answer = await runNativeProviderSession(basicSession({
    execute: async () => ({
      error: '目标证据已满足：write+readback 已齐',
      errorCode: 'GOAL_EVIDENCE_SATISFIED',
      rejected: true
    }),
    modelFinished() {}
  }), async () => {
    turns += 1;
    assert.equal(turns, 1, '收口信号出现后不能再请求下一回合');
    return {
      text: '目标证据已满足，准备收尾',
      calls: [{ id: 'after-closure', name: 'fs_list', args: { path: '.' } }]
    };
  });
  assert.equal(turns, 1);
  assert.equal(answer, '目标证据已满足，准备收尾');
});
