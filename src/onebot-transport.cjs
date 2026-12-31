'use strict';

const http = require('node:http');
const { once } = require('node:events');
const { createHash, timingSafeEqual } = require('node:crypto');
const { WebSocket, WebSocketServer } = require('ws');

const MAX_BODY = 1024 * 1024;
const MAX_BUFFERED = 4 * MAX_BODY;
const REQUEST_TIMEOUT = 15000;
const wsOptions = { maxPayload: MAX_BODY, perMessageDeflate: false };
const digest = s => createHash('sha256').update(s).digest();
const failure = (message, retcode = 1400) => ({ status: 'failed', retcode, message, data: null });
const object = input => input && typeof input === 'object' && !Array.isArray(input);

function reverseEndpoint (input) {
  if (input == null) return null;
  const url = URL.parse(input);
  if (!url || !['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new TypeError('反向 WS 地址无效，请勿在 URL 中嵌入凭据或片段');
  }
  if (url.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new TypeError('非回环地址反连必须使用 wss://');
  }
  return url;
}

async function invoke (bot, action, params, echo) {
  let result;
  if (typeof action !== 'string' || !action || action.length > 256 || !object(params)) {
    result = failure('OneBot 动作或参数无效');
  } else {
    try { result = await bot.call(action, params); }
    catch { result = failure('动作执行失败', 1500); }
  }
  return echo === undefined ? result : { ...result, echo };
}

function respond (res, status, result) {
  if (res.destroyed || res.writableEnded) return;
  let body;
  try { body = JSON.stringify(result); } catch { body = JSON.stringify(failure('响应无法序列化', 1500)); }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    ...(status === 401 && { 'www-authenticate': 'Bearer' }),
    ...(status === 413 && { connection: 'close' }),
  });
  res.end(body);
}

// Use a fixed base rather than untrusted Host headers, including for IPv6 binds.
function parseUrl (req) { return URL.parse(req.url, 'http://localhost'); }

async function handleHttp (req, res, bot, authorized) {
  const url = parseUrl(req);
  if (!url) return respond(res, 400, failure('请求地址无效'));
  if (!authorized(req, url)) return respond(res, 401, failure('认证失败', 1401));
  const action = /^\/([A-Za-z0-9_.-]{1,256})\/?$/.exec(url.pathname)?.[1];
  if (!action || action === 'ws') return respond(res, 404, failure('无效的动作路径', 1404));
  if (!['GET', 'POST'].includes(req.method)) return respond(res, 405, failure('仅支持 GET / POST'));
  if (Number(req.headers['content-length']) > MAX_BODY) return respond(res, 413, failure('请求体过大'));
  let params;
  try {
    if (req.method === 'GET') {
      req.resume();
      params = Object.fromEntries(url.searchParams);
    } else {
      const chunks = [];
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > MAX_BODY) return respond(res, 413, failure('请求体过大'));
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString('utf8');
      const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (!length) params = {};
      else if (type === 'application/json' || type?.endsWith('+json')) params = JSON.parse(text);
      else if (type === 'application/x-www-form-urlencoded') params = Object.fromEntries(new URLSearchParams(text));
      else return respond(res, 415, failure('请提交 JSON 或表单'));
    }
    if (!object(params)) return respond(res, 400, failure('参数必须是对象'));
  } catch { return respond(res, 400, failure('无法解析请求')); }
  const { access_token: _token, echo, ...args } = params;
  respond(res, 200, await invoke(bot, action, args, echo));
}

function rejectUpgrade (socket, code) {
  socket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function disconnect (ws, code = 1001) {
  if (ws.readyState === WebSocket.CONNECTING) return ws.terminate();
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.close(code);
  const timer = setTimeout(() => ws.terminate(), 1000).unref();
  ws.once('close', () => clearTimeout(timer));
}

function send (ws, value) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > MAX_BUFFERED) return disconnect(ws, 1013);
  try { ws.send(JSON.stringify(value), err => { if (err) ws.terminate(); }); }
  catch { disconnect(ws, 1011); }
}

