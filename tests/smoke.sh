#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Use a private, disposable profile. No real login, token, or chat is required.
exec python3 - "$ROOT" <<'PY'
import json, os, pathlib, secrets, shutil, socket, subprocess, sys, tempfile, time, urllib.error, urllib.request

root = pathlib.Path(sys.argv[1])
http = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]

port = int(os.getenv('QQ_KERNEL_TEST_PORT') or free_port())
bot_port = free_port()
while bot_port == port:
    bot_port = free_port()

def get(port, route, headers=None, method='GET'):
    req = urllib.request.Request(f'http://127.0.0.1:{port}/{route}', headers=headers or {}, method=method)
    with http.open(req, timeout=2) as r:
        return r.read()

with tempfile.TemporaryDirectory(prefix='qq-kernel-smoke-') as temp:
    token = secrets.token_hex(24)
    env = { 'HOME': temp, 'PATH': os.environ['PATH'], 'ONEBOT_ACCESS_TOKEN': token }
    auth = {'Authorization': 'Bearer ' + token}
    p = subprocess.Popen([str(root / 'bin/qq-kernel'), '--data-dir', temp + '/data', '--port', str(port),
                          '--onebot-port', str(bot_port), '--no-terminal-qr'], cwd=temp, env=env,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            if p.poll() is not None:
                raise RuntimeError(f'内核进程提前退出（{p.returncode}），请检查运行依赖和端口')
            try:
                status = json.loads(get(port, 'status'))
                assert status['pid'] == p.pid, '控制端口已由其他实例占用'
                if status['qrImage']:
                    break
            except (urllib.error.URLError, TimeoutError):
                pass
            time.sleep(.2)
        else:
            raise RuntimeError('等待二维码超时，请检查 QQ 登录服务连接')
        assert status['connected'] and status['phase'] == 'waiting_qr'
        assert not status['loggedIn'] and not status['sessionReady']
        assert status['onebot']['port'] == bot_port and token not in json.dumps(status)
        assert status['qrUrl'].startswith('https://') and status['qrImage'] == '/qr.png'
        png = get(port, 'qr.png')
        assert png.startswith(b'\x89PNG\r\n\x1a\n')
        if shutil.which('zbarimg'):
            decoded = subprocess.check_output(['zbarimg', '--quiet', '--raw', '-'], input=png, stderr=subprocess.DEVNULL)
            assert decoded.decode().strip() == status['qrUrl']
            print('二维码 PNG 已解码，与本次登录回调一致')
        try:
            get(bot_port, 'get_status')
            raise AssertionError('OneBot 接受了无令牌访问')
        except urllib.error.HTTPError as err:
            assert err.code == 401
        assert json.loads(get(bot_port, 'get_status', auth))['data']['online'] is False
        assert json.loads(get(bot_port, 'get_login_info', auth))['status'] == 'failed'
        assert json.loads(get(port, 'health'))['pid'] == p.pid
        get(port, 'shutdown', method='POST')
        assert p.wait(timeout=5) == 0
        print('真实内核取码、OneBot 鉴权、未登录状态及退出验证通过')
    finally:
        if p.poll() is None:
            p.terminate()
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
PY
