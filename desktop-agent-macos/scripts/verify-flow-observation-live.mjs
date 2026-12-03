/** 默认数据目录，同一用户选源；只有此脚本新建的任务/夹具在成功后清理。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {openApp} from './lib/live-harness.mjs';
import {projectFlowObservation} from '../out-test/shared/flow-observation.js';
import {projectGoalDrivenWorkbench} from '../out-test/shared/goal-driven-cycle.js';
const dir=path.resolve('../docs/delivery/verification/evidence/flow-observation-20261203/retest');
fs.mkdirSync(dir,{recursive:true});
const root=fs.mkdtempSync(path.join(os.tmpdir(),'tf-flow-observation-'));
fs.writeFileSync(path.join(root,'value.mjs'),"export const value = 'BROKEN';\n");
fs.writeFileSync(path.join(root,'value.test.mjs'),"import assert from 'node:assert/strict';\nimport {value} from './value.mjs';\nassert.equal(value,'READY');\nconsole.log('value test passed');\n");
const app=await openApp();
const checks=[];
let taskId;
const check=(name,ok,detail)=>{checks.push({name,ok:Boolean(ok),detail});console.log(JSON.stringify(checks.at(-1)));};
const evaluate=expression=>app.cdp.evaluate(expression);
const clickButton=label=>evaluate(`Array.from(document.querySelectorAll('button')).find(node=>node.textContent.trim()===${JSON.stringify(label)})?.click()`);
async function shot(name){const image=await app.cdp.send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(dir,name+'.png'),Buffer.from(image.data,'base64'));}
try{
 const config=await app.call('getExecutionDefaults');
 if(!config.leadAgentId||config.collaborationProfile!=='single-model')throw Error('当前源或策略已变，停止，不改设置不换源');
 const history=await app.call('getTaskHistory');
 if(history.some(t=>['planning','executing','verifying'].includes(t.status)))throw Error('已有活跃任务，停止探针');
 const submitted=await app.call('submitPrompt',{prompt:'修复 value.mjs：导出的 value 应为 READY。只修改 value.mjs，保留 value.test.mjs 不变。修改后执行 node --check value.mjs 和 node value.test.mjs，报告实际结果与交付文件。',workspaceRoot:root,permissionPreset:'danger-full-access'});
 taskId=submitted.taskId;
 console.log(JSON.stringify({taskId,root}));
 const deadline=Date.now()+480000;
 let opened=false,observedActive=false,last;
 while(Date.now()<deadline){
  const t=await app.call('getTask',taskId);
  const snapshot=await app.call('getTaskEvents',taskId);
  fs.writeFileSync(path.join(dir,'live-events.json'),JSON.stringify(snapshot,null,2));
  fs.writeFileSync(path.join(dir,'progress.json'),JSON.stringify({taskId,status:t.status,source:config.leadAgentId},null,2));
  if(last!==t.status){last=t.status;console.log(JSON.stringify({status:last}));}
  if(!opened){
   const selected=await evaluate(`(()=>{const row=document.querySelector('[data-sidebar-id="${taskId}"]');if(!row)return false;row.click();return true;})()`);
   if(selected){await new Promise(r=>setTimeout(r,250));await clickButton('流程观察');opened=await evaluate('!!document.querySelector(".flow-observation")');}
  }
  if(opened&&!observedActive){observedActive=await evaluate('document.querySelectorAll("[data-flow-active]").length>0');if(observedActive)await shot('running');}
  if(['completed','failed','cancelled','blocked','paused','awaiting_clarification','awaiting_approval','awaiting_next_round'].includes(t.status))break;
  await new Promise(r=>setTimeout(r,1000));
 }
 const task=await app.call('getTask',taskId),events=await app.call('getTaskEvents',taskId);
 const workbench=projectGoalDrivenWorkbench({workId:taskId,originalRequest:task.userPrompt,events,status:task.status,summary:task.summary});
 const view=projectFlowObservation(task,events,workbench);
 check('新任务完成',task.status==='completed',task.status);
 check('运行中面板显示真实调用',observedActive);
 check('单一原选源且没有额外协作调用',events.filter(e=>e.type==='task.model.call.started').every(e=>e.participantId===config.leadAgentId&&['goal_analysis','planning','plan_repair'].includes(e.purpose)));
 check('完成后当前动作停止',view.active.length===0&&view.stopped);
 check('有阶段证据验证和决策',view.stages.length>0&&view.reports.length>0&&view.decision!==null);
 check('交付文件可观察',view.files.some(f=>f.path.endsWith('value.mjs')));
 let independent='';
 try { independent=execFileSync(process.execPath,['value.test.mjs'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}); } catch(error) { independent=String(error.stderr??error); }
 check('独立重跑测试成功',independent.includes('value test passed'));
 await evaluate(`document.querySelector('[data-sidebar-id="${taskId}"]')?.click()`);
 await new Promise(r=>setTimeout(r,250));
 if(!await evaluate('!!document.querySelector(".flow-observation")'))await clickButton('流程观察');
 const ui=await evaluate(`(()=>{const p=document.querySelector('.flow-observation');return {taskId:p?.dataset.taskId,text:p?.textContent,active:p?.querySelectorAll('[data-flow-active]').length,overlay:!!document.querySelector('vite-error-overlay')};})()`);
 check('真实面板计数与原始事件一致',ui.text?.includes(`${view.counts.models} 次模型调用 · ${view.counts.tools} 次工具执行 · ${view.counts.events} 条原始事件`),view.counts);
 check('面板无报错和完成残留',!ui.overlay&&ui.active===0&&ui.taskId===taskId);
 await shot('completed');
 const position=await evaluate('document.querySelector(".scroll.is-session")?.scrollTop ?? null');
 await clickButton('关闭');await clickButton('流程观察');
 const after=await evaluate('document.querySelector(".scroll.is-session")?.scrollTop ?? null');
 check('面板开关不改变主会话阅读位置',position===after,{position,after});
 await evaluate('document.querySelector("[data-flow-event]")?.click()');
 const inspected=await evaluate('document.querySelector(".flow-event-inspector")?.textContent ?? ""');
 check('事件详情保留任务与原始关联',inspected.includes(taskId)&&inspected.includes('run'));
 await clickButton('定位到输出页');await new Promise(r=>setTimeout(r,200));
 check('定位到输出页原始详情',await evaluate('!!document.querySelector(".wb-inspector .event-inspector")'));
 await clickButton('流程观察');
 await app.cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
 await app.cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
 check('Escape 关闭并返回入口焦点',await evaluate('!document.querySelector(".flow-observation") && document.activeElement?.textContent === "流程观察"'));
 fs.writeFileSync(path.join(dir,'live-events.json'),JSON.stringify(events,null,2));
 fs.writeFileSync(path.join(dir,'live-result.json'),JSON.stringify({taskId,source:config.leadAgentId,status:task.status,counts:view.counts,checks,independent,defaultDataDirectory:true},null,2));
 fs.copyFileSync(path.join(root,'value.mjs'),path.join(dir,'delivered-math.mjs'));
 if(checks.every(c=>c.ok)){
  await app.call('deleteTask',taskId);const removed=!(await app.call('getTask',taskId));
  if(removed)fs.rmSync(root,{recursive:true,force:true});
  fs.writeFileSync(path.join(dir,'cleanup.json'),JSON.stringify({taskId,taskRemoved:removed,fixtureRemoved:!fs.existsSync(root)},null,2));
 }else process.exitCode=1;
} catch(error){fs.writeFileSync(path.join(dir,'failure.json'),JSON.stringify({taskId,root,error:String(error),checks},null,2));throw error;}finally{app.close();}
