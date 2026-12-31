'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const noop = () => {};
// QQNT may add callbacks between releases. Ignore unused callbacks, but don't
// make the listener look like a Promise or mask errors in methods we implement.
function listener (methods) {
  return new Proxy(methods, {
    get: (target, key) => target[key] ?? (typeof key === 'string' && key.startsWith('on') ? noop : undefined),
  });
}

function sessionConfig (meta, dataDir, user, machineGuid) {
  if (!/^[1-9]\d*$/.test(user.uin) || !user.uid || typeof user.uid !== 'string') {
    throw new Error('登录回调缺少有效的 UIN 或 UID');
  }
  const hex = String(machineGuid).replaceAll('-', '');
  if (!/^[\da-f]{32}$/i.test(hex)) throw new Error('登录服务未返回有效的设备 GUID');
  const guid = hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const platform = 5; // QQNT KLINUX
  const download = path.join(dataDir, 'cache', 'downloads');
  fs.mkdirSync(download, { recursive: true, mode: 0o700 });
  return {
    selfUin: String(user.uin), selfUid: user.uid, desktopPathConfig: { account_path: dataDir },
    appid: meta.appid, clientVer: meta.qqVersion, platform, platVer: os.release(),
    machineId: '', a2: '', d2: '', d2Key: '', defaultFileDownloadPath: download,
    deviceConfig: JSON.stringify({ appearance: { isSplitViewMode: true }, msg: {} }),
    deviceInfo: {
      guid, buildVer: meta.qqVersion, localId: 2052, devName: os.hostname(), devType: os.type(),
      vendorName: '', osVer: os.release(), vendorOsName: os.type(), setMute: false, vendorType: 0,
    },
    rdeliveryConfig: {
      systemId: 0, platform, appKey: '', appId: '', logicEnvironment: '', language: '', sdkVersion: '',
      userId: '', appVersion: '', osVersion: '', bundleId: '', serverUrl: '', fixedAfterHitKeys: [''],
    },
  };
}

