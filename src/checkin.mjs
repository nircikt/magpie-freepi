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
// - 每个自然日（UTC，与 refill_at 对齐）每账号最多成功签到一次；signedDate 按 uid
//   落盘（magpie 配置目录 freepi-checkin.json），宿主冷启动跨请求也不重复签；
// - 失败按 intervalMs（默认 1 小时）重试，一天至多 ~24 次，不打扰正常对话；
// - 与用户对话共用 globalThis 并发闸门：relay 有在途请求时本轮跳过（单并发账号不抢道）；
// - 请求复用 relay 的头（x-session-id / x-client-version / x-ad-context / x-turn-id），
//   与正常对话同一条上游通道；并发冲突（429 concurrent）交给下一轮重试；
// - 定时器 unref，不阻塞宿主退出。

import { CLIENT_VERSION } from "./provider.mjs"
import { sessionIdOf, tokenOf, uidOf } from "./auth.mjs"
import { newTurnId } from "./ids.mjs"
import {
  effectiveClientVersion,
  enterRequest,
  exitRequest,
  loadSignedDate,
  requestInFlight,
  saveSignedDate,
  sharedMap,
} from "./state.mjs"

const CHECKIN_MODEL = "particle"

// 200 也可能是错误信封或空 completion（relay 自己就写明 new-api 栈常这么回流式请求）。
// 判定：无 error 信封，且 choices[0] 存在（签到只要有一次真实推理就算活跃）。
function isRealAnswer(text) {
  const body = String(text ?? "").trim()
  if (!body) return false
  let data
  try {
    data = JSON.parse(body)
  } catch {
    // 非 JSON（例如 SSE 片段）：出现 data: 帧且有 choices 也算真实回答
    return /(?:^|\n)data:\s*\{[^\n]*"choices"/u.test(body)
  }
  if (!data || typeof data !== "object") return false
  if (data.error) return false
  if (data.success === false) return false
  return Array.isArray(data.choices) && data.choices.length > 0
}

function todayUtc(now) {
  const d = now instanceof Date ? now : new Date(now)
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10)
}

export function createCheckinKeeper({
  client,
  catalogReader,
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
  // 多账号：每个 loader 闭包绑定一个账号的 getAuth，逐个签到，不再覆盖成"最后一个账号"。
  const loaders = new Set()
  const signedByUid = new Map()
  const inflightByUid = new Map()
  let lastUid = ""
  let lastFailure = ""
  let attempts = 0

  function signedDateOf(id) {
    const mine = signedByUid.get(id || "")
    if (mine) return mine
    // uid 未知时退回磁盘上的全局日期，仅用于避免重复打上游
    return id ? "" : loadSignedDate(stateDir, "")
  }

  async function checkinModel(auth) {
    if (!catalogReader) return CHECKIN_MODEL
    try {
      const models = await catalogReader.read(auth)
      const firstFree = models && Object.values(models).find((m) => m?.free === true)
      if (firstFree?.id) return firstFree.id
    } catch {
      // 目录拉取失败：用静态兜底模型
    }
    return CHECKIN_MODEL
  }

  async function tickOne(auth) {
    const day = todayUtc(now())
    if (!day) return { skipped: "no-date" }
    const token = tokenOf(auth)
    if (!token) return { skipped: "not-signed-in" }

    const uid = uidOf(auth, token) || ""
    const key = uid || token
    lastUid = uid
    const diskDate = loadSignedDate(stateDir, uid)
    if (diskDate) signedByUid.set(key, diskDate)
    if (signedDateOf(key) === day) return { skipped: "already-signed" }
    if (inflightByUid.has(key)) return inflightByUid.get(key)
    if (requestInFlight()) return { skipped: "busy" }

    attempts += 1
    const task = (async () => {
      // 检查与登记之间不留 await（单线程下原子），消除 getAuth 期间 relay 插入的竞态窗口。
      if (requestInFlight()) return { skipped: "busy" }
      enterRequest()
      try {
        const model = await checkinModel(auth)
        const bodyText = JSON.stringify({
          model,
          messages: [{ role: "user", content: "." }],
          max_tokens: 1,
        })
        const res = await client.chat({
          token,
          bodyText,
          stream: false,
          timeout: 30_000,
          headers: {
            "x-session-id": sessionIdOf(auth, token),
            "x-client-version": effectiveClientVersion(CLIENT_VERSION),
            "x-ad-context": "none",
            "x-turn-id": newTurnId(),
          },
        })
        // R19-B1：只看 status 会把「200 + 错误信封 / 空 completion」当成功并落盘，
        // 当天彻底不再重试，streak 与回访奖励静默丢失。必须读 body 再判定。
        // 同时把 body 读完，释放单并发账号的连接（原写法把连接占到期 30s 超时）。
        const text = res.status === 200 && typeof res?.text === "function"
          ? await res.text().catch(() => "")
          : ""
        if (res.status === 200 && (typeof res?.text !== "function" || isRealAnswer(text))) {
          signedByUid.set(key, day)
          saveSignedDate(stateDir, uid, day)
          lastFailure = ""
          log(`每日签到完成（${day}，尝试 ${attempts} 次）`)
          return { ok: true, day }
        }
        lastFailure = res.status === 200 ? "上游回 200 但正文不是有效回答" : `HTTP ${res.status}`
        log(`每日签到未完成（${lastFailure}），稍后重试`, "warn")
        return { ok: false, status: res.status }
      } catch (error) {
        lastFailure = String(error?.message ?? error)
        log(`每日签到请求失败：${lastFailure}，稍后重试`, "warn")
        return { ok: false, error: lastFailure }
      } finally {
        exitRequest()
        inflightByUid.delete(key)
      }
    })()
    inflightByUid.set(key, task)
    return task
  }

  async function tick() {
    if (loaders.size === 0) return { skipped: "no-auth-loader" }
    const results = []
    for (const loader of [...loaders]) {
      let auth
      try {
        auth = await loader()
      } catch {
        results.push({ skipped: "auth-error" })
        continue
      }
      results.push(await tickOne(auth))
    }
    return results.length === 1 ? results[0] : { results }
  }

  function kick(loader) {
    if (typeof loader === "function") loaders.add(loader)
    if (!timer) {
      timer = setInterval(() => {
        tick().catch(() => {})
      }, intervalMs)
      if (typeof timer.unref === "function") timer.unref()
    }
    // 每次 kick 都补一次短延迟试跑：models 钩子常先于 loader 调用，
    // 若首次 tick 时还没有 getAuth 会 skip；loader 的 kick 必须能重新安排，
    // 否则要等一整个 intervalMs 才签到。
    if (!firstTimer) {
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
    status: () => ({ signedDate: signedDateOf(lastUid), uid: lastUid, accounts: Object.fromEntries(signedByUid), lastFailure, attempts }),
  }
}

// 宿主每请求冷启动插件实例：签到器必须跨实例共享（同一份 loaders / 定时器 / inflight 去重），
// 否则每次冷启动都会新增一条 hourly setInterval + 10s 首跑，跨实例还可能双签撞 429。
export function sharedCheckinKeeper(options = {}) {
  const slot = sharedMap("checkinKeeper")
  if (!slot.keeper) slot.keeper = createCheckinKeeper(options)
  return slot.keeper
}
