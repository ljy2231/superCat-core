'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once, getEventListeners } = require('node:events');
const { setImmediate: nextTick } = require('node:timers/promises');
const WebSocket = require('ws');
const { QQSession } = require('../src/session.cjs');
const { OneBot } = require('../src/onebot.cjs');
const { startOneBot } = require('../src/onebot-transport.cjs');

const account = { uin: '10001', uid: 'u_self', nickName: '测试账号' };
const incoming = {
  chatType: 2, msgId: '9223372036854775801', senderUid: 'u_peer', senderUin: '10002',
  peerUid: '10003', sendNickName: '用户', sendMemberName: '群名片',
  elements: [{ elementType: 1, textElement: { content: '你好 [a]' } }],
};

function fixture (t, { initialize = true, initTimeout = 1000, actionTimeout = 1000 } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-session-test-'));
  const calls = [];
  const cb = {};
  const sent = [];
  const recalled = [];
  let seq = 9007199254741000n;
  const msg = {
    addKernelMsgListener (listener) { calls.push('msg'); cb.msg = listener; return 'msg-1'; },
    removeKernelMsgListener (id) { calls.push(['remove', id]); },
    generateMsgUniqueId (type, time) { assert.equal(time, '400'); return String(++seq); },
    async sendMsg (...args) { sent.push(args); return { result: 0 }; },
    async recallMsg (...args) { recalled.push(args); return { result: 0 }; },
  };
  const profile = {
    addKernelProfileListener (listener) { cb.profile = listener; return 0; },
    removeKernelProfileListener (id) { calls.push(['remove', id]); },
    getUidByUin: () => new Map(),
    getCoreAndBaseInfo: async () => new Map([['u_peer', { coreInfo: { uin: '10002', nick: '昵称', remark: '好友' } }]]),
  };
  const groups = {
    addKernelGroupListener (listener) { cb.groups = listener; return 2; },
    removeKernelGroupListener (id) { calls.push(['remove', id]); },
    async getGroupList () {
      cb.groups.onGroupListUpdate(2, []); // incremental, not the full list
      cb.groups.onGroupListUpdate(1, [{ groupName: '测试', groupCode: '10003', memberCount: 2, maxMember: 20 }]);
      return { result: 0 };
    },
  };
  const nt = {
    init (config, depends, dispatcher, listener) {
      cb.config = config;
      assert.equal(typeof depends.onMSFStatusChange, 'function');
      assert.equal(typeof dispatcher.dispatchCall, 'function');
      calls.push('init'); cb.session = listener;
    },
    getMSFService: () => ({ getServerTime: () => '400' }),
    getMsgService: () => msg,
    getProfileService: () => profile,
    getUixConvertService: () => ({ getUid: async () => ({ uidInfo: new Map([['10002', 'u_peer']]) }) }),
    getGroupService: () => groups,
    getBuddyService: () => ({ getBuddyListV2: async () => ({ result: 0, data: [{ buddyUids: ['u_peer'] }] }) }),
  };
  const wrapper = {
    NodeIQQNTStartupSessionWrapper: { create () {
      calls.push('create');
      return {
        start () { calls.push('start'); if (initialize) cb.session.onOpentelemetryInit({ is_init: true }); },
        stop () { calls.push('stop'); },
      };
    } },
    NodeIQQNTWrapperSession: { getNTWrapperSession (key) { calls.push(key); return nt; } },
  };
  const session = new QQSession({ wrapper, dataDir: tmp, initTimeout, actionTimeout,
    meta: { appid: '123', qqVersion: 'test' }, login: { getMachineGuid: () => '1234567890abcdef'.repeat(2) } });
  t.after(() => {
    session.close();
    assert.equal(path.dirname(fs.realpathSync(tmp)), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(tmp).startsWith('qq-session-test-'));
    fs.rmSync(tmp, { recursive: true });
  });
  return { session, tmp, calls, sent, recalled, cb, nt, msg, groups };
}

async function ready (t, options = {}) {
  const f = fixture(t, options);
  const bot = new OneBot(options);
  await f.session.open(account);
  bot.attach(f.session);
  return { ...f, bot };
}