// Bound native operations that may never settle, including during logout.
async function bounded (promise, ms, message, signal) {
  const cancel = Promise.withResolvers();
  const onAbort = () => cancel.reject(new Error('QQ 会话已关闭'));
  const timer = setTimeout(() => cancel.reject(new Error(message)), ms);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return await Promise.race([promise, cancel.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function checkResult (response) {
  if (response?.result !== 0 && response?.result !== '0') throw new Error('QQ 内核未接受操作');
}

// One instance per authenticated account. Never reuse native objects after stop().
class QQSession extends EventEmitter {
  constructor ({ wrapper, login, meta, dataDir, initTimeout = 45000, actionTimeout = 12000 }) {
    super();
    this.login = login;
    this.meta = meta;
    this.dataDir = dataDir;
    this.initTimeout = initTimeout;
    this.actionTimeout = actionTimeout;
    this.ready = false;
    this.started = false;
    this.abort = new AbortController();
    this.cleanup = [];
    this.pending = new Map();
    this.uids = new Map();
    this.uins = new Map();
    // This build exposes the bootstrap wrapper, not session.startNT(). The
    // factory must run before getNTWrapperSession or it returns undefined.
    this.startup = wrapper.NodeIQQNTStartupSessionWrapper.create();
    this.nt = wrapper.NodeIQQNTWrapperSession.getNTWrapperSession('nt_1');
    if (!this.nt?.init || !this.startup?.start) throw new Error('QQNT 会话对象不可用');
  }

  get closed () { return this.abort.signal.aborted; }

  async open (user) {
    if (this.started || this.closed) throw new Error('会话不能重复启动');
    const config = sessionConfig(this.meta, this.dataDir, user, this.login.getMachineGuid());
    this.user = { uin: config.selfUin, uid: config.selfUid, nickName: user.nickName || '' };
    this.remember(this.user.uin, this.user.uid);
    const init = Promise.withResolvers();
    let retry;
    const check = () => {
      if (this.closed || this.ready) return;
      try {
        const service = this.nt.getMsgService();
        if (service?.addKernelMsgListener && service?.sendMsg) init.resolve(service);
        else retry = setTimeout(check, 100);
      } catch (err) { init.reject(err); }
    };
    const initialized = () => {
      // start() may not have returned yet. Do not call QQNT reentrantly.
      if (!retry && !this.closed) retry = setTimeout(check, 0);
    };
    this.callbacks = listener({
      onOpentelemetryInit: info => {
        if (info?.is_init) initialized();
        else init.reject(new Error('QQNT 报告会话初始化失败'));
      },
      onSessionInitComplete: initialized,
    });
    this.depends = { onMSFStatusChange: noop, onMSFSsoError: noop, getGroupCode: noop };
    this.dispatcher = { dispatchRequest: noop, dispatchCall: noop, dispatchCallWithJson: noop };
    try {
      // Only called after login.initConfig and a real login-success callback.
      this.nt.init(config, this.depends, this.dispatcher, this.callbacks);
      this.started = true;
      this.startup.start();
      this.msg = await bounded(init.promise, this.initTimeout, '等待 QQNT 消息服务超时', this.abort.signal);
      if (this.closed) throw new Error('会话已关闭');
      this.attachListeners();
      this.ready = true;
    } catch (error) {
      this.close();
      throw error;
    } finally { clearTimeout(retry); }
  }

  subscribe (service, kind, methods) {
    const target = listener(methods);
    const id = service[`addKernel${kind}Listener`](target);
    // Some builds return void. The listener still has to stay alive until stop.
    this.cleanup.push(() => {
      if (id != null) service[`removeKernel${kind}Listener`]?.(id);
    });
    return target;
  }

  attachListeners () {
    const receive = records => {
      if (!this.ready || !Array.isArray(records)) return;
      for (const record of records) {
        if (!record || !this.ready) continue;
        this.remember(record.senderUin, record.senderUid);
        this.emit('message', record);
      }
    };
    this.msgListener = this.subscribe(this.msg, 'Msg', {
      onRecvMsg: receive,
      onRecvOnlineFileMsg: receive,
      onMsgInfoListUpdate: records => {
        if (!this.ready || !Array.isArray(records)) return;
        for (const record of records) {
          const send = this.pending.get(String(record?.guildId));
          if (!send || (record.peerUid && record.peerUid !== send.peerUid)) continue;
          if (record.sendStatus === 0) send.reject(new Error('QQ 发送失败'));
          if (record.sendStatus === 2 && record.msgId && record.msgId !== '0') send.resolve(record);
        }
      },
      onSendMsgError: (_, peer) => this.pending.get(String(peer?.guildId))?.reject(new Error('QQ 发送失败')),
      onKickedOffLine: () => this.offline('账号被下线'),
    });
    this.profile = this.nt.getProfileService?.();
    if (this.profile?.addKernelProfileListener) {
      this.profileListener = this.subscribe(this.profile, 'Profile', {
        onSelfStatusChanged: info => {
          if (info?.status === 20 && (!info.uid || info.uid === this.user.uid)) this.offline('QQ 账号离线');
        },
        onProfileDetailInfoChanged: info => {
          if (info?.uid === this.user.uid && info.nick) this.user.nickName = info.nick;
        },
      });
    }
  }

  offline (reason) {
    if (this.closed || !this.ready) return;
    this.ready = false;
    // Detach outside the native callback that is being removed.
    queueMicrotask(() => this.close(reason));
  }

  close (reason = '会话已关闭') {
    if (this.closed) return;
    this.ready = false;
    this.abort.abort();
    this.pending.clear();
    this.uids.clear();
    this.uins.clear();
    for (const remove of this.cleanup.splice(0).reverse()) {
      try { remove(); } catch { /* The service may already have stopped. */ }
    }
    if (this.started) {
      try { this.startup.stop(); } catch { /* Already offline. */ }
    }
    this.emit('offline', reason);
    this.removeAllListeners();
  }

  assertReady () {
    if (!this.ready || this.closed) throw new Error('QQ 消息服务未就绪');
  }

  remember (uin, uid) {
    if (!/^[1-9]\d*$/.test(uin) || typeof uid !== 'string' || !uid.startsWith('u_') || uid.includes('*')) return;
    if (this.uids.size >= 8192) { this.uids.clear(); this.uins.clear(); }
    this.uids.set(String(uin), uid);
    this.uins.set(uid, String(uin));
  }

  resolveUin (uid) {
    if (!uid || !this.ready) return;
    if (this.uins.has(uid)) return Number(this.uins.get(uid));
    try {
      const uin = this.profile?.getUinByUid?.('FriendsServiceImpl', [uid])?.get(uid);
      this.remember(uin, uid);
      if (this.uins.has(uid)) return Number(this.uins.get(uid));
    } catch { /* No cached profile. */ }
  }

  async resolveUid (id) {
    this.assertReady();
    const uin = String(id);
    if (!this.uids.has(uin)) {
      try { this.remember(uin, this.profile?.getUidByUin?.('FriendsServiceImpl', [uin])?.get(uin)); } catch {}
    }
    if (!this.uids.has(uin)) {
      const result = await this.wait(this.nt.getUixConvertService?.()?.getUid([uin]));
      this.assertReady();
      this.remember(uin, result?.uidInfo?.get(uin));
    }
    if (!this.uids.has(uin)) throw new Error('无法解析 QQ 号对应的 UID');
    return this.uids.get(uin);
  }

  wait (promise) {
    return bounded(promise, this.actionTimeout, 'QQ 内核操作超时', this.abort.signal);
  }

  async send (chatType, peerUid, elements) {
    this.assertReady();
    const time = this.nt.getMSFService().getServerTime();
    const id = String(this.msg.generateMsgUniqueId(chatType, time));
    if (!/^[1-9]\d*$/.test(id) || this.pending.has(id)) throw new Error('消息关联 ID 无效或冲突');
    // sendMsg returning result=0 only means queued. Match the native delivery
    // update using QQNT's guildId correlation field, not order or text.
    const ack = Promise.withResolvers();
    this.pending.set(id, { ...ack, peerUid });
    const peer = { chatType, peerUid, guildId: id };
    try {
      const accepted = Promise.resolve().then(() => {
        this.assertReady();
        return this.msg.sendMsg('0', peer, elements, new Map());
      }).then(checkResult);
      const [, record] = await bounded(Promise.all([accepted, ack.promise]), this.actionTimeout,
        '未收到发送确认，结果未知，请勿自动重发', this.abort.signal);
      this.assertReady();
      return record;
    } finally { this.pending.delete(id); }
  }

  async recall (peer, msgId) {
    this.assertReady();
    checkResult(await this.wait(this.msg.recallMsg(peer, [msgId])));
  }

  async friends () {
    this.assertReady();
    const response = await this.wait(this.nt.getBuddyService().getBuddyListV2('0', true, 0));
    checkResult(response);
    const ids = response.data.flatMap(category => category.buddyUids);
    if (!ids.length) return [];
    this.assertReady();
    const profiles = await this.wait(this.profile.getCoreAndBaseInfo('nodeStore', ids));
    this.assertReady();
    return Array.from(profiles, ([uid, item]) => {
      const core = item.coreInfo || item;
      const uin = item.uin || core.uin;
      this.remember(uin, uid);
      return { uin, nick: core.nick || '', remark: core.remark || '' };
    });
  }

  async groups () {
    this.assertReady();
    if (this.groupRequest) return this.groupRequest;
    const service = this.nt.getGroupService();
    if (!this.groupListener) {
      this.groupListener = this.subscribe(service, 'Group', {
        onGroupListUpdate: (type, list) => {
          if ((type === 0 || type === 1) && Array.isArray(list)) this.groupResult?.resolve(list);
        },
      });
    }
    this.groupResult = Promise.withResolvers();
    const accepted = Promise.resolve(service.getGroupList(false)).then(checkResult);
    this.groupRequest = this.wait(Promise.all([accepted, this.groupResult.promise]))
      .then(([, groups]) => groups)
      .finally(() => { this.groupRequest = null; this.groupResult = null; });
    return this.groupRequest;
  }
}

module.exports = { QQSession, sessionConfig };
