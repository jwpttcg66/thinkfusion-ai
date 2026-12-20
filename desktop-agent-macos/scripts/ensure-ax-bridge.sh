#!/usr/bin/env bash
# 开发启动前确保 AX helper 可用：只在缺失或源码更新时编译。
# 非 macOS 跳过；没有 swiftc 或编译失败时给出明确提示，但**不阻断**
# 仅截图 / 普通问答的开发——辅助功能只是可选能力。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SOURCE="$ROOT/native/macos/ax-bridge.swift"
TARGET="$ROOT/resources/ax-bridge"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "AX helper: 非 macOS，跳过（辅助功能不可用）"
  exit 0
fi

if [[ -x "$TARGET" && "$TARGET" -nt "$SOURCE" ]]; then
  echo "AX helper: 已是最新（${TARGET}）"
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "AX helper: 没有 swiftc，辅助功能不可用；应用其余部分照常启动。" >&2
  echo "装好 Xcode Command Line Tools 后运行：npm run build:ax:mac" >&2
  exit 0
fi

if ! bash "$ROOT/scripts/build-ax-bridge.sh"; then
  echo "AX helper: 编译失败，辅助功能不可用；应用其余部分照常启动。" >&2
  echo "修好 Swift 工具链后运行：npm run build:ax:mac" >&2
fi
exit 0