test('start requires native initialization and an available service, then attaches once', async t => {
  const { session, nt, cb, tmp, calls, msg } = fixture(t, { initialize: false });
  nt.getMsgService = () => undefined;
  const opening = session.open(account);
  assert.deepEqual(calls, ['create', 'nt_1', 'init', 'start']);
  assert.equal(session.ready, false);
  assert.equal(cb.config.selfUid, account.uid);
  assert.equal(cb.config.selfUin, account.uin);
  assert.equal(cb.config.appid, '123');
  assert.equal(cb.config.desktopPathConfig.account_path, tmp);
  assert.equal(cb.config.deviceInfo.guid, '12345678-90ab-cdef-1234-567890abcdef');
  cb.session.onOpentelemetryInit({ is_init: true });
  cb.session.onSessionInitComplete();
  nt.getMsgService = () => msg;
  await opening;
  assert.equal(session.ready, true);
  assert.equal(typeof cb.msg.onRecvMsg, 'function');
  await assert.rejects(session.open(account), /重复/);
  session.close(); session.close();
  assert.deepEqual(calls.slice(4), ['msg', ['remove', 0], ['remove', 'msg-1'], 'stop']);
});

test('timeout, explicit failure and cancellation never report online, even after a late callback', async t => {
  for (const reason of ['timeout', 'failure', 'cancel']) {
    const { session, cb, calls } = fixture(t, { initialize: false, initTimeout: 25 });
    const opening = session.open(account);
    if (reason === 'failure') cb.session.onOpentelemetryInit({ is_init: false });
    if (reason === 'cancel') session.close();
    await assert.rejects(opening, /失败|关闭|超时/);
    cb.session.onSessionInitComplete();
    assert.equal(session.closed, true);
    assert.equal(session.ready, false);
    assert.equal(calls.includes('msg'), false);
    assert.equal(calls.at(-1), 'stop');
  }
});

test('group/private events deduplicate, ignore self and history, and expire from bounded cache', async t => {
  const { bot, cb } = await ready(t, { cacheSize: 2 });
  const events = [];
  bot.on('event', event => events.push(event));
  cb.msg.onRecvMsg([incoming, { ...incoming, msgId: '1', senderUid: account.uid },
    { ...incoming, msgId: '2', msgTime: '123' }, { ...incoming, msgId: '3', chatType: 99 }]);
  cb.msg.onRecvOnlineFileMsg([incoming]);
  cb.msg.onRecvMsg([{ ...incoming, chatType: 1, peerUid: 'u_peer', senderUin: '0' }]);
  assert.equal(events.length, 2);
  const [group, dm] = events;
  assert.equal(group.self_id, 10001);
  assert.equal(group.user_id, 10002);
  assert.equal(group.group_id, 10003);
  assert.equal(group.sender.card, '群名片');
  assert.equal(group.raw_message, '你好 &#91;a&#93;');
  assert.equal(dm.message_type, 'private');
  assert.equal(dm.user_id, 10002);
  assert.notEqual(dm.message_id, group.message_id);
  assert.ok(Number.isInteger(group.message_id) && group.message_id <= 2147483647);
  const key = { message_id: group.message_id };
  assert.deepEqual((await bot.call('get_msg', key)).data.message, group.message);
  assert.equal((await bot.call('delete_msg', key)).status, 'failed');
  cb.msg.onRecvMsg([{ ...incoming, msgId: '9223372036854775802' }]);
  assert.equal((await bot.call('get_msg', key)).retcode, 1404);
});

test('concurrent sends match out-of-order receipts, not queue acceptance; recall preserves exact native id', async t => {
  const { bot, cb, sent, recalled } = await ready(t);
  const group = bot.call('send_group_msg', { group_id: 10003, message: 'hey[CQ:at,qq=10002]' });
  const dm = bot.call('send_msg', { user_id: 10002, message: '你好' });
  await nextTick();
  assert.equal(sent.length, 2);
  const [zero, toGroup, elements, map] = sent.find(args => args[1].chatType === 2);
  const [, toPeer] = sent.find(args => args[1].chatType === 1);
  assert.equal(zero, '0');
  assert.equal(toGroup.peerUid, '10003');
  assert.equal(toPeer.peerUid, 'u_peer');
  assert.equal(elements[1].textElement.atNtUid, 'u_peer');
  assert.ok(map instanceof Map);
  const nativeId = '9223372036854775806';
  cb.msg.onMsgInfoListUpdate([{ ...toPeer, msgId: '42', sendStatus: 2 }, { ...toGroup, sendStatus: 1 }]);
  const result = await dm;
  assert.equal(result.retcode, 0);
  assert.equal(bot.session.pending.size, 1);
  cb.msg.onMsgInfoListUpdate([{ ...toGroup, msgId: nativeId, sendStatus: 2 }]);
  const { data } = await group;
  assert.notEqual(result.data.message_id, data.message_id);
  assert.equal((await bot.call('get_msg', data)).data.raw_message, 'hey[CQ:at,qq=10002]');
  assert.equal((await bot.call('delete_msg', data)).status, 'ok');
  assert.deepEqual(recalled, [[{ chatType: 2, peerUid: '10003', guildId: '' }, [nativeId]]]);
  assert.equal((await bot.call('delete_msg', data)).status, 'failed');
});

