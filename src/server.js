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

/**
 * 这个库在会话关闭时会把错误推给所有流。
 * 未处理的 reject 会杀掉进程 —— 实测过（客户端一断开，服务端就没了）。
 * 所以每一处读循环都自己收住，再加一层兜底。
 */
const quietly = async (fn) => {
  try { await fn() } catch { /* 会话或流关掉了，那是正常结束 */ }
}

/**
 * 一条双向字节管道 —— 把两个「可读可写」的东西接起来。
 *
 * 它不认识内容。**这正是关键**：lodge 搬的是字节，不是消息。
 */
export function pipe(a, b) {
  void quietly(async () => {
    const r = a.getReader()
    const w = b.getWriter()
    for (;;) {
      const { value, done } = await r.read()
      if (done) break
      await w.write(value)
    }
    await w.close()
  })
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
 * @param {(session: object) => void} [options.onSession]
 *   一条 WebTransport 会话进来时调它。**真正的隧道分发在这里接。**
 * @param {string} [options.page]     给浏览器的 HTML
 */
export async function createLodge({
  httpPort = 0,
  wtPort = 0,
  cert,
  key,
  host = '0.0.0.0',
  page = '<!doctype html><title>ajar</title><p>lodge 在。</p>',
  onSession,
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

  // ── ② WebTransport ────────────────────────────────────────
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
          log('流打开')
          if (onSession !== undefined) {
            // 真正的分发交给调用方 —— 它知道该把这条流搬到哪
            onSession({ session, stream, log })
          } else {
            // **没有分发器时原样回声** —— 那是传输探针,不是产品行为
            pipe(stream.readable, stream.writable)
          }
        }
      })
    }
  })

  return {
    pagePort: pageServer.address().port,
    wtPort: wt.address().port,
    async close() {
      await new Promise((r) => pageServer.close(r))
      wt.stopServer()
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
