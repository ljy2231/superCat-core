'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fromNative, toCQ, toNative } = require('../src/segments.cjs');

test('fromNative handles text, mention, face and media without leaking paths or URLs', () => {
  const out = fromNative([
    { elementType: 1, textElement: { content: 'hello', atType: 0 } },
    { elementType: 1, textElement: { content: '@friend', atType: 2, atUid: '', atNtUid: 'uid-1' } },
    { elementType: 6, faceElement: { faceIndex: 14, faceText: '[微笑]' } },
    { elementType: 2, picElement: {
      fileName: '/tmp/a.png', filePath: '/tmp/a.png', sourcePath: '/tmp/a.png',
      originImageUrl: 'https://temporary.invalid/x', fileUuid: 'pic-1', fileSize: 42,
    } },
    { elementType: 4, pttElement: { filePath: '/tmp/a.amr', fileName: 'a.amr', fileUuid: 'voice-1', duration: 3 } },
    { elementType: 5, videoElement: { filePath: '/tmp/a.mp4', fileName: 'a.mp4', fileUuid: 'video-1' } },
    { elementType: 3, fileElement: { filePath: '/tmp/a.txt', fileName: 'a.txt', fileUuid: 'file-1' } },
  ], { resolveUin: uid => uid === 'uid-1' ? 12345 : undefined });
  assert.deepEqual(out.slice(0, 3), [
    { type: 'text', data: { text: 'hello' } },
    { type: 'at', data: { qq: '12345' } },
    { type: 'face', data: { id: '14' } },
  ]);
  assert.equal(out[3].data.file, 'a.png');
  assert.equal(out[3].data.url, undefined);
  assert.equal(out[4].data.file, 'a.amr');
  assert.equal(out[5].data.file, 'a.mp4');
  assert.equal(out[6].data.file, 'a.txt');
});

test('fromNative maps ATTYPEME through selfId and drops pure system information', () => {
  assert.deepEqual(fromNative([
    { elementType: 1, textElement: { content: '@我', atType: 4, atUid: '', atNtUid: '' } },
    { elementType: 999, content: '未知文字' },
    { elementType: 8, grayTipElement: { wording: '系统提示' } },
  ], { selfId: 24680 }), [
    { type: 'at', data: { qq: '24680' } },
    { type: 'text', data: { text: '未知文字' } },
  ]);
});

test('toCQ escapes text and parameters', () => {
  const cq = toCQ([
    { type: 'text', data: { text: 'a&[]' } },
    { type: 'at', data: { qq: '123' } },
    { type: 'face', data: { id: 14 } },
    { type: 'image', data: { file: 'x&y.png' } },
  ]);
  assert.equal(cq, 'a&amp;&#91;&#93;[CQ:at,qq=123][CQ:face,id=14][CQ:image,file=x&amp;y.png]');
});

test('toNative parses basic CQ and emits QQNT elements', async () => {
  const out = await toNative('hi [CQ:face,id=14][CQ:at,qq=123]', {
    group: true,
    resolveUid: async uin => `uid-${uin}`,
  });
  assert.equal(out.length, 3);
  assert.equal(out[0].textElement.content, 'hi ');
  assert.equal(out[1].faceElement.faceIndex, 14);
  assert.equal(out[2].textElement.atUid, '123');
  assert.equal(out[2].textElement.atNtUid, 'uid-123');
});

test('toNative accepts autoEscape text and a single object', async () => {
  const escaped = await toNative('&amp; [CQ:face,id=14]', { autoEscape: true });
  assert.equal(escaped[0].textElement.content, '&amp; [CQ:face,id=14]');
  const single = await toNative({ type: 'text', data: { text: 'ok' } });
  assert.equal(single[0].textElement.content, 'ok');
  await assert.rejects(() => toNative(''), { name: 'RangeError' });
});

test('toNative limits CQ string segments before conversion', async () => {
  const message = Array.from({ length: 101 }, () => '[CQ:face,id=14]').join('');
  await assert.rejects(() => toNative(message), { name: 'RangeError' });
});

test('toNative rejects private at, all-at, uploads and unsupported mixed input', async () => {
  await assert.rejects(() => toNative({ type: 'at', data: { qq: '123' } }), { name: 'RangeError' });
  await assert.rejects(() => toNative('[CQ:at,qq=all]', { group: true, resolveUid: async () => 'uid' }), { name: 'RangeError' });
  await assert.rejects(() => toNative('[CQ:image,file=x.png]'), { name: 'TypeError' });
  await assert.rejects(() => toNative([
    { type: 'text', data: { text: 'ok' } },
    { type: 'image', data: { file: 'x.png' } },
  ]), { name: 'TypeError' });
});

test('toNative rejects malformed or oversized input with Chinese errors', async () => {
  await assert.rejects(() => toNative('[CQ:face,id=abc]'), error => error instanceof TypeError && /[\u4e00-\u9fff]/.test(error.message));
  await assert.rejects(() => toNative('x'.repeat(20_001)), error => error instanceof RangeError && /[\u4e00-\u9fff]/.test(error.message));
  await assert.rejects(() => toNative('[CQ:face,id=14', { autoEscape: false }), { name: 'TypeError' });
});
