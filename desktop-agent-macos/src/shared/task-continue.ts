import type { AgentTask, ExecutionReport, StepResult } from './contracts';
import type { CriterionStatus, GoalContractFit } from './goal-contract';

/**
 * 「换手段再来一轮」（V4 P1 M3-4b）。
 *
 * 存在的理由：GDC 判 `stop_and_wait` 时状态留在 `report_pending`，那里的三个按钮里
 * 「继续修复」先过 `verificationIsComplete`——验证四类检查全过、但目标仍有未满足标准时，
 * 它当场抛「这一轮已经完成全部检查，不需要继续修复」，另两个出口都是收尾。也就是说
 * 「按人说的换个做法再来」这条最常用的人工介入，在界面上根本没有入口。
 *
 * 这里只放**判定与清单**，不开轮次：开轮次要过预算门禁（M3-3 的单一读点），那是主进程的事。
 */

/**
 * 允许用户要求再来一轮的状态。
 *
 * `report_pending`：判定停在待确认（或人自己选了停下等），三个收尾按钮之外要有「再来一轮」。
 * `awaiting_next_round`：M3-4c 关掉自动续轮后的落点——判定已给出「该开下一轮」，等人点。
 *
 * 只列这两个：`paused` / `interrupted` / `blocked` / `budget_exhausted` 本来各自已有出口
 * （「继续任务」「追加并继续」），把同一颗按钮摊到七个状态上等于没有出口约束；而
 * `planning` / `executing` 正在跑，这时候插一轮只会两条线抢同一个工作区。
 */
/**
 * 可以要求再开一轮的状态。
 *
 * `completed` / `failed` 也在这里：任务结束后用户仍可以追加聊天，在同一任务
 * 里继续（2026-12-16 用户裁决）。`cancelled` 不在此列：取消是明确的停止。
 */
export const CONTINUE_ROUND_STATUSES: readonly AgentTask['status'][] = [
  'report_pending',
  'awaiting_next_round',
  'completed',
  'failed'
];

export function isContinueRoundAllowed(status: AgentTask['status']): boolean {
  return CONTINUE_ROUND_STATUSES.includes(status);
}

/**
 * 任务页主输入框按当前任务状态该怎么走。
 *
 * 原来错在哪：主输入框只判断「这条会话有没有 taskId」，有任务就继续往下走
 * `submitConversation`，于是同一个任务里再写一句就凭空多出一个新任务。
 * 任务自己的继续/恢复入口其实都在（`continueWithUserInstruction` /
 * `resumeWithInstruction`），只是主输入框没接上。
 *
 * 这里只回答「该走哪条已有入口」，不新建任务、不改状态。不能继续的状态
 * 也必须明确说出来，让界面保留原话，而不是静默开一条新任务。
 */
export type TaskComposerRoute =
  | { kind: 'continue-round' }
  | { kind: 'resume-with-instruction' }
  | { kind: 'answer-clarification' }
  | { kind: 'queue-instruction'; message: string }
  | { kind: 'needs-plan-decision'; message: string }
  | { kind: 'budget-exhausted'; message: string }
  | { kind: 'busy'; message: string }
  | { kind: 'closed'; message: string };

/**
 * 任务正在跑时，输入框仍然可以写；这一句会排到本轮结束之后。
 *
 * 原来错在哪：`planning / executing / verifying` 一律返回 `busy`，界面把输入框
 * 直接禁用——用户想在长任务中途补一句「顺便把 X 也做了」「不要动 Y」只能等，
 * 等到任务停在待确认才输得进去，感觉就像「经常无法继续输入」。
 */
const RUNNING_STATUSES: readonly AgentTask['status'][] = ['created', 'planning', 'executing', 'verifying'];

/** 能不能把一句用户指令排到本轮之后（运行中的任务）。 */
export function isInstructionQueueAllowed(status: AgentTask['status']): boolean {
  return RUNNING_STATUSES.includes(status);
}

