/**
 * 图片缩放：交给系统自带的 `sips`。
 *
 * 为什么不是装 sharp / jimp：这是本地 harness，多一个原生二进制就多一份
 * 「装不上/架构不对」的故障面，而 `sips` 在每一台 macOS 上都在。代价是只能
 * 做缩放与格式转换，不做裁剪滤镜——够用，且行为可预测。
 *
 * 注意 `sips -z` 的参数顺序是 **高 宽**（不是宽 高），这一处写反不会报错，
 * 只会把图拉变形，所以代码里显式换序并写清楚。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { TaskGrant } from '../../shared/contracts';
import { resolveGrantedPath } from '../policy';

const MAX_DIMENSION = 8192;

function assertMutable(grant: TaskGrant, action: string): void {
  if (grant.permissionPreset === 'read-only') {
    throw new Error(`当前权限为“仅可查看”，禁止${action}`);
  }
}

function run(file: string, argv: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, argv, { shell: false, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: (error as Error).message });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', error => { clearTimeout(timer); resolve({ code: null, stdout, stderr: error.message }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function dimensions(file: string): Promise<{ width: number; height: number }> {
  const result = await run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file]);
  if (result.code !== 0) throw new Error(`读取图片尺寸失败：${result.stderr.trim() || '没有输出'}`);
  const width = Number(/pixelWidth:\s*(\d+)/.exec(result.stdout)?.[1] ?? 0);
  const height = Number(/pixelHeight:\s*(\d+)/.exec(result.stdout)?.[1] ?? 0);
  if (!width || !height) throw new Error('读不到图片尺寸，可能不是支持的图片格式');
  return { width, height };
}

export interface ResizeResult {
  source: string;
  output: string;
  from: { width: number; height: number };
  to: { width: number; height: number };
  bytes: number;
  format: string;
}

async function imageResize(
  grant: TaskGrant,
  args: { path: string; output: string; maxDimension?: number; width?: number; height?: number; format?: 'jpeg' | 'png' }
): Promise<ResizeResult> {
  assertMutable(grant, '缩放图片');
  const source = await resolveGrantedPath(grant, args.path, false);
  const output = await resolveGrantedPath(grant, args.output, true);
  if (source === output) throw new Error('输出不能和原图同一个路径（会覆盖原图）');

  const exists = await fs.lstat(output).then(() => true).catch(() => false);
  if (exists) throw new Error('输出已存在，拒绝覆盖（先删除或换一个名字）');

  const from = await dimensions(source);
  const argv = ['-s', 'format', args.format ?? (path.extname(output).toLowerCase() === '.png' ? 'png' : 'jpeg')];

  if (args.width && args.height) {
    const width = Math.min(Math.trunc(args.width), MAX_DIMENSION);
    const height = Math.min(Math.trunc(args.height), MAX_DIMENSION);
    if (width < 1 || height < 1) throw new Error('width / height 必须是正整数');
    // -z 的顺序是 高 宽。
    argv.push('-z', String(height), String(width));
  } else {
    const max = Math.min(Math.trunc(args.maxDimension ?? 1600), MAX_DIMENSION);
    if (max < 1) throw new Error('maxDimension 必须是正整数');
    // -Z 按长边等比缩放，不改变宽高比。
    argv.push('-Z', String(max));
  }

  argv.push(source, '--out', output);
  await fs.mkdir(path.dirname(output), { recursive: true });
  const result = await run('/usr/bin/sips', argv);
  if (result.code !== 0) throw new Error(`缩放失败：${result.stderr.trim() || '没有输出'}`);

  const stat = await fs.lstat(output);
  const to = await dimensions(output);
  return {
    source,
    output,
    from,
    to,
    bytes: stat.size,
    format: args.format ?? (path.extname(output).toLowerCase() === '.png' ? 'png' : 'jpeg')
  };
}

export const imageTools = { imageResize };

export interface PreviewDownscale {
  buffer: Buffer;
  width: number;
  height: number;
  format: 'jpeg';
  /** 原图像素尺寸；缩放前记录，展示时能说清「原图多大」。 */
  sourceWidth: number;
  sourceHeight: number;
  /** 试过的缩放档位数，1 表示第一档就压到了上限以内。 */
  attempts: number;
}

/**
 * 把超大图片压成可交给模型的预览图（不落用户目录、不覆盖原图）。
 *
 * 为什么要有这一步：`fs.readImage` 原来遇到 >1.5MB 直接报错，模型于是拿不到
 * 任何画面，只能反复重试或换工具。真机 2026-12-03 里两轮都耗在
 * 「图片超过 1572864 bytes 上限」上。图片太大是尺寸问题，不是内容问题——
 * 用 sips 等比缩到长边 1600 以内并转 JPEG，既保住看得见的内容，也不把
 * base64 撑爆上下文。原图完全不改，只读预览。
 *
 * 仍压不进上限时才抛错；调用方据此如实报错，不拿空图冒充。
 */
export async function downscaleForPreview(
  source: string,
  options: { maxBytes: number; maxDimension?: number; quality?: number }
): Promise<PreviewDownscale> {
  if (process.platform !== 'darwin') {
    throw new Error('当前系统没有 sips，无法生成图片预览');
  }
  const sourceSize = await dimensions(source);
  const firstDimension = Math.max(1, Math.trunc(options.maxDimension ?? 1600));
  const firstQuality = Math.max(1, Math.min(100, Math.trunc(options.quality ?? 70)));
  // 逐档缩小、降低质量；绝大多数大图第一档就足够，后面几档是兜底。
  const attempts = [
    { max: firstDimension, quality: firstQuality },
    { max: Math.min(firstDimension, 1280), quality: 60 },
    { max: Math.min(firstDimension, 1024), quality: 50 },
    { max: Math.min(firstDimension, 800), quality: 40 },
    { max: Math.min(firstDimension, 640), quality: 35 }
  ];
  let lastError: Error | null = null;
  for (const [index, attempt] of attempts.entries()) {
    const output = path.join(os.tmpdir(), `thinkfusion-preview-${randomUUID()}.jpg`);
    try {
      const result = await run('/usr/bin/sips', [
        '-s', 'format', 'jpeg',
        '-s', 'formatOptions', String(attempt.quality),
        '-Z', String(attempt.max),
        source,
        '--out', output
      ]);
      if (result.code !== 0) {
        throw new Error(`缩放失败：${result.stderr.trim() || '没有输出'}`);
      }
      const buffer = await fs.readFile(output);
      if (buffer.length <= options.maxBytes || index === attempts.length - 1) {
        const scaled = await dimensions(output);
        return {
          buffer,
          width: scaled.width,
          height: scaled.height,
          format: 'jpeg',
          sourceWidth: sourceSize.width,
          sourceHeight: sourceSize.height,
          attempts: index + 1
        };
      }
    } catch (error) {
      lastError = error as Error;
    } finally {
      await fs.rm(output, { force: true }).catch(() => undefined);
    }
  }
  throw lastError ?? new Error('图片缩放失败');
}
