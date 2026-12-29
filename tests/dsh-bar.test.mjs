import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createDshBar, installIdOf, loadInstallSecret, DSH_CLIENT, DSH_VERSION } from "../src/dsh-bar.mjs"
import { createClient } from "../src/client.mjs"
import { createRelay } from "../src/relay.mjs"
import { json, makeToken } from "./helpers.mjs"

const JWT = makeToken({ sub: "225b3da0-718e-4c8b-8c6f-7bb276db403b", exp: 9_999_999_999 })
const CLAIM_URL = "https://api.freepi.ai/dsh/frame/claim"
const BEAT_URL = "https://api.freepi.ai/dsh/frame/beat"
const CHAT_URL = "https://api.freepi.ai/v1/chat/completions"

function mockFetch(overrides = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ href, init })
    if (overrides[href]) return overrides[href](init)
    if (href === CLAIM_URL) return json({ ok: true, handle: "tester" })
    if (href === BEAT_URL) return json({ good: true, present: true, beat_interval_ms: 3000 })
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

test("createDshBar.ensure 注册 claim 并启动 beat，chatHeaders 用官方 DSH 身份", async () => {
  const mock = mockFetch()
  const bar = createDshBar({ getAuth: async () => ({ access: JWT }), fetchImpl: mock.fetchImpl })
  try {
    const secret = await bar.ensure()
    assert.match(secret, /^fpi_/u)
    assert.ok(mock.calls.some((c) => c.href === CLAIM_URL))
    const beat = mock.calls.find((c) => c.href === BEAT_URL)
    assert.ok(beat)
    const beatBody = JSON.parse(beat.init.body)
    assert.equal(beatBody.visible, true)
    assert.equal(beatBody.v2, true)
    assert.equal(beatBody.webdriver, false)
    const h = bar.chatHeaders("sess-1")
    assert.equal(h["x-freepi-client"], DSH_CLIENT)
    assert.equal(h["x-freepi-client-version"], DSH_VERSION)
    assert.equal(h["x-session-id"], "sess-1")
  } finally {
    bar.stop()
  }
})

test("relay 接入 dshBar 时用安装密钥发 chat，不再发 x-client-version", async () => {
  const mock = mockFetch()
  const client = createClient({ fetchImpl: mock.fetchImpl })
  const bar = createDshBar({ getAuth: async () => ({ access: JWT }), fetchImpl: mock.fetchImpl })
  try {
    const relay = createRelay({ getAuth: async () => ({ access: JWT }), client, dshBar: bar })
    const res = await relay(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(res.status, 200)
    const chat = mock.calls.find((c) => c.href === CHAT_URL)
    assert.ok(chat)
    assert.match(chat.init.headers.get("authorization"), /^Bearer fpi_/u)
    assert.equal(chat.init.headers.get("x-freepi-client"), "dsh")
    assert.equal(chat.init.headers.get("x-client-version"), null)
  } finally {
    bar.stop()
  }
})
