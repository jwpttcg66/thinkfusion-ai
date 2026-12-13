# Python 通用 LSP Provider 验收记录（2026-12-13）

## 范围

在现有 `LspProviderRegistry` / `StdioLspClient` 通用链路上增加 Python Provider，
让 `.py` / `.pyi` 与 TypeScript、Java 一样走统一的 definition / references /
hover / documentSymbol / diagnostics 接口。

支持的 Python 语言服务：

- Pyright：`pyright-langserver --stdio`；
- basedpyright：`basedpyright-langserver --stdio`；
- python-lsp-server：`pylsp`（默认 stdio）。

本机没有安装 pyright / pylsp，因此没有做真实 Python 语义查询；本报告明确区分
「假 LSP 子进程验证」与「未安装真实服务时的生产行为验证」。应用不自动安装语言服务，
也不会把缺失服务伪装成「没有定义」。

## 实现

- `desktop-agent-macos/src/main/lsp/python.ts`：Python Provider、启动器解析、
  `.py` / `.pyi` 路由、按 root 复用客户端。
- `desktop-agent-macos/src/main/index.ts`：生产注册 PythonProvider。
- `desktop-agent-macos/src/shared/capabilities.ts`：工具描述补充 Python LSP。
- `desktop-agent-macos/scripts/check-python-lsp.mjs`：Python 专项回归。
- `desktop-agent-macos/package.json`：新增 `test:lsp-python`，并加入 `test:all`。
- `docs/spec/LANGUAGE_SERVICES.md`：补充 Python 安装、能力、超时与失败行为。

## 自动化

```bash
npm run typecheck            # 通过
npm run build                # 通过
npm run test:lsp-python      # 7/7，假 pyright/pylsp 子进程
node --test scripts/check-lsp.mjs scripts/check-java-lsp.mjs scripts/check-python-lsp.mjs
                             # 27/27
npm run test:capabilities    # 18/18
npm run test:diagnostics     # 2/2
npm run test:local-tools     # 70/70
```

Python 专项覆盖：

- `.py` / `.pyi` 由 PythonProvider 接管；`.go` 仍明确 `LSP_UNAVAILABLE`；
- pyright 启动参数含 `--stdio`，pylsp 使用默认 stdio；
- definition / references / hover / documentSymbol / push diagnostics / pull diagnostics
  的路径、1-based 坐标、来源与严重级；
- 同一 root 复用客户端，`didOpen` 的 `languageId = python`；
- 工程内 `node_modules/.bin` 自动发现；
- 缺失服务时明确的 `LSP_UNAVAILABLE`，诊断未发布时 `LSP_TIMEOUT`；
- Python 影响分析来源为 `<server>+lsp`，不冒充 `typescript-ast`。

## 生产注册核对

用本任务构建出的 `out-test` 构造与主进程相同的 Provider 注册表
（TypeScript + Java + Python），临时工程里放 `.py`、`.pyi`、`.go`、`.ts`、`.java`：

- `providerFor(main.py) = python`，`providerFor(helper.pyi) = python`；
- `.go` 仍返回 `null`，没有为了 Python 扩大未支持语言的范围；
- 本机没有 Python 语言服务，`registry.get(root, main.py) = null`，
  `unavailableReason` 为
  `LSP_UNAVAILABLE：没有找到 Python 语言服务；安装 pyright（pyright-langserver）或 python-lsp-server（pylsp），或用 THINKFUSION_PYTHON_LSP 指向可执行文件或安装目录`；
- `status()` 同时列出 TypeScript / Java / Python，Python 的扩展名是 `.py`、`.pyi`，
  `available: false` 且带同一条缺失说明；
- TypeScript Provider 仍能启动 tsserver，`b.ts` 的定义跳回 `pkg/a.ts:1`，
  证明新增 Python 注册没有破坏原有语义链路。

原始结果：[production-probe.json](../../evidence/python-lsp-provider-20261213/production-probe.json)。

## 真机

启动方式：

```bash
cd desktop-agent-macos
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run dev:local
```

等价于 `.openidea/run.toml` 的 **ThinkFusion Dev**（CDP 9333）。验证前停止了
旧 `two-hour` worktree 的实例，未设置 `THINKFUSION_USER_DATA`，使用默认数据目录
`~/Library/Application Support/thinkfusion-ai`（进程参数可见）。

窗口事实：

- CDP target：`ThinkFusion`，`http://localhost:5173/`；
- `document.title = ThinkFusion`，`typeof window.agentAPI = object`；
- `getPlatform() = darwin`，viewport `1396 × 800`；
- 截图：[window.png](../../evidence/python-lsp-provider-20261213/window.png)；
- 窗口事实：[window.json](../../evidence/python-lsp-provider-20261213/window.json)；
- 进程参数：[process.txt](../../evidence/python-lsp-provider-20261213/process.txt)。

验证结束后已停止本次 dev 实例，未留下第二个窗口。

## 未验证

- 真实 Pyright / basedpyright / pylsp 进程的初始化、工程配置读取、真实类型推断、
  跨文件引用与诊断发布时延。
- 首次索引大型 Python 工程时的内存与耗时。

这些项需要本机安装对应语言服务后补做；不能由假 LSP 子进程结果替代。
