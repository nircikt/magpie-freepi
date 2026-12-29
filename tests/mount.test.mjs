import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as pluginModule from "../index.mjs"
import { MODEL_DEFS } from "../src/provider.mjs"
import { resetShared } from "../src/state.mjs"
import { resetDshBars } from "../src/dsh-bar.mjs"
import { json, makeToken, sse } from "./helpers.mjs"
import { logRecord, profileWithStorage } from "./browser-fixture.mjs"

// 测试用临时 DSH_HOME：别读写真实 ~/.dsh/freepi-install.json
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), "freepi-dsh-mount-"))
beforeEach(() => {
  resetShared()
  resetDshBars()
})

const TOKEN = makeToken({ sub: "uuid-mount" })

function fetchMock(overrides = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ href, init })
    if (overrides[href]) return overrides[href](init)
    if (href.endsWith("/me")) {
      return json({
        user_id: "uuid-mount",
        handle: "999AAAXXX",
        tier: "young",
        allowance_credits: 100,
        remaining_credits_today: 50,
        refill_at: "2026-11-13T00:00:00.000Z",
      })
    }
    if (href.includes("/ads/next")) return json({ ad_id: "ad-1", click_token: "ct-1" })
    if (href.includes("/ads/impression")) return json({ ok: true })
    if (href.endsWith("/v1/chat/completions")) return sse("data: {}\n\n")
    return json({})
  }
  return { fetchImpl, calls }
}

test("入口只导出一个函数（多导一个会被当成第二个插件）", () => {
  const exportedFunctions = Object.entries(pluginModule).filter(([, value]) => typeof value === "function")
  assert.deepEqual(exportedFunctions.map(([name]) => name), ["FreePiPlugin"])
})

test("config 钩子提供 provider 与完整静态模型表；用户已配置时不覆盖", async () => {
  const plugin = await pluginModule.FreePiPlugin({}, { fetch: fetchMock().fetchImpl })

  const cfg = {}
  await plugin.config(cfg)
  const provider = cfg.provider.freepi
  assert.equal(provider.name, "FreePi")
  assert.equal(provider.npm, "@ai-sdk/openai-compatible")
  assert.equal(provider.api, "https://api.freepi.ai/v1")
  assert.equal(provider.searches, false)
  assert.equal(Object.keys(provider.models).length, MODEL_DEFS.length)

  const custom = { provider: { freepi: { name: "自定义", models: { x: { id: "x" } } } } }
  await plugin.config(custom)
  assert.equal(custom.provider.freepi.name, "自定义")
  assert.deepEqual(Object.keys(custom.provider.freepi.models), ["x"])
})

test("auth 钩子：三条登录方式、单账号并发 1、没有签到入口", async () => {
  const plugin = await pluginModule.FreePiPlugin({}, { fetch: fetchMock().fetchImpl })
  assert.equal(plugin.auth.provider, "freepi")
  assert.equal(plugin.auth.maxConcurrency, 1)
  assert.equal(plugin.auth.methods.length, 3)
  assert.match(plugin.auth.methods[0].label, /设备码/u)
  assert.equal(plugin.auth.methods[0].prompts, undefined)
  assert.match(plugin.auth.methods[1].label, /浏览器登录态/u)
  assert.equal(plugin.auth.methods[1].prompts, undefined)
  assert.equal(plugin.auth.methods[2].prompts[0].key, "token")
  assert.equal(plugin.auth.checkin, undefined)
})

test("loader 返回 baseURL / fetch，并给上游带 Bearer token", async () => {
  const mock = fetchMock()
  const plugin = await pluginModule.FreePiPlugin({}, { fetch: mock.fetchImpl })
  const loader = await plugin.auth.loader(async () => ({ access: TOKEN, uid: "uuid-mount" }))

  assert.equal(loader.baseURL, "https://api.freepi.ai/v1")
  assert.equal(typeof loader.fetch, "function")

  const response = await loader.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "particle", messages: [], stream: true }),
  })
  assert.equal(response.status, 200)

  const chatCall = mock.calls.find((call) => call.href.endsWith("/v1/chat/completions"))
  assert.ok(chatCall)
  assert.equal(chatCall.init.headers.get("authorization"), `Bearer ${TOKEN}`)
  assert.equal(chatCall.init.headers.get("accept"), "text/event-stream")
  assert.match(chatCall.init.headers.get("x-session-id"), /^magpie-/u)
  assert.equal(chatCall.init.headers.get("x-client-version"), "0.6.45")
  assert.match(chatCall.init.headers.get("x-turn-id"), /^[0-9a-f-]{36}$/u)
  assert.equal(chatCall.init.headers.get("x-ad-context"), "none")
})

