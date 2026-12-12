import { z } from 'zod';
import { PROTOCOL, TOOL_NAMES } from './contracts';

/**
 * Input validation for every IPC entry point and for data coming back from the
 * runtime process. Main process validates before acting; the runtime validates
 * again before executing. Same schemas, two independent checks.
 */

const presetEnum = z.enum(['read-only', 'workspace-write', 'danger-full-access']);

export const SubmitPromptSchema = z
  .object({
    prompt: z.string().min(1).max(20_000),
    permissionPreset: presetEnum,
    workspaceRoot: z.string().min(1).max(2000).optional(),
    /** V4 M1-2：挂到既有目标下新建任务；不传就是「一任务一目标 v1」。 */
    goalId: z.string().min(1).max(120).optional(),
    /** E2：本次任务显式选用的已导入技能 id。 */
    skillIds: z.array(z.string().min(1).max(120)).max(20).optional()
  })
  .strict();

export const ApprovePlanSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    roundId: z.string().min(1).max(80),
    planId: z.string().min(1).max(80),
    approved: z.literal(true)
  })
  .strict();

/**
 * 追加任务预算（V4 P1 M3-3）。
 *
 * 边界上只收正整数：0 / 负数 / 小数直接拒，不等到 `normalizeTaskBudget` 悄悄回落默认——
 * 用户在输入框里填错必须当场看见，否则他会以为预算已经加过了。
 * 至少要指一条维度：一条都不给的调用什么都没改，却要发一条「预算已更新」，那是假事件。
 */
export const SetTaskBudgetSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    maxRounds: z.number().int().positive().max(10_000).optional(),
    maxModelCalls: z.number().int().positive().max(100_000).optional(),
  })
  .strict()
  .refine(
    value =>
      value.maxRounds !== undefined ||
      value.maxModelCalls !== undefined,
    { message: '至少指出一条预算维度' }
  );

/**
 * 换手段再来一轮（V4 P1 M3-4b）。
 *
 * 指令必须有实际内容：空白串照样能开一轮，只是把一轮真金白银的模型调用烧在
 * 「用户说了个空格」上。长度封顶同澄清回答，超出的应当拆开说。
 */
export const ContinueTaskRoundSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    instruction: z.string().trim().min(1, '要说什么做法不对、想换成什么，不能空着').max(2000)
  })
  .strict();

/**
 * 任务中途手动换源。
 *
 * 只接受一个明确来源；来源是否存在、是否可用、是否能执行工程工具由主进程在
 * 解析后核对，schemas 不放这些业务判断。reason 是可选的用户说明，不是模型的
 * 换源申请。
 */
export const SwitchTaskSourceSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    source: z
      .object({
        kind: z.enum(['web', 'cli', 'cloud', 'local']),
        id: z.string().min(1).max(200),
        label: z.string().max(120).optional()
      })
      .strict(),
    reason: z.string().trim().max(200).optional()
  })
  .strict();

/**
 * 停住的任务：用户写出自己的下一步处理方案。
 *
 * 和 `ContinueTaskRoundSchema` 一样必须有实际内容；区别是它允许从 paused /
 * interrupted / budget_exhausted / blocked 重新规划，而不是只认「待确认交付」。
 */
export const ResumeTaskWithInstructionSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    instruction: z.string().trim().min(1, '请先写出希望采用的下一步方案').max(2000)
  })
  .strict();

/**
 * 无人值守续轮开关（V4 P1 M3-4c）。
 *
 * 只收布尔：字符串 "false" 在界面上会显示成「已打开」，而代码里 `"false" !== false` 为真——
 * 这类「看着开了其实没开」的开关比没有开关更糟。
 */
export const SetTaskAutoContinueSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    autoContinue: z.boolean()
  })
  .strict();

export const RejectPlanSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    planId: z.string().min(1).max(80),
    reason: z.string().max(500).optional()
  })
  .strict();

/** V3 U3：写回单条评审问题的处理决定。 */
export const ReviewDispositionSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    issueId: z.string().min(1).max(240),
    disposition: z.enum(['accepted', 'rejected', 'deferred', 'pending']),
    reason: z.string().max(1000),
    roundId: z.string().min(1).max(80).optional()
  })
  .strict();

