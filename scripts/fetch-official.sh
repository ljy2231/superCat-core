#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
URL="${QQ_DEB_URL:-https://qqdl.gtimg.cn/qqfile/QQNT/9.9.38/beta/1f13231a/linuxqq_3.2.36-55723_amd64.deb}"
FILE="${QQ_DEB_FILE:-linuxqq_3.2.36-55723_amd64.deb}"
EXPECTED_SHA256="${QQ_DEB_SHA256:-68da7d61a0798f79e65788fb8c07497e1800954c3b7110e510a576d21312f48c}"
OUT="$ROOT/upstream/$FILE"

mkdir -p "$ROOT/upstream"

if [[ -f "$OUT" ]] && echo "$EXPECTED_SHA256  $OUT" | sha256sum -c - >/dev/null 2>&1; then
  echo "已存在并校验通过: $OUT"
  exit 0
fi

echo "下载官方 Linux QQ: $URL"
curl -fL --retry 3 --retry-delay 2 -o "$OUT.part" "$URL"
echo "$EXPECTED_SHA256  $OUT.part" | sha256sum -c -
mv "$OUT.part" "$OUT"
echo "已保存: $OUT"
