import { ME_TTL_MS } from "./provider.mjs"
import { ApiError, CODES, detailOf, upstreamFailure } from "./errors.mjs"
import { tokenOf } from "./auth.mjs"
import { sharedMap } from "./state.mjs"

function finite(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "string" && value.trim()) {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

function fmt(value) {
  return Number.isFinite(value) ? value.toLocaleString("en-US") : "—"
}

export function toIso(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  if (typeof value === "string" && value.trim()) {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  return undefined
}

export function buildUsage({ auth, me } = {}) {
  const windows = []

  const allowance = finite(me?.allowance_credits)
  const remaining = finite(me?.remaining_credits_today)

  let quota
  if (allowance !== undefined && allowance > 0 && remaining !== undefined) {
    const amount = Math.max(0, allowance - remaining)
    quota = {
      name: "今日额度",
      used: (amount / allowance) * 100,
      amount,
      limit: allowance,
      unit: "积分",
      display: me?.visible_allowance === false
        ? `${fmt(remaining)} 积分`
        : `${fmt(remaining)} / ${fmt(allowance)} 积分`,
    }
  } else if (remaining !== undefined) {
    quota = {
      name: "今日额度",
      balance: remaining,
      unit: "积分",
      display: `${fmt(remaining)} 积分（上限未知）`,
    }
  }

  if (quota) {
    const resetsAt = toIso(me?.refill_at)
    if (resetsAt) quota.resetsAt = resetsAt
    windows.push(quota)
  }

  const streakDays = finite(me?.streak?.days)
  if (streakDays !== undefined) {
    const bits = [`已连续 ${streakDays} 天`]
    const milestone = finite(me?.streak?.next_milestone_day)
    const reward = finite(me?.streak?.next_reward_credits)
    if (milestone !== undefined && reward !== undefined) {
      bits.push(`第 ${milestone} 天得 ${fmt(reward)} 积分`)
    }
    if (me?.return_bonus?.credits_back === true) {
      bits.push("今日回访奖励已到账")
    }
    windows.push({
      name: "连续签到",
      balance: streakDays,
      unit: "天",
      display: bits.join(" · "),
    })
  }

  // 新增钱包（上游 /me 扩字段）：只给 balance 不参与路由排序，避免误排。
  const bonus = finite(me?.bonus_wallet_credits) ?? finite(me?.bonus_credits)
  if (bonus !== undefined && bonus > 0) {
    windows.push({
      name: "奖励钱包",
      balance: bonus,
      unit: "积分",
      display: `${fmt(bonus)} 积分（签到/回访奖励）`,
    })
  }

  const premium = finite(me?.premium_credits)
  if (premium !== undefined && premium > 0) {
    windows.push({
      name: "Premium 积分",
      balance: premium,
      unit: "积分",
      display: `${fmt(premium)} 积分`,
    })
  }

  const usdRemaining = finite(me?.remaining_usd_today)
  const usdCap = finite(me?.cap_usd_today)
  if (usdRemaining !== undefined && usdCap !== undefined) {
    windows.push({
      name: "今日 USD 额度",
      balance: usdRemaining,
      unit: "USD",
      display: `$${usdRemaining.toFixed(2)} / 上限 $${usdCap.toFixed(2)}`,
    })
  }

  return {
    ...(me?.handle ? { user: String(me.handle) } : auth?.accountId ? { user: String(auth.accountId) } : {}),
    ...(me?.tier ? { plan: String(me.tier) } : {}),
    windows,
  }
}

export function createUsageReader({ client, adKeeper, ttlMs = ME_TTL_MS, failTtlMs = 5_000, now = () => Date.now() } = {}) {
  if (!client) throw new Error("createUsageReader 需要 client")

  const cache = sharedMap("usageCache")
  const inflight = sharedMap("usageInflight")
  const MAX_ENTRIES = 64

  function prune() {
    // 缓存条目 TTL 一致，until 最早 = 最老写入项；失败负缓存（5s TTL）也优先淘汰。
    while (cache.size > MAX_ENTRIES) {
      const oldest = [...cache.entries()].sort((left, right) => left[1].until - right[1].until)[0]
      if (!oldest) break
      cache.delete(oldest[0])
    }
  }

  async function fetchMe(token) {
    const running = inflight.get(token)
    if (running) return running
    const task = (async () => {
      const res = await client.me(token)
      if (res.status === 401) {
        throw new ApiError(`登录已失效，请重新登录${detailOf(res)}`, { status: 401, code: CODES.sessionExpired })
      }
      // R19-B4：403 是账号审核/权益/地域这类「凭据有效但没权限」，不是登录失效。
      // 旧写法把 403 也当 401，signIn 会单向变 expired，一次 403 就把有效凭据标死。
      if (res.status === 403) {
        throw new ApiError(`free-pi 拒绝读取账号信息（403，账号状态/权益问题，凭据未失效）${detailOf(res)}`, {
          status: 403,
          code: "forbidden",
        })
      }
      if (res.status !== 200 || !res.data) {
        throw upstreamFailure("读取 free-pi 额度失败", res)
      }
      return res.data
    })().finally(() => inflight.delete(token))
    inflight.set(token, task)
    return task
  }

  async function read(auth) {
    prune()
    const token = tokenOf(auth)
    if (!token) return { error: "未登录", windows: [] }

    if (adKeeper) adKeeper.kick(auth)

    const hit = cache.get(token)
    if (hit && now() < hit.until) {
      if (hit.me) return buildUsage({ auth, me: hit.me })
      return { error: hit.error || "读取 free-pi 额度失败（短时间缓存）", windows: [] }
    }

    try {
      const me = await fetchMe(token)
      cache.set(token, { me, until: now() + ttlMs })
      prune()
      return buildUsage({ auth, me })
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        cache.delete(token)
        return { error: "登录已失效，请重新登录", signIn: "expired", windows: [] }
      }
      if (hit?.me) return buildUsage({ auth, me: hit.me })
      // R19-B15：失败写 5s 负缓存，避免宿主每次渲染卡片都重打 /me（实测 3 读 3 调用）。
      const forbidden = error instanceof ApiError && error.status === 403
      const message = String(error?.message ?? error)
      cache.set(token, { me: null, until: now() + failTtlMs, failed: true, error: message })
      return { error: message, windows: [], ...(forbidden ? { signIn: "kept" } : {}) }
    }
  }

  return { read }
}
