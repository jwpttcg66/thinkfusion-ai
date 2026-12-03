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
test('未登记工具不能派发给 execute 回调',async()=>{
 await assert.rejects(runNativeProviderSession(basicSession(),async()=>({text:'',calls:[{id:'x',name:'unknown',args:{}}]})),/未登记/);
});
test('取消后不再调用源，源失败只结算一次不要求修协议',async()=>{
 const controller=new AbortController();controller.abort();
 await assert.rejects(runNativeProviderSession(basicSession({signal:controller.signal}),async()=>{throw Error('不应发请求');}),/停止/);
 let finished=0;
 await assert.rejects(runNativeProviderSession(basicSession({modelFinished(id,usage,error){finished++;assert.match(error,/源失败/);}}),async()=>{throw Error('源失败');}),/源失败/);
 assert.equal(finished,1);
});