export const AnswerStepQuestionSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    stepId: z.string().min(1).max(200),
    answer: z.string().max(2000).optional(),
    cancelled: z.boolean().optional()
  })
  .strict()
  .refine(value => value.cancelled === true || (value.answer ?? '').trim().length > 0, {
    message: '要么给出回答，要么明确取消'
  });

export const ApproveStepSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    stepId: z.string().min(1).max(200),
    /** 「这一步之后同类别再问」——把逐次审批从惩罚变成一次性授权。 */
    remember: z.boolean().optional()
  })
  .strict();

export const RejectStepSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    stepId: z.string().min(1).max(200),
    reason: z.string().max(500).optional()
  })
  .strict();

export const TaskIdSchema = z.string().min(1).max(80);

export const ClarificationAnswerSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    answer: z.string().min(1).max(10_000)
  })
  .strict();

export const StepResultSchema = z
  .object({
    stepId: z.string().min(1).max(200),
    tool: z.enum(TOOL_NAMES),
    status: z.enum(['completed', 'failed', 'skipped']),
    verified: z.boolean(),
    result: z.unknown().optional(),
    /** 这一步实际用的参数；contracts.StepResult 一直带着它，schema 以前漏了。 */
    args: z.unknown().optional(),
    error: z.string().max(2000).optional(),
    durationMs: z.number().int().min(0),
    /**
     * 检查点续跑（M2-2）：这一步本轮没跑，是从上一轮执行复用来的。
     * `contracts.StepResult` 有这个字段，schema 漏了就会把整份续跑报告判成无效
     * （报「执行报告无效：unrecognized_keys reusedFrom」），恢复直接失败——2026-11-28 真机命中。
     * `checkpointId` 允许空串：老检查点没有 id 时 Runtime 补的就是空串。
     */
    reusedFrom: z
      .object({
        checkpointId: z.string().max(200),
        executedAt: z.number().int().min(0)
      })
      .strict()
      .optional()
  })
  .strict();

