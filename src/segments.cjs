'use strict';

// QQNT MessageElement <-> OneBot 11. No access to the filesystem or network.
const MAX_SEGMENTS = 100;
const MAX_TEXT = 20_000;
const media = new Map([
  [2, ['image', 'picElement']], [3, ['file', 'fileElement']],
  [4, ['record', 'pttElement']], [5, ['video', 'videoElement']],
]);

function checkedText (value) {
  if (typeof value !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw new TypeError('文本格式无效');
  if (value.length > MAX_TEXT) throw new RangeError('文本长度超过限制');
  return value;
}

function uin (value) {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  if (/^[1-9]\d{0,11}$/.test(value)) return String(value);
}

function faceId (value) {
  if (!['string', 'number'].includes(typeof value) || !/^\d{1,5}$/.test(value)) throw new TypeError('表情编号无效');
  return Number(value);
}

function fileName (value, fallback) {
  if (typeof value !== 'string' || /^\s*(?:[a-z]+:|\/\/)/i.test(value)) return fallback;
  const name = value.split(/[?#]/, 1)[0].split(/[\\/]/).pop();
  return name && name.length <= 512 && !/[\x00-\x1f\x7f]/.test(name) ? name : fallback;
}

function fromNative (elements, { selfId, resolveUin } = {}) {
  if (!Array.isArray(elements)) throw new TypeError('原生消息段必须是数组');
  const result = [];
  let length = 0;
  for (const element of elements) {
    if (!element || element.elementType === 8 || element.grayTipElement) continue;
    const text = element.textElement;
    const type = Number(element.elementType);
    if (type === 6 || element.faceElement) {
      try { result.push({ type: 'face', data: { id: String(faceId(element.faceElement?.faceIndex)) } }); } catch { /* unknown face */ }
    } else if (media.has(type)) {
      // Project only safe display metadata. Never include paths, temporary
      // links, raw IDs, or arbitrary fields from a QQNT media object.
      const [kind, field] = media.get(type);
      const body = element[field] || {};
      const data = { file: fileName(body.fileName, kind) };
      if (/^\d{1,20}$/.test(body.fileSize)) data.file_size = String(body.fileSize);
      if (kind === 'record' && /^\d{1,8}$/.test(body.duration)) data.duration = Number(body.duration);
      result.push({ type: kind, data });
    } else {
      let qq;
      if (text?.atType === 1) qq = 'all';
      if (text?.atType === 4) qq = uin(selfId);
      if (text?.atType === 2 || text?.atType === 4) {
        qq ??= uin(text.atUid);
        if (!qq && text.atNtUid) qq = uin(resolveUin?.(text.atNtUid));
      }
      if (qq) result.push({ type: 'at', data: { qq } });
      else {
        const content = text?.content ?? element.markdownElement?.content ?? element.content ?? element.text;
        if (typeof content !== 'string' || !content) continue;
        length += checkedText(content).length;
        result.push({ type: 'text', data: { text: content } });
      }
    }
    if (result.length > MAX_SEGMENTS || length > MAX_TEXT) throw new RangeError('消息过长');
  }
  return result;
}

const escapeText = s => s.replaceAll('&', '&amp;').replaceAll('[', '&#91;').replaceAll(']', '&#93;');
const decodeText = s => s.replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');

function toCQ (segments) {
  return segments.map(({ type, data }) => {
    if (type === 'text') return escapeText(checkedText(data.text));
    if (type === 'face') return `[CQ:face,id=${faceId(data.id)}]`;
    if (type === 'at' && (data.qq === 'all' || uin(data.qq))) return `[CQ:at,qq=${data.qq}]`;
    if (['image', 'record', 'video', 'file'].includes(type)) {
      const name = escapeText(fileName(data.file, type)).replaceAll(',', '&#44;');
      return `[CQ:${type},file=${name}]`;
    }
    throw new TypeError('不支持的消息段类型');
  }).join('');
}

function parseCQ (message) {
  const result = [];
  let cursor = 0;
  while (cursor < message.length) {
    const start = message.indexOf('[CQ:', cursor);
    const before = message.slice(cursor, start < 0 ? message.length : start);
    if (before) result.push({ type: 'text', data: { text: decodeText(before) } });
    if (start < 0) break;
    const end = message.indexOf(']', start + 4);
    if (end < 0) throw new TypeError('CQ 码未闭合');
    const [type, ...fields] = message.slice(start + 4, end).split(',');
    const data = Object.create(null);
    for (const field of fields) {
      const split = field.indexOf('=');
      const key = field.slice(0, split);
      if (split < 1 || Object.hasOwn(data, key)) throw new TypeError('CQ 参数格式无效');
      data[key] = decodeText(field.slice(split + 1).replaceAll('&#44;', ','));
    }
    result.push({ type, data });
    if (result.length > MAX_SEGMENTS) throw new RangeError('消息段数量超过限制');
    cursor = end + 1;
  }
  return result;
}

function fields (obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(obj)) ||
      Object.keys(obj).some(key => !allowed.includes(key))) throw new TypeError('消息段字段无效');
}

async function toNative (message, { autoEscape = false, resolveUid, group = false } = {}) {
  let segments;
  if (typeof message === 'string') {
    checkedText(message);
    segments = autoEscape ? [{ type: 'text', data: { text: message } }] : parseCQ(message);
  } else segments = Array.isArray(message) ? message : [message];
  if (!segments.length || segments.length > MAX_SEGMENTS) throw new RangeError('消息为空或段数超限');

  // Validate the whole message before resolving any UIDs or dispatching it.
  let length = 0;
  const elements = segments.map(segment => {
    fields(segment, ['type', 'data']);
    const { type, data } = segment;
    if (type === 'face') {
      fields(data, ['id']);
      const id = faceId(data.id);
      return { elementType: 6, elementId: '', faceElement: { faceIndex: id, faceType: id < 222 ? 1 : 2, sourceType: 1 } };
    }
    let content, atUid = '';
    if (type === 'at') {
      fields(data, ['qq', 'name']);
      atUid = uin(data.qq);
      if (!group || !atUid) throw new RangeError('仅支持群聊中 @ 单个用户');
      if (data.name !== undefined && checkedText(data.name).length > 512) throw new RangeError('at 名称过长');
      content = '@' + (data.name || atUid);
    } else if (type === 'text') {
      fields(data, ['text']);
      content = checkedText(data.text);
      if (!content) throw new RangeError('文本段不能为空');
    } else throw new TypeError('仅支持发送 text、at 和 face 消息段');
    length += content.length;
    if (length > MAX_TEXT) throw new RangeError('消息长度超过限制');
    return { elementType: 1, elementId: '', textElement: { content, atType: atUid ? 2 : 0, atUid, atTinyId: '', atNtUid: '' } };
  });
  for (const { textElement } of elements) {
    if (!textElement?.atUid) continue;
    const uid = await resolveUid?.(textElement.atUid);
    if (typeof uid !== 'string' || !/^[\w-]{1,256}$/.test(uid)) throw new TypeError('QQ 号解析失败');
    textElement.atNtUid = uid;
  }
  return elements;
}

module.exports = { fromNative, toCQ, toNative };
