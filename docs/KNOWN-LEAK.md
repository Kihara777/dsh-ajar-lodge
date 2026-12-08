# 一条绕过隧道的通道：WebSocket

> 2026-12-08 发现。**这是这一层目前唯一一处「中继能看见内容」的地方。**
> 而它不是我写错了 —— 是浏览器不让我拦。

## 证据

跑通之后 lodge 的日志里出现：

```
[lodge] HTTP GET /api/remote.mux      ← 出现了四次
```

而 `/api/remote.mux` 本该被 Service Worker 拦下来，**根本到不了 lodge**。

## 为什么拦不住

dsh 自己的文档写着：

> API Gateway 自己拥有 `/api/remote.mux` **WebSocket** 及其逻辑流。

而**Service Worker 的 `fetch` 事件不覆盖 WebSocket**。这是浏览器的设计：
`fetch` 事件管的是 HTTP 请求，而 WebSocket 是一个独立的协议升级，
从 worker 的视角看它从未被"请求"过。

同一类拦不住的还有：`EventSource`（这个其实拦得住）、WebRTC、`<img>` 之外的若干方案。
**而 WebSocket 是唯一一个 dsh 真的用到的。**

## 所以现在这句话是假的

我一直在说：

> 「中继看不见你在这台机器上做什么」——它只搬密文帧。

**对 HTTP 请求成立，对那条 WebSocket 不成立。**

而 `/api/remote.mux` 是 dsh 的**主 RPC 通道** —— 会话、消息、工具调用都从那里走。
也就是说：**最要紧的那一条，现在恰恰是裸奔的。**

## 为什么它没能让我早点发现

因为**界面是好的**。应用渲染出来了（172 KB），会话能用，看起来一切正常 ——
那条 WebSocket 失败之后 dsh 退回到了 HTTP POST 一元调用，
而那些是走隧道的。

**「能用」和「安全」在这里是两条独立的线，而我只验了前一条。**

## 修法：在页面里换掉 `window.WebSocket`

Service Worker 拦不到它，但**它可以改写 HTML** ——
而那已经足够：在 dsh 的脚本跑起来之前，把 `window.WebSocket` 换成一个
走我们通道的实现。

```
Worker 拦下导航请求
        ↓
拿到 dsh 的 HTML（它是从隧道来的，worker 手上有）
        ↓
在 <head> 最前面插一个 <script src="/ajar-public/ws-shim.js">
        ↓
页面里 window.WebSocket = 我们的实现
        ↓
它把帧通过 MessageChannel → Worker → 通道 → hatch
        ↓
hatch 用真的 WebSocket 连 127.0.0.1:8625
```

**这里有一条必须守住的纪律：shim 要在 dsh 的任何脚本之前执行。**
`<head>` 里第一个 script 才能保证这一点；插在后面就来不及了。

## 做完了什么（2026-12-08）

- `seam/src/ws.js` —— 三条小消息的形状
- `hatch/src/websocket.js` —— 连本机的 ws，4 条判据（连上/按 id 找/关掉清表/连不上明确失败）
- `hatch/src/session.js` —— 接上 `ws-open` / `ws-send` / `ws-close`
- `clicker/public/ws-shim.js` —— 换掉 `window.WebSocket`
- `clicker/public/sw.js` —— 拦住 HTML 回应，在 `<head>` 最前面注入 shim

## 验到了（2026-12-08）

同一条路，同一套包，跑了一次。lodge 的日志里：

```
[lodge] HTTP GET /ajar-public/ws-shim.js     ← shim 真的被注入并且被取了
[lodge] 会话建立 / 流打开（在线主机 1 台）     ← 通道在走
[lodge] 转发到 dev
        ↓
**一次 /api/remote.mux 都没有**
```

而修复之前那次，同一个位置是：

```
[lodge] HTTP GET /api/remote.mux     ×4
```

浏览器那边同时验到：

```
title:      DeepSeek Harness
shim 生效:  document.documentElement.dataset.ajarWsShim === '1'
```

