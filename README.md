# superCat · 无头 QQNT / OneBot 11（Linux x64）

本项目原创代码采用 [MIT 许可证](LICENSE)。仓库不包含腾讯 QQ 安装包、原生模块或其他第三方运行时；它们不适用本项目的 MIT 许可。请在获得相应使用权限后按下方说明在本地构建。

从腾讯 Linux QQ **3.2.36-55723** 的安装包提取原生模块，使用普通 Node.js 24 进程加载。运行时不启动 Electron、Xvfb 或 NapCat，也不要求 `DISPLAY`。登录成功后初始化 `NodeIQQNTWrapperSession`，通过 `NodeIKernelMsgListener` 收消息及发送回执。OneBot 11 是**可选的协议子集**，不配置令牌就不开协议端口。

> 非腾讯官方产品。仅用于自己有权使用的账号，请遵守平台规则。私有原生接口可能随 QQ 升级变化。真实内核已验证到取码；登录后消息链路使用模拟原生回调验证，尚未用真实账号确认收发。

## 启动

需要 Linux x86_64、Node.js 24.x、系统 `libgnutls.so.30` 和原生模块要求的动态库。`qrencode` 可在交互终端显示二维码。构建需要 `curl`、`dpkg-deb`、Python 3 和 `g++`。安装 npm 依赖时不需要执行第三方安装脚本。

```bash
git clone https://github.com/ljy2231/superCat-core.git
cd superCat-core
npm ci --ignore-scripts
npm run build  # 下载并校验 Linux QQ 安装包，提取本地运行时并编译兼容库

# 生成新的随机令牌；接入常驻服务时请在受保护的配置中持久化并复用它。
export ONEBOT_ACCESS_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
./bin/qq-kernel --port 6098 --onebot-port 3000
```

1. 本机打开 `http://127.0.0.1:6098/`，用自己的手机 QQ 扫码确认。远程主机请用 SSH 转发，例如 `ssh -L 6098:127.0.0.1:6098 -L 3000:127.0.0.1:3000 用户名@服务器`，再在本地打开控制页。**登录控制页没有令牌认证，不要对外开放**。
2. 等待 `GET /health` 显示 `phase=online`、`sessionReady=true`。`loggedIn=true` 仅表示收到登录成功事件，不代表已能接收或发送消息。控制页与 OneBot 的端口不同。
3. 在机器人框架中选择 OneBot **v11 正向 WebSocket**，地址 `ws://127.0.0.1:3000/ws`，填入同一令牌。也可以用 HTTP 动作接口。仅反连的配置见下文。

如果 `6098` 已被使用，请停止原实例后再升级，或为新实例**同时指定不同端口和独立数据目录**：

```bash
./bin/qq-kernel --port 6108 --onebot-port 3000 --data-dir "$HOME/.local/share/qq-kernel-second"
```

不要同时用两个进程访问同一 QQ 数据目录，也不要用生产账号测试。若只需要本地登录，使用 `./bin/qq-kernel --no-onebot`。默认账号目录 `~/.local/share/qq-kernel/` 包含凭据、二维码和会话数据，应限制为当前用户访问，不能发布或提交。`session.json` 是就绪后的账号摘要，不是凭据，也不是启动时的在线依据。

## OneBot 11 接入

| 环境变量 | 命令行 | 作用 |
| --- | --- | --- |
| `ONEBOT_ACCESS_TOKEN` | 不通过命令行传递 | 16–512 个非空白 ASCII 字符，建议随机 32 字节以上。未配置时默认关闭，显式配置端口或反连但缺令牌则启动失败 |
| `ONEBOT_HOST` | `--onebot-host` | HTTP / 正向 WS 的监听地址，默认 `127.0.0.1`；非回环地址请使用可信网络与 TLS 代理 |
| `ONEBOT_PORT` | `--onebot-port` | 正向 HTTP 与 WS 共用端口。仅设置令牌时默认 `3000`；指定反连时默认不启用正向，指定正整数可同时启用 |
| `ONEBOT_REVERSE_WS` | `--reverse-ws` | 可选反向 WS；仅本机允许 `ws://`，远程必须使用 `wss://`。仅反连时端口可填 `0` |
| — | `--no-onebot` | 禁用正向、反向连接，忽略上述环境配置；不影响 QQNT 会话初始化 |

HTTP 使用 `GET /<action>?参数` 或 `POST /<action>`，支持 JSON 和表单。正向 WS 路径 `/ws` 或 `/`，会话未就绪时拒绝握手，在线后推送 `lifecycle`、`heartbeat` 和消息事件。请求使用 `Authorization: Bearer <令牌>`；兼容查询参数 `access_token`，但它可能进入访问日志，优先使用请求头。不可把令牌交给不受信任的服务，持有者可以收发账号消息。

### HTTP 示例

以下命令需在持有同一令牌的终端运行；只读状态和账号信息，不发送消息。

```bash
curl -sS -H "Authorization: Bearer $ONEBOT_ACCESS_TOKEN" http://127.0.0.1:3000/get_status
curl -sS -H "Authorization: Bearer $ONEBOT_ACCESS_TOKEN" http://127.0.0.1:3000/get_login_info
```

### WebSocket 示例

在已认证的 WS 连接内发送 JSON 帧，`echo` 随动作响应原样返回，事件没有 `echo`。

```json
{"action":"get_group_list","params":{},"echo":"groups-1"}
```

下面是发送格式示例，**调用会真的发送消息**，请先换成自己有权限使用的测试群号。

```json
{"action":"send_group_msg","params":{"group_id":123456789,"message":[{"type":"text","data":{"text":"测试消息"}}]},"echo":"send-1"}
```

