'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const { WebSocketServer } = WebSocket;
const { startOneBot } = require('../src/onebot-transport.cjs');

class FakeBot extends EventEmitter {
  constructor ({ online = false, selfId = 123456 } = {}) {
    super();
    this.online = online;
    this.selfId = selfId;
    this.calls = [];
    this.callImpl = async (action, params) => ({
      status: 'ok', retcode: 0, data: { action, params },
    });
  }

  call (action, params) {
    this.calls.push({ action, params });
    return this.callImpl(action, params);
  }
}

function request (port, pathname, {
  method = 'GET',
  headers = {},
  body,
} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method, headers,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function waitFor (predicate, timeoutMs = 2000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value = false;
      try { value = predicate(); } catch (error) { reject(error); return; }
      if (value) { resolve(value); return; }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error('timed out waiting for condition'));
        return;
      }
      setTimeout(tick, 10).unref?.();
    };
    tick();
  });
}

const messageQueues = new WeakMap();

function queueFor (ws) {
  let queue = messageQueues.get(ws);
  if (!queue) {
    queue = { messages: [], waiters: [] };
    messageQueues.set(ws, queue);
    ws.on('message', (data, isBinary) => {
      let value;
      try { value = JSON.parse(isBinary ? data.toString() : String(data)); } catch { return; }
      const waiter = queue.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(value);
      } else queue.messages.push(value);
    });
  }
  return queue;
}

function nextMessage (ws, timeoutMs = 2000) {
  const queue = queueFor(ws);
  if (queue.messages.length) return Promise.resolve(queue.messages.shift());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = queue.waiters.findIndex(item => item.resolve === resolve);
      if (index >= 0) queue.waiters.splice(index, 1);
      reject(new Error('timed out waiting for WebSocket message'));
    }, timeoutMs);
    queue.waiters.push({ resolve, reject, timer });
  });
}

function openWebSocket (url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    queueFor(ws); // subscribe before `open`, so the lifecycle frame cannot race.
    const onError = error => { ws.off('open', onOpen); reject(error); };
    const onOpen = () => { ws.off('error', onError); resolve(ws); };
    ws.once('error', onError);
    ws.once('open', onOpen);
  });
}

function closeWs (ws) {
  if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => { try { ws.terminate(); } catch {} resolve(); }, 1000);
    ws.once('close', () => { clearTimeout(timer); resolve(); });
    try { ws.close(); } catch { try { ws.terminate(); } catch {} }
  });
}

function closeServer (server) {
  if (!server) return Promise.resolve();
  return new Promise(resolve => {
    try { server.close(() => resolve()); } catch { resolve(); }
  });
}

test('HTTP auth, JSON/form/GET actions, and exact echo', { timeout: 5000 }, async t => {
  const bot = new FakeBot({ online: false });
  const transport = await startOneBot({ host: '127.0.0.1', port: 0, token: 'secret-token', bot });
  t.after(() => transport.close());

  const noAuth = await request(transport.port, '/get_status');
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.status, 'failed');

  const wrong = await request(transport.port, '/get_status?access_token=nope');
  assert.equal(wrong.status, 401);

  const jsonEcho = { nested: ['x', 2] };
  const json = await request(transport.port, '/send_msg', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer secret-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ user_id: 7, message: 'hi', echo: jsonEcho }),
  });
  assert.equal(json.status, 200);
  assert.deepEqual(json.json.echo, jsonEcho);
  assert.deepEqual(bot.calls.at(-1), {
    action: 'send_msg', params: { user_id: 7, message: 'hi' },
  });

  const form = await request(transport.port, '/send_like', {
    method: 'POST',
    headers: {
      authorization: 'Bearer secret-token',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'user_id=42&times=3&echo=form-echo',
  });
  assert.equal(form.status, 200);
  assert.equal(form.json.echo, 'form-echo');
  assert.deepEqual(bot.calls.at(-1), {
    action: 'send_like', params: { user_id: '42', times: '3' },
  });

  const get = await request(transport.port, '/get_msg?message_id=99&access_token=secret-token&echo=get-echo');
  assert.equal(get.status, 200);
  assert.equal(get.json.echo, 'get-echo');
  assert.deepEqual(bot.calls.at(-1), {
    action: 'get_msg', params: { message_id: '99' },
  });
});

test('offline WS, unsafe reverse URLs and invalid HTTP requests fail before reaching the bot', { timeout: 5000 }, async t => {
  const bot = new FakeBot();
  const token = 'local-test-only';
  for (const reverseUrl of ['ws://example.invalid/', 'http://localhost', 'wss://u:p@example.invalid', 'wss://example.invalid/#key']) {
    await assert.rejects(startOneBot({ bot, token, reverseUrl, port: null }), TypeError);
  }
  const transport = await startOneBot({ bot, token });
  t.after(() => transport.close());
  await assert.rejects(openWebSocket(`ws://127.0.0.1:${transport.port}/?access_token=${token}`), /503/);
  const post = body => request(transport.port, '/send_msg', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body,
  });
  assert.equal((await post('{')).status, 400);
  assert.equal((await post('[]')).status, 400);
  assert.equal((await post('x'.repeat(1024 * 1024 + 1))).status, 413);
  assert.equal(bot.calls.length, 0);
});