export function routeTaskComposer(status: AgentTask['status']): TaskComposerRoute {
  if (isContinueRoundAllowed(status)) return { kind: 'continue-round' };
  if (RUNNING_STATUSES.includes(status)) {
    return {
      kind: 'queue-instruction',
      message: '任务正在执行：这一句会立刻送达，中止当前模型回合后按它重新执行；已完成工具结果保留，不新建任务。'
    };
  }
  if (status === 'paused' || status === 'interrupted' || status === 'blocked') {
    return { kind: 'resume-with-instruction' };
  }
  if (status === 'awaiting_clarification') return { kind: 'answer-clarification' };
  if (status === 'budget_exhausted') {
    return {
      kind: 'budget-exhausted',
      message: '任务预算已用尽；请先在「任务 → 统计」追加轮次或模型调用，再输入下一条要求。本次输入没有提交，也没有新建任务。'
    };
  }
  if (status === 'plan_ready' || status === 'awaiting_approval') {
    return {
      kind: 'needs-plan-decision',
      message: '任务正在等你确认计划；请先确认或拒绝这份计划，再输入下一条要求。本次输入没有提交，也没有新建任务。'
    };
  }
  if (status === 'cancelled') {
    return {
      kind: 'closed',
      message: '这个任务已取消。本次输入没有提交，也没有新建任务；要继续同一件事请点「新对话」或直接发送开始新一轮。'
    };
  }
  if (status === 'completed' || status === 'failed') {
    // 正常不会到这里（它们已在 CONTINUE_ROUND_STATUSES 里），保留兜底但不锁死。
    return { kind: 'continue-round' };
  }
  return {
    kind: 'busy',
    message: '任务正在暂停或取消；等它停下来再输入。本次输入没有提交，也没有新建任务。'
  };
}

/**
 * 报告已经落在用户手里、可以就地收尾的状态（M3-4 的「接受未验证并结束」出口）。
 *
 * 原来只认 `report_pending`，于是关掉无人值守停在 `awaiting_next_round` 的人反而比留着
 * 自动续轮的人少一条出口：要么再烧一整轮模型去够那颗按钮，要么点取消——把已经交付的
 * 东西记成没交付。收口判据本身没变（还是那份报告、那套验证缺口），变的只是停下的原因。
 */
export const DELIVERY_CLOSE_STATUSES: readonly AgentTask['status'][] = ['report_pending', 'awaiting_next_round'];

export function isDeliveryCloseAllowed(status: AgentTask['status']): boolean {
  return DELIVERY_CLOSE_STATUSES.includes(status);
}

/**
 * 停在这里时给用户的那句话（M3-4c「每一类停止原因都要可解释」的唯一出处）。
 *
 * 界面与活动流共用它：两处各写一遍的话，一边说「等你点继续」、另一边说「验证待你决定」，
 * 用户就分不清到底是设置停的还是判定停的。
 */
export function continueExitText(status: AgentTask['status']): { headline: string; howBack: string } | null {
  if (status === 'report_pending') {
    return {
      headline: '验证待你决定 · 未通过闸门，需选出口',
      howBack: '想按自己的判断再做一轮，写下指令点「换手段再来一轮」；不想再做就「接受未验证并结束」。'
    };
  }
  if (status === 'awaiting_next_round') {
    return {
      headline: '判定要开下一轮，按你的设置停在这里',
      // 按钮在这一档叫「继续下一轮」（App.tsx 按状态换标签），措辞得指对那颗按钮，
      // 否则「怎么回来」指的是一颗在此刻并不存在的按钮。
      // 「无人值守续轮」那句必须写清只影响之后的边界：开关是下一轮收口时才读的
      // （orchestrator.ts 的 continueAfterReport），在这里拨一下不会让已停的任务动起来。
      howBack: '点「继续下一轮」才开新一轮；这一轮的报告已经在手里，不想再做就「接受未验证并结束」。统计页的「无人值守续轮」只管之后的边界，拨开它仍要点一次「继续下一轮」。'
    };
  }
  return null;
}

/**
 * 这一轮该不该自动开（M3-4c）。
 *
 * 只认显式的 `false`：字段是后加的，老任务、老存档都没有它，把缺省读成「关」等于给每个
 * 存量任务悄悄改了行为（原来会自己开轮，升级后全停在待确认）。
 */
export function autoContinueOf(task: Pick<AgentTask, 'autoContinue'> | null | undefined): boolean {
  return task?.autoContinue !== false;
}

/**
 * 「按当前口径重新判定」这一次点击，到底算不算把任务收尾（P0-D 真机）。
 *
 * 输入只有两类已经算好的事实：本轮 `verifyExecution` 的结论 + 真正通过的检查项名称，
 * 以及目标契约按同一批报告重算后的符合度。它不执行任何东西、也不改契约，只回答
 * 「能不能按完成收尾」和「那句话必须怎么写」。
 *
 * 为什么要单独拿出来：真机上「修一个函数再跑测试」的任务，首轮只读盘（模型按协议
 * 下一轮才改），本轮验证因为「没有写操作」判通过，旧的重判定就此宣布「执行完成，
 * 验证通过」——文件一个字节没改、测试一次没跑，而统一决策出口当时说的是「停下等你
 * 决定」。口径重算可以改验证结论，不能替用户认定目标已达成。
 */
