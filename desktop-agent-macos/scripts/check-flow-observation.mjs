import assert from 'node:assert/strict';
import test from 'node:test';
import { projectFlowObservation } from '../out-test/shared/flow-observation.js';
const task = { taskId:'t', title:'任务', status:'planning', currentRoundId:'r' };
const e = (type, props={}) => ({type, taskId:'t', at:1, ...props});
const call = (type, props={}) => e(type,{roundId:'r',callId:'c',purpose:'planning',modelId:'cli:qoder',...props});

test('真实调用与阶段分开，快照和衔接不增加工具次数',()=>{
 const v=projectFlowObservation(task,[call('task.model.call.started'),e('cycle.stage.started',{stage:'PLANNING',cycleId:'cy',eventId:'s'}),e('execution.bridge'),e('cycle.subtask.snapshot')]);
 assert.equal(v.counts.models,1);assert.equal(v.counts.tools,0);assert.equal(v.active.length,1);assert.equal(v.currentStage,'规划');assert.equal(v.stages.length,1);assert.equal(v.next,null);
});
test('结束暂停等待时不继续显示模型运行，不伪造调用结束',()=>{
 for(const status of ['completed','failed','cancelled','paused','interrupted','awaiting_approval','awaiting_next_round']){
  const v=projectFlowObservation({...task,status},[call('task.model.call.started')]);
  assert.equal(v.active.length,0);assert.equal(v.warnings.length,1);assert.equal(v.events.length,1);
 }
});
test('乱序重放按 sequence 排序，去重且隔离其他任务',()=>{
 const events=[call('task.model.call.finished',{sequence:2,eventId:'end'}),call('task.model.call.started',{sequence:1,eventId:'start'}),e('task.completed',{taskId:'other'})];
 const v=projectFlowObservation(task,[...events,events[1]]);assert.equal(v.active.length,0);assert.equal(v.counts.models,1);assert.equal(v.counts.events,2);
});
test('同 stepId 跨轮分别计数和收尾',()=>{
 const v=projectFlowObservation(task,[e('step.started',{roundId:'r1',stepId:'s',eventId:'1'}),e('step.completed',{roundId:'r1',stepId:'s',eventId:'2'}),e('step.started',{roundId:'r2',stepId:'s',eventId:'3'})]);
 assert.equal(v.counts.tools,2);assert.equal(v.active.length,1);assert.equal(v.active[0].roundId,'r2');
});
test('目标分析开始早于 roundId 分配仍能匹配，历史重复完成明确提示',()=>{
 const events=[e('cycle.stage.started',{cycleId:'cy',stage:'GOAL_REASONING',eventId:'1'}),e('cycle.stage.completed',{cycleId:'cy',stage:'GOAL_REASONING',roundId:'r',eventId:'2'}),e('cycle.stage.completed',{cycleId:'cy',stage:'GOAL_REASONING',roundId:'r',eventId:'3'}),e('cycle.stage.skipped',{cycleId:'cy',stage:'ANALYSIS',reason:'未单独执行',eventId:'4'})];
 const v=projectFlowObservation({...task,status:'completed'},events);assert.equal(v.stages.length,4);assert.equal(v.warnings.length,1);assert.match(v.warnings[0].text,/未找到对应开始/);assert.equal(v.stages[3].reason,'未单独执行');
});
test('多轮交付取报告并集，旧报告不补验证通过',()=>{
 const v=projectFlowObservation(task,[e('report.ready',{eventId:'1',report:{results:[],verification:{changedPaths:['a.js']}}}),e('report.ready',{eventId:'2',report:{results:[]}})]);
 assert.ok(v.files.some(x=>x.path==='a.js'));assert.equal(v.reports.length,2);assert.equal(v.reports[1].report.verification,undefined);
});
test('旧轮决策不能冒充当前轮下一步',()=>{
 const v=projectFlowObservation(task,[e('cycle.decision.created',{roundId:'old',nextAction:'finish_completed',reason:'旧轮完成'})]);
 assert.equal(v.next,null);assert.equal(v.decision.value.reason,'旧轮完成');assert.equal(projectFlowObservation(task,[]).criteria.length,0);
});

