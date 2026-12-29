/**
 * 两种流之间的搬运。
 *
 * ```
 * 浏览器那边   **Web Streams**（WebTransport 给的 readble/writable）
 * 主机那边     **Node 流**（QUIC 流是 EventEmitter + write/end）
 * ```
 *
 * 这两套不能直接 pipe —— 我第一版就直接 `pipe(a, b)` 了，
 * 而 `QuicStream` 没有 `getWriter()`，于是两个方向都在 catch 里
 * **悄无声息地失败**，症状是「连上了但没反应」。
 *
 * 所以这里显式写两个方向的搬运，各四行。
 */

/** 浏览器 → 主机。读完就关，**不留下半开的流**。 */
export async function pumpWebToNode(webReadable, nodeWritable, log = () => {}) {
  const reader = webReadable.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      // 背压：等这一次写落下去再读下一块
      await new Promise((resolve, reject) => {
        nodeWritable.write(value, (err) => (err ? reject(err) : resolve()))
      })
    }
    nodeWritable.end()
  } catch (e) {
    // 任何一边断了，另一边也该断 —— 留一条半开的流比断掉更糟
    log(`pumpWebToNode 断了（浏览器→主机）：${e?.message ?? e}`)
    try { nodeWritable.destroy?.() } catch { /* 已经没了 */ }
  }
}

/**
 * 主机 → 浏览器。同样：读完就关。
 *
 * ## 第一版在这里丢过事件
 *
 * 它每轮都 attach/detach 一次 'data'/'end' 监听器，然后 `await writer.write(...)`。
 * **而就在那个 await 的缝隙里，'end' 可以到达 —— 而当时没有任何监听器。**
 * 症状是：数据收到了，但流永远不结束，客户端一直等（然后是 30 秒空闲超时）。
 *
 * 所以改用 Node 流的**异步迭代**：它自己管好监听器的生命周期，
 * 不会在两次迭代之间留出空窗。
 */
export async function pumpNodeToWeb(nodeReadable, webWritable, log = () => {}) {
  const writer = webWritable.getWriter()
  let chunks = 0
  let bytes = 0
  try {
    for await (const chunk of nodeReadable) {
      chunks += 1
      const size = chunk.length ?? chunk.byteLength ?? 0
      bytes += size
      // **诊断**：每块大小都打（换算 27 块总字节对不对得上 6 个 head + body）
      log(`pumpNodeToWeb 块#${chunks}：${size}B（共${bytes}B）`)
      await writer.write(chunk)
      log(`pumpNodeToWeb 写完块#${chunks}`)
    }
    log(`pumpNodeToWeb 写完：${chunks}块 ${bytes}B`)
    await writer.close()
  } catch (e) {
    log(`pumpNodeToWeb 断了（${chunks}块后）：${e?.message ?? e}`)
    try { await writer.abort() } catch { /* 已经没了 */ }
  }
}
