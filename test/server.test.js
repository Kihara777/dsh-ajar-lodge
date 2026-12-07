import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createLodge } from '../src/server.js'

const CERT = process.env.AJAR_TEST_CERT ?? '/tmp/ajar-probe/cert.pem'
const KEY = process.env.AJAR_TEST_KEY ?? '/tmp/ajar-probe/key.pem'
const HAVE_CERT = existsSync(CERT) && existsSync(KEY)

/** 证书指纹 —— 客户端只认它。 */
function fingerprintOf(pem) {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
  return createHash('sha256').update(der).digest()
}

test('**没有证书就明说** —— 不猜、不降级', { skip: HAVE_CERT ? '有证书，跳过这条' : false }, async () => {
  assert.equal(HAVE_CERT, false, '这条只在没有证书时跑')
})

test('lodge 起得来，页面拿得到', { skip: !HAVE_CERT }, async () => {
  const { WebTransport, quicheLoaded } = await import('@fails-components/webtransport')
  await quicheLoaded
  const cert = readFileSync(CERT, 'utf8')
  const key = readFileSync(KEY, 'utf8')

  const lodge = await createLodge({ cert, key, host: '127.0.0.1', page: '<p>它在。</p>' })
  try {
    // **node 的 fetch 不做证书例外** —— 所以这里直接用 https 模块。
    // 换成 fetch 会得到一个和证书无关的失败，掩盖真正要验的东西。
    const { request } = await import('node:https')
    const body = await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: lodge.pagePort, path: '/',
        rejectUnauthorized: false,
      }, (r) => {
        let s = ''
        r.on('data', (d) => { s += d })
        r.on('end', () => resolve(s))
      })
      req.on('error', reject)
      req.end()
    })
    assert.match(body, /它在/)
  } finally {
    await lodge.close()
  }
})

test('**WebTransport 端点回声** —— 传输这一层通了', { skip: !HAVE_CERT }, async () => {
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
    const w = stream.writable.getWriter()
    await w.write(new TextEncoder().encode('ping'))
    await w.close()

    const r = stream.readable.getReader()
    const chunks = []
    for (;;) {
      const { value, done } = await r.read()
      if (done) break
      chunks.push(value)
    }
    assert.equal(new TextDecoder().decode(Buffer.concat(chunks)), 'ping')

    wt.close()
  } finally {
    await lodge.close()
  }
})
