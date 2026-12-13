/**
 * `test.run` 固定命令清单的唯一来源。
 *
 * 命令文本、真实 argv、它属于哪类证据、是否声明测试覆盖范围只在这里写一次。
 * 工具执行、验证闸门与台账都读同一份登记，不再各自用正则从命令文本里猜
 * 「这像不像构建」。
 */

export const TEST_COMMANDS = [
  'npm test',
  'npm run typecheck',
  'npm run build',
  'npm run build:agent',
  'npm run test:protocol'
] as const;
export type TestCommand = (typeof TEST_COMMANDS)[number];

/** 与 `verification-evidence.ts` 的 EvidenceKind 同名：编译类命令只证明 compile。 */
export type TestCommandEvidenceKind = 'tests' | 'compile';

export interface TestCommandSpec {
  /** 无 shell 的真实程序与参数。 */
  argv: readonly string[];
  evidenceKind: TestCommandEvidenceKind;
  /**
   * 测试覆盖范围。编译/类型检查不是测试套件，不声明范围；
   * 只有真正的测试脚本才区分全量与定向。
   */
  scope?: { kind: 'full' | 'targeted'; suite: string };
}

export const TEST_COMMAND_SPECS: Record<TestCommand, TestCommandSpec> = {
  'npm test': { argv: ['npm', 'test'], evidenceKind: 'tests', scope: { kind: 'full', suite: 'npm test' } },
  'npm run typecheck': { argv: ['npm', 'run', 'typecheck'], evidenceKind: 'compile' },
  'npm run build': { argv: ['npm', 'run', 'build'], evidenceKind: 'compile' },
  'npm run build:agent': { argv: ['npm', 'run', 'build:agent'], evidenceKind: 'compile' },
  'npm run test:protocol': {
    argv: ['npm', 'run', 'test:protocol'],
    evidenceKind: 'tests',
    scope: { kind: 'targeted', suite: 'npm run test:protocol' }
  }
};

/** 未知命令返回 undefined：旧数据不按文本猜类别。 */
export function testCommandSpec(command: string): TestCommandSpec | undefined {
  return (TEST_COMMAND_SPECS as Record<string, TestCommandSpec | undefined>)[command];
}
