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
const inFrame = window.parent !== window
const log = (s, c) => {
  out.innerHTML += (c ? '<span class="'+c+'">'+s+'</span>' : s) + '\\n'
  // **嵌在别人的页面里时,把结果送出去** —— 否则外层看不到(跨源,dump-dom 也看不到)
  if (inFrame) { try { window.parent.postMessage({ ajar: s }, '*') } catch (e) {} }
}
document.getElementById('proto').textContent = location.protocol
document.getElementById('secure').textContent = window.isSecureContext ? '是' : '否'
if (window.parent !== window) {
  try {
    window.parent.postMessage({
      ajar: '【内层】origin=' + location.origin + ' 安全上下文=' + (window.isSecureContext ? '是' : '否')
        + ' WebTransport=' + (typeof WebTransport),
    }, '*')
  } catch (e) {}
}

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

/**
 * **这一页是整个架构的关键验证。**
 *
 * 面板现在跑在明文 HTTP 上，而 WebTransport 要安全上下文。
 * 如果「HTTPS 页面嵌进 HTTP 页面」那个框仍算安全上下文，
 * 那么面板就**不需要**改成 HTTPS —— 它只要嵌一个来自中继的页面。
 *
 * 这一条不能假设。所以让浏览器回答。
 */
const framePage = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ajar iframe 探针</title>
<style>
 body{font:15px/1.6 system-ui,sans-serif;margin:0;background:#111;color:#eee}
 h1{font-size:1rem;padding:.8rem 1rem;margin:0;border-bottom:1px solid #333}
 .note{padding:.6rem 1rem;color:#999;font-size:.85rem}
 iframe{width:100%;height:60vh;border:1px solid #333;background:#000}
</style>
<h1>外层：<b id="outer">…</b></h1>
<p class="note">这个框里是 <code>https://…:${HTTPS_PORT}/</code> —— 它自己是不是安全上下文？</p>
<iframe id="inner" src=""></iframe>
<pre id="fromInner" style="background:#000;padding:1rem;white-space:pre-wrap;margin:1rem">内层还没有消息…</pre>
<script>
document.getElementById('outer').textContent =
  location.protocol + ' · 外层安全上下文：' + (window.isSecureContext ? '是' : '否')
// 内层地址在运行时拼 —— 主机名取外层页面的，端口是已知的
document.getElementById('inner').src = '__INNER__'
// **内层的结果靠 postMessage 回来** —— 跨源,外层读不到它的 DOM
window.addEventListener('message', (e) => {
  const box = document.getElementById('fromInner')
  if (box.textContent === '内层还没有消息…') box.textContent = ''
  box.textContent += e.data.ajar + '\\n'
})
</script>`

createHttpServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  // /frame 给的是「HTTP 页面嵌 HTTPS iframe」那一页
  if (req.url.startsWith('/frame')) {
    // **内层地址可以由 query 指定** —— 用来分辨「自签证书」与「外层不安全」
    // 这两个原因里，到底是哪一个让内层不算安全上下文。
    //
    //   ?inner=https://localhost:8652/    ← localhost 天生可信,与证书无关
    //   ?inner=https://192.168.31.167:8652/  ← 自签证书
    //
    // 若前者「是」而后者「否」，那就是证书；若两者都「否」，那就是外层。
    const u = new URL(req.url, 'http://x')
    const inner = u.searchParams.get('inner')
      ?? ('https://' + (req.headers.host ?? '').split(':')[0] + ':' + HTTPS_PORT + '/')
    return res.end(framePage.replace('__INNER__', inner))
  }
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
