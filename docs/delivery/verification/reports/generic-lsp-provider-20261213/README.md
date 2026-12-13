# 通用 LSP Provider 兜底验收记录（2026-12-13）

## 范围

解决「没有专用 Provider 的语言直接报没有 Provider」的问题：`LspProviderRegistry`
现在在专用 Provider（TypeScript / Java / Python）匹配不到时，统一落到
`GenericLspProvider`，由它按扩展名选择真实 stdio LSP。

通用 Provider 不是文本搜索兜底，也不生成假结果：

- 默认表覆盖 gopls、rust-analyzer、clangd、sourcekit-lsp、kotlin-language-server、
  lua-language-server、bash-language-server、dart、zls、ruby-lsp、intelephense、
  vue-language-server、svelteserver；
- 用户可用 `<userData>/lsp-servers.json` 或 `THINKFUSION_LSP_SERVERS` 增加/覆盖；
- `"*"` 通配项可作为所有未配置扩展名的最后兜底；
- 命令缺失、配置缺失、启动失败分别给出明确错误。

## 实现

- `desktop-agent-macos/src/main/lsp/generic.ts`：通用 Provider、默认表、配置合并、
  命令解析、按扩展名缓存客户端。
- `desktop-agent-macos/src/main/lsp/providers.ts`：注册层 fallback Provider、
  文件级不可用说明、`client(root, file)`。
- `desktop-agent-macos/src/main/index.ts`：生产注册通用 Provider 与
  `<userData>/lsp-servers.json`。
- `desktop-agent-macos/scripts/check-generic-lsp.mjs`：兜底、配置、通配、缺失命令回归。
- `desktop-agent-macos/package.json`：`test:lsp-generic`，并加入 `test:all`。
- `docs/spec/LANGUAGE_SERVICES.md`：通用 Provider 选择顺序、配置格式与失败行为。

## 自动化

```bash
npm run typecheck          # 通过
npm run build              # 通过
npm run test:lsp-generic   # 4/4
node --test scripts/check-lsp.mjs scripts/check-java-lsp.mjs scripts/check-python-lsp.mjs scripts/check-generic-lsp.mjs
                           # 31/31
npm run test:docs-paths    # 2/2
```

通用专项覆盖：

- 专用 Provider 优先：`.py` 仍选专用 Provider，`.go` / `.unknown` 落到 `generic`；
- 默认表启动真实 stdio LSP：查询、`didOpen` 的 `languageId`、来源命令都正确；
- 用户配置可追加扩展名、覆盖参数，并支持 `"*"` 通配项；
- 缺失命令时 Provider 仍被选中，但明确报
  `通用 LSP 为 .go 配置了 … 但没有找到可执行文件`；
- 未配置扩展名时明确报 `通用 LSP 没有为 .unknown 配置语言服务`，不会返回假结果。

## 生产注册核对

用本任务构建出的 `out-test` 构造与主进程相同的注册表
（TypeScript + Java + Python + Generic），临时工程里放 `.ts`、`.java`、`.py`、
`.go`、`.rs`、`.unknown`：

- `selection`：`.ts -> typescript`、`.java -> java`、`.py -> python`、
  `.go/.rs/.unknown -> generic`；
- `status()` 出现 `id=generic`、`fallback=true`，扩展名表覆盖 25 个默认语言；
- 本机没有 gopls / rust-analyzer：`.go` / `.rs` 由通用 Provider 选中，
  客户端为 `null`，错误明确写出配置命令缺失；
- `.unknown` 明确提示在 `<userData>/lsp-servers.json` 里为扩展名配置服务；
- TypeScript 定义跳转仍然正常，证明新增 fallback 没有改变专用 Provider 行为。

原始结果：[production-probe.json](../../evidence/generic-lsp-provider-20261213/production-probe.json)。

补充真实服务验证：本机已安装 `clangd`，用临时 `main.c` 走生产构建的
`GenericLspProvider`，`providerFor()` 返回 `generic`，定义跳转回到 `add`
声明（1-based `line=1, character=5`），`documentSymbol` 列出 `add` 与 `main`。
原始结果：[clangd-probe.json](../../evidence/generic-lsp-provider-20261213/clangd-probe.json)。

## 真机

启动方式：

```bash
cd desktop-agent-macos
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run dev:local
```

验证前停止了旧 `two-hour` worktree 的实例；未设置 `THINKFUSION_USER_DATA`，
使用默认数据目录 `~/Library/Application Support/thinkfusion-ai`。

窗口事实：

- CDP target：`ThinkFusion`，`http://localhost:5173/`；
- `document.title = ThinkFusion`，`typeof window.agentAPI = object`；
- `getPlatform() = darwin`，`readyState = complete`，viewport `1396 × 800`；
- 截图：[window.png](../../evidence/generic-lsp-provider-20261213/window.png)；
- 窗口事实：[window.json](../../evidence/generic-lsp-provider-20261213/window.json)；
- 进程参数：[process.txt](../../evidence/generic-lsp-provider-20261213/process.txt)。

验证结束后已停止本次 dev 实例，未留下第二个窗口。

## 未验证

- 真实 gopls / rust-analyzer / clangd 大型工程的工程导入与语义结果；本机
  `clangd` 的小型 C 文件定义/符号已验证，但不能替代大型工程验收。
- 各通用语言服务在大型工程上的内存、启动时延与诊断发布时延。

这些项需要本机安装对应服务后补做；假 LSP 子进程通过不能替代真实服务验收。