test('invalid send, native rejection, missing ACK and disconnection fail closed', async t => {
  const { bot, session, msg, cb, sent } = await ready(t, { actionTimeout: 80 });
  const send = message => bot.call('send_private_msg', { user_id: 10002, message });
  assert.equal((await send('[CQ:image,file=no]')).retcode, 1400);
  assert.equal((await bot.call('send_group_msg', { group_id: -1, message: 'no' })).retcode, 1400);
  assert.equal((await bot.call('send_msg', { user_id: '123456', message: 'unknown uid' })).status, 'failed');
  assert.equal(sent.length, 0);
  const normal = msg.sendMsg;
  msg.sendMsg = async () => ({ result: 1 });
  assert.equal((await send('rejected')).status, 'failed');
  msg.sendMsg = normal;
  assert.equal((await send('timeout')).retcode, 1504);
  assert.equal(getEventListeners(session.abort.signal, 'abort').length, 0);
  assert.equal(session.pending.size, 0);
  const failed = send('failed');
  await nextTick();
  cb.msg.onMsgInfoListUpdate([{ ...sent.at(-1)[1], sendStatus: 0 }]);
  assert.equal((await failed).status, 'failed');
  const pending = send('waiting');
  await nextTick();
  cb.msg.onKickedOffLine({});
  assert.equal((await pending).status, 'failed');
  assert.equal((await send('offline')).retcode, 1403);
  assert.equal(session.pending.size, 0);
  assert.equal(bot.selfId, 0);
  assert.equal(bot.cache, null);
});

test('login info, friends and full group lists use projected public fields', async t => {
  const { bot, cb } = await ready(t);
  assert.deepEqual((await bot.call('get_login_info')).data, { user_id: 10001, nickname: '测试账号' });
  assert.deepEqual((await bot.call('get_friend_list')).data, [{ user_id: 10002, nickname: '昵称', remark: '好友' }]);
  const list = (await bot.call('get_group_list')).data;
  assert.deepEqual(list, [{ group_id: 10003, group_name: '测试', member_count: 2, max_member_count: 20 }]);
  assert.deepEqual((await bot.call('get_group_info', { group_id: '10003' })).data, list[0]);
  assert.equal((await bot.call('unknown')).status, 'failed');
  assert.equal((await bot.call('get_status')).data.online, true);
  cb.profile.onSelfStatusChanged({ status: 20, uid: account.uid });
  assert.equal((await bot.call('get_status')).data.online, false);
});

test('local HTTP and WebSocket exercise the entire message bridge with a simulated native service', { timeout: 5000 }, async t => {
  const { bot, cb, sent } = await ready(t);
  const token = 'test-transport-token';
  const transport = await startOneBot({ port: 0, token, bot });
  t.after(() => transport.close());
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const endpoint = `127.0.0.1:${transport.port}`;
  const api = async (action, params) => (await fetch('http://' + endpoint + '/' + action, {
    method: 'POST', headers, body: JSON.stringify(params),
  })).json();
  const ws = new WebSocket('ws://' + endpoint + '/ws', { headers });
  t.after(() => ws.terminate());
  const read = async () => JSON.parse((await once(ws, 'message'))[0].toString());
  assert.equal((await read()).meta_event_type, 'lifecycle');
  const pushed = read();
  cb.msg.onRecvMsg([incoming]);
  const event = await pushed;
  assert.equal(event.group_id, 10003);
  assert.equal((await api('get_msg', { message_id: event.message_id })).data.raw_message, event.raw_message);
  const reply = read();
  const request = Promise.withResolvers();
  const original = bot.session.msg.sendMsg;
  bot.session.msg.sendMsg = (...args) => { request.resolve(); return original(...args); };
  ws.send(JSON.stringify({ action: 'send_group_msg', params: { group_id: event.group_id, message: '测试' }, echo: 0 }));
  await request.promise;
  cb.msg.onMsgInfoListUpdate([{ ...sent[0][1], msgId: '10020', sendStatus: 2 }]);
  const response = await reply;
  assert.equal(response.echo, 0);
  assert.equal(response.retcode, 0);
  assert.equal((await api('get_msg', response.data)).data.raw_message, '测试');
  const closed = once(ws, 'close');
  cb.msg.onKickedOffLine();
  await closed;
  assert.equal((await api('get_status', {})).data.online, false);
});
