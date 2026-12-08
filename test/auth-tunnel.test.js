/**
 * **身份这一层，穿过整条链路。**
 *
 * 验的是那句最难验的话：**没身份的人进不来，而有身份的人换了通道也伪造不了。**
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
import {
  Handshake, RecordLayer, ChunkReader, encodeChunk, iterateWebReadable,
  encodeRequest, decodeMessage, encodeResponse,
  generateHybridKeyPair, encodePublic, decodePublic, nodeBackend,
  encodeAuthProof, signedPayload, encodeHttpRequest, utf8Encode, utf8Decode,
  decodeHttpResponse,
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

/** 起一套 lodge + hatch，返回一个能连的把手。 */
async function setup({ allowed }) {
  const cert = readFileSync(CERT, 'utf8')
  const key = readFileSync(KEY, 'utf8')
  const hostKeyPair = generateHybridKeyPair()
  const lodge = await createLodge({ cert, key, host: '127.0.0.1' })
  const proxy = createProxy({ target: 'http://127.0.0.1:1' }) // 不会真的用到
  const host = await connectHost({
    lodgeUrl: `https://127.0.0.1:${lodge.hostPort}`,
    hostId: 'H1', ca: cert, rejectUnauthorized: false,
    onStream: (stream) => {
      void serveStream(stream, {
        staticKeyPair: hostKeyPair,
        authenticator: createAuthenticator({ allowed }),
        proxy,
      }).catch(() => {})
    },
  })
  for (let i = 0; i < 100 && !lodge.registry.has('H1'); i++) {
    await new Promise((r) => setTimeout(r, 30))
  }
  return { lodge, host, hostKeyPair, cert }
}

/** 连上去、握手，返回一个能发消息的把手。 */
async function connect({ lodge, hostKeyPair, cert }) {
  const { WebTransport, quicheLoaded } = await import('@fails-components/webtransport')
  await quicheLoaded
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
      const chunk = await reader.readChunk()
      return chunk === null ? null : decodeMessage(await layer.open(chunk))
    },
  }
}

test('**有身份的客户端能过**', { skip: !HAVE }, async () => {
  const client = newClientKey()
  const env = await setup({ allowed: [client.b64] })
  try {
    const c = await connect(env)
    const seq = 1
    await c.send(0, 'auth', encodeAuthProof({
      seq, publicKey: client.raw,
      signature: new Uint8Array(sign(null, signedPayload(c.handshakeHash, seq), client.privateKey)),
    }))
    const reply = await c.recv()
    assert.equal(reply.ok, true, `应当通过，却回了 ${reply.code}`)
    c.wt.close()
  } finally {
    await env.host.close(); await env.lodge.close()
  }
})

test('**不在名单上的 → UNKNOWN_CLIENT**', { skip: !HAVE }, async () => {
  const client = newClientKey()
  const stranger = newClientKey()
  const env = await setup({ allowed: [client.b64] })
  try {
    const c = await connect(env)
    const seq = 1
    await c.send(0, 'auth', encodeAuthProof({
      seq, publicKey: stranger.raw,
      signature: new Uint8Array(sign(null, signedPayload(c.handshakeHash, seq), stranger.privateKey)),
    }))
    const reply = await c.recv()
    assert.equal(reply.ok, false)
    assert.equal(reply.raw, 'UNKNOWN_CLIENT')
    c.wt.close()
  } finally {
    await env.host.close(); await env.lodge.close()
  }
})

test('**不先证明身份就想要数据 → 直接断**', { skip: !HAVE }, async () => {
  const client = newClientKey()
  const env = await setup({ allowed: [client.b64] })
  try {
    const c = await connect(env)
    // 跳过 auth，直接发一条 http
    await c.send(1, 'http', encodeHttpRequest({ method: 'GET', path: '/' }))
    // 主机应当断掉，而不是给数据
    const reply = await c.recv().catch(() => null)
    assert.ok(reply === null || reply.ok !== true, '没证明身份却拿到了回应')
    c.wt.close()
  } finally {
    await env.host.close(); await env.lodge.close()
  }
})

test('**同一份证明换一条通道 → 验不过**（通道绑定）', { skip: !HAVE }, async () => {
  const client = newClientKey()
  const env = await setup({ allowed: [client.b64] })
  try {
    // 在第一条通道上签一份
    const first = await connect(env)
    const seq = 1
    const proof = encodeAuthProof({
      seq, publicKey: client.raw,
      signature: new Uint8Array(sign(null, signedPayload(first.handshakeHash, seq), client.privateKey)),
    })

    // 拿到**另一条**通道上用
    const second = await connect(env)
    await second.send(0, 'auth', proof)
    const reply = await second.recv()
    assert.equal(reply.ok, false, '签名被换到另一条通道上还能用')
    assert.equal(reply.raw, 'BAD_SIGNATURE')

    // 而在签它的那条通道上，它是有效的 —— 说明拒的理由确实是通道，不是别的
    await first.send(0, 'auth', proof)
    assert.equal((await first.recv()).ok, true)

    first.wt.close(); second.wt.close()
  } finally {
    await env.host.close(); await env.lodge.close()
  }
})

test('**重放被挡在哪一层** —— 跨通道靠通道绑定，同通道靠帧序号', { skip: !HAVE }, async () => {
  const client = newClientKey()
  const env = await setup({ allowed: [client.b64] })
  try {
    const c = await connect(env)
    const seq = 1
    const proof = encodeAuthProof({
      seq, publicKey: client.raw,
      signature: new Uint8Array(sign(null, signedPayload(c.handshakeHash, seq), client.privateKey)),
    })
    await c.send(0, 'auth', proof)
    assert.equal((await c.recv()).ok, true)

    // **换一条通道重放同一份证明** —— 它签的是旧通道的哈希，
    // 所以先被通道绑定拦住。站在攻击者角度看，这仍然是被拒了；
    // 只是拒它的是「通道」而不是「序号」。
    const again = await connect(env)
    await again.send(0, 'auth', proof)
    const reply = await again.recv()
    assert.equal(reply.ok, false)
    assert.equal(reply.raw, 'BAD_SIGNATURE',
      '跨通道应当先被通道绑定拒 —— 序号那一道是给 0-RTT 准备的')

    // **同一条通道里把同一条消息再发一次** —— 这次拒它的是帧层序号
    await c.send(1, 'auth', proof).catch(() => {})
    const dup = await c.recv().catch(() => null)
    assert.ok(dup === null || dup.ok !== true, '帧层没有拦住重放的消息')

    c.wt.close(); again.wt.close()
  } finally {
    await env.host.close(); await env.lodge.close()
  }
})
