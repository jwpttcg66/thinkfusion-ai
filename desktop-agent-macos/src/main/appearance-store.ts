/**
 * 外观偏好的持久化。
 *
 * 文件故意保持人可编辑；读取时逐项回退，坏值/未知主题不会阻止应用启动。
 * 写入用同目录临时文件 + rename，避免半个 JSON 让设置和启动两头堵。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_APPEARANCE,
  mergeAppearance,
  normalizeAppearance,
  type AppearancePatch,
  type AppearancePreferences
} from '../shared/appearance';

export class AppearanceStore {
  private cached: AppearancePreferences | null = null;

  constructor(private readonly file: string) {}

  read(): AppearancePreferences {
    if (this.cached) return this.cached;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      this.cached = normalizeAppearance(raw);
    } catch {
      this.cached = { ...DEFAULT_APPEARANCE };
    }
    return this.cached;
  }

  save(patch: AppearancePatch): AppearancePreferences {
    const next = mergeAppearance(this.read(), patch);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = path.join(path.dirname(this.file), `.appearance.${String(process.pid)}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, this.file);
    this.cached = next;
    return next;
  }

  reset(): AppearancePreferences {
    return this.save({ ...DEFAULT_APPEARANCE });
  }
}
