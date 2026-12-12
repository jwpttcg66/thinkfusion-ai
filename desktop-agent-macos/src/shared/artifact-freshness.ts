/**
 * 产物证据版本：把验收证据绑到实际文件内容，而不是只绑路径/报告轮次。
 *
 * 纯函数只比较“期望指纹”和“当前指纹”；读盘由调用方完成。路径必须保持
 * 工作区相对语义，不能用 basename 后缀匹配，否则 `tmp.txt` 会把
 * `src/tmp.txt` 的版本一起带走。
 */

import type { ExecutionReport } from './contracts';
import type {
  GoalContract,
  GoalCriterion
} from './goal-contract';
import {
  outputPathsInRequirement,
  pathsInRequirement
} from './completion-decision';

export interface ArtifactStamp {
  path: string;
  sha256: string;
  roundId?: string;
}

export interface StaleArtifact {
  path: string;
  expectedSha256: string | null;
  actualSha256: string | null;
  reason: 'missing' | 'changed';
  criterionIds: string[];
}

export interface ArtifactFreshness {
  checkedPaths: string[];
  stale: StaleArtifact[];
  freshPaths: string[];
}

export function normalizeArtifactPath(value: unknown): string {
  if (typeof value !== 'string') return '';
  const normalized = value.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) return '';
  if (normalized.split('/').some(part => part === '..')) return '';
  return normalized;
}

/**
 * 工具结果和 CLI 事件可能把工作区内的文件写成绝对路径。先把绝对路径按
 * 工作区根归一成相对路径；工作区外的绝对路径一律拒绝，避免把无关文件
 * 绑定到交付证据上。
 */
export function workspaceArtifactPath(value: unknown, workspaceRoot?: string): string {
  const normalized = typeof value === 'string'
    ? value.trim().replaceAll('\\', '/').replace(/\/+/g, '/')
    : '';
  if (!normalized) return '';
  if (!normalized.startsWith('/')) return normalizeArtifactPath(normalized);
  const root = workspaceRoot?.trim().replaceAll('\\', '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  if (!root || !normalized.startsWith(`${root}/`)) return '';
  return normalizeArtifactPath(normalized.slice(root.length + 1));
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function normalizedHashes(value: unknown, workspaceRoot?: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const [rawPath, rawSha] of Object.entries(recordOf(value))) {
    const artifactPath = workspaceArtifactPath(rawPath, workspaceRoot);
    if (artifactPath && typeof rawSha === 'string' && /^[a-f0-9]{64}$/i.test(rawSha)) {
      hashes[artifactPath] = rawSha.toLowerCase();
    }
  }
  return hashes;
}

const ARTIFACT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'fs.writeFile',
  'fs.edit',
  'fs.applyPatch'
]);

/**
 * 从完成步骤提取“写入后版本”。
 *
 * 只有真正落盘的工具能建立期望基线；`fs.readFile` / `fs.stat` 也会返回
 * sha256，但那是观察值，不是本轮交付应保持的版本。若把读指纹也收进来，
 * 外部漂移后再读一次就会把漂移内容洗成新基线。`changedSha256` 由 shell /
 * CLI 的写后工作区快照产生，语义上已经是变化事实，可以建立基线。
 */
export function artifactHashesFromResults(
  results: readonly ExecutionReport['results'][number][],
  workspaceRoot?: string
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const step of results) {
    if (step.status !== 'completed') continue;
    const result = recordOf(step.result);
    if (ARTIFACT_WRITE_TOOLS.has(step.tool)) {
      // args 是模型请求里的原始路径（通常是工作区相对路径）；result 是执行器
      // 回写，macOS 原生 fs 工具常返回绝对路径。优先相对路径，绝对路径再按
      // 工作区根归一，不能丢掉真实写入的指纹。
      const artifactPath = workspaceArtifactPath(step.args?.path ?? result.path, workspaceRoot)
        || workspaceArtifactPath(result.path, workspaceRoot);
      const sha = typeof result.sha256 === 'string' ? result.sha256 : '';
      if (artifactPath && /^[a-f0-9]{64}$/i.test(sha)) {
        hashes[artifactPath] = sha.toLowerCase();
      }
    }
    Object.assign(hashes, normalizedHashes(result.changedSha256, workspaceRoot));
  }
  return hashes;
}

