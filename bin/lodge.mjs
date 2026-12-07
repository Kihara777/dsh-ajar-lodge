#!/usr/bin/env node
/**
 * lodge 的入口。
 *
 * **配置全部走环境变量** —— 它跑在容器里，而容器里不该读配置文件。
 *
 *     AJAR_CERT       证书 PEM 的路径
 *     AJAR_KEY        私钥 PEM 的路径
 *     AJAR_HTTP_PORT  普通 HTTPS 端口（页面）
 *     AJAR_WT_PORT    WebTransport 端口
 *     AJAR_HOST       监听地址（默认 0.0.0.0）
 */
import { createLodge, loadTls } from '../src/server.js'

const need = (name) => {
  const v = process.env[name]
  if (v === undefined || v === '') {
    console.error(`缺 ${name} —— lodge 不会猜证书或端口。`)
    process.exit(1)
  }
  return v
}

const { cert, key } = loadTls({
  certPath: need('AJAR_CERT'),
  keyPath: need('AJAR_KEY'),
})

const lodge = await createLodge({
  cert, key,
  host: process.env.AJAR_HOST ?? '0.0.0.0',
  httpPort: Number(process.env.AJAR_HTTP_PORT ?? 443),
  wtPort: Number(process.env.AJAR_WT_PORT ?? 443),
  log: (m) => console.log(`[lodge] ${m}`),
})

console.log(`[lodge] 页面     https://…:${lodge.pagePort}/`)
console.log(`[lodge] 传输     https://…:${lodge.wtPort}/ajar`)

const bye = async () => { await lodge.close(); process.exit(0) }
process.on('SIGTERM', bye)
process.on('SIGINT', bye)
// **这个库会把会话关闭变成流上的错误** —— 兜底一层，别让一次断开带走进程
process.on('unhandledRejection', (e) => {
  console.log('[lodge] 未处理的 rejection：', e instanceof Error ? e.message : String(e))
})
