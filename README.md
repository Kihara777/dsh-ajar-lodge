# dsh-ajar-lodge

> 门口那间小屋 —— 中继。**它只让路，不判断。**

它横在两侧之间：既在林中（一间平凡的小屋），也在门内（门房）。
而它做的事只有一件 —— 把你渡过去，而**不问你是谁**。

共用约定在 [dsh-ajar-seam](https://github.com/Kihara777/dsh-ajar-seam)。

| 仓库 | 一句话 |
|---|---|
| [dsh-ajar-seam](https://github.com/Kihara777/dsh-ajar-seam) | 接缝 —— 唯一不属于任何一侧的那一个 |
| **dsh-ajar-lodge** | 门口那间小屋 —— 中继 |
| [dsh-ajar-hatch](https://github.com/Kihara777/dsh-ajar-hatch) | 从里面看的那个小口 —— 主机 |
| [dsh-ajar-clicker](https://github.com/Kihara777/dsh-ajar-clicker) | 你手里那个东西 —— 客户端 |

## 它做什么

```
301 跳转      浏览器跨域那一步的中间站
隧道转发      Noise 密文帧的搬运工
初始库        唯一那一点必须由它提供的东西
```

## 它不做什么

```
✗ 不验钥匙         「你是谁」由 hatch 判断
✗ 不存会话内容
✗ 不记谁连过谁
```

**它连握手参数都看不到。**

## 状态

**骨架期。** 旧的 `dsh-webauthn-server` 冻结不动，
迁过来的账记在 [seam 的 MIGRATION.md](https://github.com/Kihara777/dsh-ajar-seam/blob/main/docs/MIGRATION.md)。

## 许可

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

[MITNC-1.1](LICENSE)（MIT + No Capture License）
