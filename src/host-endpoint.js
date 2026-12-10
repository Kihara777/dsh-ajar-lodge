/**
 * 主机端点 —— hatch 从这里连上来。
 *
 * ## 为什么和浏览器分开
 *
 * ```
 * 浏览器    WebTransport（要 HTTP/3 那一套）
 * 主机      **裸 QUIC** —— 它不需要 HTTP,只需要一条能开流的管子
 * ```
 *
 * 而 `@currentspace/http3` 正好两边都能给：WebTransport 那个库给浏览器，
 * 这个给主机。**同一个 QUIC，两种用法。**
 *
 * ## 主机的 hello
 *
 * hatch 连上来之后，在**第一条双向流**上写一帧：
 *
 *     u32le(len) | JSON { hostId, publicKey }
 *
 * 然后这条流就空着不用了 —— 它只是"报到"。
 * 之后 lodge 每接一个浏览器连接，就 `session.openStream()` 开一条新的。
 *
 * **这条控制流不携带任何业务数据**，所以它不需要加密 ——
 * 而业务流里的字节 lodge 看不懂，那正合设计。
 */
import { createQuicServer } from '@currentspace/http3'

/** 一帧：u32le 长度 + 内容。和控制流的用法对应。 */
function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.length, 0)
  return Buffer.concat([head, body])
}

/** 从一条流里读一帧。**读不到就抛** —— 报到不完整不该被当成"大致正确"。 */
export function readFrame(stream, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length < 4) return
      const len = buf.readUInt32LE(0)
      if (len > limit) {
        cleanup()
        reject(new Error('FRAME_TOO_LARGE'))
        return
      }
      if (buf.length < 4 + len) return
      cleanup()
      try {
        resolve(JSON.parse(buf.subarray(4, 4 + len).toString('utf8')))
      } catch {
        reject(new Error('BAD_FRAME'))
      }
    }
    const onEnd = () => { cleanup(); reject(new Error('FRAME_TRUNCATED')) }
    const onError = (e) => { cleanup(); reject(e) }
    const cleanup = () => {
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
    }
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
  })
}

/**
 * 起主机端点。
 *
 * @param {object} options
 * @param {number} options.port
 * @param {string} options.host
 * @param {Buffer|string} options.cert
 * @param {Buffer|string} options.key
 * @param {import('./hosts.js').HostRegistry} options.registry
 */
export async function startHostEndpoint({
  port = 0, host = '0.0.0.0', cert, key, registry,
  /**
   * 空闲多久算断。**服务端与客户端的期限取小的那个** ——
   * 所以两边都要放宽，只改一边没有用（实测踩过）。
   */
  // **空闲多久算断。QUIC 两端取小的那个** —— 只改一边没有用（实测踩过）。
  // 原来两边都是 10 分钟：那意味着**中继被 -9 之后，主机要挂 10 分钟才发现**。
  // 一条连真正的用户手上的连接，90 秒没有任何字节就已经死了。
  maxIdleTimeoutMs = Number(process.env.AJAR_IDLE_MS ?? 90_000),
  /**
   * 一台主机上线了。**用来按 hostId 注册连接路径** ——
   * 库按注册时的 path 分流会话，所以每台主机要有自己的一条。
   */
  onHostOnline = null,
  log = () => {},
}) {
  const server = createQuicServer({
    key, cert,
    // **自定义 ALPN** —— 这条连接不跑 HTTP，只跑我们的报到与流。
    alpn: ['ajar-host/1'],
    maxIdleTimeoutMs,
    // 诊断/回退：auto（默认）| fast（native）| portable（wasm）。
    // 容器里 wasm 路径报 [h3:io|errno=2]，先允许显式选 native。
    ...(process.env.AJAR_QUIC_RUNTIME ? { runtimeMode: process.env.AJAR_QUIC_RUNTIME } : {}),
  })

  server.on('error', (e) => log(`主机端点错误：${e.message}`))
  server.on('session', (session) => {
    log('主机连接建立')
    let hostId = null

    session.on('error', (e) => log(`主机会话错误：${e.message}`))
    session.on('close', () => {
      if (hostId !== null && registry.forget(hostId, session)) {
        log(`${hostId} 下线`)
      }
    })

    session.on('stream', (stream) => {
      // **第一条流是报到**。之后 lodge 主动开的流不会回到这里。
      if (hostId !== null) {
        // **心跳流**：hatch 每 30 秒开一条单向流发一个 ping —— 它唯一的作用是
        // 让这条连接不触发 idle timeout。收到就说明它还在，**不需要回**。
        void (async () => {
          try {
            const msg = await readFrame(stream)
            if (msg?.type !== 'ping') log('意外的入站流 —— 忽略')
          } catch { /* 断在半路的心跳，不记账 */ }
        })()
        return
      }
      void (async () => {
        try {
          const hello = await readFrame(stream)
          if (typeof hello?.hostId !== 'string' || hello.hostId === '') {
            log('报到缺 hostId —— 断开')
            session.close(1, 'BAD_HELLO')
            return
          }
          hostId = hello.hostId
          registry.register(hostId, {
            session,
            publicKey: typeof hello.publicKey === 'string' ? hello.publicKey : null,
          })
          log(`主机上线：${hostId}`)
          if (onHostOnline !== null) onHostOnline(hostId)
        } catch (e) {
          log(`报到失败：${e.message}`)
          session.close(1, 'BAD_HELLO')
        }
      })()
    })
  })

  const addr = await server.listen(port, host)
  return {
    port: addr.port,
    async close() { await server.close() },
    server,
  }
}

export { encodeFrame }
