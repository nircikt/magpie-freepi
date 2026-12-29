import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { createCheckinKeeper } from "../src/checkin.mjs"
import { enterRequest, exitRequest, resetShared, loadSignedDate } from "../src/state.mjs"
import { makeToken } from "./helpers.mjs"

const TOKEN = makeToken({ sub: "uuid-checkin" })
const AUTH = { access: TOKEN, uid: "uuid-checkin" }

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "freepi-checkin-test-"))
}

beforeEach(() => {
  resetShared()
})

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
  const keeper = createCheckinKeeper({ client, logger: () => {}, now, stateDir: tempDir() })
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
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => nowValue, stateDir: tempDir() })
  keeper.kick(async () => AUTH)

  await keeper.tick()
  assert.equal(client.calls.length, 1)

  nowValue = new Date(Date.UTC(2026, 11, 8, 0, 5, 0))
  await keeper.tick()
  assert.equal(client.calls.length, 2)
})

test("签到请求带 relay 同款请求头与 session id", async () => {
  const client = fakeClient()
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => new Date(Date.UTC(2026, 11, 7)), stateDir: tempDir() })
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
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => new Date(Date.UTC(2026, 11, 7)), stateDir: tempDir() })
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
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => new Date(Date.UTC(2026, 11, 7)), stateDir: tempDir() })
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
    stateDir: tempDir(),
  })
  keeper.kick() // models 钩子先到：还没有 auth
  keeper.kick(async () => AUTH) // loader 随后到：拿到 auth 后必须能补一次试跑
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(client.calls.length, 1)
})

test("signedDate 落盘：跨冷启动（新实例读磁盘）同日不重复签", async () => {
  const dir = tempDir()
  const day = new Date(Date.UTC(2026, 11, 7))
  const a = createCheckinKeeper({ client: fakeClient(), logger: () => {}, now: () => day, stateDir: dir })
  a.kick(async () => AUTH)
  await a.tick()
  assert.equal(loadSignedDate(dir), "2026-12-07")

  // 模拟宿主冷启动：全新实例，同 stateDir
  const clientB = fakeClient()
  const b = createCheckinKeeper({ client: clientB, logger: () => {}, now: () => day, stateDir: dir })
  b.kick(async () => AUTH)
  const result = await b.tick()
  assert.equal(result.skipped, "already-signed")
  assert.equal(clientB.calls.length, 0)
})

test("relay 有在途请求时签到跳过（单并发不抢道）", async () => {
  const client = fakeClient()
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => new Date(Date.UTC(2026, 11, 7)), stateDir: tempDir() })
  keeper.kick(async () => AUTH)

  enterRequest() // 模拟用户对话在途
  const busy = await keeper.tick()
  assert.equal(busy.skipped, "busy")
  assert.equal(client.calls.length, 0)
  exitRequest()

  const ok = await keeper.tick()
  assert.equal(ok.ok, true)
  assert.equal(client.calls.length, 1)
})

test("getAuth 期间 relay 才插入在途：原子复查仍跳过（竞态窗口已消除）", async () => {
  const client = fakeClient()
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => new Date(Date.UTC(2026, 11, 7)), stateDir: tempDir() })
  // getAuth 的 await 期间才有 relay 请求进入（外层快检时还是 0）
  keeper.kick(async () => {
    enterRequest()
    return AUTH
  })
  const busy = await keeper.tick()
  assert.equal(busy.skipped, "busy")
  assert.equal(client.calls.length, 0)
  exitRequest()
})

test("多账号各自签到：后 kick 的 loader 不覆盖前一个账号", async () => {
  const client = fakeClient()
  const dir = tempDir()
  const day = new Date(Date.UTC(2026, 11, 7))
  const keeper = createCheckinKeeper({ client, logger: () => {}, now: () => day, stateDir: dir })
  const tokenA = makeToken({ sub: "uuid-checkin-a" })
  const tokenB = makeToken({ sub: "uuid-checkin-b" })
  keeper.kick(async () => ({ access: tokenA, uid: "uuid-checkin-a" }))
  keeper.kick(async () => ({ access: tokenB, uid: "uuid-checkin-b" }))

  const first = await keeper.tick()
  assert.equal(first.results.length, 2)
  assert.ok(first.results.every((r) => r.ok === true))
  assert.equal(client.calls.length, 2)
  assert.deepEqual(new Set(client.calls.map((c) => c.token)), new Set([tokenA, tokenB]))
  assert.equal(loadSignedDate(dir, "uuid-checkin-a"), "2026-12-07")
  assert.equal(loadSignedDate(dir, "uuid-checkin-b"), "2026-12-07")

  const second = await keeper.tick()
  assert.ok(second.results.every((r) => r.skipped === "already-signed"))
  assert.equal(client.calls.length, 2)
})

test("签到模型从目录首个免费模型动态选取，目录不可用回退 particle", async () => {
  const client = fakeClient()
  const catalogReader = { async read() { return { "hy4-flash": { id: "hy4-flash", free: true } } } }
  const keeper = createCheckinKeeper({
    client,
    catalogReader,
    logger: () => {},
    now: () => new Date(Date.UTC(2026, 11, 7)),
    stateDir: tempDir(),
  })
  keeper.kick(async () => AUTH)
  await keeper.tick()
  assert.equal(JSON.parse(client.calls[0].bodyText).model, "hy4-flash")
})

test("sharedCheckinKeeper 跨冷启动共享同一实例（定时器/去重只有一份），resetShared 后重建", async () => {
  const { sharedCheckinKeeper } = await import("../src/checkin.mjs")
  const first = sharedCheckinKeeper({ client: fakeClient(), logger: () => {} })
  const second = sharedCheckinKeeper({ client: fakeClient(), logger: () => {} })
  assert.equal(first, second)
  resetShared()
  const third = sharedCheckinKeeper({ client: fakeClient(), logger: () => {} })
  assert.notEqual(first, third)
})