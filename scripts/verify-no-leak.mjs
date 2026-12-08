#!/usr/bin/env node
/**
 * **验收：中继的日志里没有 `/api/remote.mux`。**
 *
 * 这一条是「中继看不见内容」这句话的全部依据，而它**必须能重跑** ——
 * 手跑一次通过只说明那一次运气好。
 *
 * ## 它做的事
 *
 * ## 状态：**没跑绿**（2026-12-08）
 *
 * 同一条流程我**手跑过并验到了**（lodge 日志里 `/api/remote.mux` 从 4 次变 0 次）。
 * 而这个脚本把它自动化时卡在「找不到可用的页面目标」——
 * 手动那份用的是另一个 CDP 连法（先等浏览器、再找 page），差别还没查出来。
 *
 * **所以：判据本身是真的，这个自动化还没成为判据。** 别把它当绿灯。
 *
 * ```
 * 1. 起 lodge（真的二进制，不是源码树）
 * 2. 起 hatch，连上 lodge、指向真 dsh
 * 3. 用 CDP 走一遍浏览器：绑定 → 进应用
 * 4. **看 lodge 的日志里有没有 /api/remote.mux**
 * ## 状态：**没跑绿**（2026-12-08）
 *
 * 同一条流程我**手跑过并验到了**（lodge 日志里 `/api/remote.mux` 从 4 次变 0 次）。
 * 而这个脚本把它自动化时卡在「找不到可用的页面目标」——
 * 手动那份用的是另一个 CDP 连法（先等浏览器、再找 page），差别还没查出来。
 *
 * **所以：判据本身是真的，这个自动化还没成为判据。** 别把它当绿灯。
 *
 * ```
 *
 * ## 用法
 *
 * ## 状态：**没跑绿**（2026-12-08）
 *
 * 同一条流程我**手跑过并验到了**（lodge 日志里 `/api/remote.mux` 从 4 次变 0 次）。
 * 而这个脚本把它自动化时卡在「找不到可用的页面目标」——
 * 手动那份用的是另一个 CDP 连法（先等浏览器、再找 page），差别还没查出来。
 *
 * **所以：判据本身是真的，这个自动化还没成为判据。** 别把它当绿灯。
 *
 * ```
 * AJAR_CHROMIUM=… node scripts/verify-no-leak.mjs
 * ## 状态：**没跑绿**（2026-12-08）
 *
 * 同一条流程我**手跑过并验到了**（lodge 日志里 `/api/remote.mux` 从 4 次变 0 次）。
 * 而这个脚本把它自动化时卡在「找不到可用的页面目标」——
 * 手动那份用的是另一个 CDP 连法（先等浏览器、再找 page），差别还没查出来。
 *
 * **所以：判据本身是真的，这个自动化还没成为判据。** 别把它当绿灯。
 *
 * ```
 * 它需要一个能连的本机 dsh（`AJAR_DSH`）和已绑过的客户端状态（`AJAR_STATE`）。
 */
