'use strict';

// Loaded only by the CLI integration test's isolated child process. No network
// access to QQ and no production flag for bypassing the native login callback.
const assert = require('node:assert/strict');
const loader = require('../src/load-kernel.cjs');
const user = { uin: '10001', uid: 'u_self', nickName: 'test', extraPrivateField: 'never-expose' };
let listener, engineInit, loginInit, sessionListener, msgListener;
let initCount = 0;
const login = {
  initConfig () { assert.ok(engineInit); loginInit = true; },
  addKernelLoginListener (callback) { listener = callback; },
  connect () { assert.ok(loginInit); setImmediate(() => listener.onLoginConnected()); return true; },
  getLoginList: async () => ({ LocalLoginInfoList: [user] }),
  async quickLoginWithUin (uin) {
    assert.equal(uin, user.uin);
    listener.onQRCodeLoginSucceed(user);
    listener.onQRCodeLoginSucceed(user);
    return { result: '0' };
  },
  getQRCodePicture () { throw new Error('QR must not race a successful quick login'); },
  getMachineGuid: () => 'a'.repeat(32),
  destroy () { assert.equal(initCount, 1); listener.onLogoutSucceed(); },
};
const service = {
  addKernelMsgListener (callback) { msgListener = callback; return 12; },
  removeKernelMsgListener (id) { assert.equal(id, 12); msgListener = undefined; },
  generateMsgUniqueId: () => '9007199254741099',
  sendMsg (id, peer, elements) {
    assert.equal(id, '0');
    assert.equal(elements[0].textElement.content, 'test');
    setImmediate(() => msgListener.onMsgInfoListUpdate([{ ...peer, msgId: '9007199254741999', sendStatus: 2 }]));
    return Promise.resolve({ result: 0 });
  },
};
const wrapper = {
  NodeIQQNTWrapperEngine: { get: () => ({ initWithDeskTopConfig () { engineInit = true; } }) },
  NodeIKernelLoginService: { get: () => login },
  NodeIQQNTStartupSessionWrapper: { create: () => ({
    start () { setImmediate(() => sessionListener.onOpentelemetryInit({ is_init: true })); },
    stop () { assert.equal(msgListener, undefined); },
  }) },
  NodeIQQNTWrapperSession: { getNTWrapperSession: () => ({
    init (cfg, depends, dispatcher, callback) {
      assert.equal(cfg.selfUid, user.uid);
      assert.equal(cfg.selfUin, user.uin);
      assert.equal(++initCount, 1);
      sessionListener = callback;
    },
    getMsgService: () => service,
    getMSFService: () => ({ getServerTime: () => '1' }),
  }) },
};
loader.loadKernel = () => ({ wrapper, meta: { appid: '100', qqVersion: 'test' } });
