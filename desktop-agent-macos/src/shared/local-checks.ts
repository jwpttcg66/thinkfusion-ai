/**
 * 本地直接执行的可识别检查。
 *
 * 模型可以用 `out=$(npm test 2>&1); echo ...` 这类组合命令把真实退出码藏起来。
 * 应用不解析这类回显，而是认出里面的测试命令，由本地运行时自己执行一次，
 * 记录退出码、信号、超时、工作目录与轮次。组合命令拿不到真实结果时，
 * 以本地执行结果为准；无法识别/无权执行时保持待补证。
 */

export interface LocalCheck {
  /** 真正要执行的命令。 */
  command: string;
  /** 相对工作区的执行目录（`cd sub && npm test`）。 */
  cwd?: string;
}

const TEST_PATTERNS: readonly RegExp[] = [
  /\bnpm\s+(?:run\s+)?test\b[^;&|]*/,
  /\byarn\s+(?:run\s+)?test\b[^;&|]*/,
  /\bpnpm\s+(?:run\s+)?test\b[^;&|]*/,
  /\bnode\s+--test\b[^;&|]*/,
  /\b(?:python3?\s+-m\s+)?pytest\b[^;&|]*/,
  /\bgo\s+test\b[^;&|]*/,
  /\bcargo\s+test\b[^;&|]*/,
  /\bmvn\s+(?:-q\s+)?test\b[^;&|]*/
];

function commandText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 从一条 shell 命令里认出测试命令；同一命令只留一个。 */
export function extractLocalChecks(command: string): LocalCheck[] {
  const text = commandText(command).replace(/\s+2>&1/g, '').replace(/\s*>\s*\/dev\/null/g, '');
  if (!text) return [];
  const cd = text.match(/(?:^|[;&]\s*)cd\s+([^\s;&|]+)\s*&&/);
  const cwd = cd ? cd[1].replace(/^['"]|['"]$/g, '') : undefined;
  const checks: LocalCheck[] = [];
  for (const pattern of TEST_PATTERNS) {
    const matches = text.match(new RegExp(pattern.source, 'g'));
    for (const match of matches ?? []) {
      const cleaned = match.trim().replace(/\s+2>&1/g, '').replace(/[)]+$/, '').trim();
      if (cleaned && !checks.some(item => item.command === cleaned)) {
        checks.push({ command: cleaned, ...(cwd ? { cwd } : {}) });
      }
    }
  }
  return checks;
}

const IDENTIFIED = /(?:npm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|node\s+--test|pytest|go\s+test|cargo\s+test|mvn\s+(?:-q\s+)?test)/;

/** 命令里有没有可识别的检查；用于决定是否需要本地复跑。 */
export function hasLocalCheck(command: string): boolean {
  return IDENTIFIED.test(commandText(command));
}