async function startOneBot ({ host = '127.0.0.1', port = 0, token, reverseUrl, bot, log = () => {}, heartbeatMs = 5000 }) {
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) throw new TypeError('必须设置 OneBot 令牌');
  const reverse = reverseEndpoint(reverseUrl);
  const expected = digest(token);
  const clients = new Set();
  let closed = false;
  let server, wss, outbound, retryTimer;
  let retryDelay = 250;
  const ready = () => !closed && bot.online;
  const authorized = (req, url) => {
    const header = req.headers.authorization;
    const value = header == null ? url.searchParams.get('access_token') : /^Bearer\s+(\S+)$/i.exec(header)?.[1];
    return !!value && timingSafeEqual(expected, digest(value));
  };
  const meta = data => ({ time: Math.floor(Date.now() / 1000), self_id: bot.selfId, post_type: 'meta_event', ...data });

  function broadcast (event) {
    if (ready()) for (const ws of clients) send(ws, event);
  }

  // Every socket is tied to the current login and removed at logout. Never
  // execute a queued action against a subsequent account.
  function accept (ws) {
    if (!ready()) return disconnect(ws);
    clients.add(ws);
    ws.on('error', () => ws.terminate());
    ws.once('close', () => clients.delete(ws));
    send(ws, meta({ meta_event_type: 'lifecycle', sub_type: 'connect' }));
    let pending = 0;
    ws.on('message', async (data, binary) => {
      if (!ready() || !clients.has(ws) || ws.readyState !== WebSocket.OPEN) return;
      if (binary) return disconnect(ws, 1003);
      if (pending >= 8) return disconnect(ws, 1013);
      let frame;
      try { frame = JSON.parse(data.toString()); } catch { return send(ws, failure('JSON 格式错误')); }
      if (!object(frame)) return send(ws, failure('无效的动作帧'));
      pending++;
      try {
        const { action, params = {}, echo } = frame;
        const result = await invoke(bot, action, params, echo);
        if (clients.has(ws)) send(ws, result);
      } finally { pending--; }
    });
  }

  function scheduleRetry () {
    if (!ready() || retryTimer || outbound) return;
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 30000);
  }

  function connect () {
    if (!reverse || !ready() || outbound || retryTimer) return;
    let ws;
    try {
      ws = new WebSocket(reverse, {
        ...wsOptions, followRedirects: false, handshakeTimeout: 5000,
        headers: { Authorization: `Bearer ${token}`, 'X-Self-ID': String(bot.selfId), 'X-Client-Role': 'Universal' },
      });
    } catch { log('反向 WS 连接失败，稍后重试'); return scheduleRetry(); }
    outbound = ws;
    ws.on('error', () => { if (outbound === ws) log('反向 WS 连接异常'); });
    ws.once('open', () => {
      if (outbound !== ws || !ready()) return disconnect(ws);
      retryDelay = 250;
      accept(ws);
    });
    ws.once('close', () => {
      if (ws !== outbound) return;
      outbound = null;
      scheduleRetry();
    });
  }

  function offline () {
    clearTimeout(retryTimer);
    retryTimer = null;
    const previous = outbound;
    outbound = null;
    if (previous && !clients.has(previous)) disconnect(previous);
    for (const ws of clients) disconnect(ws);
    clients.clear();
  }

  if (port !== null) {
    wss = new WebSocketServer({ ...wsOptions, noServer: true, clientTracking: false });
    wss.on('headers', headers => headers.push('X-Self-ID: ' + bot.selfId));
    server = http.createServer({ requestTimeout: REQUEST_TIMEOUT, headersTimeout: REQUEST_TIMEOUT }, (req, res) => {
      handleHttp(req, res, bot, authorized).catch(() => respond(res, 500, failure('内部错误', 1500)));
    });
    server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      const url = parseUrl(req);
      if (!url || !['/', '/ws'].includes(url.pathname)) return rejectUpgrade(socket, 404);
      if (!authorized(req, url)) return rejectUpgrade(socket, 401);
      if (!ready()) return rejectUpgrade(socket, 503);
      wss.handleUpgrade(req, socket, head, accept);
    });
    server.listen({ host, port });
    await once(server, 'listening');
    server.on('error', error => log('OneBot 监听异常', error.code));
  }
  bot.on('online', connect);
  bot.on('offline', offline);
  bot.on('event', broadcast);
  connect();
  const heartbeat = setInterval(() => {
    if (clients.size && ready()) broadcast(meta({
      meta_event_type: 'heartbeat', status: { online: true, good: true }, interval: heartbeatMs,
    }));
  }, heartbeatMs).unref();

  return {
    port: server?.address().port ?? null,
    async close () {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      bot.off('online', connect);
      bot.off('offline', offline);
      bot.off('event', broadcast);
      offline();
      wss?.close();
      if (server) {
        const done = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await done;
      }
    },
  };
}

module.exports = { startOneBot };
