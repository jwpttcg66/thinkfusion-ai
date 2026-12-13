/**
 * 目标物只列文件。
 *
 * `git status` 与部分工具会把未跟踪目录写成 `artifacts/`，也有工具只回
 * 一个裸目录名。后者不能只靠尾斜杠识别；当同一批交付里已经出现它的子文件
 * 时，这个父路径就是聚合目录，不是可交付文件。
 */
export function pruneAggregateDirectories(paths: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (/[\\/]$/.test(trimmed) || trimmed === '.' || trimmed === '..') continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  const normalized = (value: string): string =>
    value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+/g, '/');
  const keys = unique.map(normalized);
  return unique.filter((_, index) => {
    const candidate = keys[index];
    return !keys.some((other, otherIndex) =>
      otherIndex !== index
      && (
        other.startsWith(`${candidate}/`)
        || other.includes(`/${candidate}/`)
      )
    );
  });
}
