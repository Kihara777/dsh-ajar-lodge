/**
 * **把隧道架在真 dsh 前面。**
 *
 * ```
 * 浏览器 → Service Worker → WebTransport → lodge → QUIC → hatch → 127.0.0.1:8625
 * ```
 *
 * 这脚本只是把两边接起来，并把**每一条经过的请求**打出来 ——
 * 那些路径就是这个隧道要能扛住的东西。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createLodge } from '../src/server.js'
import { connectHost } from '../../dsh-ajar-hatch/src/host.js'
import { serveStream } from '../../dsh-ajar-hatch/src/session.js'
import { createProxy } from '../../dsh-ajar-hatch/src/proxy.js'
import { generateHybridKeyPair, encodePublic, base64Encode } from '../../dsh-ajar-seam/src/index.js'
import { createAuthenticator } from '../../dsh-ajar-hatch/src/auth.js'
import { createHash } from 'node:crypto'

const CERT = process.env.AJAR_CERT ?? '/tmp/ajar-probe/cert.pem'
const KEY = process.env.AJAR_KEY ?? '/tmp/ajar-probe/key.pem'
const DSH = process.env.AJAR_DSH ?? 'http://127.0.0.1:8625'
const TOKEN = process.env.AJAR_TOKEN ?? ''

const cert = readFileSync(CERT, 'utf8')
const key = readFileSync(KEY, 'utf8')
const fp = createHash('sha256')
  .update(Buffer.from(cert.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64'))
  .digest('base64')

const clicker = new URL('../../dsh-ajar-clicker/', import.meta.url).pathname
const seam = new URL('../../dsh-ajar-seam/', import.meta.url).pathname

// **端口要固定。** IndexedDB 是按 origin 分的，而 origin 含端口 ——
// 每次换端口就等于换一个浏览器身份，于是"绑定"永远绑不上（实测踩过）。
const lodge = await createLodge({
  cert, key, host: '0.0.0.0',
  httpPort: Number(process.env.AJAR_HTTP_PORT ?? 8443),
  wtPort: Number(process.env.AJAR_WT_PORT ?? 8444),
  hostPort: Number(process.env.AJAR_HOST_PORT ?? 8445),
  staticRoutes: [
    { prefix: '/ajar-seam/', dir: join(seam, 'src') },
    { prefix: '/ajar-clicker/', dir: join(clicker, 'src') },
    { prefix: '/ajar-public/', dir: join(clicker, 'public') },
  ],
  onReport: (line) => console.log('[浏览器]', line),
  page: '<!-- lodge -->',
})

const hostKeyPair = generateHybridKeyPair()
const base = createProxy({ target: DSH })
// **把每条请求打出来** —— 那正是"还缺什么"的清单
const proxy = {
  forwardStream: (req, onHead, onData) => {
    // **把状态与大小也打出来** —— 只有路径的话，看不出"回来了但是空的"
    let status = 0
    let type = ''
    let bytes = 0
    return base.forwardStream(
      req,
      async (head) => {
        status = head.status
        type = String(head.headers['content-type'] ?? '')
        await onHead(head)
      },
      async (chunk) => {
        bytes += chunk.length
        await onData(chunk)
      },
    ).then(() => {
      const short = req.path.length > 60 ? req.path.slice(0, 57) + '…' : req.path
      console.log(`  ${status} ${String(bytes).padStart(7)}  ${type.split(';')[0].padEnd(24)} ${short}`)
      // **403 那些要把送过去的头打出来** —— 只有路径看不出是谁拒的
      if (status >= 400 && process.env.AJAR_VERBOSE === '1') {
        console.log('    头:', JSON.stringify(req.headers).slice(0, 500))
      }
    }).catch((e) => {
      console.log(`  ✗ ${req.path.slice(0, 50)} → ${e.message}`)
      throw e
    })
  },
  forward: (req) => base.forward(req),
}

const host = await connectHost({
  lodgeUrl: `https://127.0.0.1:${lodge.hostPort}`,
  hostId: 'dev', ca: cert, rejectUnauthorized: false,
  onStream: (stream) => {
    void serveStream(stream, {
      staticKeyPair: hostKeyPair,
      proxy,
      // **名单从环境来** —— 空的话谁都不许，那正是默认该有的样子
      authenticator: createAuthenticator({
        allowed: (process.env.AJAR_ALLOWED ?? '').split(',').filter((x) => x !== ''),
        statePath: process.env.AJAR_SEQ_FILE,
        log: (m) => console.log('[auth]', m),
      }),
    }).catch((e) => console.log('[hatch]', e.message))
  },
})
for (let i = 0; i < 100 && !lodge.registry.has('dev'); i++) await new Promise((r) => setTimeout(r, 30))

const boot = `https://127.0.0.1:${lodge.pagePort}/ajar-public/boot.html`
  + `?lodge=${encodeURIComponent(`https://127.0.0.1:${lodge.wtPort}`)}`
  + `&host=${encodeURIComponent(base64Encode(encodePublic(hostKeyPair)))}`
  + `&cert=${encodeURIComponent(fp)}`
  + (TOKEN === '' ? '' : `&token=${encodeURIComponent(TOKEN)}`)

console.log('[live] 打开这个：', boot)
writeFileSync('/tmp/ajar-live-url.txt', boot)
console.log('[live] 转发到：', DSH)

process.on('SIGTERM', async () => { await host.close(); await lodge.close(); process.exit(0) })

function join(a, b) { return a.endsWith('/') ? a + b : a + '/' + b }
