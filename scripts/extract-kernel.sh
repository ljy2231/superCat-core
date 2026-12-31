#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEB="${1:-$ROOT/upstream/linuxqq_3.2.36-55723_amd64.deb}"
OUT="${2:-$ROOT/kernel}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

[[ -f "$DEB" ]] || { echo "找不到官方安装包: $DEB" >&2; exit 1; }
dpkg-deb -x "$DEB" "$TMP/root"
APP="$TMP/root/opt/QQ/resources/app"

# Never recursively remove a caller-supplied path. Only populate an empty
# directory or refresh the known files in a previously generated kernel.
if [[ -L "$OUT" || -L "$OUT/sharp-lib" ]]; then
  echo '内核输出目录不能是符号链接' >&2
  exit 1
fi
mkdir -p -- "$OUT"
if [[ ! -f "$OUT/kernel.json" && -n "$(ls -A -- "$OUT")" ]]; then
  echo '输出目录非空且不是已生成的内核目录，拒绝覆盖' >&2
  exit 1
fi
mkdir -p -- "$OUT/sharp-lib"

# QQNT 原生核心与它直接依赖的本地库。UI 资源（application.asar、renderer、
# 浏览器壳、多媒体 SDK 等）不进入内核。
for f in \
  wrapper.node \
  major.node \
  libbugly.so \
  libcrbase.so \
  libssh2.so.1 \
  libunwind.so.8 \
  libunwind-x86_64.so.8 \
  cacert.pem \
  pub.key \
  package.json
do
  if [[ -f "$APP/$f" ]]; then
    install -m 644 "$APP/$f" "$OUT/$f"
  elif [[ "$f" != "major.node" && "$f" != "package.json" ]]; then
    echo "缺少内核文件: $f" >&2
    exit 1
  fi
done
install -m 644 "$APP/sharp-lib/libvips-cpp.so.42" "$OUT/sharp-lib/libvips-cpp.so.42"

python3 - "$APP" "$DEB" "$OUT" <<'PY'
import hashlib
import json
import pathlib
import re
import sys

app = pathlib.Path(sys.argv[1])
deb = pathlib.Path(sys.argv[2])
out = pathlib.Path(sys.argv[3])

package = json.loads((app / 'package.json').read_text())
version = package.get('version', '')
build = version.split('-', 1)[1] if '-' in version else ''

major = (app / 'major.node').read_bytes()
appid = None
marker = b'QQAppId/'
pos = 0
while True:
    pos = major.find(marker, pos)
    if pos < 0:
        break
    start = pos + len(marker)
    end = major.find(b'\x00', start)
    if end < 0:
        break
    value = major[start:end].decode('utf-8', 'replace')
    if value.isdigit():
        appid = value
        break
    pos = end + 1

qua_match = re.search(rb'V1_LNX_NQ_[0-9]+\.[0-9]+\.[0-9]+_[0-9]+_GW_B', major)
qua = qua_match.group(0).decode() if qua_match else f'V1_LNX_NQ_{version.replace("-", "_")}_GW_B'

sha256 = hashlib.sha256(deb.read_bytes()).hexdigest()
meta = {
    'name': 'QQNT Linux x64 kernel',
    'qqVersion': version,
    'build': build,
    'platform': 'linux',
    'arch': 'x64',
    'appid': appid,
    'qua': qua,
    'abi': 137,
    'node': '24.x',
    'entry': 'wrapper.node',
    'sourcePackage': {
        'file': deb.name,
        'sha256': sha256,
    },
}
(out / 'kernel.json').write_text(json.dumps(meta, ensure_ascii=False, indent=2) + '\n')
print(json.dumps(meta, ensure_ascii=False, indent=2))
PY