test('面板复用原始事件详情，输出定位不受流式合并影响',async()=>{
 const {readFileSync}=await import('node:fs');
 const app=readFileSync(new URL('../src/renderer/src/App.tsx',import.meta.url),'utf8');
 assert.match(app,/events\.map\(fromAgentEvent\)\.find/);
 const panel=readFileSync(new URL('../src/renderer/src/components/engineering/FlowObservationPanel.tsx',import.meta.url),'utf8');
 assert.match(panel,/<EventInspector event=\{selected\}/);assert.match(panel,/onLocate\(selected\.eventId\)/);
 assert.doesNotMatch(panel,/setInterval|setTimeout|agentAPI|\.focus\(/);
});

test('验收标准必须关联本任务当前记录，过期或其他任务不借用',()=>{
 const wb={workId:'t',goal:{criteria:[{criterionId:'a',description:'实际标准',status:'MET',evidenceRefs:['x']} ]}};
 assert.equal(projectFlowObservation(task,[],wb).criteria.length,0);
 const updated=e('goal.contract.updated',{eventId:'1',sequence:1});
 assert.equal(projectFlowObservation(task,[updated],wb).criteria.length,1);
 assert.equal(projectFlowObservation(task,[updated],{...wb,workId:'other'}).criteria.length,0);
 assert.equal(projectFlowObservation(task,[updated,e('goal.contract.stale',{eventId:'2',sequence:2})],wb).criteria.length,0);
});

// FV-04：流程观察与主会话/结果面板共用同一份结论、验收、缺口与目标物。
const acceptance = {
  verdict: 'needs_evidence',
  conditions: [{ id: 'check:tests', label: '测试', status: 'stale', evidenceRefs: ['report:r1'] }],
  unmet: [{ id: 'check:tests', label: '测试', status: 'stale' }],
  stopReason: '测试证据发生在最后一次修改之前',
  evidenceVersion: 'r1:2',
  evaluatedAt: 4,
  source: 'current'
};

test('终态流程观察带出结论投影：验收、缺口、停止原因与目标物同源',()=>{
 const events=[
   e('report.ready',{roundId:'r',eventId:'rep',report:{results:[],verification:{verified:false,changedPaths:['a.ts']}}}),
   e('task.completed',{eventId:'done',roundId:'r',summary:'交付完成',acceptance})
 ];
 const v=projectFlowObservation({...task,status:'completed'},events);
 assert.ok(v.conclusion,'终态必须有结论');
 assert.equal(v.acceptance.verdict,'needs_evidence');
 assert.equal(v.conclusion.acceptanceText,'待补证/待确认（测试）');
 assert.deepEqual(v.gaps.map(g=>g.id),['check:tests']);
 assert.match(v.stopReason,/最后一次修改之前/);
 assert.ok(v.deliverables.includes('a.ts'));
});

test('任务未结算不生成结论，但仍列出已记录的验证报告与文件',()=>{
 const v=projectFlowObservation({...task,status:'verifying'},[
   call('task.model.call.started',{eventId:'s'}),call('task.model.call.finished',{eventId:'f'}),
   e('report.ready',{roundId:'r',eventId:'rep',report:{results:[],verification:{changedPaths:['a.ts']}}})
 ]);
 assert.equal(v.conclusion,null);
 assert.equal(v.status,'正在验证');
 assert.equal(v.active.length,0,'模型调用已结束，不再显示为正在思考');
 assert.deepEqual(v.deliverables,['a.ts']);
});

test('删除的目标物不再出现在当前目标物，删除事实随结论保留',()=>{
 const mkReport=(roundId,results,paths)=>({results,verification:{verified:true,fullyVerified:true,changedPaths:paths}});
 const v=projectFlowObservation({...task,status:'completed'},[
   e('report.ready',{roundId:'r1',eventId:'r1',report:mkReport('r1',[
     {tool:'fs.writeFile',status:'completed',args:{path:'keep.txt'},result:{path:'keep.txt',sha256:'a'}},
     {tool:'fs.writeFile',status:'completed',args:{path:'old.txt'},result:{path:'old.txt',sha256:'b'}}
   ],['keep.txt','old.txt'])}),
   e('report.ready',{roundId:'r2',eventId:'r2',report:mkReport('r2',[
     {tool:'fs.remove',status:'completed',args:{path:'old.txt'},result:{path:'old.txt'}}
   ],['old.txt'])})
 ]);
 assert.equal(v.conclusion!==null,true);
 assert.ok(v.deliverables.includes('keep.txt'));
 assert.equal(v.deliverables.includes('old.txt'),false,'删除的文件不能冒充当前目标物');
});

test('流程观察面板真的渲染同一份结论与缺口',async()=>{
 const {readFileSync}=await import('node:fs');
 const panel=readFileSync(new URL('../src/renderer/src/components/engineering/FlowObservationPanel.tsx',import.meta.url),'utf8');
 assert.match(panel,/view\.conclusion/);
 assert.match(panel,/view\.gaps\.map/);
 assert.match(panel,/view\.stopReason/);
 assert.match(panel,/view\.deliverables/);
 assert.doesNotMatch(panel,/evaluateAcceptance|decideCycleAction/);
});
