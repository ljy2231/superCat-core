'use strict';

const { EventEmitter } = require('node:events');
const { randomInt } = require('node:crypto');
const { fromNative, toCQ, toNative } = require('./segments.cjs');
const pkg = require('../package.json');

const seconds = () => Math.floor(Date.now() / 1000);
const ok = data => ({ status: 'ok', retcode: 0, data });
const fail = (retcode, message) => ({ status: 'failed', retcode, data: null, message, wording: message });
const unavailable = () => fail(1403, 'QQ 消息会话尚未就绪或已断开');

function asId (value) {
  if (!['string', 'number', 'bigint'].includes(typeof value)) return 0;
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0;
}

function flag (value) {
  if ([true, 1, 'true', '1'].includes(value)) return true;
  if ([false, 0, 'false', '0', undefined].includes(value)) return false;
  throw new TypeError('auto_escape 必须为布尔值');
}

// QQNT message IDs are 64-bit strings. Never convert them to JS numbers or
// expose them as OneBot's int32 message_id. Only retain the current session.
class MessageCache {
  constructor (limit) {
    this.limit = limit;
    this.nextId = randomInt(1, 0x7fffffff);
    this.records = new Map();
    this.seen = new Map();
  }

  save (peer, nativeId, event) {
    const key = `${peer.chatType}:${peer.peerUid}:${nativeId}`;
    if (this.seen.has(key)) return { id: this.seen.get(key), fresh: false };
    if (this.records.size >= this.limit) {
      const oldest = this.records.keys().next().value;
      this.seen.delete(this.records.get(oldest).key);
      this.records.delete(oldest);
    }
    const id = this.nextId;
    this.nextId = id === 0x7fffffff ? 1 : id + 1;
    this.seen.set(key, id);
    this.records.set(id, { peer, nativeId: String(nativeId), key, event: { ...event, message_id: id } });
    return { id, fresh: true };
  }
}

class OneBot extends EventEmitter {
  constructor ({ log = () => {}, cacheSize = 2048 } = {}) {
    super();
    this.log = log;
    this.cacheSize = cacheSize;
    this.active = 0;
  }

  get online () { return this.session?.ready === true; }
  get selfId () { return this.online ? asId(this.session.user.uin) : 0; }

  attach (session) {
    if (!session.ready || !asId(session.user.uin)) throw new Error('无法接入尚未就绪的会话');
    if (this.session) throw new Error('已有活动会话');
    this.session = session;
    this.since = seconds();
    this.cache = new MessageCache(this.cacheSize);
    session.on('message', record => {
      if (session !== this.session || !this.online) return;
      try { this.receive(record); } catch { this.log('忽略无法转换的 QQ 消息'); }
    });
    session.once('offline', () => {
      if (this.session !== session) return;
      this.session = null;
      this.cache = null;
      this.emit('offline');
    });
    this.emit('online');
  }

  receive (record) {
    const { chatType, msgId, senderUid } = record;
    if ((chatType !== 1 && chatType !== 2) || !msgId || msgId === '0') return;
    const group = chatType === 2;
    const userId = asId(record.senderUin) || asId(this.session.resolveUin(senderUid));
    if (!userId || userId === this.selfId || senderUid === this.session.user.uid) return;
    const groupId = group && (asId(record.peerUid) || asId(record.peerUin));
    if (group && !groupId) return;
    const time = asId(record.msgTime) || seconds();
    if (time < this.since && record.isOnlineMsg !== true) return; // historical sync
    const message = fromNative(record.elements, {
      selfId: this.selfId, resolveUin: uid => this.session.resolveUin(uid),
    });
    if (!message.length) return;
    const sender = { user_id: userId, nickname: record.sendNickName || '' };
    if (group) sender.card = record.sendMemberName || '';
    const peerUid = group ? String(groupId) : (senderUid || record.peerUid || String(userId));
    const { id, fresh } = this.cache.save({ chatType, peerUid, guildId: '' }, msgId, {
      time, post_type: 'message', self_id: this.selfId,
      message_type: group ? 'group' : 'private', sub_type: group ? 'normal' : 'friend',
      ...(group && { group_id: groupId }), user_id: userId, sender,
      message, raw_message: toCQ(message), font: 0,
    });
    if (fresh) this.emit('event', this.cache.records.get(id).event);
  }

