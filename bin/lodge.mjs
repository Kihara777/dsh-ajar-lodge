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
 *     AJAR_HOST_PORT  主机端点（裸 QUIC）的端口 —— hatch 连的就是它
 *     AJAR_HOST       监听地址（默认 0.0.0.0）
 *     AJAR_ASSETS     打包布局的根（默认是本文件的上一级）—— 见下
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLodge, loadTls } from '../src/server.js'

/**
 * **静态路由是必须的，不是可选的。**
 *
 * 浏览器要先拿到 clicker 的 worker 与那几份 seam 模块，才可能接管整个 origin。
 * 少一条，症状是「页面一直在装 worker」—— 而 lodge 自己不觉得哪里错。
 *
 * 打包之后的布局是：
 *
 *     lib/ajar/{lodge,seam,clicker,clicker-public}
 *     bin/lodge.mjs
 *
 * 所以默认根取本文件的上一级。**在源码树里跑的时候**要用 AJAR_ASSETS 指过来。
 */
const here = dirname(fileURLToPath(import.meta.url))
// 本文件在 `$out/lib/ajar/lodge/bin/`，所以资产根是它的**上两级**。
// 一开始写成 `join(here, '..', 'lib', 'ajar')` —— 那会拼出一条尾巴重复的路径，
// 而启动时那条检查替我把这种错挡在了"起得来但发不出去"之前（实测）。
const assetsRoot = process.env.AJAR_ASSETS ?? join(here, '..', '..')
const staticRoutes = [
  { prefix: '/ajar-seam/', dir: join(assetsRoot, 'seam') },
  { prefix: '/ajar-clicker/', dir: join(assetsRoot, 'clicker') },
  { prefix: '/ajar-public/', dir: join(assetsRoot, 'clicker-public') },
]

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

// **缺一条就该在启动时说，而不是等浏览器白屏。**
for (const route of staticRoutes) {
  if (!existsSync(route.dir)) {
    console.error(`静态路由 ${route.prefix} 指向的目录不存在：${route.dir}`)
    console.error('用 AJAR_ASSETS 指向打包布局的根，或者先在源码树里构建。')
    process.exit(1)
  }
}

const lodge = await createLodge({
  cert, key,
  staticRoutes,
  host: process.env.AJAR_HOST ?? '0.0.0.0',
  httpPort: Number(process.env.AJAR_HTTP_PORT ?? 443),
  wtPort: Number(process.env.AJAR_WT_PORT ?? 443),
  // **主机的那个端口必须真的传下去。**
  // 我在文档里写了 AJAR_HOST_PORT，而这里一直没接 —— 于是它绑在 0（随机），
  // 而 hatch 连文档说的那个端口会超时。**说明与实现的偏差，只有真的连一次才现形。**
  hostPort: Number(process.env.AJAR_HOST_PORT ?? 443),
  // **页面自己的话要打出来。** `/ajar-report` 是 boot 页唯一的嘴 —— 它把
  // 「哪个模块 import 失败 / worker 注册上没有 / 探针回了什么」一条条发回来。
  // 而这里一直没接，于是那些消息全落在地上，页面白屏时外面一个字也看不到。
  onReport: (line) => console.log(`[页面报告] ${line}`),
  log: (m) => console.log(`[lodge] ${m}`),
})

console.log(`[lodge] 页面     https://…:${lodge.pagePort}/`)
console.log(`[lodge] 传输     https://…:${lodge.wtPort}/ajar`)
// **三个端口都要报出来** —— 少报一个，运维就得去猜 hatch 该连哪
console.log(`[lodge] 主机      https://…:${lodge.hostPort}`)

const bye = async () => { await lodge.close(); process.exit(0) }
process.on('SIGTERM', bye)
process.on('SIGINT', bye)
// **这个库会把会话关闭变成流上的错误** —— 兜底一层，别让一次断开带走进程
process.on('unhandledRejection', (e) => {
  console.log('[lodge] 未处理的 rejection：', e instanceof Error ? e.message : String(e))
})
