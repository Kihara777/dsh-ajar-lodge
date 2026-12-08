/**
 * **最小的 Service Worker 探针。**
 *
 * 它回答三个问题，而这三个在本仓都真的踩过：
 *
 * ```
 * 1. worker 里的 import 能不能加载？
 *    （缺一个导出名时 Chrome 只报「脚本求值失败」，一个字不提是哪个模块）
 * 2. 注册之后有没有真的接管？
 *    （`ready` 不等于 `controller !== null`）
 * 3. fetch 事件有没有拦住请求？
 *    （没拦住时页面看起来完全正常 —— 只是请求从隧道外面过去了）
 * ```
 *
 * **外面看不到浏览器的控制台**，所以页面把每一步 POST 回 `/swprobe/report`，
 * 由这个服务打出来。这是探针，不是判据 —— 它没有说话的能力就没有意义。
 *
 * 跑法：
 *
 * ```
 * CERT=/tmp/ajar-probe/cert.pem KEY=/tmp/ajar-probe/key.pem \
 *   node examples/sw-probe/serve.mjs
 * # 或者带 PATH 前缀跑在子路径下：
 * CERT=… KEY=… PREFIX=ajar-public node examples/sw-probe/serve.mjs
 * ```
 *
 * 作用域不能超过脚本所在目录（浏览器的硬限制），所以 `PREFIX` 只影响页面地址，
 * 不影响 `/` 上的接管 —— 那需要 `Service-Worker-Allowed: /` 响应头，
 * 而这里故意不发：**这个探针要复现的就是"没有那个头会怎样"**。
 */
import { readFileSync, existsSync, statSync } from 'node:fs'
import { createServer } from 'node:https'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CERT = process.env.CERT ?? '/tmp/ajar-probe/cert.pem'
const KEY = process.env.KEY ?? '/tmp/ajar-probe/key.pem'
const PORT = Number(process.env.PORT ?? 8691)
const HOST = process.env.HOST ?? '127.0.0.1'
const PREFIX = process.env.PREFIX ?? 'swprobe'

for (const p of [CERT, KEY]) {
  if (!existsSync(p)) {
    console.error(`缺证书 ${p} —— 用 examples/browser-probe/gen-cert.sh 生成`)
    process.exit(2)
  }
}

const MIME = { '.js': 'application/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8' }
/** **允许清单，不是黑名单。** 探针只服务这三个文件 —— 别的路径一律 404，
 *  包括它自己的源码（URL 会把 `/swprobe/../serve.mjs` 规范化成 `/serve.mjs`，
 *  于是"穿越"根本不会发生，但**它照样能把自己的源码吐出来** —— 第一次试跑就撞到了）。 */
const ALLOWED = new Set(['index.html', 'sw.js', 'dep.js'])
const report = `/${PREFIX}/report`

createServer({ cert: readFileSync(CERT), key: readFileSync(KEY) }, (req, res) => {
  if (req.method === 'POST' && req.url === report) {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      console.log('页面报告 |', body)
      res.writeHead(204); res.end()
    })
    return
  }
  const url = new URL(req.url ?? '/', 'https://x')
  const p = url.pathname
  // 目录地址要落到 index.html —— 少了这一格，`/swprobe/` 会去读一个目录，
  // 而 `readFileSync` 的 EISDIR 会把整个服务带走（第一次跑就踩了：curl 全是 000）
  const rel = p === '/' || p === `/${PREFIX}/`
    ? '/index.html'
    : p.startsWith(`/${PREFIX}/`) ? p.slice(PREFIX.length + 1) : p
  const name = rel.replace(/^\//, '')
  if (!ALLOWED.has(name)) { res.writeHead(404); return res.end('not found') }
  const file = join(HERE, name)
  if (!file.startsWith(HERE) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404); return res.end('not found')
  }
  const ext = file.slice(file.lastIndexOf('.'))
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' })
  res.end(readFileSync(file))
}).listen(PORT, HOST, () => {
  console.log(`sw-probe  https://${HOST}:${PORT}/${PREFIX}/`)
  console.log(`回话       ${report}`)
})
