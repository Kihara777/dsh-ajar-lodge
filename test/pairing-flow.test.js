/**
 * **绑定的整条路**：一个陌生的客户端，用一个只有本机能给出的码，
 * 把自己放进名单 —— 然后它才连得上。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createLodge } from '../src/server.js'
import { connectHost } from '../../dsh-ajar-hatch/src/host.js'
import { serveStream } from '../../dsh-ajar-hatch/src/session.js'
import { createProxy } from '../../dsh-ajar-hatch/src/proxy.js'
import { createAuthenticator } from '../../dsh-ajar-hatch/src/auth.js'
import { createPairing } from '../../dsh-ajar-hatch/src/pairing.js'
import {
  Handshake, RecordLayer, ChunkReader, encodeChunk, iterateWebReadable,
  encodeRequest, decodeMessage,
  generateHybridKeyPair, encodePublic, decodePublic, nodeBackend,
  encodeAuthProof, signedPayload, encodePairing,
  utf8Encode, decodeHttpResponse, encodeHttpRequest,
} from '../../dsh-ajar-seam/src/index.js'

const CERT = '/tmp/ajar-probe/cert.pem'
const KEY = '/tmp/ajar-probe/key.pem'
const HAVE = existsSync(CERT) && existsSync(KEY)

function fingerprintOf(pem) {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
  return createHash('sha256').update(der).digest()
}

function newClientKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const raw = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))
  return { privateKey, raw, b64: Buffer.from(raw).toString('base64') }
}

test('**陌生客户端：先绑，才连得上**', { skip: !HAVE }, async () => {
  const { WebTransport, quicheLoaded } = await import('@fails-components/webtransport')
  await quicheLoaded

  const cert = readFileSync(CERT, 'utf8')
  const key = readFileSync(KEY, 'utf8')
  const hostKeyPair = generateHybridKeyPair()

  // **名单起手是空的** —— 谁都不许
  const pairing = createPairing({})
  const lodge = await createLodge({ cert, key, host: '127.0.0.1' })
  const host = await connectHost({
    lodgeUrl: `https://127.0.0.1:${lodge.hostPort}`,
    hostId: 'H1', ca: cert, rejectUnauthorized: false,
    onStream: (stream) => {
      void serveStream(stream, {
        staticKeyPair: hostKeyPair,
        authenticator: createAuthenticator({ allow: (b64) => pairing.has(b64) }),
        pairing,
        proxy: createProxy({ target: 'http://127.0.0.1:1' }),
      }).catch(() => {})
    },
  })
  for (let i = 0; i < 100 && !lodge.registry.has('H1'); i++) {
    await new Promise((r) => setTimeout(r, 30))
  }

  /** 连一条通道并握手。 */
  async function open() {
    const wt = new WebTransport(`https://127.0.0.1:${lodge.wtPort}/ajar`, {
      serverCertificateHashes: [{ algorithm: 'sha-256', value: fingerprintOf(cert) }],
    })
    await wt.ready
    const stream = await wt.createBidirectionalStream()
    const reader = new ChunkReader(iterateWebReadable(stream.readable))
    const w = stream.writable.getWriter()
    const hs = await new Handshake({
      role: 'initiator', remoteStatic: decodePublic(encodePublic(hostKeyPair)), backend: nodeBackend,
    }).init()
    await w.write(encodeChunk(await hs.write(new Uint8Array(0))))
    await hs.read(await reader.readChunk())
    const layer = new RecordLayer({
      send: hs.transport().send, receive: hs.transport().receive,
      handshakeHash: hs.handshakeHash, backend: nodeBackend,
    })
    return {
      wt, w, reader, layer, handshakeHash: hs.handshakeHash,
      async send(id, op, body) {
        await w.write(encodeChunk(await layer.seal(encodeRequest({ id, op, body }))))
      },
      async recv() {
        const c = await reader.readChunk()
        return c === null ? null : decodeMessage(await layer.open(c))
      },
      async auth(client) {
        const seq = Math.floor(Date.now() % 1e9)
        await this.send(0, 'auth', encodeAuthProof({
          seq, publicKey: client.raw,
          signature: new Uint8Array(sign(null, signedPayload(this.handshakeHash, seq), client.privateKey)),
        }))
        return await this.recv()
      },
    }
  }

  const client = newClientKey()

  try {
    // ① 什么都不做就想要身份 → 拒
    const before = await open()
    assert.equal((await before.auth(client)).raw, 'UNKNOWN_CLIENT')
    before.wt.close()

    // ② 用一个**错的**码去绑 → 拒
    const wrong = await open()
    await wrong.send(0, 'pair', encodePairing({ code: 'WRONGCOD', publicKey: client.raw }))
    assert.equal((await wrong.recv()).raw, 'NO_PAIRING_OPEN')
    wrong.wt.close()

    // ③ 主机本机发一个码，客户端拿它绑
    const { code } = pairing.issue()
    const pairer = await open()
    await pairer.send(0, 'pair', encodePairing({ code, publicKey: client.raw }))
    const paired = await pairer.recv()
    assert.equal(paired.ok, true, `绑定没成功：${paired.raw}`)
    pairer.wt.close()

    // ④ **换了新连接**，这次身份该过了
    const after = await open()
    const verdict = await after.auth(client)
    assert.equal(verdict.ok, true, `绑完还进不来：${verdict.raw}`)

    // ⑤ 而它现在真的能要到数据（这里故意没有转发目标，所以是 502 级的失败，
    //    但那说明**它过了身份这一关**）
    await after.send(1, 'http', encodeHttpRequest({ method: 'GET', path: '/' }))
    const head = await after.recv()
    assert.ok(head !== null, '过了身份却拿不到任何回应')
    after.wt.close()
  } finally {
    await host.close(); await lodge.close()
  }
})
