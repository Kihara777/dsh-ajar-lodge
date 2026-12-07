/**
 * 浏览器探针 —— **最小的一次真机验证**。
 *
 * 要回答两件事：
 *
 *     ① 浏览器能不能用 WebTransport 连上（自签证书 + 指纹）
 *     ② **明文 HTTP 页面里能不能用** —— 这一条会决定面板要不要 HTTPS
 *
 * 所以同时起两个 HTTP 服务：
 *
 *     http://…:PORT/       明文
 *     https://…:PORT/      自签证书
 *
 * 而它们连的是**同一个** WebTransport 端点。
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { createServer as createHttpServer } from 'node:http'
import { createHash } from 'node:crypto'
import { Http3Server, quicheLoaded } from '@fails-components/webtransport'

const CERT = process.env.CERT ?? '/tmp/h3-test/cert.pem'
const KEY = process.env.KEY ?? '/tmp/h3-test/key.pem'
const HOST = process.env.HOST ?? '0.0.0.0'
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 8631)
const HTTPS_PORT = Number(process.env.HTTPS_PORT ?? 8632)
const WT_PORT = Number(process.env.WT_PORT ?? 8633)

if (!existsSync(CERT) || !existsSync(KEY)) {
  console.error('缺证书。先跑：nix shell nixpkgs#openssl --command ./gen-cert.sh')
  process.exit(1)
}

const certPem = readFileSync(CERT, 'utf8')
const keyPem = readFileSync(KEY, 'utf8')

// **客户端只认指纹** —— 所以页面需要这个值，而不是证书本身。
const der = Buffer.from(certPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
const fingerprint = createHash('sha256').update(der).digest('base64')

await quicheLoaded

const wt = new Http3Server({
  port: WT_PORT,
  host: HOST,
  secret: 'ajar-probe-secret',
  cert: certPem,
  privKey: keyPem,
})
wt.startServer()
await wt.ready

/**
 * **这个库在会话关闭时会把错误推给所有流。**
 * 未处理的 reject 会直接杀掉进程 —— 实测：客户端一断开，服务端就没了。
 *
 * 所以每一处读循环都自己收住错误。这不是防御性编程，是**必须**。
 */
const quietly = async (fn) => {
  try { await fn() } catch { /* 会话/流关掉了，这是正常结束 */ }
}

// 兜底：任何时候漏掉一处，也别让一个探针进程死掉
process.on('unhandledRejection', (e) => {
  console.log('[warn] 未处理的 rejection：', e instanceof Error ? e.message : String(e))
})

// 会话进来：把它收到的每一条流原样回声
const sessions = wt.sessionStream('/ajar')
const reader = sessions.getReader()
void (async () => {
  for (;;) {
    const { value: session, done } = await reader.read()
    if (done) break
    console.log('[wt] 会话建立')
    void quietly(async () => {
      const streams = session.incomingBidirectionalStreams.getReader()
      for (;;) {
        const { value: stream, done: sdone } = await streams.read()
        if (sdone) break
        void quietly(async () => {
          const r = stream.readable.getReader()
          const w = stream.writable.getWriter()
          for (;;) {
            const { value, done: rdone } = await r.read()
            if (rdone) break
            await w.write(value)
          }
          await w.close()
        })
      }
    })
  }
})()

const page = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ajar 浏览器探针</title>
<style>
 body{font:16px/1.7 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1.25rem;background:#111;color:#eee}
 h1{font-size:1.2rem} pre{background:#000;padding:1rem;border-radius:.5rem;white-space:pre-wrap;min-height:4rem}
 .ok{color:#6c6}.bad{color:#f66}.warn{color:#fc6}
</style>
<h1>ajar 浏览器探针</h1>
<p>协议：<b id="proto"></b> · 安全上下文：<b id="secure"></b></p>
<pre id="out">准备中…</pre>
<script>
const out = document.getElementById('out')
const log = (s, c) => { out.innerHTML += (c ? '<span class="'+c+'">'+s+'</span>' : s) + '\\n' }
document.getElementById('proto').textContent = location.protocol
document.getElementById('secure').textContent = window.isSecureContext ? '是' : '否'

// **第一件要验的事** —— 明文页面里 WebTransport 存不存在
if (typeof WebTransport === 'undefined') {
  log('✘ 这个上下文里没有 WebTransport', 'bad')
  if (!window.isSecureContext) log('  原因大概是：不是安全上下文（需要 HTTPS 或 localhost）', 'warn')
} else {
  log('✔ WebTransport 存在', 'ok')
  // 指纹由服务端注入（自签证书没法走正常验证链）
  const hash = Uint8Array.from(atob('${fingerprint}'), (c) => c.charCodeAt(0))
  const url = 'https://' + location.hostname + ':${WT_PORT}/ajar'
  log('→ 连接 ' + url)
  const wt = new WebTransport(url, { serverCertificateHashes: [{ algorithm: 'sha-256', value: hash }] })
  wt.ready.then(async () => {
    log('✔ 会话建立', 'ok')
    const stream = await wt.createBidirectionalStream()
    const w = stream.writable.getWriter()
    await w.write(new TextEncoder().encode('ping from ' + location.protocol))
    const r = stream.readable.getReader()
    const { value } = await r.read()
    log('✔ 回声：' + new TextDecoder().decode(value), 'ok')
    wt.close()
  }).catch((e) => log('✘ ' + e.message, 'bad'))
}
</script>`

createHttpServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(page)
}).listen(HTTP_PORT, HOST, () => {
  console.log(`[http]  http://${HOST}:${HTTP_PORT}/`)
})

createHttpsServer({ cert: certPem, key: keyPem }, (req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(page)
}).listen(HTTPS_PORT, HOST, () => {
  console.log(`[https] https://${HOST}:${HTTPS_PORT}/`)
})

console.log(`[wt]    WebTransport 在 ${HOST}:${WT_PORT}（ALPN/证书指纹已注入页面）`)
