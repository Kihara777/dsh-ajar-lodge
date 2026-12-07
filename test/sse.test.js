/**
 * **一条永不结束的流**：SSE 穿过隧道。
 *
 * dsh 的主事件流就是 SSE —— 它不会自己结束。
 * 所以这条判据验的不是"能传大文件"，而是**"传的过程中对面不会卡住"**。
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
const HAVE = existsSync(CERT) && existsSync(KEY)

function fingerprintOf(pem) {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
  return createHash('sha256').update(der).digest()
}

test('**SSE 穿过隧道**：头先到，事件一块一块跟着来', { skip: !HAVE }, async () => {
  const { WebTransport, quicheLoaded } = await import('@fails-components/webtransport')
  await quicheLoaded

  let push = null
  let endIt = null
  const open = new Set()
  const fakeDsh = createServer((req, res) => {
    if (req.url !== '/api/events') { res.writeHead(404); return res.end() }
    open.add(res)
    res.on('close', () => { open.delete(res); push = null })
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    res.write('retry: 1000\n\n')
    push = (text) => res.write(`data: ${text}\n\n`)
    // **让上游自己结束** —— 这样才验得到最后那一块 more:false
    endIt = () => res.end()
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
    onStream: (stream) => { void serveStream(stream, { staticKeyPair: hostKeyPair, proxy }).catch(() => {}) },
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
      send: hs.transport().send, receive: hs.transport().receive,
      handshakeHash: hs.handshakeHash, backend: nodeBackend,
    })

    await w.write(encodeChunk(await layer.seal(encodeRequest({
      id: 7, op: 'http',
      body: encodeHttpRequest({
        method: 'GET', path: '/api/events',
        headers: { accept: 'text/event-stream' },
      }),
    }))))

    // ① 头先到
    const head = decodeMessage(await layer.open(await reader.readChunk()))
    assert.equal(head.id, 7)
    assert.equal(head.more, true, '头这一块必须说"还有"')
    const headRes = decodeHttpResponse(head.body)
    assert.equal(headRes.status, 200)
    assert.match(headRes.headers['content-type'], /text\/event-stream/)

    // ② 先到的两行
    const first = decodeMessage(await layer.open(await reader.readChunk()))
    assert.match(utf8Decode(first.body), /retry: 1000/)

    // ③ **流还开着的时候，主机这边能继续推** —— 这是关键
    for (let i = 0; i < 200 && push === null; i++) await new Promise((r) => setTimeout(r, 20))
    assert.ok(push !== null, '上游的 SSE 还没建立')
    push('hello-from-host')

    const second = decodeMessage(await layer.open(await reader.readChunk()))
    assert.match(utf8Decode(second.body), /data: hello-from-host/)
    assert.equal(second.more, true)

    // ④ **上游结束 → 最后一块 more:false** —— 这一步才说明"流会正常收尾"
    endIt()
    const last = decodeMessage(await layer.open(await reader.readChunk()))
    assert.equal(last.id, 7)
    assert.equal(last.more, false, '最后一块必须说"完了"')
    assert.equal(last.body.length, 0)

    wt.close()
  } finally {
    await host.close()
    await lodge.close()
    // **还没结束的 SSE 连接要主动断** —— 否则 close 会一直等（实测等了 30 秒）
    for (const res of open) res.destroy()
    fakeDsh.closeAllConnections?.()
    await new Promise((r) => fakeDsh.close(r))
  }
})
