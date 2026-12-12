/**
 * 外部技能导入的共享契约。
 *
 * 技能是「工作方法」：一份 SKILL.md 加它引用的文档、模板与资产。这里只定义
 * 应用记录和任务冻结的事实，不定义任何提示词——技能正文属于用户导入的文件，
 * 应用只负责校验边界、保存副本、记录版本与来源。
 */

export type SkillScope = 'user' | 'project';

/** 导入来源。仓库导入记录 ref 与真实 commit，包导入记录包文件。 */
export type SkillSourceKind = 'file' | 'directory' | 'package' | 'repository' | 'plugin';

export interface SkillFileEntry {
  /** 相对技能根目录的 POSIX 路径。 */
  path: string;
  bytes: number;
  sha256: string;
}

export interface SkillReferenceIssue {
  /** 引用在正文里的原始写法，便于用户回查。 */
  raw: string;
  reason: string;
}

export interface SkillVersionRecord {
  version: string;
  fingerprint: string;
  /** 受管理副本目录；卸载后历史记录仍保留该路径，但可能已不存在。 */
  dir: string;
  importedAt: number;
  files: SkillFileEntry[];
  bytes: number;
  /** 引用检查结果；缺失引用不阻止导入，但必须让用户看见。 */
  references: {
    ok: boolean;
    issues: SkillReferenceIssue[];
  };
}

export interface SkillRecord {
  id: string;
  name: string;
  description: string;
  scope: SkillScope;
  enabled: boolean;
  /** 来源类型；单文件只复制 SKILL.md 本身。 */
  sourceKind: SkillSourceKind;
  sourcePath: string;
  /** 来源被解析后的真实路径；用于同名技能区分与审计。 */
  sourceRealPath: string;
  /** 项目级技能所属工程根目录（realpath）。 */
  projectRoot?: string;
  /** 项目 id，与 code-index / memory 使用同一算法。 */
  projectId?: string;
  /** 仓库导入的原始 ref（tag/branch/commit）。 */
  sourceRef?: string;
  /** 仓库导入解析出的完整 commit。 */
  sourceCommit?: string;
  /** 包导入的原始包文件路径。 */
  packageFile?: string;
  /** 来自声明式插件时记录插件 id 与版本。 */
  pluginId?: string;
  pluginVersion?: string;
  importedAt: number;
  updatedAt: number;
  current: SkillVersionRecord;
  /** 旧版本保留在磁盘上，供历史任务核对；只保留最近 5 份。 */
  versions: SkillVersionRecord[];
  /** 卸载后保留墓碑：历史任务仍能查到来源与版本，但不再参与新任务。 */
  uninstalled?: boolean;
  uninstalledAt?: number;
}

/**
 * 任务创建时冻结的技能版本。
 *
 * 任务执行期间不能再去读「当前启用的版本」：升级技能后，旧任务应当仍能核对
 * 它当时用的是哪一版；文件不在了也要如实报告，而不是悄悄换成新版。
 */
export interface TaskSkillBinding {
  id: string;
  name: string;
  version: string;
  fingerprint: string;
  dir: string;
  scope: SkillScope;
  sourceKind: SkillSourceKind;
  sourcePath: string;
  sourceRef?: string;
  sourceCommit?: string;
  projectRoot?: string;
  pluginId?: string;
  pluginVersion?: string;
}

export interface SkillImportResult {
  record: SkillRecord;
  /** 同一来源的新版本：旧版本仍在 versions 里。 */
  upgraded: boolean;
}

export interface SkillListFilter {
  includeUninstalled?: boolean;
  enabledOnly?: boolean;
  /** 只列这个工程可用的技能：用户级 + 该项目级。 */
  projectRoot?: string;
}

export interface SkillImportOptions {
  scope?: SkillScope;
  /** project 作用域必填；会按 realpath 规范化。 */
  projectRoot?: string;
  /** auto 时按扩展名/清单/git 仓库自动判断。 */
  sourceKind?: 'auto' | SkillSourceKind;
  /** 仓库导入的 tag / branch / commit。 */
  ref?: string;
  /** 插件贡献的技能：同一插件内保持稳定 id，升级不换 id。 */
  pluginId?: string;
  pluginVersion?: string;
  /** 稳定身份键；插件技能用 pluginId+相对路径，避免升级换 id。 */
  identityKey?: string;
}

export interface SkillPreview {
  record: SkillRecord;
  body: string;
  truncated: boolean;
}