**应用起来了，而那条 WebSocket 不再落在中继上。**

## 这句话现在才成立

> 中继看不见你在这台机器上做什么 —— 它只搬密文帧。

**对 HTTP 成立，对那条 WebSocket 也成立。** 而在此之前，后半句是假的。

## 它的射程（别把这条读成「全部拦住了」）

```
拦得住   fetch / XHR / 导航 / 子资源（Service Worker 的 fetch 事件）
拦得住   WebSocket（靠改写 HTML 注入 shim）
拦不住   EventSource？—— 其实拦得住，只是这里没用上
拦不住   WebRTC、`<a ping>`、以及**任何在 shim 之前就拿到真 WebSocket 的代码**
        ↓
**最后那一类只能靠「shim 是 head 里第一个 script」保证**
```

## 现在它是判据了（2026-12-08 晚）

`scripts/verify-no-leak.mjs` 跑绿了，而且**两条臂都验过**：

```
                        shim 生效   shim 被取                     /api/remote.mux 落在 lodge
有 shim（该绿）             是        是（200）                              0 次
缺 shim（该红）             否        否（请求了 1 次，都不是 200）             6 次
```

两臂读的是**同一个位置**：lodge 进程自己打的日志，和浏览器里的 `document`。

用法：

```bash
cd ~/dsh-ajar-lodge
PKG=$(nix build .#ajar --print-out-paths --no-link)
AJAR_CHROMIUM=…/bin/chromium \
AJAR_LODGE_BIN=$PKG/bin/ajar-lodge \
AJAR_HATCH_BIN=$PKG/bin/ajar-hatch \
AJAR_TOKEN=$(cat /run/dsh/launch-token) \
  node scripts/verify-no-leak.mjs
```

退出码：**0** 通过 / **1** 有泄漏或应用没起来 / **2** 前置缺失（缺 env、缺证书，
或者**上一次的浏览器没清干净**）。

### 卡住它的两个坑（都是「判决对、理由错」）

1. **CDP 端口撞车。** 它把调试端口写死在 9230，而 9230 上坐着的是 **dsh 自己的
   inspector target**（`dsh://host`，`type: page`，`webSocketDebuggerUrl` 一应俱全）。
   `openCdp` 连上去，那里没有 `document`，四十次重试全失败，报出来却是
   「没有可用的页面目标」。
   → 现在让 Chrome 自己挑（`--remote-debugging-port=0`），从
   `<profile>/DevToolsActivePort` 第一行读回来。
2. **等到「页面」就宣布到了。** 那个页面会自己跳两次
   （about:blank → boot.html → `/`）。盯 URL 的人在中间态上就停住，读到空 title。
   → 现在等到 `document.title === 'DeepSeek Harness'` 为止；中途若出现绑定页就先绑一次。

### 还有一条：**残留的浏览器会伪造泄漏**

旧版在 `try` 里直接 `process.exit(1)`，而 **`process.exit` 跳过 `finally`** ——
chrome / hatch / lodge 全留在机器上。那些页面的 dsh 会不停重连 `/api/remote.mux`，
打到**下一次**的 lodge 上。

实测：干净跑 **0 次**；有两个六分钟前残留的浏览器在时读到 **2 次** ——
看起来像「修复不成立」，其实是**上一次的泄漏**。所以脚本开跑前查 `/proc`，
有人占着那个 profile 就退出 2，并把清理命令打出来。

## 下次怎么验

1. `nix build .#ajar`（改了 lodge/clicker 之后重打包，别拿旧包验新代码）
2. `node scripts/verify-no-leak.mjs`（带齐上面那四个 env）
3. 绿了看两件事：`shim 被取: 是（200）`、`/api/remote.mux 落在 lodge 上: 0 次`
4. **顺手撞一次红**：拷一份资产、删掉 `clicker-public/ws-shim.js`、
   `AJAR_ASSETS` 指过去 —— 它必须退出 1。<br>判据不撞，你不知道它是在量还是在演。
