import { test } from "node:test"
import assert from "node:assert/strict"

import { createCheckinKeeper } from "../src/checkin.mjs"
import { makeToken } from "./helpers.mjs"

const TOKEN = makeToken({ sub: "uuid-checkin" })
const AUTH = { access: TOKEN, uid: "uuid-checkin" }

function fakeClient({ status = 200 } = {}) {
  const calls = []
  return {
    calls,
    async chat(input) {
      calls.push(input)
      return { status }
    },
  }
}

test("同一天只签到一次；成功后不再发请求", async () => {
  const client = fakeClient()
  let times = 0
  const now = () => new Date(Date.UTC(2026, 11, 7, 1, 0, 0) + times * 60_000)
  const keeper = createCheckinKeeper({ client, logger: () => {}, now })
  keeper.kick(async () => AUTH)

  await keeper.tick()
  assert.equal(client.calls.length, 1)
  assert.equal(JSON.parse(client.calls[0].bodyText).model, "particle")

  times += 1
  const second = await keeper.tick()
  assert.equal(second.skipped, "already-signed")
  assert.equal(client.calls.length, 1)
})

test("跨天（UTC）后重新签到", async () => {
  const client = fakeClient()
  let nowValue = new Date(Date.UTC(2026, 11, 7, 12, 0, 0))
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => nowValue })
  keeper.kick(async () => AUTH)

  await keeper.tick()
  assert.equal(client.calls.length, 1)

  nowValue = new Date(Date.UTC(2026, 11, 8, 0, 5, 0))
  await keeper.tick()
  assert.equal(client.calls.length, 2)
})

test("签到请求带 relay 同款请求头与 session id", async () => {
  const client = fakeClient()
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => new Date(Date.UTC(2026, 11, 7)) })
  keeper.kick(async () => AUTH)

  await keeper.tick()
  const call = client.calls[0]
  assert.equal(call.headers["x-client-version"].length > 0, true)
  assert.equal(call.headers["x-ad-context"], "none")
  assert.match(call.headers["x-session-id"], /^magpie-/u)
  assert.equal(call.stream, false)
})

test("失败不标记签到，下一轮重试", async () => {
  const client = fakeClient({ status: 503 })
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => new Date(Date.UTC(2026, 11, 7)) })
  keeper.kick(async () => AUTH)

  const first = await keeper.tick()
  assert.equal(first.ok, false)
  assert.equal(client.calls.length, 1)

  await keeper.tick()
  assert.equal(client.calls.length, 2)
  assert.equal(keeper.status().signedDate, "")
})

test("未登录时跳过", async () => {
  const client = fakeClient()
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => new Date(Date.UTC(2026, 11, 7)) })
  keeper.kick(async () => ({}))

  const result = await keeper.tick()
  assert.equal(result.skipped, "not-signed-in")
  assert.equal(client.calls.length, 0)
})

test("models 先 kick（无 auth）后再 kick(getAuth)：补排首次试跑，不丢签到", async () => {
  const client = fakeClient()
  const keeper = createCheckinKeeper({
    client,
    logger: () => {},
    firstDelayMs: 20,
    now: () => new Date(Date.UTC(2026, 11, 7)),
  })
  keeper.kick() // models 钩子先到：还没有 auth
  keeper.kick(async () => AUTH) // loader 随后到：拿到 auth 后必须能补一次试跑
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(client.calls.length, 1)
})
