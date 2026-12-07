# 传输层选型 —— 实测记录（2026-12-07）

> **这一份是实测，不是调研。** 每一条都在本机跑过，跑不过的写「跑不过」。

## 结论

```
浏览器 ↔ lodge   **WebTransport**   @fails-components/webtransport
lodge ↔ hatch    **裸 QUIC**        @currentspace/http3（可选,见下）
```

两条都验通了。

## 实测一：裸 QUIC（`@currentspace/http3` 1.0.0）

```
createQuicServer + connectQuicAsync + 自定义 ALPN('ajar/1')
        ↓
真实 UDP、真实 TLS、双向流
        ↓
结果:**通了** —— 服务端收到 "ping",客户端收到 "pong:ping"
```

**Nix 友好**：它靠预编译的平台包（`@currentspace/http3-linux-x64-gnu`），
`autoPatchelf` 就能处理，不需要编译。

**它没有 WebTransport** —— 所以浏览器那半边不能用它。

## 实测二：WebTransport（`@fails-components/webtransport` 1.6.12）

```
Http3Server + WebTransport 客户端 + 双向流
        ↓
结果:**通了** —— 服务端收到 "ping",客户端收到 "pong:ping"
```

### 它的原生后端有预编译

`@fails-components/webtransport-transport-http3-quiche`：
安装时先试 `prebuild-install`，**失败才从源码编译**（那需要 cmake + 联网拉第三方库，
而在 Nix 沙箱里两者都不成立）。

**而预编译是真的存在**：

```
https://github.com/fails-components/webtransport/releases/download/v1.6.12/
    webtransport-transport-http3-quiche-v1.6.12-napi-v6-linux-x64.tar.gz
        ↓
实测 200，4.65 MB
        ↓
**所以 Nix 里用 fetchurl 取它，再 autoPatchelf，就不需要编译**
```

**这是选它的关键理由** —— 我第一次装的时候它落到了源码分支（cmake-js 不存在），
差点被误判成「不可用」。**落到源码分支不等于没有预编译。**

## 踩到的 API 坑（省下次的时间）

### `@currentspace/http3`

```
listen(port, host)  →  **返回 Promise**，不是回调
会话                 →  server.on('session')，**不是构造时的 onSession 选项**
```

### `@fails-components/webtransport`

```
要用 Http3Server         不是 HttpServer（后者是 http/2 + http/3 的代理）
必须给 secret            会话 token 签名用；不给会抛 "No secret set"
startServer()            **不收参数** —— 端口在构造时给
await server.ready       再 address() 取端口
会话                     server.sessionStream('/路径') 返回 ReadableStream
        ↓
客户端**只按证书指纹验证** —— serverCertificateHashes: [{ algorithm:'sha-256', value }]
```

## 证书

```
本机**没有 openssl**
        ↓
测试证书:  nix shell nixpkgs#openssl --command openssl req -x509 ...
        ↓
生产证书:  由 k3s 那套提供(lodge 已经在用 dsh.g41.moe 的证书)
```

`createDevTls()`（currentspace 那个）也靠 openssl —— **不能用**。

## 还没验的

```
· 从**浏览器**真的连上来（现在两端都在 Node 里跑）
· 手机切网时 QUIC 的连接迁移
· 0-RTT 重连
```

**前两条是这条选型的全部收益所在，而它们只能在真机上验。**
