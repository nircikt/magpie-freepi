import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { completeLogin, isApiKeyToken, isJwtToken } from "../src/auth.mjs"
import { createClient } from "../src/client.mjs"
import { resolveBrowserLogin } from "../src/browser-login.mjs"
import { json, makeToken } from "./helpers.mjs"

// 测试用临时 DSH_HOME：别读写真实 ~/.dsh/freepi-install.json
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), "freepi-dsh-inference-"))

const API_KEY = `fp_${"a".repeat(40)}`
const BAD_KEY = `fp_${"b".repeat(40)}`
const JWT = makeToken({ sub: "225b3da0-718e-4c8b-8c6f-7bb276db403b", exp: 9_999_999_999 })
const INFERENCE_MODELS = "https://inference.freepi.ai/v1/models"
const INFERENCE_CHAT = "https://inference.freepi.ai/v1/chat/completions"
const API_CHAT = "https://api.freepi.ai/v1/chat/completions"

function mockFetch(overrides = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ href, init })
    if (overrides[href]) return overrides[href](init)
    if (href === INFERENCE_MODELS) return json({ object: "list", data: [{ id: "deepseek-v4.1-flash" }] })
    if (href === INFERENCE_CHAT) return json({ id: "cmpl-1", choices: [{ message: { content: "OK" } }] })
    return json({})
  }
  return { fetchImpl, calls }
}

test("isJwtToken / isApiKeyToken 区分 CLI JWT 与 Inference API key", () => {
  assert.equal(isJwtToken(JWT), true)
  assert.equal(isApiKeyToken(JWT), false)
  assert.equal(isJwtToken(API_KEY), false)
  assert.equal(isApiKeyToken(API_KEY), true)
  assert.equal(isApiKeyToken("v1.protect.dummy"), false)
})

test("completeLogin 用 /v1/models 验活 API key，401 指向 dashboard/api", async () => {
  const okFetch = mockFetch()
  const ok = await completeLogin(API_KEY, { client: createClient({ fetchImpl: okFetch.fetchImpl }) })
  assert.equal(ok.type, "success")
  assert.equal(ok.access, API_KEY)
  assert.equal(ok.metadata.mode, "api_key")
  assert.ok(okFetch.calls.some((c) => c.href === INFERENCE_MODELS))

  const badFetch = mockFetch({ [INFERENCE_MODELS]: () => json({ code: "unauthorized", message: "Invalid API key" }, 401) })
  await assert.rejects(
    () => completeLogin(BAD_KEY, { client: createClient({ fetchImpl: badFetch.fetchImpl }) }),
    (error) => error.code === "session_expired" && /dashboard\/api/u.test(error.message),
  )
})

test("API key 模式 relay 直连 inference.freepi.ai，不发送 CLI 专有头", async () => {
  const { FreePiPlugin } = await import("../index.mjs")
  const mock = mockFetch()
  const plugin = await FreePiPlugin({}, { fetch: mock.fetchImpl, sleepImpl: async () => {} })
  const loader = await plugin.auth.loader(async () => ({ access: API_KEY, metadata: { mode: "api_key" } }))
  assert.equal(loader.baseURL, "https://inference.freepi.ai/v1")

  const res = await loader.fetch(INFERENCE_CHAT, {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 200)
  const call = mock.calls.find((c) => c.href === INFERENCE_CHAT)
  assert.ok(call)
  assert.equal(call.init.headers.get("authorization"), `Bearer ${API_KEY}`)
  assert.equal(call.init.headers.get("x-client-version"), null)
  assert.equal(mock.calls.some((c) => c.href === API_CHAT), false)
})

test("API key 模式 stream:true 返回原始 Response 且不缓冲（上游未结束时首块就到）", async () => {
  const { FreePiPlugin } = await import("../index.mjs")
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const mock = mockFetch({
    [INFERENCE_CHAT]: () => new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"A"}}]}\n\n'))
        await gate
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
        controller.close()
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }),
  })
  const plugin = await FreePiPlugin({}, { fetch: mock.fetchImpl, sleepImpl: async () => {} })
  const loader = await plugin.auth.loader(async () => ({ access: API_KEY, metadata: { mode: "api_key" } }))

  const fetchPromise = loader.fetch(INFERENCE_CHAT, {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: true }),
  })
  const res = await Promise.race([
    fetchPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("响应被整段缓冲，上游未结束前没有返回")), 400)),
  ])
  assert.ok(res instanceof Response, "流式成功路径必须返回原始 Response")
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /event-stream/u)

  const reader = res.body.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /delta/u, "上游还没结束时就能读到首块")
  release()
  let rest = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    rest += new TextDecoder().decode(value, { stream: true })
  }
  assert.match(rest, /\[DONE\]/u)
})