export const ExecutionReportSchema = z
  .object({
    protocol: z.literal(PROTOCOL),
    type: z.literal('execution_report'),
    taskId: z.string().min(1).max(80),
    roundId: z.string().max(80),
    planId: z.string().max(80),
    status: z.enum(['completed', 'partial', 'failed', 'cancelled']),
    results: z.array(StepResultSchema).max(30),
    errors: z
      .array(
        z
          .object({
            stepId: z.string().max(200).optional(),
            code: z.string().min(1).max(60),
            message: z.string().max(2000)
          })
          .strict()
      )
      .max(30),
    nextAction: z.enum(['continue', 'complete', 'retry', 'stop']),
    createdAt: z.number().int().positive(),
    // 可选：老报告没有账本，不能因此解析失败。
    evidence: z
      .object({
        refs: z
          .array(
            z.discriminatedUnion('kind', [
              z
                .object({
                  kind: z.literal('file'),
                  path: z.string().min(1).max(4000),
                  line: z.number().int().min(1).optional(),
                  sha256: z.string().max(128).optional(),
                  lines: z.number().int().min(0).optional()
                })
                .strict(),
              z
                .object({
                  kind: z.literal('command'),
                  command: z.string().min(1).max(4000),
                  exitCode: z.number().int().nullable(),
                  at: z.number().int().positive(),
                  timedOut: z.boolean().optional(),
                  background: z.boolean().optional()
                })
                .strict(),
              z
                .object({
                  kind: z.literal('url'),
                  url: z.string().min(1).max(4000),
                  fetchedAt: z.number().int().positive()
                })
                .strict()
            ])
          )
          .max(60),
        primaryFamily: z.string().max(40).optional()
      })
      .strict()
      .optional(),
    // Runtime 的执行验收信息；老报告没有，不能因此失败。
    verification: z
      .object({
        verified: z.boolean(),
        /** 更严格的完成口径；老报告没有这个字段。 */
        fullyVerified: z.boolean().optional(),
        reasons: z.array(z.string().max(2000)).max(50),
        changedFiles: z.number().int().min(0),
        changedPaths: z.array(z.string().max(4000)).max(200).optional(),
        artifactHashes: z.record(
          z.string().max(4000),
          z.string().regex(/^[a-f0-9]{64}$/i)
        ).optional(),
        // 阶段 B3：主进程用真实 git diff 统计填写的改动量；老报告没有，缺省即可。
        insertions: z.number().int().min(0).optional(),
        deletions: z.number().int().min(0).optional(),
        diffAvailable: z.boolean().optional(),
        // 阶段 1：逐文件明细与总数同源；老报告没有这两个字段，缺省即可。
        diffFiles: z.array(z.object({
          path: z.string().max(4000),
          insertions: z.number().int().min(0),
          deletions: z.number().int().min(0),
          binary: z.boolean().optional()
        }).strict()).max(200).optional(),
        diffFilesAvailable: z.boolean().optional(),
        checks: z
          .object({
            compile: z.object({ status: z.enum(['passed', 'failed', 'skipped']), exitCode: z.number().int().optional(), command: z.string().max(4000).optional(), cwd: z.string().max(4000).optional(), detail: z.string().max(2000).optional(), output: z.string().max(400).optional() }).strict(),
            // V1.3：真机运行这一项；老报告没有它，不能因此解析失败。
            run: z.object({ status: z.enum(['passed', 'failed', 'skipped']), exitCode: z.number().int().optional(), command: z.string().max(4000).optional(), cwd: z.string().max(4000).optional(), detail: z.string().max(2000).optional(), output: z.string().max(400).optional() }).strict().optional(),
            tests: z.object({ status: z.enum(['passed', 'failed', 'skipped']), exitCode: z.number().int().optional(), command: z.string().max(4000).optional(), cwd: z.string().max(4000).optional(), detail: z.string().max(2000).optional(), output: z.string().max(400).optional() }).strict(),
            // shell 诊断（go vet / eslint）会带 command/exitCode，与 compile/run/tests 对齐；
            // 缺这两项时 .strict() 会把整份 Runtime 报告判无效，任务卡死在「执行报告无效」。
            diagnostics: z.object({
              status: z.enum(['passed', 'failed', 'skipped']),
              errors: z.number().int().min(0),
              warnings: z.number().int().min(0),
              source: z.string().max(100).optional(),
              path: z.string().max(4000).optional(),
              detail: z.string().max(2000).optional(),
              command: z.string().max(4000).optional(),
              exitCode: z.number().int().optional()
            }).strict(),
            changedFiles: z.array(z.string().max(4000)).max(200)
          })
          .strict()
          .optional()
      })
      .strict()
      .optional()
  })
  .strict()
  .superRefine((report, ctx) => {
    // A run that produced results must be attributable to the plan that was
    // approved, otherwise its output cannot be trusted or reported back. A
    // failure that never got as far as executing has nothing to attribute, so
    // empty ids are allowed there — and only there.
    if (report.status === 'failed') return;
    if (report.roundId.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['roundId'], message: '非失败的报告必须携带 roundId' });
    }
    if (report.planId.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['planId'], message: '非失败的报告必须携带 planId' });
    }
  });

export type ValidatedExecutionReport = z.infer<typeof ExecutionReportSchema>;

/** 终端 IPC：只允许附加到已存在的会话，sessionId 来自任务事件，不接受路径。 */
export const TerminalSessionIdSchema = z.string().min(1).max(80);

export const TerminalWriteSchema = z
  .object({
    sessionId: TerminalSessionIdSchema,
    /** 一次按键输入；粘贴大段文本也走这里，上限 64 KB。 */
    data: z.string().max(65_536)
  })
  .strict();

export const TerminalResizeSchema = z
  .object({
    sessionId: TerminalSessionIdSchema,
    cols: z.number().int().min(20).max(400),
    rows: z.number().int().min(5).max(200)
  })
  .strict();

export const CliAgentToggleSchema = z
  .object({
    id: z.string().min(1).max(60),
    enabled: z.boolean()
  })
  .strict();

/** 设置页的 CLI 软件源；真正的取值校验在 cli-software-source.ts 里做。 */
export const CliAgentSoftwareSourceSchema = z
  .object({
    id: z.string().min(1).max(60),
    command: z.string().min(1).max(500).optional(),
    softwareSource: z
      .object({
        kind: z.enum(['manual', 'npm', 'brew', 'url']),
        value: z.string().max(300),
        endpoint: z.string().max(300).optional(),
        note: z.string().max(120).optional()
      })
      .strict()
  })
  .strict();

/** 任务级 Worktree：只认 taskId，不接受路径——路径由主进程自己记账。 */
export const WorktreeCommitSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    message: z.string().min(1).max(200)
  })
  .strict();

export const WorktreeRemoveSchema = z
  .object({
    taskId: z.string().min(1).max(80),
    force: z.boolean().optional()
  })
  .strict();