test("DSH 心跳跨冷启动共享：两个插件实例只 claim 一次，chat 走注入 fetch 与官方 DSH 头", async () => {
  const mock = fetchMock({
    "https://api.freepi.ai/dsh/frame/claim": () => json({ ok: true, handle: "tester" }),
    "https://api.freepi.ai/dsh/frame/beat": () => json({ good: true, beat_interval_ms: 60_000 }),
  })
  try {
    for (let i = 0; i < 2; i += 1) {
      const plugin = await pluginModule.FreePiPlugin({}, { fetch: mock.fetchImpl })
      const loader = await plugin.auth.loader(async () => ({ access: TOKEN, uid: "uuid-mount" }))
      const response = await loader.fetch("https://api.freepi.ai/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "particle", messages: [{ role: "user", content: `hi ${i}` }], stream: true }),
      })
      assert.equal(response.status, 200)
      await response.text()
    }
    assert.equal(mock.calls.filter((call) => call.href === "https://api.freepi.ai/dsh/frame/claim").length, 1)
    assert.equal(mock.calls.filter((call) => call.href === "https://api.freepi.ai/dsh/frame/beat").length, 1)
    const chat = mock.calls.find((call) => call.href.endsWith("/v1/chat/completions"))
    assert.ok(chat)
    assert.equal(chat.init.headers.get("x-freepi-client"), "dsh")
    assert.match(chat.init.headers.get("authorization"), /^Bearer fpi_/u)
    assert.match(chat.init.headers.get("user-agent"), /^magpie-freepi\/\d/u)
  } finally {
    resetDshBars()
  }
})

test("usage 钩子从 /me 算出已用百分比", async () => {
  const plugin = await pluginModule.FreePiPlugin({}, { fetch: fetchMock().fetchImpl })
  const usage = await plugin.auth.usage(async () => ({ access: TOKEN, uid: "uuid-mount" }))

  assert.equal(usage.user, "999AAAXXX")
  assert.equal(usage.plan, "young")
  const quota = usage.windows[0]
  assert.equal(quota.used, 50)
  assert.equal(quota.amount, 50)
  assert.equal(quota.limit, 100)
  assert.equal(quota.resetsAt, "2026-11-13T00:00:00.000Z")
})

test("usage 钩子对 401 明确翻成 signIn expired", async () => {
  const mock = fetchMock({
    "https://api.freepi.ai/me": () => json({ code: "unauthorized" }, 401),
  })
  const plugin = await pluginModule.FreePiPlugin({}, { fetch: mock.fetchImpl })
  const usage = await plugin.auth.usage(async () => ({ access: TOKEN, uid: "uuid-mount" }))
  assert.equal(usage.signIn, "expired")
  assert.match(usage.error, /重新登录/u)
})

test("设备码登录：authorize 返回 GitHub URL 和代码说明", async () => {
  const mock = fetchMock({
    "https://api.freepi.ai/auth/github/device": () => json({
      session_id: "sess-1",
      user_code: "ABCD-1234",
      verification_uri: "https://github.com/login/device",
      verification_uri_complete: "https://github.com/login/device?user_code=ABCD-1234",
      expires_in: 900,
      interval: 5,
    }),
  })
  const plugin = await pluginModule.FreePiPlugin({}, { fetch: mock.fetchImpl })
  const flow = await plugin.auth.methods[0].authorize()

  assert.equal(flow.url, "https://github.com/login/device?user_code=ABCD-1234")
  assert.equal(flow.opened, false)
  assert.match(flow.instructions, /ABCD-1234/u)
  assert.equal(typeof flow.callback, "function")
})

test("粘贴 token 登录：callback 验证后返回 success", async () => {
  const mock = fetchMock()
  const plugin = await pluginModule.FreePiPlugin({}, { fetch: mock.fetchImpl })
  const method = plugin.auth.methods.find((candidate) => candidate.label.includes("粘贴"))
  const flow = await method.authorize({ token: TOKEN })

  assert.equal(flow.opened, true)
  const result = await flow.callback()
  assert.equal(result.type, "success")
  assert.equal(result.accountId, "999AAAXXX")
  assert.equal(result.access, TOKEN)
})

test("浏览器登录态：读到 API token 时直接验证登录", async () => {
  const browserToken = `${makeToken({ sub: "uuid-browser", exp: 9_999_999_999 })}-long-signature-padding`
  const key = Buffer.from("_https://freepi.ai\0auth_token", "latin1")
  const fixture = profileWithStorage(logRecord([[1, key, Buffer.from(browserToken)]]), join("Google", "Chrome", "User Data"))
  const previous = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = fixture.base
  try {
    const plugin = await pluginModule.FreePiPlugin({}, { fetch: fetchMock().fetchImpl })
    const method = plugin.auth.methods.find((candidate) => candidate.label.includes("浏览器登录态"))
    const flow = await method.authorize()
    assert.equal(flow.opened, true)
    assert.equal(flow.url, "")
    const result = await flow.callback()
    assert.equal(result.type, "success")
    assert.equal(result.access, browserToken)
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
    rmSync(fixture.base, { recursive: true, force: true })
  }
})

