import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"

import { buildUsage, createUsageReader, toIso } from "../src/usage.mjs"
import { resetShared } from "../src/state.mjs"

beforeEach(() => resetShared())

const ME = {
  user_id: "uuid-1234",
  handle: "999AAAXXX",
  tier: "young",
  allowance_credits: 15_000,
  remaining_credits_today: 14_989,
  remaining_usd_today: 1.124,
  refill_at: "2026-11-13T00:00:00.000Z",
}

test("今日额度：used / amount / limit / display / resetsAt 都对", () => {
  const usage = buildUsage({
    auth: { accountId: "999AAAXXX" },
    me: ME,
  })

  assert.equal(usage.windows.length, 1)
  const quota = usage.windows[0]
  assert.equal(quota.name, "今日额度")
  assert.ok(Math.abs(quota.used - (11 / 15_000) * 100) < 1e-9)
  assert.equal(quota.amount, 11)
  assert.equal(quota.limit, 15_000)
  assert.equal(quota.unit, "积分")
  assert.equal(quota.balance, undefined)
  assert.equal(quota.display, "14,989 / 15,000 积分")
  assert.equal(quota.resetsAt, "2026-11-13T00:00:00.000Z")
  assert.equal(quota.aside, undefined)
  assert.equal(usage.user, "999AAAXXX")
  assert.equal(usage.plan, "young")
})

test("额度耗尽：used 给 100，不把耗尽账号排到队首", () => {
  const usage = buildUsage({
    me: { allowance_credits: 15_000, remaining_credits_today: 0 },
  })
  assert.equal(usage.windows[0].used, 100)
  assert.equal(usage.windows[0].amount, 15_000)
})

test("上限未知但有剩余：只给钱包窗口，不伪造 used", () => {
  const some = buildUsage({ me: { remaining_credits_today: 500 } })
  const window = some.windows[0]
  assert.equal(window.name, "今日额度")
  assert.equal(window.balance, 500)
  assert.equal(window.unit, "积分")
  assert.equal(window.display, "500 积分（上限未知）")
  assert.equal(window.used, undefined)
  assert.equal(window.amount, undefined)
  assert.equal(window.limit, undefined)
  assert.equal(window.aside, undefined)

  const zero = buildUsage({ me: { remaining_credits_today: 0 } })
  assert.equal(zero.windows[0].balance, 0)
  assert.equal(zero.windows[0].used, undefined)

  const zeroAllowance = buildUsage({ me: { allowance_credits: 0, remaining_credits_today: 7 } })
  assert.equal(zeroAllowance.windows[0].balance, 7)
  assert.equal(zeroAllowance.windows[0].used, undefined)
})

test("限额与剩余都未知：不画任何窗口", () => {
  for (const me of [undefined, {}, { allowance_credits: null, remaining_credits_today: null }]) {
    const usage = buildUsage({ me })
    assert.deepEqual(usage.windows, [], JSON.stringify(me))
  }

  const withUser = buildUsage({ auth: { accountId: "999AAAXXX" }, me: { handle: "999AAAXXX", tier: "young" } })
  assert.deepEqual(withUser.windows, [])
  assert.equal(withUser.user, "999AAAXXX")
  assert.equal(withUser.plan, "young")
})

test("只有给了 used 的窗口参与路由", () => {
  const full = buildUsage({ me: ME })
  assert.ok(Number.isFinite(full.windows[0].used))

  const wallet = buildUsage({ me: { remaining_credits_today: 42 } })
  assert.equal(wallet.windows[0].used, undefined)
  assert.equal(wallet.windows[0].aside, undefined)
})

test("refill_at 解析不了就不写 resetsAt，绝不把原样字符串塞进去", () => {
  const usage = buildUsage({ me: { allowance_credits: 10, remaining_credits_today: 5, refill_at: "not a date" } })
  assert.equal(usage.windows[0].resetsAt, undefined)
  const wallet = buildUsage({ me: { remaining_credits_today: 5, refill_at: "not a date" } })
  assert.equal(wallet.windows[0].resetsAt, undefined)
  assert.equal(toIso("2026-11-13T00:00:00.000Z"), "2026-11-13T00:00:00.000Z")
  assert.equal(toIso(1_764_000_000), new Date(1_764_000_000_000).toISOString())
})

test("钱包窗口也带 resetsAt", () => {
  const wallet = buildUsage({ me: { remaining_credits_today: 5, refill_at: "2026-11-13T00:00:00.000Z" } })
  assert.equal(wallet.windows[0].resetsAt, "2026-11-13T00:00:00.000Z")
})

test("新增钱包：bonus/premium/USD 只给 balance 不参与路由", () => {
  const usage = buildUsage({
    me: {
      allowance_credits: 4000,
      remaining_credits_today: 4000,
      bonus_credits: 2000,
      bonus_wallet_credits: 2000,
      premium_credits: 12.5,
      remaining_usd_today: 0.6,
      cap_usd_today: 0.4,
    },
  })
  const names = usage.windows.map((w) => w.name)
  assert.deepEqual(names, ["今日额度", "奖励钱包", "Premium 积分", "今日 USD 额度"])
  const bonus = usage.windows[1]
  assert.equal(bonus.balance, 2000)
  assert.equal(bonus.used, undefined)
  const usd = usage.windows[3]
  assert.equal(usd.balance, 0.6)
  assert.equal(usd.used, undefined)
  assert.equal(usd.unit, "USD")
})

test("Premium 为 0 时不显示该行（避免恒 0 占位）", () => {
  const usage = buildUsage({ me: { remaining_credits_today: 5, premium_credits: 0, bonus_credits: 2000 } })
  const names = usage.windows.map((w) => w.name)
  assert.deepEqual(names, ["今日额度", "奖励钱包"])
})

test("只有 remaining_usd 没有 cap 时不画 USD 窗口（避免误路由）", () => {
  const usage = buildUsage({ me: { remaining_credits_today: 5, remaining_usd_today: 1.124 } })
  assert.equal(usage.windows.length, 1)
})

test("visible_allowance=false 时今日额度只显示剩余（used 仍参与路由）", () => {
  const usage = buildUsage({ me: { allowance_credits: 4000, remaining_credits_today: 3000, visible_allowance: false } })
  const quota = usage.windows[0]
  assert.equal(quota.display, "3,000 积分")
  assert.equal(quota.used, 25)
  assert.equal(quota.limit, 4000)
})

test("/me 非 401 失败写负缓存，不再抛 ReferenceError，也不每次重打", async () => {
  let calls = 0
  let clock = 100_000
  const client = {
    async me() {
      calls += 1
      return { status: 503, text: '{"code":"upstream_busy"}', data: { code: "upstream_busy" } }
    },
  }
  const reader = createUsageReader({ client, failTtlMs: 5_000, now: () => clock })
  const first = await reader.read({ access: "tok-fail" })
  assert.deepEqual(first.windows, [])
  assert.match(first.error, /503/u)
  assert.equal(calls, 1)

  clock += 4_000
  await reader.read({ access: "tok-fail" })
  assert.equal(calls, 1, "负缓存内不重打 /me")

  clock += 2_000
  await reader.read({ access: "tok-fail" })
  assert.equal(calls, 2, "负缓存到期后重试")
})

test("/me 403 保留凭据（signIn: kept），不标 expired", async () => {
  const client = {
    async me() {
      return { status: 403, text: '{"code":"forbidden"}', data: { code: "forbidden" } }
    },
  }
  const reader = createUsageReader({ client })
  const result = await reader.read({ access: "tok-403" })
  assert.equal(result.signIn, "kept")
  assert.deepEqual(result.windows, [])
})