test("resolveBrowserLogin 优先读取环境变量中的 API key 并用 /v1/models 验活", async () => {
  const mock = mockFetch()
  const previous = process.env.FREEPI_API_KEY
  process.env.FREEPI_API_KEY = API_KEY
  try {
    const found = await resolveBrowserLogin({
      client: createClient({ fetchImpl: mock.fetchImpl }),
      roots: [],
      env: { ...process.env, FREEPI_API_KEY: API_KEY },
      home: "",
    })
    assert.equal(found.kind, "token")
    assert.equal(found.mode, "api_key")
    assert.equal(found.token, API_KEY)
    assert.ok(mock.calls.some((c) => c.href === INFERENCE_MODELS))
  } finally {
    if (previous === undefined) delete process.env.FREEPI_API_KEY
    else process.env.FREEPI_API_KEY = previous
  }
})

test("JWT 模式 426 unofficial client 是灰度节点：自动重试换节点，仍全拒才给指引", async () => {
  const { FreePiPlugin } = await import("../index.mjs")
  const mock = mockFetch({
    [API_CHAT]: () => json({
      code: "upgrade_required",
      message: "You are using an unofficial Freepi client, which is not supported.",
    }, 426),
  })
  const previous = process.env.FREEPI_API_KEY
  delete process.env.FREEPI_API_KEY
  try {
    const plugin = await FreePiPlugin({}, { fetch: mock.fetchImpl, sleepImpl: async () => {} })
    const loader = await plugin.auth.loader(async () => ({ access: JWT }))
    const res = await loader.fetch(API_CHAT, {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(res.status, 503)
    assert.equal(mock.calls.filter((c) => c.href === API_CHAT).length, 5)
    assert.equal(res.headers.get("retry-after"), "60")
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    const body = await res.json()
    assert.match(body.error.message, /dashboard\/api/u)
  } finally {
    if (previous === undefined) delete process.env.FREEPI_API_KEY
    else process.env.FREEPI_API_KEY = previous
  }
})

test("JWT 模式 426 unofficial client 后重试成功即返回结果", async () => {
  const { FreePiPlugin } = await import("../index.mjs")
  let n = 0
  const mock = mockFetch({
    [API_CHAT]: () => (++n === 1
      ? json({ code: "upgrade_required", message: "You are using an unofficial Freepi client" }, 426)
      : json({ id: "cmpl-ok", choices: [{ message: { content: "OK" } }] }, 200)),
  })
  const previous = process.env.FREEPI_API_KEY
  delete process.env.FREEPI_API_KEY
  try {
    const plugin = await FreePiPlugin({}, { fetch: mock.fetchImpl, sleepImpl: async () => {} })
    const loader = await plugin.auth.loader(async () => ({ access: JWT }))
    const res = await loader.fetch(API_CHAT, {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(res.status, 200)
    assert.equal(mock.calls.filter((c) => c.href === API_CHAT).length, 2)
    assert.equal((await res.json()).choices[0].message.content, "OK")
  } finally {
    if (previous === undefined) delete process.env.FREEPI_API_KEY
    else process.env.FREEPI_API_KEY = previous
  }
})

test("JWT 模式撞到 unofficial client 503 时改用 FREEPI_API_KEY 走 Inference API", async () => {
  const { FreePiPlugin } = await import("../index.mjs")
  const mock = mockFetch({
    [API_CHAT]: () => json({
      code: "upstream_error",
      message: "You are using an unofficial Freepi client, which is not supported.",
    }, 503),
  })
  const previous = process.env.FREEPI_API_KEY
  process.env.FREEPI_API_KEY = API_KEY
  try {
    const plugin = await FreePiPlugin({}, { fetch: mock.fetchImpl, sleepImpl: async () => {} })
    const loader = await plugin.auth.loader(async () => ({ access: JWT }))
    const res = await loader.fetch(API_CHAT, {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.choices[0].message.content, "OK")
    assert.ok(mock.calls.some((c) => c.href === INFERENCE_CHAT))
  } finally {
    if (previous === undefined) delete process.env.FREEPI_API_KEY
    else process.env.FREEPI_API_KEY = previous
  }
})

