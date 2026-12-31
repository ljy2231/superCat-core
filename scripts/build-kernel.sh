#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
"$ROOT/scripts/fetch-official.sh"
"$ROOT/scripts/extract-kernel.sh"
"$ROOT/scripts/build-shims.sh"
