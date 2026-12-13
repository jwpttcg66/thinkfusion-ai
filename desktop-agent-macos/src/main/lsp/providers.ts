/**
 * 语言服务 Provider 层：先解析「这个文件归谁管」，再拿客户端。
 *
 * 对齐 DSH 的分层（Tool → Service → Provider → Language Server）：
 * - TypeScript / JavaScript 用工程自带的 tsserver（它说自己的协议）；
 * - Java 用 JDT LS，Python 用 pyright-langserver / basedpyright-langserver / pylsp，
 *   都走标准 LSP（`StdioLspClient`）。
 * - 其余语言没有专用 Provider 时落到通用 LSP Provider，由扩展名配置决定服务。
 *
 * 没有装语言服务器时明确 `LSP_UNAVAILABLE`，不拿正则/文本搜索冒充语义结果。
 *
 * 工作区隔离：专用 Provider 的客户端按 root 缓存；通用 Provider 按
 * root + 扩展名缓存，以保留不同语言的 languageId。不同 root 各自一个实例。
 * 请求串行由各客户端自己保证。
 */

import path from 'node:path';
import { TsServerClient, TsServerManager } from './tsserver';
import type { LanguageServerClient } from './types';

export type { LanguageServerClient } from './types';

export interface LanguageProvider {
  id: string;
  label: string;
  /** 小写扩展名，含点。 */
  extensions: readonly string[];
  /** 这个 root 下能不能启起来；不能时给原因。 */
  probe(root: string): { available: boolean; detail?: string };
  /** 拿这个 root 的客户端；不可用时返回 null。 */
  client(root: string, file?: string): LanguageServerClient | null;
  /** 文件级不可用说明；通用 Provider 用它指出具体扩展名的配置/命令问题。 */
  unavailableReasonFor?(file: string, root?: string): string | undefined;
  dispose?(): void;
}

export class TypeScriptProvider implements LanguageProvider {
  readonly id = 'typescript';
  readonly label = 'TypeScript / JavaScript';
  readonly extensions: readonly string[] = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
  private readonly manager: TsServerManager;

  constructor(extraCandidates: readonly string[] = []) {
    this.manager = new TsServerManager(extraCandidates);
  }

  probe(root: string): { available: boolean; detail?: string } {
    const client = this.manager.get(root);
    return client
      ? { available: true }
      : { available: false, detail: '这个工作区没有找到 tsserver（node_modules/typescript/lib/tsserver.js）' };
  }

  client(root: string): TsServerClient | null {
    return this.manager.get(root);
  }

  dispose(): void {
    this.manager.dispose();
  }
}

export class LspProviderRegistry {
  constructor(
    private readonly providers: readonly LanguageProvider[] = [],
    private readonly fallbackProvider: LanguageProvider | null = null
  ) {}

  providerFor(file: string): LanguageProvider | null {
    const extension = path.extname(file).toLowerCase();
    return this.providers.find(provider => provider.extensions.includes(extension))
      ?? this.fallbackProvider;
  }

  /** 对应 Provider（或兜底 Provider）拿不到客户端时返回 null。 */
  get(root: string, file: string): LanguageServerClient | null {
    return this.providerFor(file)?.client(root, file) ?? null;
  }

  /** 给错误信息用：说清楚是「没装语言服务」，而不是「没有定义」。 */
  unavailableReason(file: string, root?: string): string {
    const provider = this.providerFor(file);
    const extension = path.extname(file).toLowerCase() || '这个文件';
    if (!provider) {
      return `LSP_UNAVAILABLE：${extension} 还没有语言服务 Provider（当前只有 ${this.providers.map(item => item.label).join('、')}）`;
    }
    const fileReason = provider.unavailableReasonFor?.(file, root);
    if (fileReason) return `LSP_UNAVAILABLE：${fileReason}`;
    if (root) {
      const probe = provider.probe(root);
      if (!probe.available) return `LSP_UNAVAILABLE：${probe.detail ?? `${provider.label} 不可用`}`;
    }
    return `LSP_UNAVAILABLE：${provider.label} 客户端不可用`;
  }

  status(root: string): Array<{ id: string; label: string; extensions: readonly string[]; available: boolean; detail?: string; fallback?: boolean }> {
    return this.allProviders().map(provider => {
      const probe = provider.probe(root);
      return {
        id: provider.id,
        label: provider.label,
        extensions: provider.extensions,
        available: probe.available,
        ...(probe.detail ? { detail: probe.detail } : {}),
        ...(provider === this.fallbackProvider ? { fallback: true } : {})
      };
    });
  }

  dispose(): void {
    for (const provider of this.allProviders()) provider.dispose?.();
  }

  private allProviders(): readonly LanguageProvider[] {
    if (!this.fallbackProvider || this.providers.includes(this.fallbackProvider)) {
      return this.providers;
    }
    return [...this.providers, this.fallbackProvider];
  }
}
