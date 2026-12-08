/**
 * 已连上来的主机 —— **一张表，两个动作。**
 *
 * ```
 * 登记    hatch 连上来时说"我是谁"
 * 取用    有人要连它时把 session 交出去
 * ```
 *
 * ## 它不存什么
 *
 * ```
 * ✗ 不存凭据     「你是谁」由 hatch 自己验
 * ✗ 不存内容     帧是不透明字节
 * ✗ 不存历史      谁连过谁,不知道也不需要知道
 * ```
 *
 * **它存的是「此刻谁在线」** —— 那是一份随时会变的状态，不是记录。
 */
export class HostRegistry {
  /** hostId → { session, publicKey, since, connections } */
  #hosts = new Map()

  /** 一台主机连上来了。**同一 hostId 会被覆盖** —— 重连就是换一条连接。 */
  register(hostId, { session, publicKey }) {
    const existing = this.#hosts.get(hostId)
    if (existing !== undefined && existing.session !== session) {
      // **旧连接不主动断** —— 那条上可能还有人在用。
      // 它断开时会自己从表里消失,由 `forget` 判定「还是不是当前这条」。
      existing.replaced = true
    }
    const entry = {
      session,
      publicKey,
      since: Date.now(),
      connections: new Set(),
      replaced: false,
    }
    this.#hosts.set(hostId, entry)
    return entry
  }

  /**
   * 一台主机的连接断了。
   *
   * **只有「当前这条」才删** —— 否则一次旧连接断开会把新连接也带走。
   */
  forget(hostId, session) {
    const entry = this.#hosts.get(hostId)
    if (entry === undefined) return false
    if (entry.session !== session) return false
    this.#hosts.delete(hostId)
    return true
  }

  get(hostId) {
    return this.#hosts.get(hostId)
  }

  has(hostId) {
    return this.#hosts.has(hostId)
  }

  /**
   * **按公钥找主机。**
   *
   * 客户端带走的是主机公钥（`boot.html?host=…`），不是名字 —— 因为名字
   * 谁都能报同一个，而公钥是它**本来就拿来握手的那一把**，可以验证。
   *
   * 返回 `null` 表示「这台不在线」—— 那是客户端要看到的那条错误，
   * 而不是「随便挑一台在线的」。
   */
  findByPublicKey(publicKey) {
    if (typeof publicKey !== 'string' || publicKey === '') return null
    for (const [hostId, e] of this.#hosts) {
      if (e.publicKey === publicKey) return { hostId, entry: e }
    }
    return null
  }

  /** 在线的主机 —— **不返回 session**，只给名字与时间。 */
  list() {
    return [...this.#hosts.entries()].map(([hostId, e]) => ({
      hostId,
      since: e.since,
      connections: e.connections.size,
      publicKey: e.publicKey,
    }))
  }

  get size() { return this.#hosts.size }
}
