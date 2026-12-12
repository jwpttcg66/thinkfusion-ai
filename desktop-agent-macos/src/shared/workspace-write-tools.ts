/**
 * “哪些工具会改工作区”的唯一口径。
 *
 * 评审定级、任务分解、执行验证、规则审核以前各持一份集合：
 * 有的一份多了 fs.mkdir、少了一份 fs.applyPatch，于是同一份计划在上游是 L0、
 * 到验证器却成了“没写操作”。不产生真实证据的分歧比宽松更危险。
 *
 * 这里只登记**计划阶段能确定的**写工具；shell.run 能否写取决于权限档位和命令，
 * 由执行结果里的 changedPaths 决定（见 F4）。
 */
export const WORKSPACE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'fs.writeFile',
  'fs.edit',
  'fs.applyPatch',
  'fs.remove',
  'fs.move',
  'fs.copy',
  'fs.mkdir'
]);

/** 会产生文件/目录结构变化的工具：用于按目标路径归纳子任务。 */
export const TARGET_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'fs.writeFile',
  'fs.edit',
  'fs.applyPatch',
  'fs.remove',
  'fs.move',
  'fs.copy',
  'fs.mkdir'
]);
