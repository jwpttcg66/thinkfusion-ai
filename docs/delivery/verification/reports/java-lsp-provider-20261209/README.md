# Java Provider 真机记录（2026-12-09）

## 范围

本任务只增加通用 stdio LSP 客户端与 Java Provider。按用户要求，**本机不安装、不配置 JDT LS**，
因此没有做 JDT LS 工程导入与真实 Java 语义查询的验收；这里验证的是：

1. ThinkFusion 窗口能正常启动，既有 TypeScript 语义链路不受影响；
2. `.java` 由 Java Provider 接管；
3. 未安装 JDT LS 时明确报 `LSP_UNAVAILABLE`，不静默换源、不返回假结果。

## 启动方式

在任务 worktree 的 `desktop-agent-macos` 下执行：

```bash
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run dev:local
```

等价于 `.openidea/run.toml` 的 **ThinkFusion Dev**（`dev:local` 带 CDP 9333）。
未设置 `THINKFUSION_USER_DATA`，使用默认数据目录
`~/Library/Application Support/thinkfusion-ai`（进程参数中可见）。

## 窗口事实

- CDP target：`ThinkFusion`，`http://localhost:5173/`。
- `document.title = ThinkFusion`，`typeof window.agentAPI = object`。
- `getPlatform() = darwin`，`getLayout() = {"split":46,"collapsed":true}`。
- 截图：[window.png](window.png)（左侧仍能看到默认数据目录里的历史会话）。
- 验证结束后已停止本次 dev 实例，未留下第二个窗口。

## 生产模块实测（同一份构建产物）

在 `out-test` 上直接构造与主进程相同的 Provider 注册表：

- TypeScript：`a.ts` 定义 ← `b.ts` 调用，`code.definition` 返回 `src/a.ts:1`。
- Java：`providerFor(A.java).id = java`。
- 本机没有 JDT LS：`registry.get(root, A.java) === null`。
- `unavailableReason`：
  `LSP_UNAVAILABLE：没有找到 JDT LS；用 THINKFUSION_JDTLS 指向 jdtls 或安装目录，或安装 jdtls`
- `status` 中 Java Provider：`available: false`，detail 同上。

## 自动化

通过：

```bash
npm run typecheck
npm run build
npm run test:lsp          # 12/12，真实 tsserver
npm run test:lsp-java     # 8/8，真实子进程假 LSP + JavaProvider
npm run test:capabilities
npm run test:diagnostics
npm run test:local-tools
npm run test:protocol
npm run test:engineering-capabilities
```

`npm run test:code-read` 当前 10/11：失败项是 `fs.writeFile` 对 `/EEXIST/` 的旧断言，
实现与测试文件均来自 `b027dd1` 且本任务未改动，属于既有失败，与本任务无关。

## 未验证

- JDT LS 安装、Maven/Gradle 工程导入、真实 Java definition/references/hover/diagnostics。
- JDT LS 首次诊断发布时间与 `THINKFUSION_LSP_DIAGNOSTICS_TIMEOUT_MS` 的现场表现。

这些项待用户提供/允许配置 JDT LS 后补做。