/** 应用写后回读指纹；只把工作区内文件转成相对产物路径。 */
export function artifactHashesFromAppReads(
  workspaceRoot: string | undefined,
  reads: readonly { path: string; sha256: string }[]
): Record<string, string> {
  if (!workspaceRoot) return {};
  const root = workspaceRoot.replaceAll('\\', '/').replace(/\/+$/, '');
  const hashes: Record<string, string> = {};
  for (const read of reads) {
    const absolute = read.path.replaceAll('\\', '/');
    if (!absolute.startsWith(`${root}/`)) continue;
    const relative = normalizeArtifactPath(absolute.slice(root.length + 1));
    if (relative && /^[a-f0-9]{64}$/i.test(read.sha256)) {
      hashes[relative] = read.sha256.toLowerCase();
    }
  }
  return hashes;
}

/**
 * 从报告步骤里提取“报告声称的最终内容”。同一路径后出现的指纹覆盖早先值；
 * 报告没有指纹时不猜内容，只保留路径由调用方决定是否建立当前基线。
 */
export function reportArtifactHashes(
  reports: readonly ExecutionReport[],
  workspaceRoot?: string
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const report of reports) {
    Object.assign(hashes, normalizedHashes(report.verification?.artifactHashes, workspaceRoot));
    Object.assign(hashes, artifactHashesFromResults(report.results, workspaceRoot));
  }
  return hashes;
}

export function artifactPathsForCriterion(
  criterion: Pick<GoalCriterion, 'description'>,
  _originalRequest?: string
): string[] {
  // 标准只对自己点名的产物负责。用户原始请求里的交付路径统一在契约层
  // 汇总一次，不能并进每条标准；否则只跑测试的标准也会保存/刷新产物基线，
  // 外部漂移被一条无关证据接收后，下一轮就会被洗成新基线。
  return [...new Set(pathsInRequirement(criterion.description)
    .map(normalizeArtifactPath)
    .filter(Boolean))].sort();
}

export function artifactPathsForContract(contract: GoalContract): string[] {
  return [...new Set([
    ...contract.criteria.flatMap(criterion => artifactPathsForCriterion(criterion)),
    ...outputPathsInRequirement(contract.originalRequest)
  ].map(normalizeArtifactPath).filter(Boolean))].sort();
}

export function assessContractArtifactFreshness(input: {
  contract: GoalContract;
  reports: readonly ExecutionReport[];
  currentHashes: Readonly<Record<string, string | null>>;
  workspaceRoot?: string;
}): ArtifactFreshness {
  const observed = reportArtifactHashes(input.reports, input.workspaceRoot);
  const paths = artifactPathsForContract(input.contract);
  const stale: StaleArtifact[] = [];
  for (const artifactPath of paths) {
    const actual = input.currentHashes[artifactPath] ?? null;
    const criterionIds = input.contract.criteria
      .filter(criterion => artifactPathsForCriterion(criterion).includes(artifactPath))
      .map(criterion => criterion.criterionId);
    // 新证据优先：本轮/最近一轮报告说它写出的内容就是期望版本；历史标准上的
    // 指纹只用于没有新报告重写该产物时的工作区漂移检查。
    const historical = input.contract.criteria
      .filter(criterion => criterionIds.includes(criterion.criterionId))
      .map(criterion => criterion.artifactHashes?.[artifactPath] ?? null)
      .find(value => value !== null) ?? null;
    const expected = observed[artifactPath] ?? historical ?? actual;
    if (actual === null) {
      stale.push({
        path: artifactPath,
        expectedSha256: expected ?? null,
        actualSha256: null,
        reason: 'missing',
        criterionIds
      });
    } else if (expected && actual !== expected) {
      stale.push({
        path: artifactPath,
        expectedSha256: expected,
        actualSha256: actual,
        reason: 'changed',
        criterionIds
      });
    }
  }
  const stalePaths = new Set(stale.map(item => item.path));
  return {
    checkedPaths: paths,
    stale,
    freshPaths: paths.filter(path => !stalePaths.has(path))
  };
}