test("浏览器登录态：没有可用的 API token 时回退 GitHub 设备码", async () => {
  const empty = mkdtempSync(join(tmpdir(), "freepi-browser-empty-"))
  const previous = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = empty
  const mock = fetchMock({
    "https://api.freepi.ai/auth/github/device": () => json({
      session_id: "sess-browser",
      user_code: "EFGH-5678",
      verification_uri: "https://github.com/login/device",
      verification_uri_complete: "https://github.com/login/device?user_code=EFGH-5678",
      expires_in: 900,
      interval: 5,
    }),
  })
  try {
    const plugin = await pluginModule.FreePiPlugin({}, { fetch: mock.fetchImpl })
    const method = plugin.auth.methods.find((candidate) => candidate.label.includes("浏览器登录态"))
    const flow = await method.authorize()
    assert.equal(flow.url, "https://github.com/login/device?user_code=EFGH-5678")
    assert.match(flow.instructions, /EFGH-5678/u)
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
    rmSync(empty, { recursive: true, force: true })
  }
})

test("浏览器已登录 Clerk 会话：走 freepi.ai 网页连接，不再回退 GitHub 设备码", async () => {
  const protectKey = Buffer.from("_https://freepi.ai\0__clerk_protect_st:clerk.freepi.ai", "latin1")
  const protectValue = Buffer.from(JSON.stringify({ token: "v1.dummyprotect.dummysignature" }))
  const fixture = profileWithStorage(logRecord([[1, protectKey, protectValue]]), join("Google", "Chrome", "User Data"))
  const previous = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = fixture.base
  const mock = fetchMock({
    "https://api.freepi.ai/auth/connect/start": () => json({
      session_id: "sess-connect",
      poll_secret: "secret-connect",
      token: "connect-token-43-chars-aaaaaaaaaaaaaaaaaaaaaaaaaa",
      confirm_code: "ABCD-1234",
      connect_url: "https://freepi.ai/connect#t=connect-token-43-chars-aaaaaaaaaaaaaaaaaaaaaaaaaa",
      expires_in: 1800,
      interval: 1,
    }),
    "https://api.freepi.ai/auth/connect/poll": () => json({ token: TOKEN }),
  })
  try {
    const plugin = await pluginModule.FreePiPlugin({}, { fetch: mock.fetchImpl })
    const method = plugin.auth.methods.find((candidate) => candidate.label.includes("浏览器登录态"))
    const flow = await method.authorize()
    assert.equal(flow.opened, false)
    assert.match(flow.url, /^https:\/\/freepi\.ai\/connect#t=.*&from=dsh$/u)
    assert.doesNotMatch(flow.instructions, /GitHub 授权页/u)
    assert.equal(mock.calls.some((c) => c.href.includes("/auth/github/device")), false)
    const result = await flow.callback()
    assert.equal(result.type, "success")
    assert.equal(result.access, TOKEN)
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
    rmSync(fixture.base, { recursive: true, force: true })
  }
})

test("provider.models 无登录时返回静态兜底目录", async () => {
  const plugin = await pluginModule.FreePiPlugin({}, { fetch: fetchMock().fetchImpl })
  const models = await plugin.provider.models(undefined, {})
  assert.equal(Object.keys(models).length, MODEL_DEFS.length)
  assert.equal(models["deepseek-v4.1-flash"].free, true)
  assert.deepEqual(models["deepseek-v4.1-flash"].limit, { context: 420000, output: 32768 })
})

test("provider.models 有登录时使用 /client-version 的动态目录", async () => {
  const mock = fetchMock({
    "https://api.freepi.ai/client-version": () => json({
      min: "0.6.21",
      latest: "0.6.22",
      models: [
        { id: "deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", free: true },
        { id: "kimi-k3.1-pro", display_name: "Kimi K3.1 Pro", free: false, usage_x: "22", note: "premium credits" },
        { id: "gemini-4-argon", display_name: "Gemini 4 Argon", unavailable: true },
      ],
    }),
  })
  const plugin = await pluginModule.FreePiPlugin({}, { fetch: mock.fetchImpl })
  const models = await plugin.provider.models(undefined, { auth: { access: TOKEN, uid: "uuid-mount" } })

  assert.deepEqual(Object.keys(models).sort(), ["deepseek-v4.1-flash", "kimi-k3.1-pro"])
  assert.equal(models["deepseek-v4.1-flash"].free, true)
  assert.equal(models["kimi-k3.1-pro"].rate, "x22")
  assert.match(models["kimi-k3.1-pro"].name, /premium credits/u)
})
