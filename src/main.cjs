#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadKernel } = require('./load-kernel.cjs');
const { QQSession } = require('./session.cjs');
const { OneBot } = require('./onebot.cjs');

const ROOT = path.resolve(__dirname, '..');
const STARTED_AT = Date.now();

function parseArgs (argv) {
  const opts = {
    host: process.env.QQ_KERNEL_HOST || '127.0.0.1',
    port: Number(process.env.QQ_KERNEL_PORT || 6098),
    dataDir: process.env.QQ_KERNEL_DATA || path.join(os.homedir(), '.local', 'share', 'qq-kernel'),
    quick: process.env.QQ_KERNEL_QUICK_UIN || null,
    kernelDir: process.env.QQ_KERNEL_DIR || path.join(ROOT, 'kernel'),
    http: true,
    token: process.env.ONEBOT_ACCESS_TOKEN,
    onebotHost: process.env.ONEBOT_HOST || '127.0.0.1',
    onebotPort: process.env.ONEBOT_PORT,
    reverseUrl: process.env.ONEBOT_REVERSE_WS || undefined,
    terminalQr: process.stdout.isTTY === true,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${arg} 缺少值`);
      return argv[++i];
    };
    switch (arg) {
      case '--host': opts.host = next(); break;
      case '--port': opts.port = Number(next()); break;
      case '--data-dir': opts.dataDir = next(); break;
      case '--quick': case '-q': opts.quick = next(); break;
      case '--kernel-dir': opts.kernelDir = next(); break;
      case '--no-http': opts.http = false; break;
      case '--onebot-port': opts.onebotPort = next(); break;
      case '--onebot-host': opts.onebotHost = next(); break;
      case '--reverse-ws': opts.reverseUrl = next(); break;
      case '--no-onebot': opts.disableOneBot = true; break;
      case '--no-terminal-qr': opts.terminalQr = false; break;
      case '--help': case '-h': opts.help = true; break;
      default: throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error('--port 必须是 1-65535 的整数');
  }
  if (opts.help || opts.disableOneBot) {
    opts.token = undefined;
    return opts;
  }
  if ((opts.onebotPort !== undefined || opts.reverseUrl) && !opts.token) {
    throw new Error('启用 OneBot 需要设置 ONEBOT_ACCESS_TOKEN');
  }
  if (opts.token) {
    if (opts.http && !['127.0.0.1', '::1', 'localhost'].includes(opts.host)) {
      throw new Error('启用 OneBot 时请将未鉴权的登录控制页保留在回环地址，或使用 --no-http');
    }
    if (!/^[\x21-\x7e]{16,512}$/.test(opts.token)) throw new Error('ONEBOT_ACCESS_TOKEN 需要 16–512 个非空白 ASCII 字符');
    const port = Number(opts.onebotPort ?? (opts.reverseUrl ? 0 : 3000));
    if (!Number.isInteger(port) || port > 65535 || port < (opts.reverseUrl ? 0 : 1)) {
      throw new Error('OneBot 端口必须是 1–65535 的整数，纯反连模式可设 0');
    }
    opts.onebotPort = port || null;
  }
  return opts;
}

function log (...args) {
  console.log(new Date().toISOString(), '[qq-kernel]', ...args);
}

class GlobalAdapter {
  onLog (..._args) {}
  onGetSrvCalTime (..._args) {}
  onShowErrUITips (..._args) {}
  fixPicImgType (..._args) {}
  getAppSetting (..._args) {}
  onInstallFinished (..._args) {}
  onUpdateGeneralFlag (..._args) {}
  onGetOfflineMsg (..._args) {}
}

async function main () {
  const opts = parseArgs(process.argv.slice(2));
  delete process.env.ONEBOT_ACCESS_TOKEN;
  delete process.env.ONEBOT_REVERSE_WS;
  if (opts.help) {
    console.log(`用法: qq-kernel [选项]

  --quick, -q <uin>   尝试使用已保存的登录记录快速登录；失败回退二维码
  --data-dir <dir>    QQ 数据目录（默认 ~/.local/share/qq-kernel）
  --port <port>       本地控制接口端口（默认 6098）
  --host <host>       控制接口监听地址（默认 127.0.0.1）
  --kernel-dir <dir>  内核目录（默认 ./kernel）
  --no-http           不启动登录控制接口（不影响 OneBot）
  --onebot-port <n>   HTTP 与正向 WS 共用端口（设置 ONEBOT_ACCESS_TOKEN 后默认 3000）
  --onebot-host <ip>  OneBot 监听地址（默认 127.0.0.1）
  --reverse-ws <url>  OneBot 反向 WS（默认只反连，可同时指定正向端口）
  --no-onebot         忽略 OneBot 环境配置，不开放协议接口
  --no-terminal-qr    不在终端打印二维码
  --help, -h          显示帮助`);
    return;
  }

  process.umask(0o077);
  const dataDir = path.resolve(opts.dataDir);
  const globalPath = path.join(dataDir, 'global');
  const bot = new OneBot({ log });
  let server = null;
  let transport = null;
  let shuttingDown = false;
  let controlReady = false;
  // Fail before opening QQ state if another instance owns our listener.
  if (opts.http) {
    server = http.createServer(handleControl);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port, opts.host, () => {
        server.off('error', reject);
        server.on('error', error => log('控制接口错误:', error.code));
        resolve();
      });
    });
    log(`控制接口: http://${opts.host}:${opts.port}/`);
  }
  if (opts.token) {
    const { startOneBot } = require('./onebot-transport.cjs');
    transport = await startOneBot({ host: opts.onebotHost, port: opts.onebotPort,
      reverseUrl: opts.reverseUrl, token: opts.token, bot, log });
    if (transport.port) log(`OneBot 11 HTTP / WS: ${opts.onebotHost}:${transport.port}`);
    if (opts.reverseUrl) log('已配置反向 WebSocket，会话就绪后连接');
  }
  fs.mkdirSync(globalPath, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'cache'), { recursive: true });
  log(`数据目录: ${dataDir}`);
  const { wrapper, meta } = loadKernel(path.resolve(opts.kernelDir));
  log(`内核已加载: QQ ${meta.qqVersion}, appid=${meta.appid}, Node ABI=${process.versions.modules}`);

  const state = {
    phase: 'starting',
    connected: false,
    loggedIn: false,
    qrUrl: null,
    qrPngPath: null,
    qrUpdatedAt: null,
    error: null,
    user: null,
    lastQrRequestAt: 0,
  };
  let lastPrintedQr = null;
  let loginListenerId;
  let quickPending = false;
  let quickRequested = false;
  const engine = wrapper.NodeIQQNTWrapperEngine.get();
  const login = wrapper.NodeIKernelLoginService.get();
  const newSession = () => new QQSession({ wrapper, login, meta, dataDir });
  let session = newSession();
  let loginEpoch = 0;
  const globalAdapter = new GlobalAdapter();
  engine.initWithDeskTopConfig({
    base_path_prefix: '',
    platform_type: 5, // KLINUX
    app_type: 4,
    app_version: meta.qqVersion,
    os_version: os.release(),
    use_xlog: false,
    qua: meta.qua,
    global_path_config: { desktopGlobalPath: globalPath },
    thumb_config: { maxSide: 324, minSide: 48, longLimit: 6, density: 2 },
  }, globalAdapter);
  log('QQNT 引擎已初始化');

  login.initConfig({
    machineId: '',
    appid: meta.appid,
    platVer: os.release(),
    commonPath: globalPath,
    clientVer: meta.qqVersion,
    hostName: os.hostname(),
    externalVersion: false,
  });
  log('登录服务已初始化');

  function printTerminalQr (url) {
    if (!opts.terminalQr || url === lastPrintedQr) return;
    lastPrintedQr = url;
    const result = spawnSync('qrencode', ['-t', 'ANSIUTF8', '-o', '-', url], {
      encoding: 'utf8', timeout: 5000,
    });
    if (result.status === 0 && result.stdout) process.stdout.write(result.stdout + '\n');
  }

  function clearQr () {
    state.qrUrl = null;
    state.qrUpdatedAt = null;
    state.qrPngPath = null;
  }

  function endSession (phase, error = null) {
    loginEpoch++;
    quickPending = false;
    state.phase = phase;
    state.loggedIn = false;
    state.user = null;
    state.error = error;
    clearQr();
    const current = session;
    session = null;
    // Avoid stopping a native service from inside one of its own callbacks.
    if (current) queueMicrotask(() => current.close());
  }

  async function signedIn (arg) {
    if (shuttingDown || state.loggedIn || !state.connected) return;
    const user = { uin: String(arg?.uin || ''), uid: arg?.uid, nickName: arg?.nickName || '', faceUrl: arg?.faceUrl || '' };
    state.loggedIn = true;
    state.phase = 'session_initializing';
    state.user = user;
    state.error = null;
    clearQr();
    log('登录成功，正在初始化 QQNT 会话');
    let current;
    try {
      session ??= newSession();
      current = session;
      await current.open(user);
      if (session !== current || shuttingDown) return;
      current.once('offline', reason => {
        if (session === current && !shuttingDown) {
          endSession('offline', reason);
          log('QQ 会话已离线，请重新登录');
        }
      });
      if (transport) bot.attach(current);
      state.phase = 'online';
      log('QQNT 消息监听器已就绪');
    } catch (error) {
      if (current && session !== current) return;
      current?.close();
      state.phase = 'session_failed';
      state.error = `QQ 已登录，但会话启动失败：${error.message}。请检查内核版本后重启实例。`;
      log(state.error);
      return;
    }
    try {
      const info = { ...user, loggedInAt: new Date().toISOString() };
      fs.writeFileSync(path.join(dataDir, 'session.json'), JSON.stringify(info, null, 2) + '\n');
    } catch { log('未能保存账号摘要，当前会话仍可用'); }
  }

  function requestQr (reason) {
    if (shuttingDown || quickPending) return { ok: false, error: '登录服务正在处理其他请求' };
    if (state.loggedIn) return { ok: false, error: '已经登录' };
    if (!state.connected) return { ok: false, error: '登录服务尚未连接' };
    const now = Date.now();
    if (now - state.lastQrRequestAt < 2000) return { ok: false, error: '请求过于频繁' };
    state.lastQrRequestAt = now;
    try {
      const accepted = login.getQRCodePicture();
      if (!accepted) return { ok: false, error: 'QQ 未接受二维码请求' };
      state.phase = 'waiting_qr';
      state.error = null;
      log(`已请求二维码 (${reason})`);
      return { ok: true };
    } catch (error) {
      state.error = error.message;
      log('请求二维码失败:', error.message);
      return { ok: false, error: error.message };
    }
  }

  const loginListener = {
    onLoginConnecting () {
      if (!shuttingDown && !state.loggedIn && !state.connected) state.phase = 'connecting';
    },
    onLoginConnected () {
      if (shuttingDown || state.connected) return;
      state.connected = true;
      state.phase = 'connected';
      log('登录服务已连接');
      const epoch = loginEpoch;
      setImmediate(async () => {
        if (epoch !== loginEpoch || !state.connected || state.loggedIn || shuttingDown || quickPending) return;
        if (opts.quick && !quickRequested) {
          quickRequested = true;
          const result = await quickLogin(opts.quick);
          if (result.ok || epoch !== loginEpoch) return;
          log('未能快速登录，改用二维码');
        }
        if (!state.qrUrl) requestQr('connected');
      });
    },
    onLoginDisConnected () {
      if (shuttingDown) return;
      state.connected = false;
      endSession('disconnected', '登录服务已断开');
      log('登录服务已断开');
    },
    onQRCodeGetPicture (arg) {
      const url = arg && arg.qrcodeUrl;
      if (typeof url !== 'string' || !url.startsWith('https://') || !state.connected || state.loggedIn || shuttingDown || quickPending) return;
      clearQr();
      state.qrUrl = url;
      state.qrUpdatedAt = new Date().toISOString();
      state.error = null;
      state.phase = 'waiting_qr';
      if (arg.pngBase64QrcodeData) {
        const base64 = arg.pngBase64QrcodeData.replace(/^data:image\/\w+;base64,/, '');
        try {
          const filename = path.join(dataDir, 'qrcode.png');
          fs.writeFileSync(filename, Buffer.from(base64, 'base64'));
          state.qrPngPath = filename;
        } catch { log('无法保存二维码图片，请检查数据目录权限'); }
      }
      if (!opts.http && !opts.terminalQr) log('二维码:', url);
      if (state.qrPngPath) log('二维码图片:', state.qrPngPath);
      printTerminalQr(url);
    },
    onQRCodeLoginPollingStarted () {
      if (state.loggedIn || quickPending || !state.connected) return;
      state.phase = 'waiting_qr';
      log('等待扫码...');
    },
    onQRCodeSessionUserScaned () {
      if (state.loggedIn || !state.connected) return;
      state.phase = 'scanned';
      log('二维码已扫描，等待手机确认');
    },
    onQRCodeLoginSucceed (arg) {
      const epoch = loginEpoch;
      queueMicrotask(() => { if (epoch === loginEpoch) void signedIn(arg); });
    },
    onQRCodeSessionFailed (errType, errCode) {
      if (state.loggedIn || quickPending || !state.connected || shuttingDown) return;
      clearQr();
      state.phase = 'qr_failed';
      state.error = `二维码登录失败: errType=${errType}, errCode=${errCode}`;
      log(state.error);
      if (!state.loggedIn && Number(errType) === 1 && Number(errCode) === 3) {
        state.qrUrl = null;
        setTimeout(() => requestQr('expired'), 1000);
      }
    },
    onLoginFailed () {
      if (state.loggedIn || shuttingDown) return;
      state.phase = 'failed';
      state.error = '登录失败，请重新登录';
      log(state.error);
    },
    onLogoutSucceed () {
      if (shuttingDown) return;
      endSession('logged_out');
      log('已退出登录');
      setTimeout(() => requestQr('logged_out'), 500);
    },
    onLogoutFailed () { log('退出登录失败'); },
    onUserLoggedIn () { log('已有账号处于登录状态'); },
    onQRCodeSessionQuickLoginFailed () { log('快速登录失败'); },
    onPasswordLoginFailed () { log('密码登录失败'); },
    OnConfirmUnusualDeviceFailed () { log('异常设备验证失败'); },
    onQQLoginNumLimited () { log('登录次数受限'); },
    onLoginState () {},
    onLoginRecordUpdate () {},
  };

  loginListenerId = login.addKernelLoginListener(loginListener);
  log(`登录监听器已注册${loginListenerId === undefined ? '' : `: ${loginListenerId}`}`);

  controlReady = true;
  const connected = login.connect();
  log(`connect() -> ${connected}`);

  async function quickLogin (uin) {
    if (state.loggedIn || quickPending || !state.connected || shuttingDown) return { ok: false, error: '当前不可快速登录' };
    if (!/^[1-9]\d{4,11}$/.test(uin)) return { ok: false, error: '无效的 uin' };
    const epoch = loginEpoch;
    quickPending = true;
    try {
      const list = await login.getLoginList();
      if (!list.LocalLoginInfoList?.some(item => String(item.uin) === String(uin))) {
        return { ok: false, error: '没有找到快速登录记录' };
      }
      if (epoch !== loginEpoch || state.loggedIn || !state.connected || shuttingDown) return { ok: false, error: '登录状态已变化' };
      const result = await login.quickLoginWithUin(String(uin));
      if (state.loggedIn || (String(result.result) === '0' && !result.loginErrorInfo?.errMsg)) return { ok: true };
      return { ok: false, error: '快速登录失败' };
    } catch {
      return { ok: false, error: '快速登录异常' };
    } finally { if (epoch === loginEpoch) quickPending = false; }
  }

  function status () {
    return {
      ok: true,
      pid: process.pid,
      uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
      phase: state.phase,
      connected: state.connected,
      loggedIn: state.loggedIn,
      sessionReady: session?.ready === true,
      onebot: { enabled: !!transport, port: transport?.port ?? null, reverse: !!transport && !!opts.reverseUrl },
      qrUrl: state.qrUrl,
      qrUpdatedAt: state.qrUpdatedAt,
      qrImage: state.qrPngPath && fs.existsSync(state.qrPngPath) ? '/qr.png' : null,
      error: state.error,
      user: state.user,
      dataDir,
      kernel: {
        qqVersion: meta.qqVersion,
        build: meta.build,
        appid: meta.appid,
        qua: meta.qua,
        nodeAbi: process.versions.modules,
      },
    };
  }

  function sendJson (res, code, body) {
    const data = JSON.stringify(body, null, 2);
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(data),
    });
    res.end(data);
  }

  function readJsonBody (req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          reject(new Error('请求体过大'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (chunks.length === 0) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
      });
      req.on('error', reject);
    });
  }

  function htmlPage () {
    return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>QQ 内核登录</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:32px auto;padding:0 16px;line-height:1.6}pre{background:#111;color:#eee;padding:12px;border-radius:8px;overflow:auto}img{width:min(320px,90vw);image-rendering:pixelated;border:1px solid #ddd}</style>
<h1>QQ 内核登录</h1>
<p>状态: <code id="phase">加载中</code></p>
<div><img id="qr" alt="QQ 登录二维码" src="/qr.png"></div>
<p><a id="qrlink" href="#" target="_blank" rel="noreferrer">打开二维码链接</a></p>
<pre id="status">加载中...</pre>
<script>
async function refresh(){
  try{
    const s=await (await fetch('/status')).json();
    document.getElementById('phase').textContent=s.phase+(s.loggedIn?' / 已登录':'');
    document.getElementById('status').textContent=JSON.stringify(s,null,2);
    const img=document.getElementById('qr');
    if(s.qrImage){img.style.display='block';img.src=s.qrImage+'?t='+Date.now();}
    else img.style.display='none';
    const a=document.getElementById('qrlink');
    if(s.qrUrl){a.href=s.qrUrl;a.textContent='打开二维码链接';a.style.display='inline';}
    else a.style.display='none';
  }catch(e){document.getElementById('status').textContent=String(e);}
}
refresh();setInterval(refresh,2000);
</script>
</html>`;
  }

  async function handleControl (req, res) {
    if (!controlReady || shuttingDown) return sendJson(res, 503, { ok: false });
    try {
      const url = new URL(req.url, 'http://localhost');
      if (opts.token && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(`http://${req.headers.host}`).hostname)) {
        return sendJson(res, 403, { ok: false, error: '控制接口仅限本机访问' });
      }
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
        return sendJson(res, 403, { ok: false, error: '不允许跨站请求' });
      }
      if (req.method === 'GET' && url.pathname === '/') {
        const html = htmlPage();
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(html);
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, pid: process.pid, phase: state.phase, loggedIn: state.loggedIn, sessionReady: session?.ready === true });
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        return sendJson(res, 200, status());
      }
      if (req.method === 'GET' && url.pathname === '/qr') {
        if (!state.qrUrl) return sendJson(res, 404, { ok: false, error: '当前没有二维码' });
        return sendJson(res, 200, {
          ok: true,
          url: state.qrUrl,
          image: state.qrPngPath && fs.existsSync(state.qrPngPath) ? '/qr.png' : null,
          updatedAt: state.qrUpdatedAt,
        });
      }
      if (req.method === 'GET' && url.pathname === '/qr.png') {
        if (!state.qrPngPath || !fs.existsSync(state.qrPngPath)) {
          return sendJson(res, 404, { ok: false, error: '当前没有二维码图片' });
        }
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        return fs.createReadStream(state.qrPngPath).on('error', () => res.destroy()).pipe(res);
      }
      if (req.method === 'GET' && url.pathname === '/login-list') {
        const list = await login.getLoginList();
        const accounts = (list.LocalLoginInfoList || []).map(({ uin, nickName, isQuickLogin }) => ({ uin, nickName, isQuickLogin }));
        return sendJson(res, 200, { ok: true, list: accounts });
      }
      if (req.method === 'POST' && url.pathname === '/refresh') {
        const result = requestQr('api');
        return sendJson(res, result.ok ? 200 : 409, result);
      }
      if (req.method === 'POST' && url.pathname === '/quick-login') {
        const body = await readJsonBody(req);
        const result = await quickLogin(body.uin);
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/shutdown') {
        sendJson(res, 200, { ok: true });
        setTimeout(shutdown, 100);
        return;
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: error.message });
    }
  }

  async function shutdown () {
    if (shuttingDown) return;
    shuttingDown = true;
    log('正在退出...');
    server?.close();
    session?.close();
    try { if (loginListenerId != null) login.removeKernelLoginListener(loginListenerId); } catch {}
    try { login.destroy?.(); } catch {}
    await transport?.close();
    setTimeout(() => process.exit(0), 200);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch(error => {
    console.error('[qq-kernel] 启动失败:', error.message);
    process.exit(1);
  });
}
