import test, { afterEach, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createDshBar, installIdOf, loadInstallSecret, resetDshBars, DSH_CLIENT, DSH_VERSION } from "../src/dsh-bar.mjs"
import { createClient } from "../src/client.mjs"
import { createRelay } from "../src/relay.mjs"
import { json, makeToken } from "./helpers.mjs"

const JWT = makeToken({ sub: "225b3da0-718e-4c8b-8c6f-7bb276db403b", exp: 9_999_999_999 })
const CLAIM_URL = "https://api.freepi.ai/dsh/frame/claim"
const BEAT_URL = "https://api.freepi.ai/dsh/frame/beat"
const CHAT_URL = "https://api.freepi.ai/v1/chat/completions"

const HOME = mkdtempSync(join(tmpdir(), "freepi-dsh-test-"))
const getAuth = async () => ({ access: JWT })

beforeEach(() => resetDshBars())
afterEach(() => resetDshBars())

function mockFetch(overrides = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ href, init })
    if (overrides[href]) return overrides[href](init)
    if (href === CLAIM_URL) return json({ ok: true, handle: "tester" })
    if (href === BEAT_URL) return json({ good: true, present: true, beat_interval_ms: 60_000 })
    if (href === CHAT_URL) return json({ id: "cmpl-1", choices: [{ message: { content: "OK" } }] })
    return json({})
  }
  return { fetchImpl, calls }
}

