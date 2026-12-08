# 把它放到一台公网机器上

> 写在 2026-12-08。**这份文档还没被执行过一遍** —— 它由三部分拼成，
> 每一部分的可信度不一样，读的时候请先看括号里的标记：
>
> ```
> [实测]   在本机真的跑过，或者有判据
> [推演]   按协议/库的语义推出来的，没跑过
> [不知道] 取决于你那台机器的实际情况
> ```
>
> **一份没跑过的部署文档，最坏的样子是读起来像跑过。** 所以这里逐条标了。

---

## 一、要准备什么

### 公网那一侧（中继 lodge）

| 需要 | 为什么 | 标记 |
|---|---|---|
| 一个**域名** | WebTransport 的证书要认这个域名；`serverCertificateHashes` 那条路可以绕过，但那意味着每一次连都要带指纹 | [实测] 本机用 127.0.0.1 + 指纹跑通 |
| **UDP 可达** | 两条 QUIC 通道 | [实测] 本机 |
| 一个证书 + 私钥 | 三个服务器共用同一份 | [实测] 本机自签 |
| 持久磁盘（optional） | lodge 自己不存状态 —— 会话在内存里 | [实测] |

### 主机那一侧（hatch）

| 需要 | 为什么 | 标记 |
|---|---|---|
| **出站 UDP** | 它主动连中继，不开任何监听口 | [实测] |
| **持久化的状态目录** | 里面是主机的静态密钥。**换了它，所有绑过定的客户端都连不上，而症状只是"连不上"** | [实测] `hostkey.js` 的注释 |
| 指向本机 dsh 的地址 | `AJAR_DSH`，默认 `http://127.0.0.1:8625` | [实测] |

---

## 二、三个端口，两个协议

```
httpPort   TCP   浏览器要的那个页面（HTTPS，静态路由 + clicker）
wtPort     UDP   WebTransport（浏览器 → 中继）
hostPort   UDP   主机端点（hatch → 中继，裸 QUIC）
```

**[实测]** 这三条都在本机跑过；`verify-no-leak.mjs` 与 `verify-reconnect.mjs`
用的就是这套端口分配。

**部署时最容易错的一条**：`wtPort` 和 `hostPort` 是 **UDP**，
而 k8s 的 Service 默认是 TCP。写成 TCP 的症状是「页面打得开，但隧道永远建不起来」——
而浏览器里没有任何显眼的错。

## 三、环境变量（两边都得对）

```bash
# lodge
AJAR_CERT=/path/cert.pem  AJAR_KEY=/path/key.pem
AJAR_HTTP_PORT=8543  AJAR_WT_PORT=8544  AJAR_HOST_PORT=8545
AJAR_IDLE_MS=90000          # [实测] QUIC 取两端较小值 —— 两边写一样

# hatch
AJAR_LODGE=https://<中继域名>:8545
AJAR_STATE_DIR=/var/lib/ajar        # **必须持久**，见上
AJAR_DSH=http://127.0.0.1:8625
AJAR_HOST_ID=harukax                 # 你在中继上的名字
AJAR_PANEL_PORT=8610                 # 只听 127.0.0.1 —— 那是"位置"那道门
AJAR_CA=/path/cert.pem               # 真证书时用它；自签就 AJAR_INSECURE=1
AJAR_IDLE_MS=90000
```

**[实测]** 以上每一项都在本机的脚本里用过（`scripts/verify-*.mjs`）。
**[推演]** 「在另一台机器上用同一组变量」——没有跑过。

---

## 四、k8s 的形状（[推演]，一条都没跑过）

```yaml
# 只有 8543 是 TCP；另外两个必须是 UDP。
apiVersion: v1
kind: Service
metadata:
  name: ajar-lodge
  namespace: g41
spec:
  type: LoadBalancer
  ports:
    - { name: page, protocol: TCP, port: 443, targetPort: 8543 }
    - { name: wt,   protocol: UDP, port: 443, targetPort: 8544 }
    - { name: host, protocol: UDP, port: 8545, targetPort: 8545 }
```

**[不知道]** 你那台 k3s 的 servicelb 怎么处理「同名端口的 TCP + UDP」。
如果它不接受，退路是给 wt 换个端口（浏览器那边要在 boot 的 `?lodge=` 里写对）。

**[不知道]** 集群里是不是已经有旧的 `dsh-webauthn-server` 占着 443。

---

## 五、起来的顺序（[实测] 的顺序，[推演] 的地址）

1. lodge 起来 → 日志里三行 banner（页面 / 传输 / 主机三个端口）
2. hatch 起来 → 日志里 `已报到：<hostId>`
3. 浏览器打开 `https://<中继>/ajar-public/boot.html?lodge=…&host=…&cert=…&token=…`
4. 绑定一次（主机上发 8 位码）
5. 之后正常访问就是 `https://<中继>/`

**第 3 步那四个参数不是随便拼的** —— 它们由 hatch 的面板给（`/api/state` 有 `hostPublic`），
而 `cert` 是证书 DER 的 sha-256 base64。本机的 `verify-no-leak.mjs` 第 100 行左右就是这段。

---

## 六、部署之后必须重跑的两件事

```bash
# ① 中继的日志里不许有 /api/remote.mux
AJAR_PKG=…/bin node scripts/verify-no-leak.mjs

# ② 空闲不断 / 断了能发现 / 发现了能接回
AJAR_PKG=…/bin node scripts/verify-reconnect.mjs
```

**这两条现在是手跑的。** 它们还没有接进任何自动化入口 ——
部署到 VPS 之后，最该做的第一件事是给它们一个定时器，
否则「中继看不见」和「断了能接回」这两句话又是靠我记得去跑。
