# QQNT 内核提取说明

## 1. 为什么是 `wrapper.node`

官方 Linux QQ 安装包里有三层：

- Electron 可执行文件 `/opt/QQ/qq`：提供 Chromium/Node 运行时；
- `resources/app/application.asar` 与 `application/`：QQ 界面和前端逻辑；
- `resources/app/wrapper.node`：QQNT 原生核心，导出 `NodeIQQNTWrapperEngine`、`NodeIKernelLoginService`、`NodeIQQNTStartupSessionWrapper`、`NodeIQQNTWrapperSession` 等对象。

登录、网络、协议和消息能力都在 `wrapper.node` 里。只要在正确的 Node ABI 下加载它并完成初始化，就不需要启动 Electron 界面。

## 2. ABI

目前已测试的宿主是 Node 24.9.0（`process.versions.modules=137`）。`kernel.json` 的 `abi` 指本项目限制的宿主版本，并非从 Electron 二进制测得的 ABI。能加载还依赖下面的原生符号适配，不代表其他 Electron 原生模块都能在 Node 中运行。

加载前会检查 `kernel/kernel.json` 的 `abi` 与 `process.versions.modules`。如果未来 QQ 升级到不同 ABI，需要换用对应 Node 版本，或改用 QQ 自带的 Electron 运行时。

## 3. 最小文件集

`scripts/extract-kernel.sh` 复制以下文件：

| 文件 | 作用 |
| --- | --- |
| `wrapper.node` | QQNT 原生核心 |
| `major.node` | QQ 主进程原生模块；当前不加载，保留用于 AppID/版本分析 |
| `libbugly.so` | 崩溃上报，被 `wrapper.node` 链接 |
| `libcrbase.so` | 基础运行库，被 `libbugly.so` 链接 |
| `libssh2.so.1` | SSH 库，被 `libbugly.so` 链接 |
| `libunwind*.so.8` | 栈回溯，被 `libbugly.so` 链接 |
| `sharp-lib/libvips-cpp.so.42` | 图片处理库，被 `wrapper.node` 链接 |
| `cacert.pem`、`pub.key` | 网络证书/公钥资源 |
| `package.json` | 版本和平台元数据 |

`application.asar`、`app_launcher`、`renderer`、`avsdk`、`locales`、Chromium 资源等不进入内核。

## 4. 符号兼容

在普通 Node 中直接 `process.dlopen` 会遇到：

1. `qq_magic_napi_register` 未定义。它由 QQ 可执行文件导出，是 QQ 对 Node N-API 注册函数的包装。兼容库将其转发到 Node 的 `napi_module_register`。
2. `node::IsEnvironmentStopping(v8::Isolate*)` 未定义。兼容库提供一个返回 `false` 的实现。
3. `libbugly.so` 需要 `gnutls_free` 等符号。启动器把系统的 `libgnutls.so.30` 加入 `LD_PRELOAD`。

因此启动器需要：

```bash
LD_PRELOAD=/path/libgnutls.so.30:/path/shim/libqqcompat.so node src/main.cjs
```

## 5. 初始化流程

```text
process.dlopen(nativeModule, pathToWrapper)
wrapper = nativeModule.exports
engine  = wrapper.NodeIQQNTWrapperEngine.get()
login   = wrapper.NodeIKernelLoginService.get()
startup = wrapper.NodeIQQNTStartupSessionWrapper.create()
session = wrapper.NodeIQQNTWrapperSession.getNTWrapperSession('nt_1')
engine.initWithDeskTopConfig({
  platform_type: 5,          // KLINUX
  app_type: 4,
  app_version: "3.2.36-55723",
  qua: "V1_LNX_NQ_3.2.36_55723_GW_B",
  global_path_config: { desktopGlobalPath: <data>/global },
  ...
}, globalAdapter)

login.initConfig({
  appid: "537410844",
  clientVer: "3.2.36-55723",
  commonPath: <data>/global,
  ...
})

login.addKernelLoginListener(listener)
login.connect()
# onLoginConnected -> login.getQRCodePicture()
# onQRCodeGetPicture -> 保存 PNG，读取 qrcodeUrl
```

`kernel.json` 中的 `appid` 从 `major.node` 的 `QQAppId/` 标记解析，`qua` 从二进制中的 `V1_LNX_NQ_*_GW_B` 字符串解析。

## 6. 登录后会话

1. 本构建先创建启动器，才能取得 `nt_1`。预创建对象不等于登录或上线。只在 `onQRCodeLoginSucceed` 后用回调中的 UIN/UID、原生 `login.getMachineGuid()` 以及当前数据目录准备 `session.init` 的参数。不可从账号摘要伪造登录。
2. 在 `session.init` 中传入依赖适配器、分发适配器和会话回调，再调用 `startup.start()`。此构建的会话没有直接可用的 `startNT()`。不要把 `start()` 返回当作消息服务就绪；没有完整初始化登录服务的旧实验曾在这里原生崩溃，不能靠 JS `try/catch` 兜底。
3. 等待初始化通知和实际的 `getMsgService()`，两者都满足才安装消息监听。`onRecvMsg` / `onRecvOnlineFileMsg` 用于接收，`onMsgInfoListUpdate` 用于关联发送确认，`onKickedOffLine` 和个人状态离线用于清理。原生回调 ID 可能是 0，也可能没有返回；保留监听对象的引用，停止时先按有效 ID 反注册再停止启动器。
4. 发送时由内核生成关联 ID，保留字符串精度，同一会话中按该 ID 匹配成功记录。不把同一时刻其他消息的成功当成本次发送成功。未确认不自动重试，退出或超时时清理等待项。
5. `src/session.cjs` 管理原生生命周期，`src/segments.cjs` 投影消息段，`src/onebot.cjs` 处理动作和会话内 ID，`src/onebot-transport.cjs` 负责 HTTP 和 WebSocket。账号离线后立即停止接受消息动作，清空本次会话缓存，关闭已有 WS。

**验证边界**：在隔离的断网环境中，使用临时目录和占位身份检查过原生 `start()` 返回、等待超时及 `stop()`；没有登录时原生消息服务不可用，这是预期失败路径。离线测试使用模拟服务触发真实 JS 逻辑及本机网络传输，不等同于腾讯服务端已授权。不要在联网环境中运行占位账号探针。

## 7. 更新检查

`scripts/fetch-official.sh` 固定了当前官方包的地址和 SHA-256。重新下载时会校验哈希，失败不会覆盖旧文件。升级时请同时更新：

- 下载地址；
- SHA-256；
- 如版本/ABI 变化，更新文档和兼容库。