  async send (session, action, params) {
    const type = action === 'send_msg'
      ? params.message_type ?? (params.group_id != null ? 'group' : 'private')
      : action === 'send_group_msg' ? 'group' : 'private';
    if (type !== 'group' && type !== 'private') return fail(1400, '无效的 message_type');
    const group = type === 'group';
    const target = asId(group ? params.group_id : params.user_id);
    if (!target) return fail(1400, group ? 'group_id 无效' : 'user_id 无效');
    let elements;
    try {
      elements = await toNative(params.message, {
        autoEscape: flag(params.auto_escape), group, resolveUid: uin => session.resolveUid(uin),
      });
    } catch (err) {
      return fail(1400, err instanceof TypeError || err instanceof RangeError ? err.message : '消息格式无效');
    }
    const peerUid = group ? String(target) : await session.resolveUid(target);
    const chatType = group ? 2 : 1;
    const message = fromNative(elements, { selfId: this.selfId, resolveUin: uid => session.resolveUin(uid) });
    const raw = toCQ(message);
    const record = await session.send(chatType, peerUid, elements);
    if (this.session !== session || !this.online) return unavailable();
    const { id } = this.cache.save({ chatType, peerUid, guildId: '' }, record.msgId, {
      time: asId(record.msgTime) || seconds(), self_id: this.selfId, message_type: type,
      ...(group && { group_id: target }), user_id: this.selfId,
      sender: { user_id: this.selfId, nickname: session.user.nickName },
      message, raw_message: raw, font: 0,
    });
    return ok({ message_id: id });
  }

  async execute (session, action, params) {
    switch (action) {
      case 'get_login_info':
        return ok({ user_id: this.selfId, nickname: session.user.nickName });
      case 'get_friend_list':
        return ok((await session.friends()).map(f => ({
          user_id: asId(f.uin), nickname: f.nick, remark: f.remark,
        })).filter(f => f.user_id));
      case 'get_group_list':
      case 'get_group_info': {
        const groups = (await session.groups()).map(g => ({
          group_id: asId(g.groupCode), group_name: g.groupName,
          member_count: Number(g.memberCount), max_member_count: Number(g.maxMember),
        })).filter(g => g.group_id);
        if (action === 'get_group_list') return ok(groups);
        const item = groups.find(g => g.group_id === asId(params.group_id));
        return item ? ok(item) : fail(1404, '找不到指定群聊');
      }
      case 'send_msg':
      case 'send_private_msg':
      case 'send_group_msg':
        return this.send(session, action, params);
      case 'get_msg':
      case 'delete_msg': {
        const item = this.cache.records.get(asId(params.message_id));
        if (!item || item.recalled) return fail(1404, '消息已撤回或不在本次会话缓存中');
        if (action === 'get_msg') return ok({ ...item.event, real_id: item.event.message_id });
        if (item.event.user_id !== this.selfId) return fail(1403, '只允许撤回本实例发送的消息');
        if (item.recalling) return fail(1409, '正在撤回该消息');
        item.recalling = true;
        try {
          await session.recall(item.peer, item.nativeId);
          item.recalled = true;
          return ok(null);
        } finally { item.recalling = false; }
      }
      default: return fail(1404, '不支持的 OneBot 动作');
    }
  }

  async call (action, params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return fail(1400, 'params 必须是对象');
    if (action === 'get_status') return ok({ online: this.online, good: this.online });
    if (action === 'get_version_info') return ok({ app_name: pkg.name, app_version: pkg.version, protocol_version: 'v11' });
    if (action === 'can_send_image' || action === 'can_send_record') return ok({ yes: false });
    if (!this.online) return unavailable();
    if (this.active >= 8) return fail(1429, '同时执行的动作过多');
    const session = this.session;
    this.active++;
    try {
      const result = await this.execute(session, action, params);
      return session === this.session && this.online ? result : unavailable();
    } catch (error) {
      // Don't return native exception text (can contain paths or account data).
      if (session !== this.session || !this.online) return unavailable();
      if (error.message?.includes('结果未知')) return fail(1504, '发送结果未知，请勿自动重发');
      return fail(1500, 'QQ 内核操作失败或超时');
    } finally { this.active--; }
  }
}

module.exports = { OneBot };
