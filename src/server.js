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
import { readFileSync, existsSync, statSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { join } from 'node:path'
import { Http3Server, quicheLoaded } from '@fails-components/webtransport'
import { WebSocketServer } from 'ws'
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
 * @param {(line: string) => void} [options.onReport]
 *   浏览器那边可以把一行诊断 POST 到 `/ajar-report` —— **这是唯一的回话途径**：
 *   从外面读不到浏览器的控制台，而「什么也没发生」是最难查的一种失败。
 * @param {Array<{prefix: string, dir: string}>} [options.staticRoutes]
 *   把某个前缀下的路径映射到本地目录。**clicker 的 worker 与它 import 的
 *   seam 模块就是从这儿出去的** —— 它们必须由 lodge 提供给浏览器。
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
  staticRoutes = [],
  onReport = null,
  log = () => {},
} = {}) {
  await quicheLoaded

  // ── ① 页面 ────────────────────────────────────────────────
  /** 静态文件的 MIME —— 只覆盖我们真的会发的几种。 */
  const MIME = {
    '.js': 'application/javascript; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
  }

  const pageServer = createHttpsServer({ cert, key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://x')
    // **状态码要进日志。** 只打路径的话，「shim 取到了」与「shim 404」在日志里
    // 长得一模一样 —— 验收脚本拿它当读数时，这两种情况就分不开（实测踩过：
    // 撞红那次 `ws-shim.js` 明明 404，日志里读起来却像"取到了"）。
    res.on('finish', () => log(`HTTP ${req.method} ${url.pathname} ${res.statusCode}`))

    // **诊断回话** —— 浏览器跑在另一个进程里，而从外面读不到它的控制台。
    if (req.method === 'POST' && url.pathname === '/ajar-report') {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => {
        res.writeHead(204); res.end()
        if (onReport !== null) onReport(body.slice(0, 2000))
      })
      return
    }
    // **静态路由优先** —— worker 与它的 import 必须能拿到，
    // 否则那个 worker 装不上，而症状是「页面一直不接管」。
    for (const { prefix, dir } of staticRoutes) {
      if (!url.pathname.startsWith(prefix)) continue
      const rel = url.pathname.slice(prefix.length)
      // **不许穿越** —— 这一层直接把路径拼到文件系统上
      if (rel.includes('..')) { res.writeHead(400); return res.end('bad path') }
      const file = join(dir, rel)
      if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end('not found') }
      const ext = file.slice(file.lastIndexOf('.'))
      const headers = { 'content-type': MIME[ext] ?? 'application/octet-stream' }
      // **Service Worker 的作用域上限是它脚本所在目录。**
      // worker 在 `/ajar-public/` 下，而要接管整个 origin —— 没有这个头，
      // 注册会失败，而错误信息在浏览器控制台里（从外面看不到）。
      // 实测过：症状是「页面一直在说正在装上」，什么也没发生。
      if (ext === '.js') headers['service-worker-allowed'] = '/'
      res.writeHead(200, headers)
      return res.end(readFileSync(file))
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(page)
  })
  await new Promise((resolve, reject) => {
    pageServer.once('error', reject)
    pageServer.listen(httpPort, host, resolve)
  })

  // ── WebSocket 隧道（TCP）───────────────────────────────────
  //
  // 2026-12-30：到 VPS 的 QUIC（UDP）在这条链路上只有 ~1KB/s（每 ~2 个 RTT
  // 才一个 1226B 的包），而 TCP 是 4.25MB/s。所以把浏览器的隧道从 WebTransport
  // 换成 WebSocket —— 路径与 WT 时一致（`/ajar` 或 `/api/ajar/connect/<hostId>`），
  // 由 nginx 在 443 上 upgrade 到这里。
  const wss = new WebSocketServer({ noServer: true })
  pageServer.on('upgrade', (req, socket, head) => {
    let u
    try { u = new URL(req.url ?? '/', 'https://x') } catch { socket.destroy(); return }
    let handle = null
    if (u.pathname === '/ajar') handle = (stream) => dispatch(stream)
    else if (u.pathname.startsWith('/api/ajar/connect/')) {
      const hostId = decodeURIComponent(u.pathname.slice('/api/ajar/connect/'.length))
      handle = (stream) => dispatchTo(hostId, stream)
    }
    if (handle === null) { socket.destroy(); return }
    wss.handleUpgrade(req, socket, head, (ws) => {
      log(`WS 连接 ${u.pathname}`)
      handle(adaptWs(ws))
    })
  })

  /** 把一条 WebSocket 适配成「有 readable/writable 的流」（与 WebTransport stream 同形）。 */
  function adaptWs(ws) {
    const readable = new ReadableStream({
      start(controller) {
        ws.on('message', (data) => controller.enqueue(new Uint8Array(data)))
        ws.on('close', () => { try { controller.close() } catch { /* 已关 */ } })
        ws.on('error', (e) => { try { controller.error(e) } catch { /* 已关 */ } })
      },
      cancel() { try { ws.close() } catch { /* 已没 */ } },
    })
    const writable = new WritableStream({
      write(chunk) {
        return new Promise((resolve, reject) => {
          ws.send(chunk, (err) => (err ? reject(err) : resolve()))
        })
      },
      close() { try { ws.close() } catch { /* 已没 */ } },
      abort() { try { ws.terminate() } catch { /* 已没 */ } },
    })
    return { readable, writable }
  }

  // ── ② 主机端点 —— hatch 从这里连上来 ──────────────────────
  const registry = new HostRegistry()
  let hosts = null
  try {
    hosts = await startHostEndpoint({
      port: hostPort, host, cert, key, registry, log,
      onHostOnline: (hostId) => ensureConnectPath(hostId),
    })
  } catch (e) {
    // 主机端点起不来（QUIC 在容器里的 ENOENT / GenericFailure）不应该带走页面服务：
    // 页面能开是第一步，隧道可以后修。这不是吞错——日志里有原因，且 hosts=null
    // 会在返回与 close 里被显式处理。
    log(`主机端点起不来（隧道不可用，页面照常）：${e.message}`)
    // 根因诊断：enrichRuntimeError 会把原始错误包进 cause；把栈与自有属性都打出来，
    // 否则日志只剩一句被包装过的 message。
    if (e.stack) log(`stack: ${e.stack}`)
    if (e.cause) log(`cause: ${e.cause.stack ?? e.cause.message ?? String(e.cause)}`)
    for (const k of Object.getOwnPropertyNames(e)) {
      if (["stack", "message", "cause"].includes(k)) continue
      try { log(`  ${k}=${JSON.stringify(e[k])}`) } catch { /* 不可序列化就跳过 */ }
    }
  }

  // ── ③ WebTransport ────────────────────────────────────────
  const wt = new Http3Server({
    port: wtPort,
    host,
    // **探针（默认关闭）**：库的 `requestHandler` 能拿到请求的 header（含 `:path`，
    // 带 query）。如果它能用，客户端就可以用 `/ajar?host=<公钥>` 说明要连哪一台 ——
    // **不必新增协议帧，也不依赖流的到达顺序**（那是我两次撞墙的地方）。
    //
    // 它只在 `AJAR_PROBE_PATH=1` 下挂上，正常路径一个字节都不变。
    ...(process.env.AJAR_PROBE_PATH === '1' ? {
      requestHandler: async ({ header }) => {
        log(`[探针] session 请求：${JSON.stringify(header)}`)
        return {}
      },
    } : {}),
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
      // **探针（默认关闭）**：`session.header` 是这条 WebTransport 会话的请求头，
      // 里面有 `:path`（带 query）。如果它在，客户端就能用 `/ajar?host=<公钥>`
      // 说明要连哪一台 —— 不必新增协议帧（那两次撞在并发流上）。
      if (process.env.AJAR_PROBE_PATH === '1') {
        // 用 console.error：测试常常传一个静默的 log
        console.error(`[探针] header = ${JSON.stringify(session.header ?? null)}`)
      }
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
  /** **按 hostId 分发**：路径里已经说明了要连哪一台。 */
  let nextStreamId = 0
  function dispatchTo(hostId, stream) {
    const entry = registry.get(hostId)
    if (entry === undefined) {
      log(`这台主机不在线：${hostId} —— 关闭这条流`)
      void quietly(async () => { await stream.writable.close() })
      return
    }
    const upstream = entry.session.openStream()
    entry.connections.add(upstream)
    const id = ++nextStreamId
    log(`流 #${id} 转发到 ${hostId}`)
    const tagged = (m) => log(`流 #${id} ${m}`)
    void pumpWebToNode(stream.readable, upstream, tagged)
    void pumpNodeToWeb(upstream, stream.writable, tagged)
    void quietly(async () => {
      await new Promise((r) => upstream.once('close', r))
      entry.connections.delete(upstream)
    })
  }

  /**
   * **每台主机一条连接路径。**
   *
   * 库按**注册时的 path** 分流会话（客户端连接时的 query 拿不到 —— 见探针），
   * 所以「客户端要连哪一台」这件事只能写进 path：
   *
   * ```
   * 客户端连  /api/ajar/connect/<hostId>
   * lodge     主机上线时注册这一条，之后这条 path 上的会话全部转发给它
   * ```
   *
   * 命名跟 dsh 的 `/api/ajar/*` 一致 —— 两边是不同 origin，但**是同一种风格**。
   */
  const hostPaths = new Set()
  function ensureConnectPath(hostId) {
    if (hostPaths.has(hostId)) return
    hostPaths.add(hostId)
    const path = `/api/ajar/connect/${encodeURIComponent(hostId)}`
    const sessions = wt.sessionStream(path)
    log(`注册连接路径：${path}`)
    void quietly(async () => {
      const reader = sessions.getReader()
      for (;;) {
        const { value: session, done } = await reader.read()
        if (done) break
        log(`会话建立（${hostId}）`)
        void quietly(async () => {
          const streams = session.incomingBidirectionalStreams.getReader()
          for (;;) {
            const { value: stream, done: sdone } = await streams.read()
            if (sdone) break
            log(`流打开（目标 ${hostId}）`)
            dispatchTo(hostId, stream)
          }
        })
      }
    })
  }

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
    const id = ++nextStreamId
    log(`流 #${id} 转发到 ${hostEntry.hostId}`)
    const tagged = (m) => log(`流 #${id} ${m}`)
    // **两个方向各搬各的**，lodge 不看内容。
    // 一边是 Web Streams、一边是 Node 流，所以要各自的搬运器。
    void pumpWebToNode(stream.readable, upstream, tagged)
    void pumpNodeToWeb(upstream, stream.writable, tagged)
    void quietly(async () => {
      await new Promise((r) => upstream.once('close', r))
      entry.connections.delete(upstream)
    })
  }

  return {
    pagePort: pageServer.address().port,
    wtPort: wt.address().port,
    hostPort: hosts?.port ?? null,
    registry,
    async close() {
      await new Promise((r) => pageServer.close(r))
      wt.stopServer()
      if (hosts) await hosts.close()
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
