#!/usr/bin/env bash
# 开发启动前确保 AX helper 可用：只在缺失或源码更新时编译。
# 非 macOS 跳过；没有 swiftc 时给出明确提示，但不阻断仅截图/普通问答的开发。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SOURCE="$ROOT/native/macos/ax-bridge.swift"
TARGET="$ROOT/resources/ax-bridge"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "AX helper: 已是最新（${TARGET}）"
  exit 0
fi

if [[ -x "$TARGET" && "$TARGET" -nt "$SOURCE" ]]; then
  echo "AX helper: 已是最新（${TARGET}）"
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "AX helper: 已是最新（${TARGET}）"
  echo "安装后运行：npm run build:ax:mac" >&2
  exit 0
fi

bash "$ROOT/scripts/build-ax-bridge.sh"
