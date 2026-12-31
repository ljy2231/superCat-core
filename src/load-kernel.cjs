'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REQUIRED_FILES = ['wrapper.node', 'libbugly.so', 'libcrbase.so', 'libssh2.so.1',
  'libunwind.so.8', 'libunwind-x86_64.so.8', 'cacert.pem', 'pub.key',
  'sharp-lib/libvips-cpp.so.42'];

function readMeta (kernelDir) {
  const metaPath = path.join(kernelDir, 'kernel.json');
  if (!fs.existsSync(metaPath)) {
    throw new Error(`缺少 ${metaPath}；请先运行 scripts/extract-kernel.sh`);
  }
  return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
}

function loadKernel (kernelDir) {
  const meta = readMeta(kernelDir);
  for (const file of REQUIRED_FILES) {
    if (!fs.existsSync(path.join(kernelDir, file))) {
      throw new Error(`内核缺少文件: ${file}`);
    }
  }

  const abi = String(process.versions.modules);
  if (meta.abi && abi !== String(meta.abi)) {
    throw new Error(
      `Node ABI 不匹配：内核要求 ${meta.abi}（Node ${meta.node}），当前是 ${abi}（Node ${process.version}）。` +
      '请使用 Node 24.x 运行。'
    );
  }

  const module_ = { exports: {} };
  process.dlopen(module_, path.join(kernelDir, 'wrapper.node'));
  return { wrapper: module_.exports, meta, kernelDir };
}

module.exports = { loadKernel, readMeta, REQUIRED_FILES };
