/**
 * **浏览器里跑隧道**：Service Worker 拦下整个 origin，全部走 pqNoise。
 *
 * 这一条是 B 方案的落地点 —— 它证明的是一句很难证明的话：
 * **中继看不见这个页面的内容。**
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

test('**Service Worker 把整个 origin 搬进隧道**', {
  skip: !HAVE ? '缺证书' : (CHROMIUM === undefined ? '未设 AJAR_CHROMIUM' : false),
}, async () => {
  // 假装是那台主机上的 dsh —— **它只在本机，公网上不存在**
  const seen = []
  const fakeDsh = createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, ua: req.headers['user-agent'] })
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end('<!doctype html><h1 id="mark">DSh 通过隧道到达</h1>')
    }
    res.writeHead(404); res.end('nope')
  })
  await new Promise((r) => fakeDsh.listen(0, '127.0.0.1', r))
  const dshPort = fakeDsh.address().port

  const cert = readFileSync(CERT, 'utf8')
  const key = readFileSync(KEY, 'utf8')
  const hostKeyPair = generateHybridKeyPair()
  const hostPublicB64 = base64Encode(encodePublic(hostKeyPair))

  const lodge = await createLodge({
    cert, key, host: '127.0.0.1',
    staticRoutes: [
      { prefix: '/ajar-seam/', dir: join(SEAM, 'src') },
      { prefix: '/ajar-clicker/', dir: join(CLICKER, 'src') },
      // **按目录前缀提供** —— 若把文件名写进 prefix，拼出来会是空路径（实测 404）
      { prefix: '/ajar-public/', dir: join(CLICKER, 'public') },
    ],
    page: '<!-- lodge 自己的页面 -->',
    // **把浏览器的报告收下来** —— 否则「什么也没发生」这种失败没法查
    onReport: (line) => { reports.push(line.replace(/[?&]host=[^ ']*/g, '&host=…').slice(0, 400)) },
    log: (line) => { if (line.startsWith('HTTP')) reports.push('[lodge] ' + line) },
  })

  const reports = []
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
    const boot = `https://127.0.0.1:${lodge.pagePort}/ajar-public/boot.html`
      + `?lodge=${encodeURIComponent(`https://127.0.0.1:${lodge.wtPort}`)}`
      + `&host=${encodeURIComponent(hostPublicB64)}`
      // 自签证书：把指纹也带上（真证书时不需要）
      + `&cert=${encodeURIComponent(fingerprintB64(cert))}`

    // **判据不看浏览器的 DOM** —— 那从外面读不到。
    // 判据看的是：**本机的 dsh 到底有没有收到那个请求**。
    // 收到了 → worker 真的把 `/` 搬进了隧道。
    // **给浏览器一个短期限** —— 它开着页面就不退出，
    // 而判据要的是「证据到没到」，不是「浏览器有没有正常收尾」。
    const child = run(CHROMIUM, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--ignore-certificate-errors',
      boot,
    ], { timeout: 25_000 }).catch(() => ({ stdout: '' }))

    const deadline = Date.now() + 60_000
    while (Date.now() < deadline && seen.length === 0) {
      await new Promise((r) => setTimeout(r, 500))
    }
    const finished = await child
    const swConsole = String(finished.stderr ?? '')
      .split('\n')
      .filter((l) => !/dbus|bluez|Floss|gpu_|sandbox|Fontconfig/i.test(l))
      .slice(-12)
      .join('\n')
    if (swConsole !== '') reports.push('[browser] ' + swConsole)

    assert.ok(seen.length > 0,
      '本机的 dsh 一个请求都没收到 —— worker 没接管。浏览器回报：\n'
      + (reports.length === 0 ? '(一条报告都没有：页面的脚本根本没跑，或者报告本身也失败了)' : reports.join('\n')))
    const root = seen.find((x) => x.url === '/')
    assert.ok(root !== undefined, `收到的请求里没有 /：${JSON.stringify(seen)}`)
    // **Host 头应当是本机地址** —— 因为请求真的到了那台机器
    assert.match(root.host ?? '', /^127\.0\.0\.1/, `Host 头不对：${root.host}`)
  } finally {
    await host.close()
    await lodge.close()
    await new Promise((r) => fakeDsh.close(r))
  }
})

function join(a, b) { return a.endsWith('/') ? a + b : a + '/' + b }
