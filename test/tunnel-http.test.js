/**
 * **整条隧道**：一个 HTTP 请求从"客户端"出发，穿过中继，落到本机的 dsh。
 *
 * 这一条验的是 B 方案的核心那句：**中继只搬密文帧，看不见内容。**
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createLodge } from '../src/server.js'
import { connectHost } from '../../dsh-ajar-hatch/src/host.js'
import { serveStream } from '../../dsh-ajar-hatch/src/session.js'
import { createProxy } from '../../dsh-ajar-hatch/src/proxy.js'
import {
  Handshake, RecordLayer, ChunkReader, encodeChunk, iterateWebReadable,
  encodeRequest, decodeMessage, decodeHttpResponse,
  generateHybridKeyPair, encodePublic, decodePublic, nodeBackend,
  encodeHttpRequest, utf8Encode, utf8Decode,
} from '../../dsh-ajar-seam/src/index.js'

const CERT = '/tmp/ajar-probe/cert.pem'
const KEY = '/tmp/ajar-probe/key.pem'
const HAVE_CERT = existsSync(CERT) && existsSync(KEY)

function fingerprintOf(pem) {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
  return createHash('sha256').update(der).digest()
}

test('**一个 HTTP 请求穿过中继，落到本机的"dsh"**', { skip: !HAVE_CERT }, async () => {
  const { WebTransport, quicheLoaded } = await import('@fails-components/webtransport')
  await quicheLoaded

  // 假装是那台主机上的 dsh
  const fakeDsh = createServer((req, res) => {
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ pong: true, secret: 'dsh 的真实内容' }))
    }
    res.writeHead(404); res.end('nope')
  })
  await new Promise((r) => fakeDsh.listen(0, '127.0.0.1', r))
  const dshPort = fakeDsh.address().port

  const cert = readFileSync(CERT, 'utf8')
  const key = readFileSync(KEY, 'utf8')
  const hostKeyPair = generateHybridKeyPair()
  const hostPublic = encodePublic(hostKeyPair)

  const lodge = await createLodge({ cert, key, host: '127.0.0.1' })
  const proxy = createProxy({ target: `http://127.0.0.1:${dshPort}` })
  const host = await connectHost({
    lodgeUrl: `https://127.0.0.1:${lodge.hostPort}`,
    hostId: 'H1', ca: cert, rejectUnauthorized: false,
    onStream: (stream) => {
      void serveStream(stream, { staticKeyPair: hostKeyPair, proxy })
        .catch(() => { /* 断开是正常的 */ })
    },
  })
  for (let i = 0; i < 100 && !lodge.registry.has('H1'); i++) {
    await new Promise((r) => setTimeout(r, 30))
  }

  try {
    const wt = new WebTransport(`https://127.0.0.1:${lodge.wtPort}/ajar`, {
      serverCertificateHashes: [{ algorithm: 'sha-256', value: fingerprintOf(cert) }],
    })
    await wt.ready
    const stream = await wt.createBidirectionalStream()
    const reader = new ChunkReader(iterateWebReadable(stream.readable))
    const w = stream.writable.getWriter()

    const hs = await new Handshake({
      role: 'initiator', remoteStatic: decodePublic(hostPublic), backend: nodeBackend,
    }).init()
    await w.write(encodeChunk(await hs.write(new Uint8Array(0))))
    await hs.read(await reader.readChunk())

    const layer = new RecordLayer({
      send: hs.transport().send,
      receive: hs.transport().receive,
      handshakeHash: hs.handshakeHash,
      backend: nodeBackend,
    })

    // **一条真实的 HTTP 请求** —— 它会被原样送到本机的 dsh
    await w.write(encodeChunk(await layer.seal(encodeRequest({
      id: 1,
      op: 'http',
      body: encodeHttpRequest({
        method: 'GET',
        path: '/api/ping',
        headers: { host: `127.0.0.1:${dshPort}`, accept: 'application/json' },
      }),
    }))))

    // **回应现在是多块的**：头一块，之后是载荷，最后一块 more:false
    const head = decodeMessage(await layer.open(await reader.readChunk()))
    assert.equal(head.ok, true, `隧道返回失败：${head.code}`)
    assert.equal(head.more, true, '头这一块必须说"还有"')
    const res = decodeHttpResponse(head.body)
    assert.equal(res.status, 200)

    const chunks = []
    for (;;) {
      const part = decodeMessage(await layer.open(await reader.readChunk()))
      if (part.body.length > 0) chunks.push(part.body)
      if (part.more !== true) break
    }
    const payload = Buffer.concat(chunks.map((c) => Buffer.from(c)))
    const json = JSON.parse(utf8Decode(payload))
    assert.equal(json.pong, true)
    assert.equal(json.secret, 'dsh 的真实内容', '内容没到')

    wt.close()
  } finally {
    await host.close()
    await lodge.close()
    await new Promise((r) => fakeDsh.close(r))
  }
})