test('forward WebSocket lifecycle, echo/action, heartbeat, event push, and offline close', { timeout: 5000 }, async t => {
  const bot = new FakeBot({ online: true, selfId: 998877 });
  const transport = await startOneBot({
    host: '127.0.0.1', port: 0, token: 'ws-token', bot, heartbeatMs: 35,
  });
  t.after(() => transport.close());

  await assert.rejects(
    openWebSocket(`ws://127.0.0.1:${transport.port}/?access_token=wrong`),
    /401|Unexpected server response/,
  );

  const ws = await openWebSocket(`ws://127.0.0.1:${transport.port}/ws`, {
    headers: { Authorization: 'Bearer ws-token' },
  });
  t.after(() => closeWs(ws));

  const lifecycle = await nextMessage(ws);
  assert.equal(lifecycle.post_type, 'meta_event');
  assert.equal(lifecycle.meta_event_type, 'lifecycle');
  assert.equal(lifecycle.sub_type, 'connect');
  assert.equal(lifecycle.self_id, 998877);

  ws.send(JSON.stringify({ action: 'echo_action', params: { n: 1 }, echo: { id: 5 } }));
  const response = await nextMessage(ws);
  assert.equal(response.status, 'ok');
  assert.deepEqual(response.echo, { id: 5 });
  assert.deepEqual(bot.calls.at(-1), { action: 'echo_action', params: { n: 1 } });

  bot.emit('event', { time: 1, self_id: 998877, post_type: 'message', message: 'hello' });
  const pushed = await nextMessage(ws);
  assert.equal(pushed.post_type, 'message');
  assert.equal(pushed.message, 'hello');

  const heartbeat = await nextMessage(ws, 1000);
  assert.equal(heartbeat.meta_event_type, 'heartbeat');
  assert.equal(heartbeat.status.online, true);
  assert.equal(heartbeat.interval, 35);

  bot.online = false;
  bot.emit('offline');
  await waitFor(() => ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING);
  assert.notEqual(ws.readyState, WebSocket.OPEN);

  // HTTP remains available while offline; bot.call owns readiness semantics.
  const offline = await request(transport.port, '/get_status?access_token=ws-token');
  assert.equal(offline.status, 200);
});

test('reverse WebSocket uses auth/role headers, is ready-gated, and receives actions/events', { timeout: 5000 }, async t => {
  const reverseServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => reverseServer.once('listening', resolve));
  let transport;
  t.after(async () => {
    if (transport) await transport.close();
    await closeServer(reverseServer);
  });
  const reversePort = reverseServer.address().port;
  let reverseWs;
  let requestFromReverse;
  const reverseQueue = [];
  const reverseWaiters = [];
  reverseServer.on('connection', (ws, req) => {
    reverseWs = ws;
    requestFromReverse = req;
    ws.on('message', (data, isBinary) => {
      const value = JSON.parse(isBinary ? data.toString() : String(data));
      const waiter = reverseWaiters.shift();
      if (waiter) waiter(value);
      else reverseQueue.push(value);
    });
  });
  const nextReverseMessage = () => new Promise(resolve => {
    if (reverseQueue.length) resolve(reverseQueue.shift());
    else reverseWaiters.push(resolve);
  });

  const bot = new FakeBot({ online: false, selfId: 4321 });
  transport = await startOneBot({
    port: null,
    token: 'reverse-token',
    reverseUrl: `ws://127.0.0.1:${reversePort}/onebot`,
    bot,
  });
  assert.equal(transport.port, null);
  assert.equal(reverseWs, undefined);

  bot.online = true;
  bot.emit('online');
  await waitFor(() => reverseWs && reverseWs.readyState === WebSocket.OPEN);
  assert.equal(requestFromReverse.headers.authorization, 'Bearer reverse-token');
  assert.equal(requestFromReverse.headers['x-self-id'], '4321');
  assert.equal(requestFromReverse.headers['x-client-role'], 'Universal');

  const lifecycle = await nextReverseMessage();
  assert.equal(lifecycle.meta_event_type, 'lifecycle');
  const reverseResponsePromise = nextReverseMessage();
  reverseWs.send(JSON.stringify({ action: 'reverse_action', params: { ok: true }, echo: 'reverse-echo' }));
  const reverseResponse = await reverseResponsePromise;
  assert.ok(bot.calls.some(call => call.action === 'reverse_action'));
  assert.equal(reverseResponse.status, 'ok');
  assert.equal(reverseResponse.echo, 'reverse-echo');

  bot.emit('event', { post_type: 'notice', notice_type: 'group_upload' });
  const event = await nextReverseMessage();
  assert.equal(event.notice_type, 'group_upload');
});

test('reverse reconnects after a disconnect with bounded delay and stops on offline', { timeout: 5000 }, async t => {
  const reverseServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => reverseServer.once('listening', resolve));
  let transport;
  t.after(async () => {
    if (transport) await transport.close();
    await closeServer(reverseServer);
  });
  const port = reverseServer.address().port;
  const sockets = [];
  reverseServer.on('connection', ws => sockets.push(ws));

  const bot = new FakeBot({ online: true });
  transport = await startOneBot({
    port: null,
    token: 'retry-token',
    reverseUrl: `ws://127.0.0.1:${port}`,
    bot,
  });
  await waitFor(() => sockets.length === 1);

  sockets[0].terminate();
  await waitFor(() => sockets.length >= 2, 1500);
  assert.ok(sockets.length >= 2);

  bot.online = false;
  bot.emit('offline');
  const countAtOffline = sockets.length;
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(sockets.length, countAtOffline);
});
