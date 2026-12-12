import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {openApp} from './lib/live-harness.mjs';
import {fromAgentEvent,activityDescription} from '../out-test/shared/observability.js';
const dir=path.resolve('../docs/delivery/verification/evidence/stage-trace-20261203');
fs.mkdirSync(dir,{recursive:true});
const root=fs.mkdtempSync(path.join(os.tmpdir(),'tf-stage-trace-'));
fs.writeFileSync(path.join(root,'value.mjs'),"export const value = 'BROKEN';\n");
fs.writeFileSync(path.join(root,'value.test.mjs'),"import assert from 'node:assert/strict';\nimport {value} from './value.mjs';\nassert.equal(value,'READY');\nconsole.log('READY test passed');\n");
const app=await openApp();
let taskId,events=[],result;
try {
 const config=await app.call('getExecutionDefaults');
 if(config.leadAgentId!=='cli:qoder'||config.collaborationProfile!=='single-model'||config.selectedCliAgents?.length!==1||config.selectedCliAgents[0]!=='cli:qoder')throw Error('当前源或策略已变，停止，不改配置不换源');
 const task=await app.call('submitPrompt',{prompt:'修复 value.mjs：导出的 value 应为 READY。只修改 value.mjs，保留 value.test.mjs 不变。修改后执行 node --check value.mjs 和 node value.test.mjs，报告实际结果与交付文件。',workspaceRoot:root,permissionPreset:'danger-full-access'});
 taskId=task.taskId;
 console.log(JSON.stringify({taskId,root,source:config.leadAgentId}));
 const deadline=Date.now()+240000;
 let last;
 while(Date.now()<deadline){
  const current=await app.call('getTask',taskId);
  if(current.status!==last){last=current.status;console.log(JSON.stringify({status:last}));}
  if(['completed','failed','cancelled','blocked','paused','awaiting_clarification','awaiting_approval','awaiting_next_round','report_pending'].includes(last)){
    if(last==='report_pending'){await new Promise(r=>setTimeout(r,1200));continue;}
    break;
  }
  await new Promise(r=>setTimeout(r,1200));
 }
 const final=await app.call('getTask',taskId);events=await app.call('getTaskEvents',taskId);
 const calls=events.filter(e=>e.type==='task.model.call.started');
 const stages=events.filter(e=>e.type.startsWith('cycle.stage.'));
 const goal=stages.filter(e=>e.stage==='GOAL_REASONING');
 const planningStart=events.findIndex(e=>e.type==='cycle.stage.started'&&e.stage==='PLANNING');
 const planningCall=events.findIndex(e=>e.type==='task.model.call.started'&&e.purpose==='planning');
 const checks={completed:final.status==='completed',goalOnce:goal.filter(e=>e.type==='cycle.stage.started').length===1&&goal.filter(e=>e.type==='cycle.stage.completed').length===1,analysisSkipped:stages.some(e=>e.stage==='ANALYSIS'&&e.type==='cycle.stage.skipped'&&e.reason),planningBeforeCall:planningStart>=0&&planningStart<planningCall,sameSource:calls.length>0&&calls.every(e=>e.participantId==='cli:qoder'),noCollaboration:calls.every(e=>['goal_analysis','planning'].includes(e.purpose)),realWrite:fs.readFileSync(path.join(root,'value.mjs'),'utf8').includes('READY'),decision:events.some(e=>e.type==='cycle.decision.created'),rulesReview:events.some(e=>e.type==='review.ready'&&e.backend==='rules'),debateSkipped:events.some(e=>e.type==='plan.debated'&&e.debate.status==='skipped')};
 try{execFileSync(process.execPath,['--check','value.mjs'],{cwd:root});execFileSync(process.execPath,['value.test.mjs'],{cwd:root});checks.independentTest=true;}catch{checks.independentTest=false;}
 const delivery=events.findLast(e=>e.type==='task.completed');
 result={taskId,status:final.status,root,checks,calls:calls.map(e=>({purpose:e.purpose,participantId:e.participantId,callId:e.callId})),stages,delivery,toolExecutions:events.filter(e=>e.type==='step.started').length,source:config.leadAgentId,defaultDataDirectory:true};
 console.log(JSON.stringify(result,null,2));
 fs.writeFileSync(path.join(dir,'live-events.json'),JSON.stringify(events,null,2));
 fs.writeFileSync(path.join(dir,'live-result.json'),JSON.stringify(result,null,2));
 fs.writeFileSync(path.join(dir,'projection.json'),JSON.stringify(events.map(fromAgentEvent).filter(Boolean).map(e=>({eventId:e.eventId,type:e.payload.type,actor:e.actor.label,phase:e.phase,description:activityDescription(e)})),null,2));
 fs.copyFileSync(path.join(root,'value.mjs'),path.join(dir,'delivered-value.mjs'));
 if(!Object.values(checks).every(Boolean))process.exitCode=1;
 else if(process.env.KEEP_LIVE_PROBE !== '1') {
   await app.call('deleteTask',taskId);
   const removed = !(await app.call('getTask',taskId));
   if (!removed) throw Error('临时验收任务没有清理成功，保留夹具');
   fs.rmSync(root,{recursive:true,force:true});
   fs.writeFileSync(path.join(dir,'cleanup.json'),JSON.stringify({taskId,taskRemoved:removed,fixtureRemoved:!fs.existsSync(root)},null,2));
 }
}finally{app.close();}
