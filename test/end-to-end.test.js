/**
 * **端到端**：clicker → WebTransport → lodge → QUIC → hatch → pqNoise。
 *
 * 这一条把四层串起来，而它验的是别处验不到的东西：
 * 握手真的能穿过 lodge 而不被它看懂。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createLodge } from '../src/server.js'
import { connectHost } from '../../dsh-ajar-hatch/src/host.js'
import { serveStream } from '../../dsh-ajar-hatch/src/session.js'
import {
  Handshake,
  RecordLayer,
  ChunkReader,
  encodeChunk,
  iterateWebReadable,
  encodeRequest,
  decodeMessage,
  generateHybridKeyPair,
  encodePublic,
  decodePublic,
  nodeBackend,
} from '../../dsh-ajar-seam/src/index.js'

const CERT = process.env.AJAR_TEST_CERT ?? '/tmp/ajar-probe/cert.pem'
const KEY = process.env.AJAR_TEST_KEY ?? '/tmp/ajar-probe/key.pem'
const HAVE_CERT = existsSync(CERT) && existsSync(KEY)

function fingerprintOf(pem) {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
  return createHash('sha256').update(der).digest()
}

test('**端到端**：pqNoise 穿过 lodge，请求得到回应', { skip: !HAVE_CERT }, async () => {
  const { WebTransport, quicheLoaded } = await import('@fails-components/webtransport')
  await quicheLoaded

  const cert = readFileSync(CERT, 'utf8')
  const key = readFileSync(KEY, 'utf8')

  // 主机的静态密钥 —— 客户端必须**预先知道**它（那是 NK 的前提）
  const hostKeyPair = generateHybridKeyPair()
  const hostPublic = encodePublic(hostKeyPair)

  const lodge = await createLodge({ cert, key, host: '127.0.0.1' })
  const host = await connectHost({
    lodgeUrl: `https://127.0.0.1:${lodge.hostPort}`,
    hostId: 'H1',
    ca: cert, rejectUnauthorized: false,
    // 每条浏览器流都当一次 clicker 连接
    onStream: (stream) => {
      void serveStream(stream, {
        staticKeyPair: hostKeyPair,
        onRequest: async (req) => {
          assert.equal(req.op, 'ping', '主机收到了别的 op')
          return new TextEncoder().encode('pong:' + new TextDecoder().decode(req.body ?? new Uint8Array(0)))
        },
      }).catch(() => { /* 断开是正常的 */ })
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

    // ① 握手 —— 客户端是发起方，它只知道主机的公钥
    const hs = await new Handshake({ role: 'initiator', remoteStatic: decodePublic(hostPublic), backend: nodeBackend }).init()
    const w = stream.writable.getWriter()
    await w.write(encodeChunk(await hs.write(Buffer.alloc(0))))
    const second = await reader.readChunk()
    assert.ok(second !== null, '没收到握手的第二条')
    await hs.read(second)

    const layer = new RecordLayer({
      send: hs.transport().send,
      receive: hs.transport().receive,
      handshakeHash: hs.handshakeHash,
      backend: nodeBackend,
    })

    // ② 一条请求
    await w.write(encodeChunk(await layer.seal(
      encodeRequest({ id: 1, op: 'ping', body: new TextEncoder().encode('hello') }),
    )))

    // ③ 一条回应
    const replyChunk = await reader.readChunk()
    const reply = decodeMessage(await layer.open(replyChunk))
    assert.equal(reply.kind, 'response')
    assert.equal(reply.id, 1)
    assert.equal(reply.ok, true)
    assert.equal(new TextDecoder().decode(reply.body), 'pong:hello')

    wt.close()
  } finally {
    await host.close()
    await lodge.close()
  }
})