对方框架如果提供反向 WS 服务端，可让本程序作为客户端主动连接：

```bash
# 使用上面设置的同一令牌。此示例不额外打开正向 OneBot 端口。
./bin/qq-kernel --reverse-ws ws://127.0.0.1:8765/onebot/v11/ws
```

反连握手携带 `Authorization: Bearer ...`、`X-Self-ID`、`X-Client-Role: Universal`。只有会话就绪后才连接，网络断开后退避重连；账号离线时关闭连接并停止重试。令牌和 URL 不写入控制页。

## 已实现的动作和事件

| 范围 | 动作 / 说明 |
| --- | --- |
| 状态 | `get_status`、`get_version_info`、`get_login_info`；`can_send_image`、`can_send_record` 返回 `yes: false` |
| 好友、群 | `get_friend_list`、`get_group_list`、`get_group_info`（按群号从列表筛选） |
| 发消息 | `send_private_msg`、`send_group_msg`、`send_msg`（指定 `message_type` 或由 `group_id` 推断） |
| 当前会话缓存 | `get_msg`、`delete_msg`（仅撤回本实例发送的消息，能否撤回以 QQ 返回为准） |
| 接收 | 好友私聊和普通群消息，`message` 为数组，`raw_message` 为转义后的 CQ 字符串。滤掉自身消息、重复回调及早于会话启动的历史同步 |

- 可以发送字符串、单消息段、消息段数组：`text`、普通 `face`、群聊 `at` 单个用户。字符串默认解析基础 CQ 码；`auto_escape: true` 则按字面发送。混入不支持的段时整体失败，不会只发一部分。每条最多 100 段、20,000 个文本字符，实际限制以 QQ 为准。
- 媒体事件只投影文件名、大小等元数据，不提供下载链接、不访问本地文件。没有实现上传、语音/图片发送、全体 @、临时会话、群管理、OneBot HTTP 事件反向上报或完整 OneBot 规范。
- `sendMsg` 的立即返回值只说明内核受理，还需匹配 `onMsgInfoListUpdate` 的成功回执。若在 12 秒内没有确认，返回 `retcode=1504`，**结果未知，不能盲目重发**。回执不表示对方已读。
- 64 位 QQNT 消息 ID 保持字符串，用会话内 32 位 ID 适配 OneBot。只在内存保存最近 2048 条转换后的消息；退出、离线或重启后旧 ID 无效。未实现数据库查询。
- 未就绪时账号动作返回 `status=failed`，`get_status` 可以用于轮询。认证错误返回 HTTP 401；已通过认证的动作需检查 JSON 中的 `status` 和 `retcode`，不能只看 HTTP 状态码。

## 本地登录控制页

默认 `127.0.0.1:6098`，启用 OneBot 时控制接口只允许绑定在回环地址。`--no-http` 仅关闭该控制页，不关闭 OneBot HTTP。更多参数见 `./bin/qq-kernel --help`。

- `GET /health`：进程、阶段、登录状态与消息就绪状态。`GET /status` 还含二维码、账号摘要、内核版本和 OneBot 开关等敏感信息。
- `GET /qr`、`GET /qr.png`、`POST /refresh`：取码、刷新。`GET /login-list`、`POST /quick-login`（JSON `{"uin":"123456789"}`）：本地历史登录。`POST /shutdown`：结束进程。
- `--quick <QQ号>`：在登录服务连接后尝试历史账号，失败回退扫码。`--no-terminal-qr` 禁用终端图案。支持 `QQ_KERNEL_DATA`、`QQ_KERNEL_HOST`、`QQ_KERNEL_PORT`、`QQ_KERNEL_QUICK_UIN`、`QQ_KERNEL_DIR`。
- `session_initializing` 等待原生服务；45 秒超时或初始化失败进入 `session_failed`，请检查内核版本并重启。下线时清除监听和消息缓存，不会尝试替你重新授权；需要时重新登录。没有实现密码登录、异常设备验证流程。

## 构建、验证与来源

- [腾讯 Linux QQ 官网](https://im.qq.com/linuxqq/index.shtml) · [官网配置](https://cdn-go.cn/qq-web/im.qq.com_new/latest/rainbow/linuxConfig.js) · [实际使用的腾讯 CDN 安装包](https://qqdl.gtimg.cn/qqfile/QQNT/9.9.38/beta/1f13231a/linuxqq_3.2.36-55723_amd64.deb)。该构建使用腾讯 CDN 的 `beta` 路径，不声称已与官网 `release` 包逐字节比对。
- 固定 SHA-256：`68da7d61a0798f79e65788fb8c07497e1800954c3b7110e510a576d21312f48c`。`./scripts/build-kernel.sh` 下载并校验、提取模块并编译兼容库；仅在实例停止后使用。原生组件版权归其各自权利人，不是开放 SDK。
- 接口字段和初始化顺序参考现有 NapCat-Plus / [NapCatQQ](https://github.com/NapNeko/NapCatQQ)，不加载其 Shell、注入模块或协议栈。详见 [原生接口说明](docs/KERNEL.md)。

```bash
npm test             # 离线：模拟登录、原生回调、回执、真实本机 HTTP/WS 连接
npm run test:smoke  # 联网：使用临时目录和端口真实取码，检查 OneBot 鉴权和未登录状态后退出
```

联网测试不需要扫码，不会读取现有账号目录。安装 `zbarimg` 时额外校验 PNG 的二维码内容。真实收发验收需自行扫码后从另一个测试账号发来私聊与群消息，检查 WS 上报，再向测试会话发送一条文本并核对回执及客户端实际显示。
