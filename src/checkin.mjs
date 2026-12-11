// 每日签到保活
//
// free-pi 没有显式的签到端点：`/me` 与 `/me/stats` 只返回 `streak`（连续天数、
// 下个里程碑奖励）和 `return_bonus`（明日回访奖励）状态，发放完全由上游按
// 「每日活跃」自动判定。CLI 也只展示、不领取。
//
// 因此「签到」= 每天至少发生一次成功请求。免费模型（particle 等 Free Unlimited）
// 实测不扣积分（4000 → 4000，request_count_today +1），所以本模块每天用一个
// 免费模型发一条最小请求，保证 streak 连续、回访奖励不被漏掉。
//
// 约束：
// - 每个自然日（UTC，与 refill_at 对齐）最多成功签到一次；signedDate 落盘
//   （magpie 配置目录 freepi-checkin.json），宿主冷启动跨请求也不重复签；
// - 失败按 intervalMs（默认 1 小时��重试，一天至多 ~24 次，不打扰正常对话；
// - 与用户对话共用 globalThis 并发闸门：relay 有在途请求时本轮跳过（单并发账号不抢道）；
// - 请求复用 relay 的头（x-session-id / x-client-version / x-ad-context / x-turn-id），
//   与正常对话同一条上游通道；并发冲突（429 concurrent）交给下一轮重试；
// - 定时器 unref，不阻塞宿主退出。

import { CLIENT_VERSION } from "./provider.mjs"
import { sessionIdOf, tokenOf } from "./auth.mjs"
import {
  effectiveClientVersion,
  enterRequest,
  exitRequest,
  loadSignedDate,
  requestInFlight,
  saveSignedDate,
} from "./state.mjs"

const CHECKIN_MODEL = "particle"

function newTurnId() {
  try {
    return crypto.randomUUID()
  } catch {
    return `turn-${Date.now()}`
  }
}

function todayUtc(now) {
  const d = now instanceof Date ? now : new Date(now)
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10)
}

export function createCheckinKeeper({
  client,
  logger,
  intervalMs = 60 * 60_000,
  firstDelayMs = 10_000,
  now = () => new Date(),
  stateDir,
} = {}) {
  if (!client) throw new Error("createCheckinKeeper 需要 client")

  const log = (message, level = "info") => {
    try {
      logger?.({ service: "freepi-checkin", level, message })
    } catch {
      // 没有日志通道就算了
    }
  }

  let timer = null
  let firstTimer = null
  let getAuth = null
  let signedDate = loadSignedDate(stateDir)
  let lastFailure = ""
  let attempts = 0
  let inFlight = null

  async function tick() {
    if (!getAuth) return { skipped: "no-auth-loader" }
    const day = todayUtc(now())
    if (!day) return { skipped: "no-date" }
    // 跨实例/跨冷启动去重：磁盘上别的实例签过 today 就直接跳过。
    const diskDate = loadSignedDate(stateDir)
    if (diskDate && diskDate >= signedDate) signedDate = diskDate
    if (signedDate === day) return { skipped: "already-signed" }
    if (inFlight) return inFlight
    if (requestInFlight()) return { skipped: "busy" }

    let auth
    try {
      auth = await getAuth()
    } catch {
      return { skipped: "auth-error" }
    }
    const token = tokenOf(auth)
    if (!token) return { skipped: "not-signed-in" }

    attempts += 1
    const bodyText = JSON.stringify({
      model: CHECKIN_MODEL,
      messages: [{ role: "user", content: "." }],
      max_tokens: 1,
    })

    inFlight = (async () => {
      // 检查与登记之间不留 await（单线程下原子），消除 getAuth 期间 relay 插入的竞态窗口。
      if (requestInFlight()) return { skipped: "busy" }
      enterRequest()
      try {
        const res = await client.chat({
          token,
          bodyText,
          stream: false,
          timeout: 30_000,
          headers: {
            "x-session-id": sessionIdOf(auth),
            "x-client-version": effectiveClientVersion(CLIENT_VERSION),
            "x-ad-context": "none",
            "x-turn-id": newTurnId(),
          },
        })
        if (res.status === 200) {
          signedDate = day
          saveSignedDate(stateDir, day)
          lastFailure = ""
          log(`每日签到完成（${day}，尝试 ${attempts} 次）`)
          return { ok: true, day }
        }
        lastFailure = `HTTP ${res.status}`
        log(`每日签到未完成（${lastFailure}），稍后重试`, "warn")
        return { ok: false, status: res.status }
      } catch (error) {
        lastFailure = String(error?.message ?? error)
        log(`每日签到请求失败：${lastFailure}，稍后重试`, "warn")
        return { ok: false, error: lastFailure }
      } finally {
        exitRequest()
        inFlight = null
      }
    })()
    return inFlight
  }

  function kick(loader) {
    if (typeof loader === "function") getAuth = loader
    if (!timer) {
      timer = setInterval(() => {
        tick().catch(() => {})
      }, intervalMs)
      if (typeof timer.unref === "function") timer.unref()
    }
    // 每次 kick 都补一次短延迟试跑：models 钩子常先于 loader 调用，
    // 若首次 tick 时还没有 getAuth 会 skip；loader 的 kick 必须能重新安排，
    // 否则要等一整个 intervalMs 才签到。
    if (signedDate !== todayUtc(now()) && !firstTimer) {
      firstTimer = setTimeout(() => {
        firstTimer = null
        tick().catch(() => {})
      }, firstDelayMs)
      if (typeof firstTimer.unref === "function") firstTimer.unref()
    }
  }

  return {
    kick,
    tick,
    status: () => ({ signedDate, lastFailure, attempts }),
  }
}