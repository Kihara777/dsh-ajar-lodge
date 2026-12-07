/**
 * lodge —— 门口那间小屋。
 *
 * ## 它只做三件事
 *
 * ```
 * ① 给浏览器一个 HTTPS 页面（clicker 那个）
 * ② 开一个 WebTransport 端点，接住它的连接
 * ③ **把字节搬过去** —— 搬到 hatch,再搬回来
 * ```
 *
 * ## 它不做什么
 *
 * ```
 * ✗ 不握手          pqNoise 是 clicker ↔ hatch 之间的事
 * ✗ 不加密解密      帧在它眼里是**不透明字节**
 * ✗ 不知道你是谁     它连 credentialId 都看不到
 * ```
 *
 * **这不是谦虚,是它存在的理由**:一个不参与的中间站,不需要被信任。
 */
import { readFileSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { Http3Server, quicheLoaded } from '@fails-components/webtransport'
import { HostRegistry } from './hosts.js'
import { pumpWebToNode, pumpNodeToWeb } from './pipes.js'
import { startHostEndpoint } from './host-endpoint.js'

/**
 * 这个库在会话关闭时会把错误推给所有流。
 * 未处理的 reject 会杀掉进程 —— 实测过（客户端一断开，服务端就没了）。
 * 所以每一处读循环都自己收住，再加一层兜底。
 */
const quietly = async (fn) => {
  try { await fn() } catch { /* 会话或流关掉了，那是正常结束 */ }
}

/**
 * 起一个 lodge。
 *
 * @param {object} options
 * @param {number} options.httpPort   普通 HTTPS 端口（页面）
 * @param {number} options.wtPort     WebTransport 端口
 * @param {string} options.cert       PEM
 * @param {string} options.key        PEM
 * @param {string} options.host       监听地址
 * @param {number} [options.hostPort] 主机端点（裸 QUIC）的端口
 * @param {string} [options.page]     给浏览器的 HTML
 */
export async function createLodge({
  httpPort = 0,
  wtPort = 0,
  cert,
  key,
  host = '0.0.0.0',
  hostPort = 0,
  page = '<!doctype html><title>ajar</title><p>lodge 在。</p>',
  log = () => {},
} = {}) {
  await quicheLoaded

  // ── ① 页面 ────────────────────────────────────────────────
  const pageServer = createHttpsServer({ cert, key }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(page)
  })
  await new Promise((resolve, reject) => {
    pageServer.once('error', reject)
    pageServer.listen(httpPort, host, resolve)
  })

  // ── ② 主机端点 —— hatch 从这里连上来 ──────────────────────
  const registry = new HostRegistry()
  const hosts = await startHostEndpoint({ port: hostPort, host, cert, key, registry, log })

  // ── ③ WebTransport ────────────────────────────────────────
  const wt = new Http3Server({
    port: wtPort,
    host,
    // **这个 secret 只用于会话 token 的签名**，不参与端到端加密。
    // 而端到端那一层 lodge 根本看不见。
    secret: cert.slice(0, 64) + key.slice(0, 64),
    cert,
    privKey: key,
  })
  wt.startServer()
  await wt.ready

  /**
   * 每个路径一条会话流。
   *
   * 现在只有一个 `/ajar` —— 真正的分发（按 hostId 找 hatch）还没接。
   */
  const sessions = wt.sessionStream('/ajar')
  const reader = sessions.getReader()
  void quietly(async () => {
    for (;;) {
      const { value: session, done } = await reader.read()
      if (done) break
      log('会话建立')
      // **会话层自己收错误** —— 否则一次断开就带走进程
      void quietly(async () => {
        const streams = session.incomingBidirectionalStreams.getReader()
        for (;;) {
          const { value: stream, done: sdone } = await streams.read()
          if (sdone) break
          log(`流打开（在线主机 ${registry.size} 台）`)
          dispatch(stream)
        }
      })
    }
  })

  /**
   * **一条浏览器流该去哪。**
   *
   * 现在还没有「这条流属于哪个 hostId」的协商 —— 那一步是 A2 之后要做的
   * （页面带 hostId 进来）。在那之前只有一台主机时就连它。
   *
   * 单台的情况下这个兜底是诚实的；多台的情况下它必须变成明确的选择，
   * **所以这里在多于一台时拒绝**，而不是随便挑一台。
   */
  function dispatch(stream) {
    const online = registry.list()
    if (online.length === 0) {
      log('没有主机在线 —— 关闭这条流')
      void quietly(async () => { await stream.writable.close() })
      return
    }
    if (online.length > 1) {
      // **不猜**。多台时必须由浏览器说明它要哪一台。
      log(`有 ${online.length} 台主机在线，而这条流没说它要哪一台 —— 拒绝`)
      void quietly(async () => { await stream.writable.close() })
      return
    }
    const [hostEntry] = online
    const entry = registry.get(hostEntry.hostId)
    const upstream = entry.session.openStream()
    entry.connections.add(upstream)
    log(`转发到 ${hostEntry.hostId}`)
    // **两个方向各搬各的**，lodge 不看内容。
    // 一边是 Web Streams、一边是 Node 流，所以要各自的搬运器。
    void pumpWebToNode(stream.readable, upstream)
    void pumpNodeToWeb(upstream, stream.writable)
    void quietly(async () => {
      await new Promise((r) => upstream.once('close', r))
      entry.connections.delete(upstream)
    })
  }

  return {
    pagePort: pageServer.address().port,
    wtPort: wt.address().port,
    hostPort: hosts.port,
    registry,
    async close() {
      await new Promise((r) => pageServer.close(r))
      wt.stopServer()
      await hosts.close()
    },
  }
}

/** 从文件读证书 —— 缺了就明确失败，不猜。 */
export function loadTls({ certPath, keyPath }) {
  return {
    cert: readFileSync(certPath, 'utf8'),
    key: readFileSync(keyPath, 'utf8'),
  }
}
