/**
 * **浏览器里收到一条永不结束的流。**
 *
 * 这是 dsh 面板能不能活的判据：它的一切实时更新都走 SSE。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createLodge } from '../src/server.js'
import { connectHost } from '../../dsh-ajar-hatch/src/host.js'
import { serveStream } from '../../dsh-ajar-hatch/src/session.js'
import { createProxy } from '../../dsh-ajar-hatch/src/proxy.js'
import { generateHybridKeyPair, encodePublic, base64Encode } from '../../dsh-ajar-seam/src/index.js'
import { createAuthenticator } from '../../dsh-ajar-hatch/src/auth.js'

const run = promisify(execFile)
const CERT = '/tmp/ajar-probe/cert.pem'
const KEY = '/tmp/ajar-probe/key.pem'
const HAVE = existsSync(CERT) && existsSync(KEY)
const CHROMIUM = process.env.AJAR_CHROMIUM
const CLICKER = new URL('../../dsh-ajar-clicker/', import.meta.url).pathname
const SEAM = new URL('../../dsh-ajar-seam/', import.meta.url).pathname

function fingerprintB64(pem) {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
  return createHash('sha256').update(der).digest('base64')
}

test('**浏览器里 SSE 一块一块地到**', {
  skip: !HAVE ? '缺证书' : (CHROMIUM === undefined ? '未设 AJAR_CHROMIUM' : false),
}, async () => {
  let push = null
  const open = new Set()
  const fakeDsh = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end('<!doctype html><title>dsh</title><p>ok</p>')
    }
    if (req.url === '/api/events') {
      open.add(res)
      res.on('close', () => { open.delete(res); push = null })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('retry: 1000\n\n')
      push = (t) => res.write(`data: ${t}\n\n`)
      return
    }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => fakeDsh.listen(0, '127.0.0.1', r))
  const dshPort = fakeDsh.address().port

  const cert = readFileSync(CERT, 'utf8')
  const key = readFileSync(KEY, 'utf8')
  const hostKeyPair = generateHybridKeyPair()

  const reports = []
  const lodge = await createLodge({
    cert, key, host: '127.0.0.1',
    staticRoutes: [
      { prefix: '/ajar-seam/', dir: join(SEAM, 'src') },
      { prefix: '/ajar-clicker/', dir: join(CLICKER, 'src') },
      { prefix: '/ajar-public/', dir: join(CLICKER, 'public') },
    ],
    onReport: (line) => { reports.push(line) },
    page: '<!-- lodge -->',
  })

  const proxy = createProxy({ target: `http://127.0.0.1:${dshPort}` })
  const host = await connectHost({
    lodgeUrl: `https://127.0.0.1:${lodge.hostPort}`,
    hostId: 'H1', ca: cert, rejectUnauthorized: false,
    onStream: (stream) => { void serveStream(stream, { staticKeyPair: hostKeyPair, proxy, authenticator: createAuthenticator({ allow: () => true }) }).catch(() => {}) },
  })
  for (let i = 0; i < 100 && !lodge.registry.has('H1'); i++) {
    await new Promise((r) => setTimeout(r, 30))
  }

  try {
    // **专门给这条判据用的引导页**：它订阅 SSE，并把每一块报回来
    const boot = `https://127.0.0.1:${lodge.pagePort}/ajar-public/sse-boot.html`
      + `?lodge=${encodeURIComponent(`https://127.0.0.1:${lodge.wtPort}`)}`
      + `&host=${encodeURIComponent(base64Encode(encodePublic(hostKeyPair)))}`
      + `&cert=${encodeURIComponent(fingerprintB64(cert))}`

    const child = run(CHROMIUM, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--ignore-certificate-errors', boot,
    ], { timeout: 20_000 }).catch(() => ({ stdout: '' }))

    // 等 worker 接管并订上 SSE
    for (let i = 0; i < 100 && push === null; i++) await new Promise((r) => setTimeout(r, 100))
    assert.ok(push !== null, `主机这边没等到 SSE 订阅。浏览器回报：\n${reports.join('\n')}`)

    push('first-event')
    for (let i = 0; i < 100 && !reports.some((x) => x.includes('first-event')); i++) {
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(reports.some((x) => x.includes('first-event')),
      `第一块没到浏览器：\n${reports.join('\n')}`)

    // **第二块** —— 这一步才说明它不是"攒完再发"
    push('second-event')
    for (let i = 0; i < 100 && !reports.some((x) => x.includes('second-event')); i++) {
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(reports.some((x) => x.includes('second-event')),
      `第二块没到：\n${reports.join('\n')}`)

    await child
  } finally {
    for (const res of open) res.destroy()
    fakeDsh.closeAllConnections?.()
    await host.close()
    await lodge.close()
    await new Promise((r) => fakeDsh.close(r))
  }
})

function join(a, b) { return a.endsWith('/') ? a + b : a + '/' + b }
