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

**两套平台包**（2026-12-08 补）：`linux-x64-gnu` 与 `linux-arm64-gnu`，
四个哈希钉在 `nix/prebuilt.nix` 的一张表里。表里没有的平台会得到一句能读的错
（「这个平台没有预编译的原生包」），而不是让 `fetchurl` 去撞一个 404 ——
后者的报错是「unable to download」，看不出是平台的事。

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

**arm64 的也有**（2026-12-08 确认）：同一 release 下
`webtransport-transport-http3-quiche-v1.6.12-napi-v6-linux-arm64.tar.gz`，
HTTP 200、4,358,250 字节，哈希 `sha256-2zRMFc1MD46YJVgNg+ZfInCMMuq9p6AnhsawUSSJryg=`。

> **验到哪为止**：URL 存在、哈希对（`nix store prefetch-file` 与固定输出派生都过）、
> aarch64 下求值通过。**没验到的是构建** —— `autoPatchelfHook` 要真的执行 aarch64 的
> ELF，那需要一台 aarch64 机器或者 binfmt。所以「aarch64 上跑得起来」这句话
> 现在还是不成立的，只能说「产物拿得到、钉得住」。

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

## 实测三：**真浏览器**（2026-12-07，headless Chromium 158）

用 Chromium 158 加载探针页面，两件事一次问清：

```
http://192.168.31.167:8641/    ← 非 localhost 的明文
        ↓
✘ 这个上下文里没有 WebTransport
  原因大概是：不是安全上下文（需要 HTTPS 或 localhost）

https://192.168.31.167:8642/   ← 自签证书
        ↓
✔ WebTransport 存在
✔ 会话建立
✔ 回声：ping from https:
```

**两条都得到了，而且第二条是端到端的：真实浏览器 → QUIC → 回声。**

## 安全上下文只看**最顶层**那一个页面

面板现在跑在 `http://harukax.lan:8625` —— 明文，不是安全上下文。
起初想的是「面板里嵌一个来自中继的 HTTPS 页面」，于是测了这一步：

```
外层  http://192.168.31.167:8651/frame        安全上下文=否
内层  https://localhost:8652/                 ← **localhost 天生可信**
        ↓
【内层】安全上下文=**否**  WebTransport=undefined

内层  https://192.168.31.167:8652/            ← 自签证书
        ↓
【内层】安全上下文=**否**  WebTransport=undefined
```

**两者都是「否」，所以原因不是证书，是外层。**

```
安全上下文看的是**最顶层那一个页面**
        ↓
嵌在明文页面里 → 不管它自己是 https、甚至是 localhost,**都不算**
        ↓
**「从面板里嵌一个中继页面」这条路不通**
```

### 决定：**远程访问时 dsh 本身就在中继域名上**（2026-12-07 她指出的）

我原先把问题看成「面板要不要改成 HTTPS」，而漏了一层：

```
本地访问    http://harukax.lan:8625     ← 明文,但人坐在机器前,不需要远程
        ↓
远程访问    https://dsh.g41.moe         ← **dsh 本身就是安全上下文**
        ↓
**同一个 dsh,两个入口。而只有远程那个需要 clicker。**
```

**于是三件事同时成立，互不妥协：**

```
① 面板仍在主机插件里           ← 她要的形态,不用另开标签页
② 顶层是 https                 ← 安全上下文成立,WebTransport 可用
③ WebTransport 连的是**同一个 origin**   ← 连证书指纹都不需要
```

**第 ③ 条尤其干净**：页面在 `https://dsh.g41.moe`，WebTransport 也连
`https://dsh.g41.moe` —— **同源，没有跨源、没有指纹、没有自签证书的重重顾虑。**

### 一条结构上的安全性质（她说的）

```
面板要在 dsh.g41.moe 上加载
        ↓
**那就必须先连上中继、被隧道带过去**
        ↓
没连上就看不到这个面板
        ↓
**「只有正常连接后才能加载」不是承诺,是结构决定的**
```

### 所以既不是 A1 也不是 A2

```
A1  面板整体上 HTTPS（自签,每次接受警告）  ← 不做
A2  clicker 另开标签页                      ← 不做
        ↓
**实际是**:远程入口本来就在 https 上,面板顺着它走
```

## 还没验的

```
· 手机切网时 QUIC 的连接迁移
· 0-RTT 重连
· 经隧道到达的 dsh 页面里,WebTransport 真的能起（现在是推断,不是实测）
        ↓
**前两条是这条选型的全部收益所在,而它们只能在真机、真网络上验。**
```

## 一个必须记的坑（否则会重演）

```
这个库在会话关闭时，把 WebTransportError **推给所有流的 controller**
        ↓
任何一处读循环没接住 reject → 未处理的 rejection **杀掉进程**
        ↓
实测：客户端一断开，探针进程就没了
        ↓
**所以每一处读循环都要自己收住，再加 process.on('unhandledRejection') 兜底**
```
