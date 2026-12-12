/**
 * 原生检查点的连续性核对（ADR 0021 §4.6）。
 *
 * 恢复前必须逐项对上：执行模式、工作目录、权限档、源、CLI 版本与启动参数
 * 指纹。任何一项不符都不沿用原会话——一个 session id 不能证明「另一条链路
 * 或另一版参数下也安全」。
 *
 * 抽成纯函数是为了让守卫能直接断言，不必起真实进程。
 */

export interface NativeExecutionBinding {
  cliId?: string;
  mode: 'native' | 'bridge';
  cwd: string;
  permissionPreset: string;
  version?: string | null;
  fingerprint: string;
}

/** 返回不一致的字段名；空数组表示可以沿用原会话。 */
export function compareNativeCheckpoint(
  stored: NativeExecutionBinding,
  current: NativeExecutionBinding
): string[] {
  const mismatches: string[] = [];
  if (stored.mode !== current.mode) mismatches.push('执行模式');
  if (stored.cwd !== current.cwd) mismatches.push('工作目录');
  if (stored.permissionPreset !== current.permissionPreset) mismatches.push('权限档');
  // 源与版本只在两边都有值时才比：当前源解析不出来时由能力门禁拒绝，
  // 不应该在这里被误报成「源变了」。
  if (current.cliId && stored.cliId && stored.cliId !== current.cliId) mismatches.push('CLI 源');
  if (current.version !== undefined && (stored.version ?? null) !== (current.version ?? null)) {
    mismatches.push('CLI 版本');
  }
  if (current.fingerprint && stored.fingerprint !== current.fingerprint) mismatches.push('启动参数指纹');
  return mismatches;
}
