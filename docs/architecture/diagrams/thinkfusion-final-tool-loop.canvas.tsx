import { useState, useHostTheme, Stack, Row, Grid, H1, H2, H3, Text, Button, Callout, Table, Divider } from 'cursor/canvas';

const loop = [
  {title:'模型提出下一动作',owner:'源适配器',input:'用户原话、上下文、真实历史结果和可用工具 schema。',action:'输出普通正文或原生 tool call；工具参数必须具体。应用不从普通正文猜命令。',result:'模型正文 / 工具调用意图；不接收模型指定的权限、taskId 或任务完成事实。'},
  {title:'校验并绑定身份',owner:'应用工具入口',input:'工具名、业务参数、用户执行档和所选源。',action:'校验工具能力与严格参数；绑定工作目录、task/run/call 身份和读文件版本。缺参数返回错误，不猜补。',result:'已校验的单次调用记录。身份、路径约束、预期 hash 都由应用负责。'},
  {title:'授权或等待',owner:'TaskGrant / 权限门',input:'调用内容、实际副作用、授权范围与审批策略。',action:'逐次或按风险审批；审批绑定准确参数。计划获批不等于任意命令获批。',result:'允许 / 拒绝 / 等待；批准或拒绝均可追溯，不回退整份计划协议。'},
  {title:'持久化后执行',owner:'Runtime',input:'已授权的调用及取消信号。',action:'先记录调用生命周期，再调用现有工具实现；输出 stdout/stderr、退出码、变化路径、版本和错误。',result:'真实工具事件与结果。运行时不向模型索取执行报告。'},
  {title:'结果回模型',owner:'会话执行循环',input:'准确关联 callId 的真实结果和已有上下文。',action:'模型决定继续、调查错误、提出新方案或回答。每个新调用重新校验授权；权限拒绝与取消不自动重试。',result:'下一次原生调用或面向用户的解释。模型没有工具调用只表示模型回合结束。'},
  {title:'应用核对收尾',owner:'证据与任务状态逻辑',input:'用户验收条件、真实文件变化、验证结果、未解决风险。',action:'依据证据决定交付、补证、等待或失败；不以模型说“完成”作为验收通过。补证按具体缺口执行，受预算和无进展门禁限制。',result:'应用持有的任务终态与交付文件并集；验收缺失如实可见。'}
];
const modes = [
  {name:'自动',text:'沿用现有意图判断和用户显式选择。普通问答直接回答；需工程分析或实施时进入对应权限范围，不先强制生成整份计划。'},
  {name:'只分析',text:'允许受控读取、搜索和解释；禁止业务文件写入与修改性命令。只读由工具能力与权限执行，不靠一句提示词。'},
  {name:'计划',text:'只读探索，形成会话计划或用户要求的 Markdown 计划。记录目标、范围、取舍和验收条件。计划文档写入只能限明确授权的位置；不能顺带实施。'},
  {name:'实施',text:'进入单次工具循环。任务可以从现有计划起步，也可以直接实施；计划是上下文和人审材料，不是必须逐行执行的机器脚本。'}
];
const sources = [
  {name:'云端 / 本地 API',text:'使用经过验证的原生 tool calling，通过 ThinkFusion 工具入口与 Runtime 执行。能力不支持或返回非法参数时明确报错，不让模型重写整份协议、不借其他源。'},
  {name:'CLI',text:'先确定执行归属。支持应用工具代理时进入统一工具入口；CLI 自行执行时，必须有真实的逐次授权/取消/结果回传接口，单独标注委托执行边界。禁止应用再执行一次同一调用。没有这些接口就不能宣称完整 TaskGrant 保障。'},
  {name:'网页',text:'保留现有工程回答者边界，接收用户问题与事实数据。没有可授权的工具接口时保持回答/分析能力，不注入控制协议，不伪装成模型 API 执行源。'},
  {name:'MCP',text:'未来 MCP 工具是同一工具入口下的适配器；服务端返回结果和能力约束。MCP 不接管 Goal、任务状态、执行决策、证据和检查点，不再建立一套 Agent Engine。'}
];
export default function Architecture() {
 const theme=useHostTheme();
 const [step,setStep]=useState(0),[mode,setMode]=useState(0),[source,setSource]=useState(0);
 return <Stack gap={24} style={{padding:24,maxWidth:1120,margin:'0 auto',color:theme.text.primary}}>
  <Stack gap={8}><Text size="small" tone="secondary">ThinkFusion · 目标架构与强制标准 · 2026-12-03</Text><H1>单次工具循环作为唯一工程执行控制面</H1><Text>模型理解目标并提出动作；应用校验授权；Runtime 执行；真实事件形成进度、证据与交付。</Text><Callout tone="info" title="这是目标态设计，不是已实现声明">删除模型生成、解析、修补整份执行协议的旧链路。不保留生产 fallback；旧任务历史仅可只读追溯。现有代码尚未完成这一替换。</Callout></Stack>
  <Grid columns="minmax(0, 2fr) minmax(240px, 1fr)" gap={24}>
   <section><H2>一个事实链，三层职责</H2><Table headers={['层','负责内容','不拥有的权力']} rows={[
    ['意图','用户目标、分析、可选人审计划、todo','不能用计划文本直接授权工具或宣告验证通过'],
    ['执行','会话工具循环 → 校验/授权 → Runtime → 结果回模型','不要求模型填整份 AgentPlan 或系统身份'],
    ['可观测','真实事件 → 流、阶段、工具、证据、交付、流程观察','不从事后摘要补造执行过程']
   ]}/></section>
   <section><H2>必须保留</H2><Text>用户选源和执行档边界；TaskGrant 与审批；完整 reasoning/正文/工具输出；真实验证；全轮交付并集；暂停取消；长任务上下文与检查点。</Text><Text tone="secondary" size="small">模型回答是来源明确的数据。任务状态由应用持有；执行事实由工具结果和持久化事件支撑。</Text></section>
  </Grid>
  <section><H2>执行环：点击节点查看责任边界</H2><Row gap={8} wrap>{loop.map((node,index)=><Button key={node.title} variant={step===index?'primary':'secondary'} onClick={()=>setStep(index)}>{index+1}. {node.title}</Button>)}</Row><div style={{marginTop:16,padding:18,background:theme.fill.tertiary,borderLeft:`3px solid ${theme.accent.primary}`}}><H3>{loop[step].title} · {loop[step].owner}</H3><Text><b>输入：</b>{loop[step].input}</Text><Text><b>处理：</b>{loop[step].action}</Text><Text><b>输出：</b>{loop[step].result}</Text></div><Text size="small" tone="secondary">循环回到模型，直到任务可收尾或需要停止；不是先编码未来 30 步。原子单位是单次工具调用，不禁止以后对已授权、独立的只读调用做安全并行。</Text></section>
  <Grid columns={2} gap={24}>
   <section><H2>四种用户意图</H2><Row gap={6} wrap>{modes.map((item,index)=><Button key={item.name} variant={mode===index?'primary':'ghost'} onClick={()=>setMode(index)}>{item.name}</Button>)}</Row><Text>{modes[mode].text}</Text></section>
   <section><H2>多源统一契约，保留能力差异</H2><Row gap={6} wrap>{sources.map((item,index)=><Button key={item.name} variant={source===index?'primary':'ghost'} onClick={()=>setSource(index)}>{item.name}</Button>)}</Row><Text>{sources[source].text}</Text></section>
  </Grid>
  <Divider/>
  <section><H2>协议标准：禁止模型编写控制面，保留工具接口</H2><Table headers={['禁止','允许且必须校验']} rows={[
   ['整份 desktop-agent/v1 或换名后的执行步骤契约','原生 tool call：工具名 + 准确业务参数'],
   ['模型提供权威 taskId / roundId / 授权 / hash / verified 等系统事实','应用生成的调用身份、授权、路径规范化和版本绑定'],
   ['要求模型重写、解释或修补执行协议；静默回旧链','参数错误只针对本次调用反馈；拒绝与取消有明确停止语义'],
   ['从普通正文猜出命令并自动执行；由另一模型编译整份计划当终态','模型自然语言分析/计划；工具入口显式、有类型、有授权'],
   ['模型或工具伪造执行报告、测试通过、最终交付','工具返回领域结果，应用归集真实验证与报告']
  ]}/><Text tone="secondary" size="small">本标准不禁止 JSON 本身。工具参数、内部 IPC 与持久化数据仍需要机器契约；它们不能转嫁为模型书写的应用控制协议。</Text></section>
  <section><H2>恢复与可观测是核心，不是附加 UI</H2><Grid columns={2} gap={24}><div><H3>记录真实生命周期</H3><Text>提出调用、校验、等待审批、批准/拒绝、开始、输出、结果、取消与未知状态。记录实际模型调用来源与用途；每一项保留 task/run/round/step/call/sequence 关联。</Text><Text>计划视图展示人的计划或明确标注的事件派生视图；二者不能互相冒充。交付由所有真实调用与报告累计，不能只看最后一轮。</Text></div><div><H3>恢复不等于重新执行</H3><Text>检查点保存源身份、上下文、已完成调用、待处理调用、授权引用和证据。重启先核对副作用，成功写入不自动重放；无法确认时标未知并停止相关操作。</Text><Text>取消终止实际子进程并等待收敛；尚未退出或无法回收时如实显示。不能先显示取消完成，再允许后台继续写文件。</Text></div></Grid></section>
  <section><H2>方案取舍</H2><Table headers={['方案','成本 / 风险','最终判断']} rows={[
   ['维持模型整份协议','改动低；继续消耗在格式、未来参数、报告与修复上','拒绝'],
   ['应用编译整份 AgentPlan 再批跑','迁移中可降低格式负担；仍是批量控制面，反馈滞后','不作为终局，不保留旧链 fallback'],
   ['应用持有单次工具循环，复用现有权限与 Runtime','改动较大；需验证源能力、审批、取消与恢复边界','推荐：目标唯一执行控制面']
  ]}/></section>
  <section><H2>迁移验收闸门</H2><Table headers={['阶段','交付','必须证明']} rows={[
   ['1. 定义并落实标准','工程规则、模型边界、源码入口清单、删除范围','不存在换名绕过或允许继续执行的旧链例外'],
   ['2. 替换执行控制面','原生调用适配、统一授权入口、Runtime 单次执行','读 → 改 → 测试 → 真实交付；拒绝/取消/错误不会被绕过'],
   ['3. 接入四模式与长任务','人审计划、循环上下文、恢复与证据累计','不依赖整份计划控制；重启不重复产生写副作用'],
   ['4. 删除旧链并切换生产','删除旧提示词、模型协议解析/修复、模型报告路径与旧执行入口','所有生产入口不能触发旧模型协议；旧任务只读，不能从旧计划续跑']
  ]}/><Text>每项独立 worktree、回归、默认数据目录真机、中文提交与合并；不以单元测试替代实际执行证据。生产切换不得先上线缺少授权或可观测的新环。</Text></section>
  <section><H2>参考与差异</H2><Text>本地 DSH 841f76d3：agent-loop 消费 tool-call 并调用工具执行服务；plan-mode 将计划评审与 sandbox/approval 分开。OpenCode 484289a4：接收 tool-call，经执行入口发布结果；Plan agent 以权限限制探索和计划产物写入。</Text><Text>“模型边想边调”描述的是模型连续决定下一动作；真正执行工具的仍是宿主程序。DSH 可支持工具批次，单次调用是原子，不应理解为永远只能串行。</Text><Text>ThinkFusion 借鉴执行单元和结果回传方式，保留自己的权限、选源和审计要求。两者存在模式提示词实现，不能照搬进入 ThinkFusion；这里的模式边界由工具能力、用户选择与权限落实。</Text><Text size="small" tone="secondary">依据：本地克隆快照与 ThinkFusion main@18d1892。不是对网络上最新版本的声明，也没有声称上述目标态已实现。</Text></section>
 </Stack>;
}
