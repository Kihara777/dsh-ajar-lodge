#!/usr/bin/env node
/**
 * **验收：中继的日志里没有 `/api/remote.mux`。**
 *
 * 这一条是「中继看不见内容」这句话的全部依据，而它**必须能重跑** ——
 * 手跑一次通过只说明那一次运气好。
 *
 * ## 它做的事
 *
 * ```
 * 1. 起 lodge（真的二进制，不是源码树）
 * 2. 起 hatch，连上 lodge、指向真 dsh
 * 3. 用 CDP 走一遍浏览器：绑定 → 进应用
 * 4. **看 lodge 的日志里有没有 /api/remote.mux**
 * ```
 *
 * ## 用法
 *
 * ```
 * AJAR_CHROMIUM=/nix/store/…-chromium/bin/chromium \
 * AJAR_LODGE_BIN=…/bin/ajar-lodge \
 * AJAR_HATCH_BIN=…/bin/ajar-hatch \
 *   node scripts/verify-no-leak.mjs
 * ```
 *
 * 它需要一个能连的本机 dsh（`AJAR_DSH`）和一份客户端状态（`AJAR_STATE`）。
 *
 * ## 状态（2026-12-08 晚）：跑绿了
 *
 * 手跑过并验到了（lodge 日志里 `/api/remote.mux` 从 4 次变 0 次）。
 * 自动化这一版曾卡在「找不到可用的页面目标」，**真因是端口撞车**：
 * 它把 CDP 写死在 9230，而 9230 上坐着的是 **dsh 自己的 inspector target**
 * （`dsh://host`，`type: page`，`webSocketDebuggerUrl` 一应俱全）。
 * `openCdp` 于是连上了 dsh —— 那里没有 `document`，四十次重试全部失败，
 * 报出来却是「没有可用的页面目标」。**判决对，理由是错的。**
 *
 * 现在让 Chrome 自己挑端口（`--remote-debugging-port=0`），
 * 从 `<profile>/DevToolsActivePort` 第一行读回来。**撞车这事从根上没了。**
 */
import { spawn } from 'node:child_process'
import { readFileSync, existsSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const CHROME = process.env.AJAR_CHROMIUM
const LODGE_BIN = process.env.AJAR_LODGE_BIN
const HATCH_BIN = process.env.AJAR_HATCH_BIN
const CERT = process.env.AJAR_CERT ?? '/tmp/ajar-probe/cert.pem'
const KEY = process.env.AJAR_KEY ?? '/tmp/ajar-probe/key.pem'
const DSH = process.env.AJAR_DSH ?? 'http://127.0.0.1:8625'
const STATE = process.env.AJAR_STATE ?? '/tmp/ajar-verify-state'
const TOKEN = process.env.AJAR_TOKEN ?? ''
const HTTP = 8591, WT = 8592, HOSTP = 8593, PANEL = 8610
const PROFILE = '/tmp/ajar-verify-profile'

for (const name of ['AJAR_CHROMIUM', 'AJAR_LODGE_BIN', 'AJAR_HATCH_BIN']) {
  const v = process.env[name]
  if (v === undefined || v === '') { console.error(`缺 ${name}`); process.exit(2) }
  if (name !== 'AJAR_CHROMIUM' && !existsSync(v)) { console.error(`${name} 不存在：${v}`); process.exit(2) }
}
if (!existsSync(CERT)) { console.error(`缺证书 ${CERT}`); process.exit(2) }

/**
 * **上一次没清干净，这一次会把它算到自己头上。**
 *
 * 脚本旧版在 try 里直接 `process.exit(1)`，而 `process.exit` 跳过 `finally` ——
 * chrome / hatch / lodge 全留在机器上。那些残留页面的 dsh 会不停重连
 * `/api/remote.mux`，打到**这一次**的 lodge 上，于是判据"抓到"的是上一次的泄漏
 * （实测：2 条，全来自六分钟前的那个页面）。
 */
function assertProfileClean(profile) {
  const offenders = []
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid) || pid === String(process.pid)) continue
    try {
      if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(`--user-data-dir=${profile}`)) offenders.push(pid)
    } catch { /* 已经退了 */ }
  }
  if (offenders.length === 0) return
  console.error(`有 ${offenders.length} 个浏览器还在用 ${profile}（pid ${offenders.join(', ')}）——`)
  console.error('它们的页面会一直重连 /api/remote.mux，于是这次跑会把上一次的泄漏算到自己头上。')
  console.error(`先清掉： ps -eo pid,args | grep 'user-data-dir=${profile}' | awk '{print $1}' | xargs -r kill -9`)
  process.exit(2)
}

