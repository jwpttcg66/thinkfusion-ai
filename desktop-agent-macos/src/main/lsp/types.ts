/**
 * 语言服务对外的统一类型。
 *
 * 上层工具（definition / references / hover / symbols / diagnostics / context /
 * impact）只认这一组结构，不关心背后是 tsserver 还是标准 LSP 进程。位置一律
 * 1-based：模型与界面看到的是「第几行第几列」，转换在各自客户端内部完成。
 */

export interface CodePosition {
  file: string;
  line: number;
  character: number;
}

export interface CodeLocation {
  path: string;
  line: number;
  character: number;
  /** 该位置所在行的原文（截断到 200 字），给模型一个可读的锚点。 */
  preview?: string;
}

export interface CodeHover {
  display: string;
  documentation: string;
}

export interface CodeSymbol {
  name: string;
  kind: string;
  path: string;
  line: number;
  character: number;
}

export interface CodeDiagnostic {
  path: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  message: string;
  /** 产生这条诊断的语言服务：tsserver / jdtls / pyright-langserver / pylsp 等。 */
  source: string;
  code?: string;
}

/**
 * 一个语言服务客户端必须能回答的五件事。
 *
 * 只有这五件：读符号、跳定义、找引用、看签名、要诊断。实现方可以额外提供
 * 能力，但工具层不依赖额外接口，避免换语言服务时又要改一遍调用链。
 */
export interface LanguageServerClient {
  /** 结果里标注的来源；不写「lsp」这种泛称，要能追溯到具体服务。 */
  readonly source: string;
  definition(position: CodePosition): Promise<CodeLocation[]>;
  references(position: CodePosition): Promise<CodeLocation[]>;
  hover(position: CodePosition): Promise<CodeHover | null>;
  symbols(file: string, max?: number): Promise<CodeSymbol[]>;
  diagnostics(file: string): Promise<CodeDiagnostic[]>;
  dispose(): void;
}
