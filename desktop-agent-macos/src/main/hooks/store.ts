/**
 * 钩子配置存储。
 *
 * 读取顺序（后者覆盖前者，按命令去重）：
 * 1. 用户配置 `userData/hooks.json`（与 Codex / Claude 同形，可直接用 rtk 钩子）；
 * 2. 已启用插件声明的钩子（目前没有插件清单字段，预留）。
 * 只读文件，不执行任何命令；执行在 runner。
 */

import fs from 'node:fs';
import path from 'node:path';
import { hookEntries, parseHooksConfig, type HookEntryView, type HooksConfig } from '../../shared/hooks';

export class HooksStore {
  private cache: { at: number; size: number; config: HooksConfig; errors: string[] } | null = null;

  constructor(private readonly file: string) {}

  get path(): string {
    return this.file;
  }

  load(): { config: HooksConfig; errors: string[] } {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { config: { hooks: {} }, errors: [] };
      return { config: { hooks: {} }, errors: [`读取钩子配置失败：${String((error as Error).message ?? error)}`] };
    }
    const stat = fs.statSync(this.file);
    if (this.cache && this.cache.at === stat.mtimeMs && this.cache.size === stat.size) {
      return { config: this.cache.config, errors: this.cache.errors };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const errors = [`钩子配置不是合法 JSON：${String((error as Error).message ?? error)}`];
      this.cache = { at: stat.mtimeMs, size: stat.size, config: { hooks: {} }, errors };
      return { config: { hooks: {} }, errors };
    }
    const { config, errors } = parseHooksConfig(parsed);
    this.cache = { at: stat.mtimeMs, size: stat.size, config, errors };
    return { config, errors };
  }

  list(): HookEntryView[] {
    return hookEntries(this.load().config);
  }

  /** 界面的刷新按钮：清缓存后重新读盘。 */
  reload(): { entries: HookEntryView[]; errors: string[]; path: string } {
    this.cache = null;
    const { errors } = this.load();
    return { entries: this.list(), errors, path: this.file };
  }

  /** 写入用户配置（导入或编辑）；只保存合法结构。接受 JSON 文本或对象。 */
  save(raw: unknown): { entries: HookEntryView[]; errors: string[] } {
    let parsed = raw;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { entries: [], errors: ['钩子配置不是合法 JSON'] };
      }
    }
    const { config, errors } = parseHooksConfig(parsed);
    if (errors.length > 0) return { entries: hookEntries(config), errors };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, `${JSON.stringify({ hooks: config.hooks }, null, 2)}\n`, { mode: 0o600 });
    this.cache = null;
    return { entries: this.list(), errors: [] };
  }
}