test("loadInstallSecret 生成并复用官方格式的 fpi_ 安装密钥", () => {
  const base = mkdtempSync(join(tmpdir(), "freepi-install-"))
  try {
    const one = loadInstallSecret(base)
    const two = loadInstallSecret(base)
    assert.match(one, /^fpi_[A-Za-z0-9_-]{32,96}$/u)
    assert.equal(one, two)
    assert.equal(installIdOf(one).length, 32)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("loadInstallSecret 原子覆盖损坏的 freepi-install.json（不再 ENOENT 永久回退 DSH）", () => {
  const base = mkdtempSync(join(tmpdir(), "freepi-install-bad-"))
  try {
    const file = join(base, "freepi-install.json")
    writeFileSync(file, "{not-json")
    const secret = loadInstallSecret(base)
    assert.match(secret, /^fpi_[A-Za-z0-9_-]{32,96}$/u)
    assert.equal(loadInstallSecret(base), secret, "损坏文件被替换后应稳定复用新密钥")
    assert.equal(JSON.parse(readFileSync(file, "utf8")).secret, secret)
    // 非法的 secret 字段同样当成损坏处理
    writeFileSync(file, JSON.stringify({ secret: "too-short" }))
    const next = loadInstallSecret(base)
    assert.match(next, /^fpi_/u)
    assert.notEqual(next, "too-short")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("ensure 注册 claim 并启动 beat；60s 内跨实例复用同一心跳（只 claim 一次）", async () => {
  const mock = mockFetch()
  let clock = 1_000_000
  const now = () => clock
  const a = createDshBar({ fetchImpl: mock.fetchImpl, home: HOME, now, minBeatMs: 60_000 })
  const b = createDshBar({ fetchImpl: mock.fetchImpl, home: HOME, now, minBeatMs: 60_000 })
  const secret = await a.ensure({ getAuth })
  assert.match(secret, /^fpi_/u)
  assert.equal(mock.calls.filter((c) => c.href === CLAIM_URL).length, 1)
  assert.equal(mock.calls.filter((c) => c.href === BEAT_URL).length, 1)
  const beatBody = JSON.parse(mock.calls.find((c) => c.href === BEAT_URL).init.body)
  assert.equal(beatBody.visible, true)
  assert.equal(beatBody.v2, true)
  assert.equal(beatBody.webdriver, false)
  assert.equal(beatBody.install_id, installIdOf(secret))

  // 模拟宿主下一次冷启动：新实例 ensure 命中 60s 缓存，不再 claim/beat
  clock += 30_000
  assert.equal(await b.ensure({ getAuth }), secret)
  assert.equal(mock.calls.filter((c) => c.href === CLAIM_URL).length, 1)
  assert.equal(mock.calls.filter((c) => c.href === BEAT_URL).length, 1)
  assert.equal(b.status().running, true)

  // 60s 缓存过期后才重新 claim
  clock += 31_000
  await b.ensure({ getAuth })
  assert.equal(mock.calls.filter((c) => c.href === CLAIM_URL).length, 2)
  a.stop()
  assert.equal(b.status().running, false)
})

test("claim 失败后 30s 负缓存不打上游，force 可强制重试", async () => {
  let fail = true
  const mock = mockFetch({
    [CLAIM_URL]: () => (fail ? json({ message: "boom" }, 500) : json({ ok: true, handle: "tester" })),
  })
  let clock = 5_000
  const bar = createDshBar({ fetchImpl: mock.fetchImpl, home: HOME, now: () => clock, minBeatMs: 60_000 })
  await assert.rejects(bar.ensure({ getAuth }), /HTTP 500/u)
  const afterFirst = mock.calls.length
  await assert.rejects(bar.ensure({ getAuth }), /暂不可用/u)
  assert.equal(mock.calls.length, afterFirst, "负缓存期间不应再打上游")

  clock += 31_000
  fail = false
  const secret = await bar.ensure({ getAuth })
  assert.match(secret, /^fpi_/u)
  assert.ok(mock.calls.length > afterFirst)
  bar.stop()
})

test("心跳收到 401/unknown_install 自动重新 claim；reset 后定时器停止", async () => {
  let beats = 0
  const mock = mockFetch({
    [BEAT_URL]: () => {
      beats += 1
      if (beats === 2) return json({ code: "unknown_install" }, 401)
      return json({ good: true, beat_interval_ms: 10 })
    },
  })
  const bar = createDshBar({ fetchImpl: mock.fetchImpl, home: HOME, minBeatMs: 10 })
  const secret = await bar.ensure({ getAuth })
  assert.match(secret, /^fpi_/u)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.ok(mock.calls.filter((c) => c.href === CLAIM_URL).length >= 2, "心跳遇 401 应重新 claim")
  resetDshBars()
  const beatsAtStop = mock.calls.filter((c) => c.href === BEAT_URL).length
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(mock.calls.filter((c) => c.href === BEAT_URL).length, beatsAtStop, "reset 后心跳应停止")
})

test("relay 接入 dshBar 时用安装密钥发 chat，不再发 x-client-version", async () => {
  const mock = mockFetch()
  const client = createClient({ fetchImpl: mock.fetchImpl })
  const bar = createDshBar({ fetchImpl: mock.fetchImpl, home: HOME, minBeatMs: 60_000 })
  const relay = createRelay({ getAuth, client, dshBar: bar })
  const res = await relay(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: false }),
  })
  assert.equal(res.status, 200)
  const chat = mock.calls.find((c) => c.href === CHAT_URL)
  assert.ok(chat)
  assert.match(chat.init.headers.get("authorization"), /^Bearer fpi_/u)
  assert.equal(chat.init.headers.get("x-freepi-client"), DSH_CLIENT)
  assert.equal(chat.init.headers.get("x-freepi-client-version"), DSH_VERSION)
  assert.equal(chat.init.headers.get("x-client-version"), null)
})

test("DSH 身份 chat 401：回退 JWT 重发一次，不把有效账号标成过期", async () => {
  let chatCount = 0
  const mock = mockFetch({
    [CHAT_URL]: () => {
      chatCount += 1
      if (chatCount === 1) return json({ code: "unauthorized", message: "bad install" }, 401)
      return json({ id: "cmpl-2", choices: [{ message: { content: "OK" } }] })
    },
  })
  const client = createClient({ fetchImpl: mock.fetchImpl })
  const bar = createDshBar({ fetchImpl: mock.fetchImpl, home: HOME, minBeatMs: 60_000 })
  const relay = createRelay({ getAuth, client, dshBar: bar })
  const res = await relay(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "particle", messages: [] }),
  })
  assert.equal(res.status, 200)
  const chats = mock.calls.filter((c) => c.href === CHAT_URL)
  assert.equal(chats.length, 2)
  assert.match(chats[0].init.headers.get("authorization"), /^Bearer fpi_/u)
  assert.equal(chats[0].init.headers.get("x-freepi-client"), "dsh")
  assert.equal(chats[1].init.headers.get("authorization"), `Bearer ${JWT}`)
  assert.equal(chats[1].init.headers.get("x-freepi-client"), null)
  assert.equal(chats[1].init.headers.get("x-client-version"), "0.6.45")
})

test("DSH 与 JWT 都被 401：仍返回 session_expired（只回退一次）", async () => {
  const mock = mockFetch({
    [CHAT_URL]: () => json({ code: "unauthorized" }, 401),
  })
  const client = createClient({ fetchImpl: mock.fetchImpl })
  const bar = createDshBar({ fetchImpl: mock.fetchImpl, home: HOME, minBeatMs: 60_000 })
  const relay = createRelay({ getAuth, client, dshBar: bar })
  const res = await relay(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "particle", messages: [] }),
  })
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.error.code, "session_expired")
  assert.equal(body.error.type, "authentication_error")
  assert.equal(mock.calls.filter((c) => c.href === CHAT_URL).length, 2)
})