assertProfileClean(PROFILE)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fingerprint = createHash('sha256')
  .update(Buffer.from(readFileSync(CERT, 'utf8').replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64'))
  .digest('base64')

/**
 * Chrome 自己挑的调试端口写在 profile 里，第一行是端口。
 * **不猜端口，也不写死端口** —— 9230 上可能坐着别人（这次是 dsh 的 inspector）。
 */
async function readDevToolsPort(profile, deadlineMs = 20_000) {
  const file = join(profile, 'DevToolsActivePort')
  const until = Date.now() + deadlineMs
  while (Date.now() < until) {
    if (existsSync(file)) {
      const port = Number(readFileSync(file, 'utf8').split('\n')[0])
      if (Number.isInteger(port) && port > 0) return port
    }
    await sleep(100)
  }
  throw new Error(`Chrome 没写出 ${file}（它没起来，或者 profile 被占着）`)
}

/** lodge 的日志 —— **判据读的就是它**。 */
const lodgeLines = []
const lodge = spawn(LODGE_BIN, [], {
  env: { ...process.env, AJAR_CERT: CERT, AJAR_KEY: KEY, AJAR_HTTP_PORT: String(HTTP), AJAR_WT_PORT: String(WT), AJAR_HOST_PORT: String(HOSTP) },
  stdio: ['ignore', 'pipe', 'pipe'],
})
lodge.stdout.on('data', (b) => { for (const l of String(b).split('\n')) if (l !== '') lodgeLines.push(l) })
lodge.stderr.on('data', (b) => { for (const l of String(b).split('\n')) if (l !== '') lodgeLines.push(`[stderr] ${l}`) })

let hatch = null
let browser = null
let cdp = null
/** 失败原因 —— 在 try 里收集，finally 里统一吐（`process.exit` 会跳过 finally）。 */
let failure = null
const hatchLines = []

try {
  await sleep(4000)
  // **先确认 lodge 真的起来了。**
  //
  // 少了这一句，端口被占时这条判据会**假绿**：它自己 spawn 的 lodge 起不来、
  // 日志是空的，于是「泄漏 0 次」在空日志上永远成立。而浏览器可能连的是
  // **别人起的那个 lodge**（页面照样打开，读数照样好看）。
  // 实测踩过：本机留着一条 hatch 占着 8591，这一条绿得毫无根据。
  if (!lodgeLines.some((l) => l.includes('[lodge] 页面'))) {
    throw new Error(`lodge 没起来（端口被占？）。它的日志：\n  ${lodgeLines.slice(-5).join('\n  ') || '(空)'}`)
  }
  hatch = spawn(HATCH_BIN, [], {
    env: {
      ...process.env,
      AJAR_LODGE: `https://127.0.0.1:${HOSTP}`, AJAR_INSECURE: '1',
      AJAR_STATE_DIR: STATE, AJAR_DSH: DSH, AJAR_HOST_ID: 'verify',
      AJAR_PANEL_PORT: String(PANEL),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  hatch.stdout.on('data', (b) => { for (const l of String(b).split('\n')) if (l !== '') hatchLines.push(`[hatch] ${l}`) })
  hatch.stderr.on('data', (b) => { for (const l of String(b).split('\n')) if (l !== '') hatchLines.push(`[hatch] ${l}`) })
  await sleep(4000)

  const state = await (await fetch(`http://127.0.0.1:${PANEL}/api/state`)).json()
  const boot = `https://127.0.0.1:${HTTP}/ajar-public/boot.html`
    + `?lodge=${encodeURIComponent(`https://127.0.0.1:${WT}`)}`
    + `&host=${encodeURIComponent(state.hostPublic)}`
    // **连接路径要带 hostId** —— 库按注册时的 path 分流会话，
    // 客户端连接时的 query 服务端拿不到（见 lodge 里那条探针）。
    + `&id=${encodeURIComponent(state.hostId ?? '')}`
    + `&cert=${encodeURIComponent(fingerprint)}`
    + (TOKEN === '' ? '' : `&token=${encodeURIComponent(TOKEN)}`)

  const { openCdp } = await import('../../dsh-ajar-hatch/test/helpers/cdp.js')
  rmSync(PROFILE, { recursive: true, force: true })
  browser = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--ignore-certificate-errors',
    '--remote-debugging-port=0', `--user-data-dir=${PROFILE}`, boot,
  ], { stdio: 'ignore' })

  const cdpPort = await readDevToolsPort(PROFILE)
  console.log(`  CDP:          Chrome 自选的端口 ${cdpPort}`)
  cdp = await openCdp(cdpPort)

  // **等到它真的变成 dsh 应用为止。** 中间会经过三个页面：
  // about:blank → boot.html（装 worker / 需要时显示绑定）→ `/`（SW 接管之后的 dsh）。
  // 判据是 **title 变成 `DeepSeek Harness`**，不是某个 URL —— 那个页面自己会跳两次，
  // 盯 URL 的人会在中间态上宣布"到了"（实测：读到空 title，然后怪应用没起来）。
  let paired = false
  let ready = false
  for (let i = 0; i < 300 && !ready; i++) {
    try {
      if (await cdp.evaluate(`document.title`) === 'DeepSeek Harness') { ready = true; break }
      if (!paired && await cdp.evaluate(`document.getElementById('code') !== null`) === true) {
        const { code } = await (await fetch(`http://127.0.0.1:${PANEL}/api/issue`, { method: 'POST' })).json()
        await cdp.evaluate(`document.getElementById('code').value = ${JSON.stringify(code)}, 'ok'`)
        await cdp.evaluate(`document.getElementById('go').click(), 'ok'`)
        paired = true
        console.log(`  绑定:         用面板发的码绑了一次`)
      }
    } catch { /* 正在导航，这个目标暂时没有 document */ }
    if (!ready) await sleep(200)
  }
  if (!ready) {
    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json().catch(() => [])
    const seen = await cdp.evaluate(`location.href + ' | title=' + document.title`).catch(() => '(读不到)')
    throw new Error(`页面没进到应用（${seen}）。CDP 报的目标：${JSON.stringify(list.map((t) => ({ type: t.type, url: t.url?.slice(0, 60) })))}`)
  }

  const title = await cdp.evaluate(`document.title`)
  const shim = await cdp.evaluate(`document.documentElement.dataset.ajarWsShim ?? ''`)
  await sleep(8000)

  const leaks = lodgeLines.filter((l) => l.includes('/api/remote.mux'))
  // **要 200 才算取到。** 只看「有人请求过 ws-shim.js」的话，404 也满足 ——
  // 那样这个读数在"注入坏了"和"注入好了"两种情况下都是「是」（撞红时踩过）。
  const shimRequests = lodgeLines.filter((l) => l.includes('/ajar-public/ws-shim.js'))
  const shimServed = shimRequests.some((l) => l.trimEnd().endsWith(' 200'))
  // **三种都算**：旧的 `在线主机`、报到时的 `主机上线`、按 hostId 分流时的 `流打开（目标 …）`。
// 判据词跟着实现改，但**一次都不许放宽成"有任意一行 lodge 日志"** —— 那等于不判。
  const hostConnected = lodgeLines.some((l) => l.includes('在线主机')
    || l.includes('主机上线') || l.includes('流打开（目标'))

  console.log(`  title:        ${title}`)
  console.log(`  shim 生效:    ${shim === '1' ? '是' : '否'}`)
  console.log(`  shim 被取:    ${shimServed ? '是（200）' : shimRequests.length === 0 ? '否（没有任何请求）' : `否（请求了 ${shimRequests.length} 次，都不是 200）`}`)
  console.log(`  主机在线:     ${hostConnected ? '是' : '否'}`)
  console.log(`  /api/remote.mux 落在 lodge 上: ${leaks.length} 次`)

  // **判决放在最后、只吐一次** —— 先前的写法在 try 里直接 `process.exit(1)`，
  // 而 `process.exit` 会跳过 finally：lodge/hatch/chrome 全部留在机器上，
  // 下一次跑就撞自己的端口（`finally` 写在那里，从来没执行过）。
  if (title !== 'DeepSeek Harness') failure = '应用没起来 —— 这一条不算数'
  else if (shim !== '1') failure = 'shim 没生效'
  else if (leaks.length > 0) failure = `泄漏了：${leaks[0]}`
} catch (e) {
  failure = e instanceof Error ? e.message : String(e)
} finally {
  await cdp?.close().catch(() => {})
  browser?.kill('SIGKILL')
  hatch?.kill('SIGKILL')
  lodge.kill('SIGKILL')
  await sleep(300)

  if (failure === null) {
    console.log('  ✓ 没有一条 WebSocket 落在中继上')
  } else {
    console.error(`  ✗ ${failure}`)
    // **失败时把对面的日志打出来。** 没有它，「页面没起来」只剩我这一侧的猜测。
    const dump = '/tmp/ajar-verify-lodge.log'
    writeFileSync(dump, lodgeLines.join('\n') + '\n')
    console.error(`  —— lodge 日志全文：${dump}（开头 60 行）——`)
    for (const l of lodgeLines.slice(0, 60)) console.error(`    ${l}`)
    for (const l of hatchLines.slice(-10)) console.error(`    ${l}`)
    process.exitCode = 1
  }
}