import { spawn } from 'node:child_process'
import { readFileSync, existsSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'

const CHROME = process.env.AJAR_CHROMIUM
const CERT = process.env.AJAR_CERT ?? '/tmp/ajar-probe/cert.pem'
const KEY = process.env.AJAR_KEY ?? '/tmp/ajar-probe/key.pem'
const DSH = process.env.AJAR_DSH ?? 'http://127.0.0.1:8625'
const STATE = process.env.AJAR_STATE ?? '/tmp/ajar-verify-state'
const TOKEN = process.env.AJAR_TOKEN ?? ''
const HTTP = 8591, WT = 8592, HOSTP = 8593, PANEL = 8610, CDP = 9230

if (CHROME === undefined) { console.error('缺 AJAR_CHROMIUM'); process.exit(2) }
if (!existsSync(CERT)) { console.error(`缺证书 ${CERT}`); process.exit(2) }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fingerprint = createHash('sha256')
  .update(Buffer.from(readFileSync(CERT, 'utf8').replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64'))
  .digest('base64')

/** lodge 的日志 —— **判据读的就是它**。 */
const lodgeLines = []
const lodge = spawn(process.env.AJAR_LODGE_BIN, [], {
  env: { ...process.env, AJAR_CERT: CERT, AJAR_KEY: KEY, AJAR_HTTP_PORT: String(HTTP), AJAR_WT_PORT: String(WT), AJAR_HOST_PORT: String(HOSTP) },
  stdio: ['ignore', 'pipe', 'pipe'],
})
lodge.stdout.on('data', (b) => { for (const l of String(b).split('\n')) if (l !== '') lodgeLines.push(l) })

let hatch = null
let browser = null
let cdp = null

try {
  await sleep(4000)
  hatch = spawn(process.env.AJAR_HATCH_BIN, [], {
    env: {
      ...process.env,
      AJAR_LODGE: `https://127.0.0.1:${HOSTP}`, AJAR_INSECURE: '1',
      AJAR_STATE_DIR: STATE, AJAR_DSH: DSH, AJAR_HOST_ID: 'verify',
      AJAR_PANEL_PORT: String(PANEL),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await sleep(4000)

  const state = await (await fetch(`http://127.0.0.1:${PANEL}/api/state`)).json()
  const boot = `https://127.0.0.1:${HTTP}/ajar-public/boot.html`
    + `?lodge=${encodeURIComponent(`https://127.0.0.1:${WT}`)}`
    + `&host=${encodeURIComponent(state.hostPublic)}`
    + `&cert=${encodeURIComponent(fingerprint)}`
    + (TOKEN === '' ? '' : `&token=${encodeURIComponent(TOKEN)}`)

  const { openCdp } = await import('../../dsh-ajar-hatch/test/helpers/cdp.js')
  rmSync('/tmp/ajar-verify-profile', { recursive: true, force: true })
  browser = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--ignore-certificate-errors',
    `--remote-debugging-port=${CDP}`, '--user-data-dir=/tmp/ajar-verify-profile', boot,
  ], { stdio: 'ignore' })

  // **连到的可能不是页面。** CDP 的 `/json` 里会先冒出浏览器级的目标，
  // 而 `document` 在那些上面不存在（实测：PAGE_THREW: document is not defined）。
  // 所以先等页面真的能跑脚本，等不到就重连一次。
  let ready = false
  for (let attempt = 0; attempt < 5 && !ready; attempt++) {
    cdp = await openCdp(CDP)
    for (let i = 0; i < 40; i++) {
      try {
        if (await cdp.evaluate(`typeof document !== 'undefined'`) === true) { ready = true; break }
      } catch { /* 这个目标没有 document —— 换一个 */ }
      await sleep(200)
    }
    if (!ready) { await cdp.close().catch(() => {}); cdp = null; await sleep(500) }
  }
  if (!ready) {
    // **把目标列表打出来** —— 否则「没有可用页面」这句话查不动：
    // 是浏览器没起、还是起来了但我们挑错了目标？
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json`)).json().catch(() => [])
    throw new Error(`没有可用的页面目标。CDP 报的目标：${JSON.stringify(list.map((t) => ({ type: t.type, url: t.url?.slice(0, 60) })))}`)
  }

  for (let i = 0; i < 100; i++) {
    if (await cdp.evaluate(`document.getElementById('code') !== null`)) break
    await sleep(200)
  }
  if (await cdp.evaluate(`document.getElementById('code') !== null`)) {
    const { code } = await (await fetch(`http://127.0.0.1:${PANEL}/api/issue`, { method: 'POST' })).json()
    await cdp.evaluate(`document.getElementById('code').value = ${JSON.stringify(code)}, 'ok'`)
    await cdp.evaluate(`document.getElementById('go').click(), 'ok'`)
    await sleep(6000)
  }

  const title = await cdp.evaluate(`document.title`)
  const shim = await cdp.evaluate(`document.documentElement.dataset.ajarWsShim ?? ''`)
  await sleep(8000)

  const leaks = lodgeLines.filter((l) => l.includes('/api/remote.mux'))
  const shimServed = lodgeLines.some((l) => l.includes('ws-shim.js'))

  console.log(`  title:        ${title}`)
  console.log(`  shim 生效:    ${shim === '1' ? '是' : '否'}`)
  console.log(`  shim 被取:    ${shimServed ? '是' : '否'}`)
  console.log(`  /api/remote.mux 落在 lodge 上: ${leaks.length} 次`)

  if (title !== 'DeepSeek Harness') { console.error('  ✗ 应用没起来 —— 这一条不算数'); process.exit(1) }
  if (shim !== '1') { console.error('  ✗ shim 没生效'); process.exit(1) }
  if (leaks.length > 0) { console.error(`  ✗ 泄漏了：${leaks[0]}`); process.exit(1) }
  console.log('  ✓ 没有一条 WebSocket 落在中继上')
} finally {
  await cdp?.close().catch(() => {})
  browser?.kill('SIGKILL')
  hatch?.kill('SIGKILL')
  lodge.kill('SIGKILL')
}
