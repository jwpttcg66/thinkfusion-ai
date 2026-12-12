# 图片预览（2026-12-11）

## 问题

工程文件预览只支持目录、源码、文本与 Markdown；PNG/JPG 等图片被判成二进制并拒绝，
用户看不到交付的图片。

## 实现

- `FilePreviewKind` 新增 `image`；视图新增 `image: { mimeType, base64 }`。
- 主进程按扩展名识别 `png/jpg/jpeg/gif/webp/bmp/ico`，整份读盘后返回 mime 与 base64
  （上限 8 MB，超出给 `TOO_LARGE`），同时返回 sha256；不经过文本行解码。
- 渲染层对图片直接显示 `<img>`（data URL），带 mime、大小与 sha 前缀；不读磁盘。
- 非图片二进制仍是 `UNSUPPORTED`；SVG 仍按文本/源码预览，便于阅读。

## 验证

- `check-file-preview` 新增：PNG 返回 `kind=image`、`image/png`、非空 base64、sha256、
  没有文本行；非图片二进制仍拒绝。（12/12）
- 全量 `verify` 625/625。
- 真机（默认数据目录）：临时登记工作区后调用 `readFilePreview` 读取 70 字节 PNG，
  返回 `kind=image`、`image/png`、base64 长度 96、sha256；同一工作区的二进制文件仍为
  `UNSUPPORTED`，登记随后移除。证据：[result.json](../../evidence/image-preview-20261211/result.json)。

## 边界

- 单个图片上限 8 MB（IPC 传输 base64 的成本）；更大的图片明确报 `TOO_LARGE`。
- 不做缩放/压缩，界面上按可用宽度显示。
