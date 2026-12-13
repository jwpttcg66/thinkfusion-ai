# 语言服务（LSP）

代码语义导航按「文件后缀 → Provider → 客户端」分层：

```
code.definition / code.references / code.hover / code.symbols
code.context / code.impact / code.diagnostics.lsp
        │
        ▼
LspProviderRegistry（按扩展名选 Provider）
        │
        ├─ TypeScriptProvider → TsServerClient → tsserver（自有协议）
        ├─ JavaProvider       → StdioLspClient → JDT LS（标准 LSP / stdio）
        └─ PythonProvider     → StdioLspClient → pyright-langserver / basedpyright-langserver / pylsp
```

- 位置一律 **1-based**（行、列），协议内部的 0-based 转换在客户端里完成。
- 客户端按工作区根缓存：同一个 root 复用一个语言服务进程；不同 root 互不影响。
- 查询串行：同一个服务一次只跑一个文档生命周期，`didOpen` / 请求 / `didClose` 不交错。
- 拿不到语言服务时明确报 `LSP_UNAVAILABLE` / `LSP_TIMEOUT`，不拿空数组或文本搜索冒充语义结果。

## TypeScript / JavaScript

`TypeScriptProvider` 使用工程自带的 `tsserver`：

- 查找顺序：`<root>/node_modules/typescript/lib/tsserver.js`、调用方提供的额外路径、
  应用自带的 `typescript`。
- 支持 definition / references / quickinfo / navtree / 语义诊断。
- 文件改动按 mtime + size 指纹决定是否重开。

## Java（JDT LS）

`JavaProvider` 用 Eclipse JDT Language Server，通过 `StdioLspClient` 走标准 LSP。

### 安装与配置

应用不捆绑 JDT LS。以下任一方式可用：

1. `THINKFUSION_JDTLS` 指向 `jdtls` 可执行文件，或 JDT LS 安装目录；
2. `JDTLS_HOME` 指向安装目录；
3. `PATH` 里有 `jdtls`；
4. 常见位置：Homebrew、`~/.local/share/jdtls`、`~/jdtls`、
   VS Code / Cursor 的 `redhat.java` 扩展（`.../redhat.java-<version>/server`）。

安装目录必须包含：

- `plugins/org.eclipse.equinox.launcher_*.jar`
- `config_mac` / `config_linux` / `config_win`（按平台选择）

Java 运行时：优先 `JAVA_HOME/bin/java`，其次 PATH 与 Homebrew 常见路径。`probe`
会执行一次 `java -version` 确认 JDK 真的可用。

每个工作区使用独立的 `-data` 目录：`<userData>/jdtls-workspaces/<root 哈希>`，
索引不写进用户工程。

### 能力与限制

- definition / references / hover / documentSymbol / diagnostics。
- 诊断优先用 `textDocument/diagnostic`（服务声明 `diagnosticProvider` 时）；
  否则等待 `textDocument/publishDiagnostics`。超时明确报 `LSP_TIMEOUT`，不返回空数组。
  首次 Maven / Gradle 工程导入可能较慢，可用
  `THINKFUSION_LSP_DIAGNOSTICS_TIMEOUT_MS` 调整等待时间（默认 15000）。
- 影响分析的「调用 / 引用」分级依赖 TypeScript AST。Java 目标没有 AST 时，
  引用一律标 `POSSIBLE`，来源写 `jdtls+lsp`，不冒充 `typescript-ast`。
- `code.ast` 仍然只支持 TypeScript / JavaScript。
- 未配置 JDT LS 时，`.java` 文件会得到明确的 `LSP_UNAVAILABLE`，不会静默换源或用文本搜索兜底。

## Python（Pyright / pylsp）

`PythonProvider` 用标准 LSP 提供 `.py` / `.pyi` 的语义导航，协议同样走
`StdioLspClient`。支持的服务器：

- Pyright：`pyright-langserver --stdio`；
- basedpyright：`basedpyright-langserver --stdio`；
- python-lsp-server：`pylsp`（默认 stdio，不追加参数）。

### 安装与配置

应用不捆绑 Python 语言服务，也不自动安装。以下任一方式可用：

1. `THINKFUSION_PYTHON_LSP` 指向可执行文件、安装目录，或 npm/pip 生成的
   `pyright-langserver.js`；
2. `THINKFUSION_PYRIGHT_LSP` 作为 Pyright 专用别名；
3. 工程内 `node_modules/.bin/pyright-langserver` 或 `.venv/bin/pylsp`；
4. `PATH` 里有 `pyright-langserver` / `basedpyright-langserver` / `pylsp`；
5. 常见位置：`~/.local/bin`、npm 全局 bin、Homebrew、`~/Library/Python/*/bin`、
   pyenv / Python.framework 的 `bin`；
6. 以上都没有时，尝试 `python3 -m pylsp`（只在 `pylsp` 模块已安装时）。

项目自己的 `pyrightconfig.json`、`pyproject.toml`、pylsp 配置由语言服务读取；
宿主只按工作区启动客户端，不覆盖工程配置。

### 能力与限制

- definition / references / hover / documentSymbol / diagnostics。
- 诊断优先用 `textDocument/diagnostic`（服务声明 `diagnosticProvider` 时）；
  否则等待 `textDocument/publishDiagnostics`。超时明确报 `LSP_TIMEOUT`，不返回空数组。
  可用 `THINKFUSION_LSP_DIAGNOSTICS_TIMEOUT_MS` 调整等待时间（默认 15000）。
- 影响分析没有 Python AST；引用一律标 `POSSIBLE`，来源写
  `pyright-langserver+lsp` / `basedpyright-langserver+lsp` / `pylsp+lsp`，
  不冒充 `typescript-ast`。
- 未安装 Python 语言服务时，`.py` / `.pyi` 会得到明确的 `LSP_UNAVAILABLE`，
  不会静默换源、自动安装或用文本搜索兜底。

## 验证

```bash
npm run typecheck
npm run test:lsp        # 原有 tsserver 链路
npm run test:lsp-java   # 通用 stdio 客户端 + Java Provider（假 LSP 子进程，不需要安装 JDT LS）
npm run test:lsp-python # Python Provider（假 pyright/pylsp 子进程，不需要安装 Python 语言服务）
```
