/**
 * 主机端点 —— hatch 从这里连上来。
 *
 * ## 2026-12-30：QUIC → WebSocket
 *
 * 到 VPS 的 QUIC（UDP）在这条链路上只有 ~1KB/s（每 ~2 个 RTT 才一个
 * 1226B 的包），而 TCP 是 4.25MB/s。所以主机那条裸 QUIC 换成 WebSocket
 * （走 443 的 nginx 反代），多路复用由 seam 的 ws-mux 承担：
 *
 * ```
 * HELLO  hatch → lodge：报到（JSON { hostId, publicKey }）
 * OPEN   lodge → hatch：开一条新流（一条浏览器连接）
 * DATA / END / RESET  双向
 * PING   hatch → lodge：心跳
 * ```
 *
 * 旧版是 `@currentspace/http3` 的 `createQuicServer`（独立端口、独立 ALPN）。
 */
import { createWsSession } from '@kihara777/dsh-ajar-seam'

/**
 * 返回一个「处理 host WebSocket 连接」的函数 —— 由 server.js 的
 * `pageServer.on('upgrade')` 在 `/ajar-host-ws` 路径上调它。
 *
 * @param {object} options
 * @param {import('./hosts.js').HostRegistry} options.registry
 * @param {(hostId: string) => void} [options.onHostOnline]
 * @param {(m: string) => void} [options.log]
 */
export function createHostWsHandler({ registry, onHostOnline = null, log = () => {} }) {
  return (ws) => {
    log('主机连接建立')
    let hostId = null

    const session = createWsSession({
      send: (buf) => ws.send(buf),
      onMessage: (cb) => ws.on('message', (data) => cb(Buffer.isBuffer(data) ? data : Buffer.from(data))),
      onClose: (cb) => ws.on('close', cb),
      log,
    })

    session.on('error', (e) => log(`主机会话错误：${e?.message ?? e}`))
    session.on('close', () => {
      if (hostId !== null && registry.forget(hostId, session)) {
        log(`${hostId} 下线`)
      }
    })

    session.on('hello', (payload) => {
      let hello
      try {
        hello = JSON.parse(payload.toString('utf8'))
      } catch {
        log('报到帧不是 JSON —— 断开')
        try { ws.close() } catch { /* 已关 */ }
        return
      }
      if (typeof hello?.hostId !== 'string' || hello.hostId === '') {
        log('报到缺 hostId —— 断开')
        try { ws.close() } catch { /* 已关 */ }
        return
      }
      hostId = hello.hostId
      registry.register(hostId, {
        session,
        publicKey: typeof hello.publicKey === 'string' ? hello.publicKey : null,
      })
      log(`主机上线：${hostId}`)
      if (onHostOnline !== null) onHostOnline(hostId)
    })

    // 心跳：收到就说明它还在，**不需要回**
    session.on('ping', () => { /* 连接还在 */ })
  }
}
