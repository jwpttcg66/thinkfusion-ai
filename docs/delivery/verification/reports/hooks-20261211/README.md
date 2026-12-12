# 生命周期钩子（支持 rtk，2026-12-11）

## 范围

- 配置与 Codex / Claude 的 `hooks.json` 同形，可直接使用 rtk 钩子
  （例如 `rtk hook codex`）。文件：`userData/hooks.json`。
- 本版本执行 `PreToolUse` / `PostToolUse`；其它事件可配置，但界面明确标为「本版本不执行」。
- 钩子只能收紧或改写本次调用：拒绝优先；`shell.run` 的命令改写仍经过网关的工具白名单、
  权限档、路径约束与参数校验，不能越过授权。
- 钩子失败或超时按拒绝处理（fail closed），不静默放行。

## 实现

| 文件 | 内容 |
| --- | --- |
| `src/shared/hooks.ts` | 事件、matcher、配置解析、输出协议（`{command}` 与 `hookSpecificOutput`）、合并（拒绝 > 询问 > 允许） |
| `src/main/hooks/store.ts` | 读取/保存 `hooks.json`（0600），带 mtime 缓存与解析错误 |
| `src/main/hooks/runner.js` | 执行匹配的钩子：stdin 写事件 JSON，单条超时，退出码 2 = 拒绝 |
| `src/main/hooks/runtime.ts` | 网关深层的装配点（无装配时行为不变） |
| `src/main/execution/tool-gateway.ts` | 执行前跑 PreToolUse（拒绝/改写），成功后异步 PostToolUse |
| `src/renderer/src/components/HooksPanel.tsx` | 「钩子」设置页：来自配置 → 用户配置（N 个钩子）、展开详情、刷新、JSON 编辑保存 |

## 回归

- `check-hooks`：Codex 同形配置解析、坏结构拒绝、matcher、输出协议、合并、真实执行
  （改写命令、退出码 2 拒绝、无匹配、PostToolUse 不串用 PreToolUse 钩子）。
- `check-tool-gateway`：钩子拒绝时工具不执行（`HOOK_DENIED`）；命令改写后仍走同一授权。
- 全量 `verify` 621/621。

## 真机

默认数据目录、DeepSeek 云端单模型：

- 复制 `~/.codex/hooks.json`（两条 rtk 钩子：`rtk hook claude`、`rtk hook codex`）后，
  「钩子」页显示「来自配置 → 用户配置 · 2 个钩子」，展开可看到两条命令；
- 设置导航同时有「内置插件」「插件」「钩子」。
- 证据：[smoke.json](../../evidence/hooks-20261211/smoke.json)。

## 边界

- 插件清单还没有 hooks 字段：目前只有「来自配置」这一类，界面按实际显示 0/1 类。
- 钩子命令是用户配置的外部程序，以应用进程权限运行；它不能提升工具授权，但能读写本机文件。
- `rtk` 必须在 PATH 里；找不到时钩子执行失败，按拒绝处理并显示原因。
