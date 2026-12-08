/**
 * **跨运行时**：Chromium 里的 clicker 与 Node 里的 hatch 握手。
 *
 * 这一条验的是别处验不到的东西：
 *
 * ```
 * Node 的 node:crypto       →  生成的公钥/密文
 * 浏览器 的 WebCrypto       →  读得懂、算得出同一个共享密钥
 * ```
 *
 * **两边任何一处顺序、长度前缀、参数位置不同，这一条就红。**
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer as createHttpsServer } from 'node:https'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createLodge } from '../src/server.js'
import { connectHost } from '../../dsh-ajar-hatch/src/host.js'
import { serveStream } from '../../dsh-ajar-hatch/src/session.js'
import {
  generateHybridKeyPair, encodePublic,
} from '../../dsh-ajar-seam/src/index.js'

const run = promisify(execFile)
const CERT = '/tmp/ajar-probe/cert.pem'
const KEY = '/tmp/ajar-probe/key.pem'
const HAVE = existsSync(CERT) && existsSync(KEY)
const CHROMIUM = process.env.AJAR_CHROMIUM

function fingerprintB64(pem) {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
  return createHash('sha256').update(der).digest('base64')
}

const SEAM = new URL('../../dsh-ajar-seam/src/', import.meta.url).pathname
const CLICKER = new URL('../../dsh-ajar-clicker/src/', import.meta.url).pathname

test('**跨运行时**：浏览器与 Node 握手，并走完一条请求/回应', {
  skip: !HAVE ? '缺证书' : (CHROMIUM === undefined ? '未设 AJAR_CHROMIUM' : false),
}, async () => {
  const cert = readFileSync(CERT, 'utf8')
  const key = readFileSync(KEY, 'utf8')

  const hostKeyPair = generateHybridKeyPair()
  const hostPublic = encodePublic(hostKeyPair).toString('base64')

    // **端口写死**：`Http3Server` 在 port 0 上报回的端口，浏览器那边用不了
  // （Node 的客户端可以）。这里先固定，等确认了再回头看是不是库的问题。
  const lodge = await createLodge({ cert, key, host: '0.0.0.0', httpPort: 8661, wtPort: 8663, hostPort: 8664 })
  const host = await connectHost({
    lodgeUrl: `https://127.0.0.1:${lodge.hostPort}`,
    hostId: 'H1', ca: cert, rejectUnauthorized: false,
    onStream: (stream) => {
      void serveStream(stream, {
        staticKeyPair: hostKeyPair,
        onRequest: async (req) => new TextEncoder().encode('hatch saw: ' + req.op),
      }).catch((e) => console.log('[hatch] 服务这条流失败:', e.message))
    },
  })
  for (let i = 0; i < 100 && !lodge.registry.has('H1'); i++) {
    await new Promise((r) => setTimeout(r, 30))
  }

  // 静态文件：握手模块、浏览器后端、以及那一页
  const page = `<!doctype html><meta charset="utf-8"><pre id="out">…</pre>
<script type="module">
import { Handshake } from '/seam/handshake.js'
import { browserBackend } from '/clicker/backend-browser.js'
import { RecordLayer } from '/seam/frame.js'
import { encodeRequest, decode as decodeMessage } from '/seam/message.js'
const out = document.getElementById('out')
const log = (s) => { out.textContent += s + '\\n' }
log('START')
try {
  const wt = new WebTransport('https://127.0.0.1:${lodge.wtPort}/ajar', {
    serverCertificateHashes: [{ algorithm: 'sha-256', value: Uint8Array.from(atob('${fingerprintB64(cert)}'), c => c.charCodeAt(0)) }],
  })
  // **给 ready 一个期限** —— 否则连不上时页面就一直挂着，
  // 而 dump-dom 得到的是一片空白，看起来像"脚本没跑"（实测过一次）
  await Promise.race([
    wt.ready,
    new Promise((_, rej) => setTimeout(() => rej(new Error('WT_READY_TIMEOUT')), 8000)),
  ])
  const stream = await wt.createBidirectionalStream()
  const w = stream.writable.getWriter()
  const reader = stream.readable.getReader()

  // 一块一块读 —— 与 seam 的 ChunkReader 同一个约定
  let buf = new Uint8Array(0)
  async function readChunk() {
    for (;;) {
      if (buf.length >= 4) {
        // **小端** —— 与 seam 的 encodeChunk 一致（它用 writeUInt32LE）
        const len = (buf[3] << 24 | buf[2] << 16 | buf[1] << 8 | buf[0]) >>> 0
        if (buf.length >= 4 + len) { const o = buf.slice(4, 4+len); buf = buf.slice(4+len); return o }
      }
      const { value, done } = await reader.read()
      if (done) return null
      const next = new Uint8Array(buf.length + value.length)
      next.set(buf); next.set(value, buf.length); buf = next
    }
  }
  const chunk = (b) => {
    const o = new Uint8Array(4 + b.length)
    o[0] = b.length & 255; o[1] = (b.length >>> 8) & 255
    o[2] = (b.length >>> 16) & 255; o[3] = (b.length >>> 24) & 255
    o.set(b, 4); return o
  }

  const hs = await new Handshake({
    role: 'initiator',
    backend: browserBackend,
    remoteStatic: await browserBackend.decodePublic(Uint8Array.from(atob('${hostPublic}'), c => c.charCodeAt(0))),
  }).init()

  await w.write(chunk(await hs.write(new Uint8Array(0))))
  const second = await readChunk()
  if (second === null) throw new Error('没收到握手第二条')
  await hs.read(second)
  log('HANDSHAKE_OK ' + hs.handshakeHash.length)

  // ② 帧层与消息层 —— **现在它们也是运行时无关的**
  const layer = new RecordLayer({
    send: hs.transport().send,
    receive: hs.transport().receive,
    handshakeHash: hs.handshakeHash,
    backend: browserBackend,
  })
  await w.write(chunk(await layer.seal(encodeRequest({
    id: 1, op: 'ping', body: new TextEncoder().encode('from browser'),
  }))))
  const replyChunk = await readChunk()
  if (replyChunk === null) throw new Error('没收到回应')
  const reply = decodeMessage(await layer.open(replyChunk))
  if (reply.ok !== true) throw new Error('回应是失败：' + reply.code)

  const text = new TextDecoder().decode(reply.body)
  log('ECHO ' + text)
  wt.close()
  await fetch('/report', { method: 'POST', body: 'ECHO ' + text })
} catch (e) {
  log('FAIL ' + (e && e.message ? e.message : String(e)))
  try { await fetch('/report', { method: 'POST', body: 'FAIL ' + (e && e.message ? e.message : String(e)) + ' || ' + (e && e.stack ? e.stack.split(String.fromCharCode(10)).slice(0,4).join(' | ') : '') }) } catch {}
}
</script>`

  // **页面必须由 HTTPS 提供** —— 与生产一致（clicker 就是从 lodge 拿的），
  // 而且实测：从 http 页面发起的 WebTransport 起不来。
  // **页面把结果 POST 回来** —— 不用 `--dump-dom`，因为它配合
  // `--virtual-time-budget` 会让 setTimeout 在虚拟时间里飞速前进，
  // 而 QUIC 握手需要**真实时间**。这个坑实测踩过：服务端会话都建立了，
  // 客户端却报超时。
  let reportResolve
  const report = new Promise((r) => { reportResolve = r })

  const fileServer = createHttpsServer({ cert: readFileSync(CERT), key: readFileSync(KEY) }, (req, res) => {
    if (req.method === 'POST' && req.url === '/report') {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => { res.writeHead(204); res.end(); reportResolve(body) })
      return
    }
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(page)
    }
    if (req.url === '/seam/handshake.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      return res.end(readFileSync(join(SEAM, 'handshake.js')))
    }
    if (req.url === '/clicker/backend-browser.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      return res.end(readFileSync(join(CLICKER, 'backend-browser.js')))
    }
    // **浏览器栈需要的那几个模块** —— 它们都不依赖 Node
    const seamModules = ['frame.js', 'message.js', 'stream.js', 'replay.js', 'bytes.js']
    const seamName = (req.url ?? '').replace('/seam/', '')
    if (seamModules.includes(seamName)) {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      return res.end(readFileSync(join(SEAM, seamName)))
    }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => fileServer.listen(0, '127.0.0.1', r))
  const pagePort = fileServer.address().port

  try {
    // 浏览器只管跑，结果靠它自己回报 —— **而且跑完要自己杀掉它。**
    // 无头浏览器打开页面之后不会主动退出，先前用 `execFile` 等它，
    // 于是每条判据都要等满 120 秒的 execFile timeout 才结束：
    // **判据是过的，而耗时看起来像挂住**（实测 120082ms）。
    const browser = spawn(CHROMIUM, [
      '--headless', '--no-sandbox', '--disable-gpu', '--ignore-certificate-errors',
      `https://127.0.0.1:${pagePort}/`,
    ], { stdio: 'ignore' })

    // **计时器必须清掉。** 先前那个字面量 `setTimeout(…, 60_000)` 从没被 clear ——
    // 于是即使页面立刻回报、判据也过了，事件循环里还挂着一个 60 秒的 timer，
    // 测试进程要多等一分钟才退。症状：**分文件跑像"挂住"，而输出里一个 ✖ 都没有**。
    let timer = null
    try {
      const result = await Promise.race([
        report,
        new Promise((r) => { timer = setTimeout(() => r('TIMEOUT: 页面没有回报'), 60_000) }),
      ])
      assert.match(result, /ECHO hatch saw: ping/, `浏览器侧失败：${result}`)
    } finally {
      clearTimeout(timer)
      browser.kill('SIGKILL')
    }
  } finally {
    await new Promise((r) => fileServer.close(r))
    await host.close()
    await lodge.close()
  }
})

function join(a, b) { return a.endsWith('/') ? a + b : a + '/' + b }
