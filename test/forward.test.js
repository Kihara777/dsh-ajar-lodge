import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createLodge } from '../src/server.js'
import { connectHost } from '../../dsh-ajar-hatch/src/host.js'

const CERT = process.env.AJAR_TEST_CERT ?? '/tmp/ajar-probe/cert.pem'
const KEY = process.env.AJAR_TEST_KEY ?? '/tmp/ajar-probe/key.pem'
const HAVE_CERT = existsSync(CERT) && existsSync(KEY)

function fingerprintOf(pem) {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
  return createHash('sha256').update(der).digest()
}

/** 起一对 lodge + hatch，并返回到两边的把手。 */
async function pair({ onStream } = {}) {
  const cert = readFileSync(CERT, 'utf8')
  const key = readFileSync(KEY, 'utf8')
  const lodge = await createLodge({ cert, key, host: '127.0.0.1' })
  const host = await connectHost({
    lodgeUrl: `https://127.0.0.1:${lodge.hostPort}`,
    hostId: 'H1',
    ca: cert,
    rejectUnauthorized: false,
    onStream,
  })
  // 等它真的登记上去
  for (let i = 0; i < 100 && !lodge.registry.has('H1'); i++) {
    await new Promise((r) => setTimeout(r, 30))
  }
  return { lodge, host }
}

test('**hatch 连上来之后，lodge 知道谁在线**', { skip: !HAVE_CERT }, async () => {
  const { lodge, host } = await pair()
  try {
    assert.equal(lodge.registry.has('H1'), true, '没有登记')
    const [entry] = lodge.registry.list()
    assert.equal(entry.hostId, 'H1')
  } finally {
    await host.close()
    await lodge.close()
  }
})

test('**一条浏览器流被搬到 hatch** —— 中间站不看内容', { skip: !HAVE_CERT }, async () => {
  const { WebTransport, quicheLoaded } = await import('@fails-components/webtransport')
  await quicheLoaded

  // hatch 那边：把收到的字节原样送回去（这里扮演的是将来的 pqNoise + 业务）
  const seen = []
  const { lodge, host } = await pair({
    onStream: (stream) => {
      const chunks = []
      stream.on('data', (d) => chunks.push(d))
      stream.on('end', () => {
        const got = Buffer.concat(chunks)
        seen.push(got.toString())
        stream.end(Buffer.from('hatch:' + got.toString()))
      })
    },
  })
  try {
    const cert = readFileSync(CERT, 'utf8')
    const wt = new WebTransport(`https://127.0.0.1:${lodge.wtPort}/ajar`, {
      serverCertificateHashes: [{ algorithm: 'sha-256', value: fingerprintOf(cert) }],
    })
    await wt.ready

    const stream = await wt.createBidirectionalStream()
    const w = stream.writable.getWriter()
    await w.write(new TextEncoder().encode('hello'))
    await w.close()

    const r = stream.readable.getReader()
    const chunks = []
    for (;;) {
      const { value, done } = await r.read()
      if (done) break
      chunks.push(value)
    }
    assert.equal(Buffer.concat(chunks).toString(), 'hatch:hello', '没走到 hatch')
    assert.deepEqual(seen, ['hello'])
    wt.close()
  } finally {
    await host.close()
    await lodge.close()
  }
})

test('**没有主机在线时，流被关掉** —— 不静默挂住', { skip: !HAVE_CERT }, async () => {
  const { WebTransport, quicheLoaded } = await import('@fails-components/webtransport')
  await quicheLoaded
  const cert = readFileSync(CERT, 'utf8')
  const key = readFileSync(KEY, 'utf8')
  const lodge = await createLodge({ cert, key, host: '127.0.0.1' })
  try {
    const wt = new WebTransport(`https://127.0.0.1:${lodge.wtPort}/ajar`, {
      serverCertificateHashes: [{ algorithm: 'sha-256', value: fingerprintOf(cert) }],
    })
    await wt.ready
    const stream = await wt.createBidirectionalStream()
    const r = stream.readable.getReader()
    const { done } = await r.read()
    assert.equal(done, true, '流应当被关掉，而不是挂着')
    wt.close()
  } finally {
    await lodge.close()
  }
})