export function decideRecheckClose(input: {
  verificationReasons: readonly string[];
  passedChecks: readonly string[];
  goal: {
    fit: GoalContractFit;
    notes: readonly string[];
    blockingMusts: readonly CriterionStatus[];
  } | null;
}): { canClose: boolean; summary: string; message: string; level: 'info' | 'warn' } {
  const checkPart = input.passedChecks.length > 0
    ? `通过的检查：${input.passedChecks.join('、')}`
    : '本轮没有写操作，没有检查项需要跑';
  if (!input.goal) {
    return {
      canClose: true,
      summary: '执行完成，验证通过',
      message: `按当前口径重新判定：本轮验证结论成立（${checkPart}）。该任务没有目标契约，按交付证据收尾。`,
      level: 'info'
    };
  }
  const blockingText = input.goal.blockingMusts
    .map(status => (status === 'UNVERIFIED' ? '未验证' : status === 'PARTIAL' ? '部分满足' : '未满足'))
    .join('、');
  if (input.goal.fit === 'PARTIAL' || input.goal.fit === 'GAP' || input.goal.fit === 'UNKNOWN') {
    const why = input.goal.fit === 'UNKNOWN'
      ? '目标符合度还判不出来（没有可核对的成功标准或证据）'
      : `目标契约仍有 ${String(input.goal.blockingMusts.length)} 条强制标准${
          input.goal.fit === 'GAP' ? '未达成' : '未满足或未验证'}${blockingText ? `（${blockingText}）` : ''}`;
    return {
      canClose: false,
      summary: '',
      message: `本轮验证按新口径成立（${checkPart}），但${why}：不按「验证完成」收尾。`
        + '要么「按当前环境继续修复」把活干完，要么「接受未验证」明确认下这个缺口——这两个出口都由你选，重判定不替你做这个决定。',
      level: 'warn'
    };
  }
  if (input.goal.fit === 'WITH_RISKS') {
    const note = input.goal.notes.join('；');
    return {
      canClose: true,
      summary: `执行完成（${note || '仍有标准未验证或已豁免'}，按重判定口径接受）`,
      message: `按当前口径重新判定：本轮验证结论成立（${checkPart}），但目标${note || '仍有缺口'}——按你点下的重判定口径收尾，缺口保留在契约里。`,
      level: 'warn'
    };
  }
  return {
    canClose: true,
    summary: '执行完成，验证通过',
    message: `按当前口径重新判定：本轮验证结论成立（${checkPart}），目标契约的强制标准也已满足，任务按完成收尾。`,
    level: 'info'
  };
}

/**
 * 一条手段里最能说明「做了什么」的那个参数。
 *
 * 顺序挑而不是全量倒出：计划请求要的是「上一轮拿什么做的」，把 args 整坨贴进去，
 * 模型看到的还是同一份参数，等于没换。挑不到的键再退到第一个字符串值。
 */
const MEAN_KEYS = ['command', 'path', 'url', 'query', 'pattern', 'task', 'selector', 'script'] as const;

function cut(value: string, max = 96): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function meansHint(step: StepResult): string {
  const args = step.args;
  if (!args || typeof args !== 'object') return '';
  const record = args as Record<string, unknown>;
  for (const key of MEAN_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return `${key}=${cut(value)}`;
  }
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string' && value.trim()) return `${key}=${cut(value)}`;
  }
  return '';
}

/**
 * 上一轮真实用过的做法清单（含结果），随新一轮计划请求下发。
 *
 * 只说「换个手段」没法核对：模型下一轮照样能交同一批调用。点名到「哪条命令、
 * 结果如何」之后，重复没重复是看得出来的。计数用 `×n`，同一条命令跑三遍比列三行
 * 更能说明「上一轮就是在原地打转」。
 */
export function meansOfRound(report: ExecutionReport | null | undefined, cap = 12): string[] {
  if (!report) return [];
  const counts = new Map<string, number>();
  for (const step of report.results ?? []) {
    const hint = meansHint(step);
    const outcome = step.status === 'failed' ? '（失败）' : step.status === 'skipped' ? '（跳过）' : '';
    const line = `${step.tool}${hint ? ` ${hint}` : ''}${outcome}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const lines = [...counts].map(([line, n]) => (n > 1 ? `${line} ×${String(n)}` : line));
  if (lines.length === 0) return [];
  const shown = lines.slice(0, cap);
  const rest = lines.length - shown.length;
  return rest > 0 ? [...shown, `…另有 ${String(rest)} 条没列出`] : shown;
}
