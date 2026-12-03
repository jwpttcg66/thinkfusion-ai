/**
 * 目标物路径的展示规则。
 *
 * 对齐本机 DeepSeek Harness / OpenCode 的目标物口径：
 * 目标物首先是路径，工作区内按相对路径展示，工作区外保留完整路径。
 * 应用内预览与打开文件已按用户要求回退，这里只保留纯展示规则。
 */

/** 统一分隔符并去掉末尾斜杠；只用于展示与比较，不改变磁盘路径。 */
function normalizeDisplay(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** 工作区内返回相对路径，工作区外保留原路径。 */
export function artifactDisplayPath(path: string, root?: string | null): string {
  const value = normalizeDisplay(path.trim());
  const base = root ? normalizeDisplay(root.trim()) : '';
  if (!base || !value) return value;
  if (value === base) return value;
  const prefix = `${base}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}
