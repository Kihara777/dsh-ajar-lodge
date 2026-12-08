# 第一次真的跑起来

> 2026-12-08。这一页记的是**实测**，不是设计。

## 它长什么样

![dsh 的界面，通过隧道到达](img/dsh-through-tunnel.png)

左边那个侧栏、工作区选择、输入框 —— **全是那台主机上的 dsh 自己画的。**

## 它经过了什么

```
浏览器
  ↓ Service Worker 截下这个 origin 的每一条请求
pqNoise（端到端，中继没有密钥）
  ↓ WebTransport
lodge（中继：只搬密文帧）
  ↓ 裸 QUIC
hatch（主机）
  ↓ 普通 HTTP
127.0.0.1:8625（那台机器上的 dsh，公网上不存在）
```

## 判据

```
200 5990461  /plugins/?…（三批客户端插件）
200 1216714  /assets/index-….js
200   45441  /api/settings/describe
200    1356  /api/session/modelCatalog
200    4757  /api/web/listProviders
200    1473  /api/agentPresets/list
200    6903  /plugins/dsh-sentinel/state（在轮询）
```

**一条 4xx 都没有。**

## 三个错，只有真跑才看得见

```
① 重定向死循环
   Set-Cookie 是「禁止的响应头」—— 脚本构造的 Response 放不进去。
   → worker 自己管 cookie 罐。cookie 根本不进浏览器。

② /assets/* 全 403 而 /plugins/* 全 200
   <script type="module"> 是 CORS 请求，带 Origin: https://<中继域名>，
   而 dsh 拿它和自己的 authority 比。
   → 反向代理的常规纪律：Origin/Referer 改成上游自己。

③ POST 的请求体是空的
   `new Uint8Array(await request.body)` —— body 是 ReadableStream，这样得到空数组。
   → 每一个 /api/* 都成了空体请求，dsh 全回 400，而它"看起来发出去了"。
```

## 还没做

```
· 鉴权    现在谁知道主机公钥谁就能连
· 部署    中继还在本机跑
· Nix 打包  @fails-components/webtransport 的预编译包
· 真机    手机、切网、0-RTT
```
