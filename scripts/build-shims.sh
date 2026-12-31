#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
g++ -shared -fPIC -O2 -o "$ROOT/shim/libqqcompat.so" "$ROOT/shim/qq-compat.cc" -ldl
echo "已构建 $ROOT/shim/libqqcompat.so"
