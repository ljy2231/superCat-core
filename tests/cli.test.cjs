'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const entry = require.resolve('../src/main.cjs');
const fixture = require.resolve('./fixture-kernel.cjs');

async function freePort () {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('OneBot explicit configuration cannot silently start an unauthenticated server', () => {
  const run = (args, env) => spawnSync(process.execPath, [entry, ...args], { env, timeout: 3000, encoding: 'utf8' });
  const noToken = run(['--onebot-port', '3000'], {});
  assert.equal(noToken.status, 1);
  assert.match(noToken.stderr, /ONEBOT_ACCESS_TOKEN/);
  const publicLogin = run(['--host', '0.0.0.0'], { ONEBOT_ACCESS_TOKEN: 'a'.repeat(24) });
  assert.equal(publicLogin.status, 1);
  assert.match(publicLogin.stderr, /回环地址/);
});

test('CLI: simulated quick login through session readiness, authenticated action and clean shutdown', { timeout: 10000 }, async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-test-cli-'));
  const control = await freePort();
  let port = await freePort();
  while (port === control) port = await freePort();
  const token = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, ['--require', fixture, entry, '--port', String(control),
    '--onebot-port', String(port), '-q', '10001', '--data-dir', data], {
    env: { HOME: data, ONEBOT_ACCESS_TOKEN: token }, cwd: data,
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    assert.equal(path.dirname(fs.realpathSync(data)), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(data).startsWith('qq-test-cli-'));
    fs.rmSync(data, { recursive: true });
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs += chunk; });
  const ready = Promise.withResolvers();
  child.stdout.setEncoding('utf8').on('data', chunk => {
    logs += chunk;
    if (logs.includes('消息监听器已就绪')) ready.resolve();
  });
  await Promise.race([ready.promise, exited.then(() => { throw new Error('启动时提前退出'); })]);
  const base = `http://127.0.0.1:${control}`;
  const status = await (await fetch(base + '/status')).json();
  assert.equal(status.pid, child.pid);
  assert.equal(status.loggedIn, true);
  assert.equal(status.sessionReady, true);
  assert.equal(status.phase, 'online');
  assert.equal(status.qrImage, null);
  assert.equal(status.onebot.port, port);
  assert.equal(status.user.extraPrivateField, undefined);
  assert.equal(JSON.stringify(status).includes(token), false);
  assert.equal(logs.includes(token), false);
  assert.equal((await fetch(base + '/qr.png')).status, 404);
  const send = await fetch(`http://127.0.0.1:${port}/send_msg`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ group_id: 10003, message: 'test' }),
  });
  assert.equal((await send.json()).retcode, 0);
  const info = path.join(data, 'session.json');
  assert.equal(JSON.parse(fs.readFileSync(info)).extraPrivateField, undefined);
  assert.equal(fs.statSync(info).mode & 0o077, 0);
  assert.equal((await fetch(base + '/shutdown', { method: 'POST' })).status, 200);
  assert.deepEqual(await exited, [0, null]);
});
