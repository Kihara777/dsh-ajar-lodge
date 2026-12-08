# sw-probe —— 最小的 Service Worker 探针

**它不是例子，是一把螺丝刀。** Service Worker 出问题时，它把「哪一步断了」
变成**服务端能读到的一句话** —— 因为外面看不到浏览器的控制台。

## 它回答什么

| 问题 | 没有它时的症状 |
|---|---|
| worker 里的 `import` 能不能加载 | Chrome 只报「脚本求值失败」，一个字不提是哪个模块 |
| `ready` 之后真的接管了吗 | `ready` ≠ `controller !== null`，而这两件事的后续完全不同 |
| `fetch` 事件真的拦下请求了吗 | 页面看起来完全正常，请求却从隧道外面过去了 |

## 跑

```bash
CERT=/tmp/ajar-probe/cert.pem KEY=/tmp/ajar-probe/key.pem node serve.mjs
# 浏览器开 https://127.0.0.1:8691/swprobe/
# 自签证书要带 --ignore-certificate-errors
```

页面把每一步 POST 回 `/swprobe/report`，服务端打出来：

```
页面报告 | ready controller=true
页面报告 | fetch: SW_WORKED DEP_OK
```

- `DEP_OK` 说明 worker 里的 import 真的加载了；
- `SW_WORKED` 说明 fetch 事件真的拦下了 `/anything`（不然那是 404）。

## 已知边界

- **故意不发 `Service-Worker-Allowed: /`。** 这个探针要复现的就是
  「作用域超不出脚本所在目录」的那一格；要验「发了就能接管」，
  那是仓里 `sw.js` 的事，不是这里。
- 只覆盖 `type: 'module'` 的 worker。
- **没有判据。** 它是让错误的量具显形的东西；绿不等于对。

## 它从哪来

2026-12-08 在 `/tmp/swprobe` 里手搓的，用来回答「worker 装不上，是哪个模块的错」。
同一天它被搬进仓库 —— **留在 `/tmp` 的东西不随版本发布，而这个问题会再来一次。**
