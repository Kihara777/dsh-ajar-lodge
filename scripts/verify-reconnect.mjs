#!/usr/bin/env node
/**
 * **断线之后能不能自己接回来。**
 *
 * 这一条是部署之后每天都在发生的事：中继升级一次、网络抖一下、机器合盖 ——
 * 主机都会断。而在此之前它只被我手跑过一次（两个读数写在 reconnect.js 的注释里），
 * 手跑的读数不是判据。
 *
 * ## 它验三件事（顺序就是故障的顺序）
 *
 * ```
 * ① 空闲不断       心跳有没有真的在保活（idle timeout 是 90 秒，心跳 30 秒）
 * ② 断了要发现     中继被 SIGKILL —— QUIC 的 idle timeout 是唯一会告诉它的人
 * ③ 发现了要接回   重新起中继，主机自己连回来（不重启 hatch）
 * ```
 *
 * ② 是原来那句话「对端消失不会被察觉」被推翻的地方：**会察觉，只是原来要等 10 分钟。**
 *
 * ## 用法
 *
 * ```
 * AJAR_PKG=/nix/store/…-ajar/bin \
 *   node scripts/verify-reconnect.mjs
 * ```
 *
 * 需要一个真 dsh（`AJAR_DSH`）和证书（`AJAR_CERT`/`AJAR_KEY`）。
 * 退出码：**0** 三件都成立 / **1** 有断言失败 / **2** 前置缺失。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

const BIN = process.env.AJAR_PKG ?? ''
const CERT = process.env.AJAR_CERT ?? '/tmp/ajar-probe/cert.pem'
const KEY = process.env.AJAR_KEY ?? '/tmp/ajar-probe/key.pem'
const DSH = process.env.AJAR_DSH ?? 'http://127.0.0.1:8625'
const STATE = process.env.AJAR_STATE ?? '/tmp/ajar-verify-state'
const HTTP = 8591, WT = 8592, HOSTP = 8593, PANEL = 8610
/** **调小 idle 让这一条跑得快** —— 默认 90 秒的话这个脚本要跑五分钟。 */
const IDLE_MS = Number(process.env.AJAR_IDLE_MS ?? 6_000)
/** 空转多久来证明心跳在干活（要跨过好几个 idle 期限）。 */
const IDLE_PROBE_MS = IDLE_MS * 3 + 2_000
/** 掉线之后最多等多久算「它会发现」。 */
const DISCOVERY_BUDGET_MS = IDLE_MS * 2 + 15_000
/** 中继重启之后最多等多久算「它会接回」。一次 QUIC connect 超时是 30 秒。 */
const RECONNECT_BUDGET_MS = 60_000

if (BIN === '') { console.error('缺 AJAR_PKG（指向 ajar 包的 bin 目录）'); process.exit(2) }
for (const [name, p] of [['AJAR_CERT', CERT], ['AJAR_KEY', KEY]]) {
  if (!existsSync(p)) { console.error(`缺 ${name}：${p}`); process.exit(2) }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
const at = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5)

const hatchLog = []
let hatch = null
let lodge = null

function startLodge() {
  const p = spawn(`${BIN}/ajar-lodge`, [], {
    env: {
      ...process.env, AJAR_IDLE_MS: String(IDLE_MS),
      AJAR_CERT: CERT, AJAR_KEY: KEY,
      AJAR_HTTP_PORT: String(HTTP), AJAR_WT_PORT: String(WT), AJAR_HOST_PORT: String(HOSTP),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  p.stdout.on('data', () => {})
  return p
}

try {
  lodge = startLodge()
  await sleep(3_000)
  hatch = spawn(`${BIN}/ajar-hatch`, [], {
    env: {
      ...process.env, AJAR_IDLE_MS: String(IDLE_MS),
      AJAR_LODGE: `https://127.0.0.1:${HOSTP}`, AJAR_INSECURE: '1',
      AJAR_STATE_DIR: STATE, AJAR_DSH: DSH, AJAR_HOST_ID: 'verify-rc',
      AJAR_PANEL_PORT: String(PANEL),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const collect = (b) => { for (const l of String(b).split('\n')) if (l.trim() !== '') hatchLog.push(l.trim()) }
  hatch.stdout.on('data', collect)
  hatch.stderr.on('data', collect)

  // ── ① 等到它报到 ────────────────────────────────────────────
  const upBy = Date.now() + 20_000
  while (Date.now() < upBy && !hatchLog.some((l) => l.includes('已报到'))) await sleep(100)
  if (!hatchLog.some((l) => l.includes('已报到'))) {
    throw new Error(`主机没报到。它的日志：\n  ${hatchLog.join('\n  ') || '(空)'}`)
  }
  console.log(`  +${at()}s  主机已报到`)

  // ── ② 空闲：心跳必须把它保活 ────────────────────────────────
  const beforeIdle = hatchLog.filter((l) => l.includes('连接断了')).length
  await sleep(IDLE_PROBE_MS)
  const afterIdle = hatchLog.filter((l) => l.includes('连接断了')).length
  console.log(`  +${at()}s  空闲 ${IDLE_PROBE_MS / 1000}s（跨过 ${Math.floor(IDLE_PROBE_MS / IDLE_MS)} 个 idle 期限）后断开次数：${afterIdle - beforeIdle}`)
  if (afterIdle > beforeIdle) throw new Error('空闲时连接被掐断了 —— 心跳没在保活')

  // ── ③ 杀掉中继：要在 idle 期限内发现 ────────────────────────
  const killAt = Date.now()
  lodge.kill('SIGKILL')
  console.log(`  +${at()}s  SIGKILL 中继`)
  const sawDrop = () => hatchLog.some((l) => l.includes('连接断了'))
  while (Date.now() - killAt < DISCOVERY_BUDGET_MS && !sawDrop()) await sleep(100)
  if (!sawDrop()) throw new Error(`${DISCOVERY_BUDGET_MS / 1000}s 内没有发现断开`)
  const discoveredAfter = ((Date.now() - killAt) / 1000).toFixed(1)
  console.log(`  +${at()}s  发现断开（${discoveredAfter}s 后）`)

  // ── ④ 重新起中继：主机要自己接回来 ──────────────────────────
  const restartAt = Date.now()
  lodge = startLodge()
  console.log(`  +${at()}s  重新起中继`)
  const reportsBefore = hatchLog.filter((l) => l.includes('已报到')).length
  while (Date.now() - restartAt < RECONNECT_BUDGET_MS
    && hatchLog.filter((l) => l.includes('已报到')).length <= reportsBefore) await sleep(200)
  const reportsAfter = hatchLog.filter((l) => l.includes('已报到')).length
  if (reportsAfter <= reportsBefore) {
    throw new Error(`${RECONNECT_BUDGET_MS / 1000}s 内没有重新报到（没接回来）\n  ${hatchLog.slice(-8).join('\n  ')}`)
  }
  console.log(`  +${at()}s  重新报到（${((Date.now() - restartAt) / 1000).toFixed(1)}s 后）`)

  console.log('  ✓ 空闲不断 / 断了能发现 / 发现了能接回')
} catch (e) {
  console.error(`  ✗ ${e instanceof Error ? e.message : String(e)}`)
  process.exitCode = 1
} finally {
  hatch?.kill('SIGKILL')
  lodge?.kill('SIGKILL')
}
